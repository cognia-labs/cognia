/**
 * Process lifecycle of `cognia-agent worker daemon`: start, stop, pause,
 * restart, status and logs of the one process that owns a worker profile.
 *
 * `connectWorker` keeps the connection; this owns the process around it. A
 * worker started from a terminal dies with that terminal, and a machine that
 * quietly leaves the fleet still shows as an enrolled host.
 */

import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import fs from "node:fs"
import { Writable } from "node:stream"

import { captureProcessOutput, RotatingLog, rotateLog, tailLines } from "./daemon-log"
import {
  installWorkerService,
  startWorkerService,
  stopWorkerService,
  uninstallWorkerService,
  workerDaemonArgv,
  workerServiceState,
  type ServiceIo,
  type ServiceState,
  type WorkerLaunch,
} from "./daemon-service"
import {
  claimDevice,
  claimProfile,
  crashOf,
  daemonPaths,
  normalizeProfile,
  profileIsOwned,
  readControl,
  readExit,
  readRecord,
  recordExit,
  watchControl,
  writeControl,
  writeRecord,
  type DaemonExit,
  type DaemonPaths,
  type DaemonRecord,
  type WorkerActivity,
} from "./daemon-state"
import { installedVersion, watchVersionDrift } from "./version-drift"
import type { connectWorker, WorkerConnectOptions, WorkerHold } from "./worker-connect"

/** How often a supervised daemon checks whether another CLI was installed under it. */
const DRIFT_POLL_MS = 10 * 60 * 1000
/** Grace period before a daemon that ignores a stop is killed outright. */
const STOP_GRACE_MS = 10_000
const KILL_GRACE_MS = 5_000
/** How long `start` waits to learn whether the daemon reached its Host. */
const START_WAIT_MS = 20_000
const POLL_MS = 100

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitUntil(done: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!done()) {
    if (Date.now() >= deadline) return false
    await sleep(POLL_MS)
  }
  return true
}

