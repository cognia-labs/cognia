/**
 * Turns a worker daemon's event log into the story of its recent runs: how long
 * each took to become useful, when and why it lost its Host, how it ended.
 */

import { tailLines } from "./daemon-log"
import { workerDaemonStatus, type DaemonCommandDeps, type WorkerDaemonStatus } from "./daemon"
import type { WorkerLaunch } from "./daemon-service"
import { daemonPaths, type DaemonExit } from "./daemon-state"

/** Events looked back over; a phase change or fault is one line each. */
const MAX_LINES = 20_000
const MAX_RUNS = 20
const MAX_OUTAGES = 50

export interface WorkerOutage {
  from: number
  /** Absent while it lasts, or when the run ended during it. */
  to?: number
  cause?: string
}

export interface WorkerRun {
  instanceId: string
  startedAt?: number
  version?: string
  mode?: string
  /** From start to the first time the Host could place work here. */
  readyAfterMs?: number
  /** Times without a Host after the first ready; the latest are kept. */
  outages: WorkerOutage[]
  outageCount: number
  updatedTo?: string
  exit?: Pick<DaemonExit, "reason" | "error" | "endedAt">
}

interface LogEvent {
  at: number
  instance: string
  event: string
  phase?: string
  message?: string
  reason?: DaemonExit["reason"]
  version?: string
  mode?: string
  to?: string
}

function parseEvent(line: string): LogEvent | null {
  try {
    const value = JSON.parse(line) as Partial<LogEvent> | null
    return typeof value?.at === "number" &&
      typeof value.instance === "string" &&
      typeof value.event === "string"
      ? (value as LogEvent)
      : null
  } catch {
    return null
  }
}

/** Group log lines into runs, oldest first. Lines that are not events are skipped. */
export function summarizeRuns(lines: readonly string[]): WorkerRun[] {
  const runs = new Map<string, WorkerRun>()
  const faults = new Map<string, string>()
  for (const line of lines) {
    const event = parseEvent(line)
    if (!event) continue
    let run = runs.get(event.instance)
    if (!run) {
      run = { instanceId: event.instance, outages: [], outageCount: 0 }
      runs.set(event.instance, run)
    }
    const open = run.outages.at(-1)
    switch (event.event) {
      case "started":
        run.startedAt = event.at
        run.version = event.version
        run.mode = event.mode
        break
      case "fault":
        faults.set(event.instance, event.message ?? "")
        if (open && open.to === undefined) open.cause ??= event.message
        break
      case "version_restart":
        run.updatedTo = event.to
        break
      case "phase":
        if (event.phase === "ready") {
          if (open && open.to === undefined) open.to = event.at
          if (run.startedAt !== undefined) run.readyAfterMs ??= event.at - run.startedAt
          faults.delete(event.instance)
        } else if (
          event.phase === "reconnecting" &&
          run.readyAfterMs !== undefined &&
          !(open && open.to === undefined)
        ) {
          run.outageCount += 1
          run.outages.push({ from: event.at, cause: faults.get(event.instance) })
          if (run.outages.length > MAX_OUTAGES) run.outages.shift()
        }
        break
      case "exited":
        run.exit = {
          reason: event.reason ?? "stopped",
          endedAt: event.at,
          ...(event.message ? { error: event.message } : {}),
        }
        break
    }
  }
  return [...runs.values()]
}

export interface WorkerDiagnosis {
  status: WorkerDaemonStatus
  /** Most recent first. */
  runs: WorkerRun[]
}

export function diagnoseWorkerDaemon(
  launch: Pick<WorkerLaunch, "home" | "profile" | "scriptPath">,
  deps: DaemonCommandDeps = {}
): WorkerDiagnosis {
  const status = workerDaemonStatus(launch, deps)
  const { logFile } = daemonPaths(launch.home, launch.profile)
  const current = tailLines(logFile, MAX_LINES)
  const previous = tailLines(`${logFile}.1`, MAX_LINES - current.length)
  const runs = summarizeRuns([...previous, ...current])
    .reverse()
    .slice(0, MAX_RUNS)
  for (const run of runs) {
    // A run that neither said goodbye nor is running now died without a word.
    if (!run.exit && !(status.running && run.instanceId === status.instanceId)) {
      run.exit = { reason: "crashed" }
    }
  }
  return { status, runs }
}
