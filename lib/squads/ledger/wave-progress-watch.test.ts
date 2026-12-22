import type {
  AgentTeamChildRun,
  AgentTeamTrajectoryEvent,
} from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { TeamRunContext } from "../team-run-context"
import {
  createWaveProgressWatch,
  WAVE_QUIET_IN_TOOL_MS,
  WAVE_QUIET_MS,
  watchWaveProgress,
} from "./wave-progress-watch"

function setup() {
  const notify = jest.fn()
  const clock = { now: 0 }
  const child = {
    id: "child",
    taskId: "t1",
    status: "running",
    createdAt: 0,
    startedAt: 0,
  } as AgentTeamChildRun
  const events: AgentTeamTrajectoryEvent[] = []
  const watch = createWaveProgressWatch({
    ctx: { runId: "run", teamId: "team", notifier: { notify } } as unknown as TeamRunContext,
    tasks: [{ id: "t1", title: "Research" }],
    listChildren: async () => [child],
    listTrajectory: async (_run, after) => events.filter((event) => event.sequence > after),
    now: () => clock.now,
  })
  const record = (
    kind: AgentTeamTrajectoryEvent["kind"],
    payload: Record<string, unknown>,
    correlationId = `c${events.length}`
  ) =>
    events.push({
      id: `e${events.length}`,
      runId: "run",
      childRunId: "child",
      sequence: events.length + 1,
      kind,
      correlationId,
      payload,
      createdAt: clock.now,
    })
  const at = async (ms: number) => {
    clock.now = ms
    await watch.check()
  }
  return { notify, child, record, at, clock }
}

describe("wave progress watch", () => {
  it("reports an attempt that adds nothing new, once", async () => {
    const { notify, at } = setup()
    await at(WAVE_QUIET_MS - 1)
    expect(notify).not.toHaveBeenCalled()
    await at(WAVE_QUIET_MS)
    await at(WAVE_QUIET_MS + 60_000)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0]).toMatchObject({
      level: "warn",
      taskId: "t1",
      title: "No new output: Research",
    })
  })

  it("does not take repeating the same result, or usage, for progress", async () => {
    const { notify, record, at, clock } = setup()
    record("tool_result", { toolName: "Bash", result: "same" })
    for (let ms = 60_000; ms <= WAVE_QUIET_MS; ms += 60_000) {
      clock.now = ms
      record("tool_result", { toolName: "Bash", result: "same" })
      record("budget_checkpoint" as AgentTeamTrajectoryEvent["kind"], { tokens: ms })
      await at(ms)
    }
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0].body).toContain("the last 5 tool results repeat earlier ones")
  })

  it("starts again after a new result, and reports a later stall too", async () => {
    const { notify, record, at, clock } = setup()
    await at(WAVE_QUIET_MS)
    clock.now = WAVE_QUIET_MS + 1
    record("tool_result", { toolName: "Bash", result: "new" })
    await at(2 * WAVE_QUIET_MS)
    expect(notify).toHaveBeenCalledTimes(1)
    await at(2 * WAVE_QUIET_MS + 1)
    expect(notify).toHaveBeenCalledTimes(2)
  })

  it("gives a running tool call longer", async () => {
    const { notify, record, at } = setup()
    record("tool_intent", { toolName: "Bash" }, "build")
    await at(WAVE_QUIET_IN_TOOL_MS - 1)
    expect(notify).not.toHaveBeenCalled()
    await at(WAVE_QUIET_IN_TOOL_MS)
    expect(notify.mock.calls[0][0].body).toBe("Bash has been running for 15 min without a result.")
  })

  it("does not count waiting for a person or a host", async () => {
    const { notify, child, at } = setup()
    child.status = "needs_input"
    await at(3 * WAVE_QUIET_MS)
    child.status = "running"
    await at(4 * WAVE_QUIET_MS - 1)
    expect(notify).not.toHaveBeenCalled()
  })
})

it("watchWaveProgress looks on a timer until stopped, and survives a failed look", async () => {
  jest.useFakeTimers()
  try {
    const listChildren = jest.fn(async () => {
      throw new Error("closed")
    })
    const stop = watchWaveProgress({
      ctx: { runId: "run", teamId: "team" } as unknown as TeamRunContext,
      tasks: [],
      listChildren,
      listTrajectory: async () => [],
    })
    await jest.advanceTimersByTimeAsync(120_000)
    expect(listChildren).toHaveBeenCalledTimes(2)
    stop()
    await jest.advanceTimersByTimeAsync(120_000)
    expect(listChildren).toHaveBeenCalledTimes(2)
  } finally {
    jest.useRealTimers()
  }
})