/** A socket URL carries its ticket; no log line or status may repeat it. */
function withoutTicket(message: string): string {
  return message.replace(/([?&]ticket=)[^&\s"']+/g, "$1***")
}

function errorMessage(error: unknown): string {
  return withoutTicket(error instanceof Error ? error.message : String(error))
}

class Hold implements WorkerHold {
  private readonly reasons = new Set<string>()
  private readonly listeners = new Set<() => void>()

  get held(): boolean {
    return this.reasons.size > 0
  }

  set(reason: string, held: boolean): void {
    if (this.reasons.has(reason) === held) return
    if (held) this.reasons.add(reason)
    else this.reasons.delete(reason)
    for (const listener of [...this.listeners]) listener()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

/** Who watches this daemon: its terminal, nobody, or a login service. */
export type DaemonMode = "foreground" | "detached" | "supervised"

export interface RunDaemonOptions {
  home: string
  profile?: string
  mode: DaemonMode
  scriptPath: string
  version: string
  connectOptions: Omit<WorkerConnectOptions, "signal" | "hold" | "onActivity">
  signal?: AbortSignal
  connect?: typeof connectWorker
  driftPollMs?: number
}

/** Run every step, whatever the ones before it met, and return their errors. */
function runEach(steps: Iterable<() => void>): unknown[] {
  const errors: unknown[] = []
  for (const step of steps) {
    try {
      step()
    } catch (error) {
      errors.push(error)
    }
  }
  return errors
}

/** Be the daemon of a profile until told to stop. Null: another process is. */
export async function runWorkerDaemon(options: RunDaemonOptions): Promise<DaemonExit | null> {
  const profile = normalizeProfile(options.profile)
  const paths = daemonPaths(options.home, profile)
  fs.mkdirSync(paths.root, { recursive: true, mode: 0o700 })
  const releaseProfile = await claimProfile(paths)
  if (!releaseProfile) return null

  const instanceId = randomUUID()
  const startedAt = Date.now()
  let readyAt: number | undefined
  let nextVersion: string | undefined
  let exit: DaemonExit | undefined
  const endedBy = (reason: DaemonExit["reason"], error?: string): DaemonExit => ({
    instanceId,
    startedAt,
    endedAt: Date.now(),
    reason,
    ...(error === undefined ? {} : { error }),
    ...(readyAt ? { readyAt } : {}),
  })
  // Undone in reverse, each step on its own: one that failed and took the rest
  // with it would keep the profile for as long as this process lives.
  const cleanup: Array<() => void> = [
    releaseProfile,
    () => {
      if (exit) recordExit(paths, exit)
    },
  ]
  let failure: { error: unknown } | undefined
  try {
    const crashed = readRecord(paths)
    if (crashed) recordExit(paths, crashOf(crashed))

    const version = installedVersion(options.scriptPath) ?? options.version
    const log = new RotatingLog(paths.logFile)
    cleanup.push(() => log.destroy())
    if (options.mode !== "foreground") cleanup.push(captureProcessOutput(log))
    const diagnostic =
      options.mode === "foreground"
        ? new Writable({
            write(chunk, _encoding, done) {
              log.write(chunk)
              process.stderr.write(chunk, () => done())
            },
          })
        : log
    let record: DaemonRecord = {
      instanceId,
      pid: process.pid,
      profile,
      startedAt,
      version,
      supervised: options.mode === "supervised",
      phase: "starting",
      phaseSince: startedAt,
    }
    const event = (name: string, fields: Record<string, unknown> = {}) =>
      diagnostic.write(
        `${JSON.stringify({ at: Date.now(), instance: instanceId, event: name, ...fields })}\n`
      )
    cleanup.push(() => {
      if (!exit) return
      event("exited", { reason: exit.reason, ...(exit.error ? { message: exit.error } : {}) })
    })
    const publish = (update: Partial<WorkerActivity>) => {
      const phaseChanged = update.phase !== undefined && update.phase !== record.phase
      const lastError = update.lastError && {
        ...update.lastError,
        message: withoutTicket(update.lastError.message),
      }
      // The first time counts: it is how long this run took to be useful.
      readyAt ??= update.readyAt
      record = {
        ...record,
        ...update,
        ...(phaseChanged ? { phaseSince: Date.now() } : {}),
        ...(lastError ? { lastError } : {}),
        readyAt,
      }
      writeRecord(paths, record)
      if (lastError) event("fault", { message: lastError.message })
      if (phaseChanged) event("phase", { phase: record.phase })
    }

    const stop = new AbortController()
    const hold = new Hold()
    const applyControl = () => {
      const control = readControl(paths)
      hold.set("paused", control.paused)
      if (control.stopInstance === instanceId) stop.abort()
    }
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal
    writeRecord(paths, record)
    event("started", { version, pid: process.pid, mode: options.mode })
    cleanup.push(watchControl(paths, applyControl))
    applyControl()
    cleanup.push(await claimDevice(options.connectOptions.deviceConfigPath))
    // Only a supervisor brings the new version up after this process leaves,
    // and Task Scheduler does not relaunch a task that ended well. Everyone
    // else sees the drift in `status` and restarts when it suits them.
    if (options.mode === "supervised" && process.platform !== "win32") {
      cleanup.push(
        watchVersionDrift({
          startedFrom: version,
          scriptPath: options.scriptPath,
          intervalMs: options.driftPollMs ?? DRIFT_POLL_MS,
          onDrift: (installed) => {
            nextVersion = installed
            event("version_restart", { from: version, to: installed })
            hold.set("version", true)
          },
        })
      )
    }
    // Loaded here: it brings the whole agent, and `status`, `stop` and `logs`
    // need none of it.
    await (options.connect ?? (await import("./worker-connect")).connectWorker)({
      ...options.connectOptions,
      diagnostic,
      signal,
      hold,
      onActivity: (update) => {
        publish(update)
        // Paused with a new version waiting: every turn is done, so go.
        if (update.phase === "paused" && nextVersion !== undefined) stop.abort()
      },
    })
    exit = endedBy(nextVersion === undefined ? "stopped" : "version_restart")
  } catch (error) {
    exit = endedBy("failed", errorMessage(error))
    failure = { error }
  }
  const [unfinished] = runEach(cleanup.reverse())
  if (failure) throw failure.error
  if (unfinished !== undefined) throw unfinished
  return exit
}

export interface StartDaemonResult {
  started: boolean
  alreadyRunning: boolean
  profile: string
  pid?: number
  phase?: DaemonRecord["phase"]
  /** Why it did not start, or what keeps it from its Host. */
  error?: string
  logFile: string
}

export interface DaemonCommandDeps {
  spawn?: typeof spawn
  service?: ServiceIo
  startWaitMs?: number
  stopGraceMs?: number
}

/** Start the profile's daemon in the background and wait for what became of it. */
export async function startWorkerDaemon(
  launch: WorkerLaunch,
  deps: DaemonCommandDeps = {}
): Promise<StartDaemonResult> {
  const profile = normalizeProfile(launch.profile)
  const paths = daemonPaths(launch.home, profile)
  fs.mkdirSync(paths.root, { recursive: true, mode: 0o700 })
  const base = { profile, logFile: paths.logFile }
  if (profileIsOwned(paths)) {
    const owner = readRecord(paths)
    return {
      ...base,
      started: false,
      alreadyRunning: true,
      ...(owner ? { pid: owner.pid, phase: owner.phase } : {}),
    }
  }

  const since = Date.now()
  let ended: string | undefined
  if (workerServiceState(launch, deps.service).installed) {
    // The login service owns this profile. A second, detached daemon would
    // fight it for the profile at the next login.
    await startWorkerService(launch, deps.service)
  } else {
    // Only what bypasses the daemon's own log lands here: a crash of the
    // runtime itself, or a failure before the log is open.
    rotateLog(paths.errorLogFile)
    const output = fs.openSync(paths.errorLogFile, "a", 0o600)
    try {
      const [command, ...args] = workerDaemonArgv(launch, "detached")
      const child = (deps.spawn ?? spawn)(command!, args, {
        detached: true,
        stdio: ["ignore", output, output],
      })
      child.once("error", (error) => (ended = error.message))
      child.once("exit", (code, signal) => (ended ??= `it exited with ${signal ?? `code ${code}`}`))
      child.unref()
    } finally {
      fs.closeSync(output)
    }
  }

  const current = () => {
    const record = profileIsOwned(paths) ? readRecord(paths) : null
    return record && record.startedAt >= since ? record : null
  }
  const failure = () => {
    const exit = readExit(paths)
    return exit?.endedAt !== undefined && exit.endedAt >= since ? exit : undefined
  }
  await waitUntil(() => {
    const phase = current()?.phase
    if (phase !== undefined && phase !== "starting" && phase !== "connecting") return true
    return ended !== undefined || failure() !== undefined
  }, deps.startWaitMs ?? START_WAIT_MS)
  const record = current()
  if (record) {
    return {
      ...base,
      started: true,
      alreadyRunning: false,
      pid: record.pid,
      phase: record.phase,
      ...(record.phase === "reconnecting" && record.lastError
        ? { error: record.lastError.message }
        : {}),
    }
  }
  return {
    ...base,
    started: false,
    alreadyRunning: false,
    error:
      failure()?.error ??
      (tailLines(paths.errorLogFile, 5).join("\n") || ended || "it did not report in time"),
  }
}

export interface StopDaemonResult {
  stopped: boolean
  profile: string
  pid?: number
  /** True when the daemon had to be killed after ignoring the request. */
  forced?: boolean
  /** True when there was nothing to stop, which is a success. */
  notRunning?: boolean
}

/** Stop the process that owns the profile and confirm that it is gone. */
async function stopOwner(
  paths: DaemonPaths,
  graceMs: number
): Promise<Omit<StopDaemonResult, "profile">> {
  if (!profileIsOwned(paths)) return { stopped: false, notRunning: true }
  const record = readRecord(paths)
  // The owner writes its record right after taking the profile.
  if (!record) return { stopped: false }
  const gone = () => !profileIsOwned(paths)
  if (process.platform === "win32") {
    // Windows has no request to stop, only a kill.
    writeControl(paths, { ...readControl(paths), stopInstance: record.instanceId })
  } else {
    signalProcess(record.pid, "SIGTERM")
  }
  if (await waitUntil(gone, graceMs)) return { stopped: true, pid: record.pid }
  // Still owned, and by the same run: the pid is the one that would not leave.
  if (readRecord(paths)?.instanceId === record.instanceId) signalProcess(record.pid, "SIGKILL")
  if (!(await waitUntil(gone, KILL_GRACE_MS))) return { stopped: false, pid: record.pid }
  const release = await claimProfile(paths)
  try {
    if (release && readRecord(paths)?.instanceId === record.instanceId) {
      recordExit(paths, {
        ...crashOf(record),
        endedAt: Date.now(),
        reason: "stopped",
        error: `killed after ignoring a stop request for ${graceMs / 1_000} s`,
      })
    }
  } finally {
    release?.()
  }
  return { stopped: true, pid: record.pid, forced: true }
}

function signalProcess(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
}

/**
 * Stop the profile's daemon, and the login service that would relaunch it. The
 * service stays installed, so the daemon is back at the next login or `start`.
 */
export async function stopWorkerDaemon(
  launch: Pick<WorkerLaunch, "home" | "profile">,
  deps: DaemonCommandDeps = {}
): Promise<StopDaemonResult> {
  const profile = normalizeProfile(launch.profile)
  const paths = daemonPaths(launch.home, profile)
  const running = profileIsOwned(paths) ? readRecord(paths) : null
  const stopWorker = () => stopOwner(paths, deps.stopGraceMs ?? STOP_GRACE_MS)
  const state = workerServiceState(launch, deps.service)
  if (state.installed) {
    await stopWorkerService(launch, { ...deps.service, stopWorker })
  }
  const result = await stopWorker()
  // The service manager took the worker down with it.
  if (result.notRunning && running) return { profile, stopped: true, pid: running.pid }
  return { profile, ...result }
}

/** Ask the profile's worker to finish its turns and take no new ones, or undo that. */
export function setWorkerPaused(home: string, profile: string | undefined, paused: boolean): void {
  const paths = daemonPaths(home, profile)
  writeControl(paths, { ...readControl(paths), paused })
}

/** Drain the worker, restart it, and let it work again unless it was paused before. */
export async function restartWorkerDaemon(
  launch: WorkerLaunch,
  options: { drainTimeoutMs: number; onWait?: (activeTasks: number) => void },
  deps: DaemonCommandDeps = {}
): Promise<StartDaemonResult> {
  const paths = daemonPaths(launch.home, launch.profile)
  const wasPaused = readControl(paths).paused
  if (profileIsOwned(paths)) {
    setWorkerPaused(launch.home, launch.profile, true)
    let reported: number | undefined
    const drained = await waitUntil(() => {
      const record = readRecord(paths)
      const active = record?.activeTasks ?? 0
      if (active > 0 && active !== reported) options.onWait?.((reported = active))
      return !profileIsOwned(paths) || record?.phase === "paused"
    }, options.drainTimeoutMs)
    if (!drained) {
      if (!wasPaused) setWorkerPaused(launch.home, launch.profile, false)
      throw new Error(
        `the worker still had turns running after ${options.drainTimeoutMs / 1_000} s; ` +
          "it was not restarted"
      )
    }
  }
  try {
    const stopped = await stopWorkerDaemon(launch, deps)
    if (!stopped.stopped && !stopped.notRunning) {
      throw new Error(`the worker (pid ${stopped.pid ?? "unknown"}) did not stop`)
    }
  } finally {
    if (!wasPaused) setWorkerPaused(launch.home, launch.profile, false)
  }
  return startWorkerDaemon(launch, deps)
}

export interface WorkerDaemonStatus extends Partial<Omit<DaemonRecord, "profile">> {
  profile: string
  running: boolean
  canAcceptWork: boolean
  /** Why the Host cannot place work here right now. */
  unavailableReason?:
    | "not_running"
    | "starting"
    | "disconnected"
    | "waiting_for_host"
    | "draining"
    | "paused"
    | "no_repositories"
    | "at_capacity"
  paused: boolean
  service: ServiceState
  installedVersion?: string
  /** Another CLI version is installed than the one this daemon runs. */
  versionDrifted?: boolean
  lastExit?: DaemonExit
  logFile: string
}

function unavailableReason(record: DaemonRecord): WorkerDaemonStatus["unavailableReason"] {
  switch (record.phase) {
    case "starting":
      return "starting"
    case "connecting":
    case "reconnecting":
      return "disconnected"
    case "waiting_for_host":
    case "draining":
    case "paused":
      return record.phase
    case "ready":
      if (record.repositories === 0) return "no_repositories"
      return (record.activeTasks ?? 0) >= (record.maxActiveTurns ?? 1) ? "at_capacity" : undefined
  }
}

/** What the profile's daemon is doing and whether work can reach it. */
export function workerDaemonStatus(
  launch: Pick<WorkerLaunch, "home" | "profile" | "scriptPath">,
  deps: DaemonCommandDeps = {}
): WorkerDaemonStatus {
  const profile = normalizeProfile(launch.profile)
  const paths = daemonPaths(launch.home, profile)
  const recorded = readRecord(paths)
  const record = recorded && profileIsOwned(paths) ? recorded : null
  const lastExit = recorded && !record ? crashOf(recorded) : readExit(paths)
  const common = {
    profile,
    paused: readControl(paths).paused,
    service: workerServiceState(launch, deps.service),
    ...(lastExit ? { lastExit } : {}),
    logFile: paths.logFile,
  }
  if (!record) {
    return { ...common, running: false, canAcceptWork: false, unavailableReason: "not_running" }
  }
  const reason = unavailableReason(record)
  const installed = installedVersion(launch.scriptPath)
  return {
    ...record,
    ...common,
    running: true,
    canAcceptWork: reason === undefined,
    ...(reason ? { unavailableReason: reason } : {}),
    ...(installed
      ? { installedVersion: installed, versionDrifted: installed !== record.version }
      : {}),
  }
}

export interface LogReadResult {
  file: string
  lines: readonly string[]
  /** What the runtime printed past the daemon's own log, e.g. a native crash. */
  errorFile: string
  errorLines: readonly string[]
}

/** Read the tail of the profile's logs. */
export function readWorkerDaemonLog(
  home: string,
  profile: string | undefined,
  lines: number
): LogReadResult {
  const paths = daemonPaths(home, profile)
  return {
    file: paths.logFile,
    lines: tailLines(paths.logFile, lines),
    errorFile: paths.errorLogFile,
    errorLines: tailLines(paths.errorLogFile, lines),
  }
}

/** Remove previous log generations nobody touched for `ttlMs`. */
export function removeOldWorkerLogs(
  home: string,
  profile: string | undefined,
  ttlMs: number
): string[] {
  const paths = daemonPaths(home, profile)
  return [paths.logFile, paths.errorLogFile]
    .map((file) => `${file}.1`)
    .filter((file) => {
      const stat = fs.statSync(file, { throwIfNoEntry: false })
      if (!stat || Date.now() - stat.mtimeMs <= ttlMs) return false
      fs.rmSync(file, { force: true })
      return true
    })
}

/** Install the profile's login service in place of whatever runs it now. */
export async function installWorkerDaemonService(
  launch: WorkerLaunch,
  deps: DaemonCommandDeps = {}
): Promise<ServiceState> {
  const paths = daemonPaths(launch.home, launch.profile)
  const stopWorker = () => stopOwner(paths, deps.stopGraceMs ?? STOP_GRACE_MS)
  // The service could never take a profile a detached daemon still owns.
  if (profileIsOwned(paths) && readRecord(paths)?.supervised === false) await stopWorker()
  return installWorkerService(launch, { ...deps.service, stopWorker })
}

/** Stop the profile's worker for good and remove its login service. */
export async function uninstallWorkerDaemonService(
  launch: Pick<WorkerLaunch, "home" | "profile">,
  deps: DaemonCommandDeps = {}
): Promise<ServiceState> {
  const paths = daemonPaths(launch.home, launch.profile)
  const stopWorker = () => stopOwner(paths, deps.stopGraceMs ?? STOP_GRACE_MS)
  const state = await uninstallWorkerService(launch, { ...deps.service, stopWorker })
  if (profileIsOwned(paths) && readRecord(paths)?.supervised) {
    const stopped = await stopWorker()
    if (!stopped.stopped && !stopped.notRunning) {
      throw new Error(
        `the service was removed, but its worker (pid ${stopped.pid ?? "unknown"}) still runs`
      )
    }
  }
  return state
}
