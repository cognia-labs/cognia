/**
 * The progress ledger's look inside a wave that is still running.
 *
 * Between waves the ledger compares results; a single long wave has no
 * between. This watch reads what each running attempt recorded and tells the
 * team when one has added nothing new for a while. A tool result counts only
 * when the attempt has not had the same one before, so an attempt that repeats
 * itself is as quiet as one that says nothing, and heartbeats, usage and
 * messages never count.
 *
 * It only reports. An attempt that waits (paused, asleep, asking a person) is
 * not quiet, and one inside a tool call gets longer: a build or an approval
 * can take that long. Deciding what to do stays with the person.
 */
import type {
  AgentTeamChildRun,
  AgentTeamTrajectoryEvent,
} from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { TeamRunContext } from "../team-run-context"

/** Nothing new for this long is reported. */
export const WAVE_QUIET_MS = 5 * 60_000
/** The same, while one tool call is still running. */
export const WAVE_QUIET_IN_TOOL_MS = 15 * 60_000
const CHECK_INTERVAL_MS = 60_000

export interface WaveProgressWatchDeps {
  ctx: TeamRunContext
  /** Titles for the report. */
  tasks: ReadonlyArray<{ id: string; title: string }>
  listChildren?: (runId: string) => Promise<readonly AgentTeamChildRun[]>
  listTrajectory?: (
    runId: string,
    afterSequence: number
  ) => Promise<readonly AgentTeamTrajectoryEvent[]>
  now?: () => number
}

interface Attempt {
  seen: Set<string>
  /** When it last added something, started, or stopped waiting. */
  freshAt: number
  /** Tool calls without a result yet. */
  open: Map<string, string>
  repeats: number
  reported: boolean
}

const OUTPUT_KINDS: ReadonlySet<AgentTeamTrajectoryEvent["kind"]> = new Set([
  "tool_result",
  "remote_event",
  "workspace_changed",
  "test_result",
  "decision_proposed",
  "model_turn_completed",
])

const outputKey = (event: AgentTeamTrajectoryEvent) =>
  `${event.kind}:${event.contentHash ?? JSON.stringify(event.payload ?? null)}`

/** Each `check` is one look at the run; {@link watchWaveProgress} puts it on a timer. */
export function createWaveProgressWatch(deps: WaveProgressWatchDeps) {
  const { ctx } = deps
  const now = deps.now ?? Date.now
  const attempts = new Map<string, Attempt>()
  let sequence = 0

  const attemptOf = (child: AgentTeamChildRun): Attempt => {
    let attempt = attempts.get(child.id)
    if (!attempt) {
      attempt = {
        seen: new Set(),
        freshAt: child.startedAt ?? child.createdAt,
        open: new Map(),
        repeats: 0,
        reported: false,
      }
      attempts.set(child.id, attempt)
    }
    return attempt
  }

  const fold = (event: AgentTeamTrajectoryEvent, attempt: Attempt) => {
    if (event.kind === "tool_intent") {
      const tool = event.payload?.toolName
      attempt.open.set(event.correlationId, typeof tool === "string" ? tool : "a tool")
      return
    }
    if (event.kind === "tool_result") attempt.open.delete(event.correlationId)
    if (!OUTPUT_KINDS.has(event.kind)) return
    const key = outputKey(event)
    if (attempt.seen.has(key)) {
      attempt.repeats += 1
      return
    }
    attempt.seen.add(key)
    attempt.freshAt = Math.max(attempt.freshAt, event.createdAt)
    attempt.repeats = 0
    attempt.reported = false
  }

  const check = async (): Promise<void> => {
    const db =
      deps.listChildren && deps.listTrajectory
        ? undefined
        : await import("@/lib/db/agent-team-runtime")
    const children = await (deps.listChildren ?? db!.listAgentTeamChildRuns)(ctx.runId)
    const events = await (deps.listTrajectory ?? db!.listAgentTeamTrajectory)(ctx.runId, sequence)
    const byId = new Map(children.map((child) => [child.id, child]))
    for (const event of events) {
      sequence = Math.max(sequence, event.sequence)
      const child = event.childRunId ? byId.get(event.childRunId) : undefined
      if (child) fold(event, attemptOf(child))
    }
    const at = now()
    for (const child of children) {
      const attempt = attemptOf(child)
      if (child.status !== "running") {
        attempt.freshAt = at
        attempt.reported = false
        continue
      }
      const tool = [...attempt.open.values()].at(-1)
      const quietMs = at - attempt.freshAt
      if (attempt.reported || quietMs < (tool ? WAVE_QUIET_IN_TOOL_MS : WAVE_QUIET_MS)) continue
      attempt.reported = true
      const title = deps.tasks.find((task) => task.id === child.taskId)?.title ?? child.taskId
      const minutes = Math.round(quietMs / 60_000)
      ctx.notifier.notify({
        level: "warn",
        title: `No new output: ${title}`,
        body: tool
          ? `${tool} has been running for ${minutes} min without a result.`
          : attempt.repeats > 0
            ? `Nothing new for ${minutes} min; the last ${attempt.repeats} tool results repeat earlier ones.`
            : `Nothing new for ${minutes} min.`,
        runId: ctx.runId,
        teamId: ctx.teamId,
        taskId: child.taskId,
        dedupeKey: `wave-quiet:${child.id}`,
      })
    }
  }

  return { check }
}

/** Watch until the returned function is called. A failed look is no finding. */
export function watchWaveProgress(deps: WaveProgressWatchDeps): () => void {
  const watch = createWaveProgressWatch(deps)
  let checking = false
  const timer = setInterval(() => {
    if (checking) return
    checking = true
    void watch
      .check()
      .catch(() => undefined)
      .finally(() => {
        checking = false
      })
  }, CHECK_INTERVAL_MS)
  // A watch never keeps a finished host process alive.
  ;(timer as { unref?: () => void }).unref?.()
  return () => clearInterval(timer)
}
