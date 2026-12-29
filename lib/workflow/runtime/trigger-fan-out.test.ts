const ADMITTED = { kind: "admitted", receipt: { kind: "run", runId: "r1" } }
const dispatchTrigger = jest.fn(
  async (_event: unknown, _opts?: { onAdmitted: () => void }) => ADMITTED
)
jest.mock("./trigger-bridge", () => ({
  dispatchTrigger: (event: unknown, opts: { onAdmitted: () => void }) =>
    dispatchTrigger(event, opts),
}))

const warn = jest.fn()
jest.mock("@cognia/logging", () => ({
  loggers: { scheduler: { warn: (...args: unknown[]) => warn(...args) } },
}))

const findMatchingWorkflows = jest.fn((_k: string, _c: unknown) => [] as unknown[])
jest.mock("./trigger-subscriptions", () => ({
  findMatchingWorkflows: (k: string, c: unknown) => findMatchingWorkflows(k, c),
}))

import {
  createFanOutState,
  disposeFanOut,
  fanOutTrigger,
  MAX_TRIGGER_CHAIN_DEPTH,
  REFUSED_TRIGGER_PAUSE_MS,
} from "./trigger-fan-out"

function match(workflowId: string, params: Record<string, unknown> = {}) {
  return { workflowId, nodeId: "t1", params }
}

const kind = "trigger.plan.event"

/** What was recorded about events that started nothing. */
function refusals(): unknown[] {
  return warn.mock.calls.map(([, data]) => data)
}

let clock = 1_000_000

beforeEach(() => {
  jest.clearAllMocks()
  dispatchTrigger.mockReset().mockResolvedValue(ADMITTED)
  clock = 1_000_000
  findMatchingWorkflows.mockReturnValue([match("wf1")])
})

function state() {
  return createFanOutState(() => clock)
}

describe("fanOutTrigger", () => {
  it("dispatches to each match and stamps the chain depth", async () => {
    findMatchingWorkflows.mockReturnValue([match("wf1"), match("wf2")])
    const fired = await fanOutTrigger({
      state: state(),
      kind,
      eventId: "e1",
      match: {},
      payload: { a: 1 },
    })
    expect(fired).toBe(2)
    expect(dispatchTrigger.mock.calls[0][0]).toMatchObject({
      workflowId: "wf1",
      payload: { a: 1, chainDepth: 1 },
    })
  })

  it("counts a cooldown per trigger node, and none for 0", async () => {
    findMatchingWorkflows.mockReturnValue([
      match("wf1", { cooldownMs: 5000 }),
      { ...match("wf1", { cooldownMs: 0 }), nodeId: "t2" },
    ])
    const s = state()
    const fire = () => fanOutTrigger({ state: s, kind, eventId: "e", match: {}, payload: {} })
    expect(await fire()).toBe(2)
    expect(await fire()).toBe(1)
    clock += 5001
    expect(await fire()).toBe(2)
  })

  it("does not spend the cooldown on an event that started nothing", async () => {
    findMatchingWorkflows.mockReturnValue([match("wf1", { cooldownMs: 5000 })])
    const s = state()
    const fire = () => fanOutTrigger({ state: s, kind, match: {}, payload: {} })
    const full = Object.assign(new Error("full"), { code: "workflow-concurrency-limit" })
    dispatchTrigger.mockRejectedValueOnce(full)
    expect(await fire()).toBe(0)

    // A burst does not ask the admission again for each of its events.
    for (let i = 0; i < 20; i += 1) expect(await fire()).toBe(0)
    expect(dispatchTrigger).toHaveBeenCalledTimes(1)
    expect(refusals()).toEqual([expect.objectContaining({ reason: "workflow-concurrency-limit" })])

    clock += REFUSED_TRIGGER_PAUSE_MS
    expect(await fire()).toBe(1)
    // The one that started a run does count.
    clock += REFUSED_TRIGGER_PAUSE_MS
    expect(await fire()).toBe(0)
    expect(dispatchTrigger).toHaveBeenCalledTimes(2)
  })

  it("keeps the earlier cooldown when a later event is refused", async () => {
    findMatchingWorkflows.mockReturnValue([match("wf1", { cooldownMs: 1000 })])
    const s = state()
    const fire = () => fanOutTrigger({ state: s, kind, eventId: "e", match: {}, payload: {} })
    expect(await fire()).toBe(1)
    const started = clock
    clock += 1000
    dispatchTrigger.mockResolvedValueOnce({ kind: "ignored", reason: "paused" } as never)
    expect(await fire()).toBe(0)
    expect([...s.lastFired.values()]).toEqual([started])
  })

  it("leaves an event that arrives during a run to the run admission", async () => {
    findMatchingWorkflows.mockReturnValue([match("wf1", { cooldownMs: 0 })])
    const s = state()
    let release: ((value: typeof ADMITTED) => void) | undefined
    dispatchTrigger.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)))
    const first = fanOutTrigger({ state: s, kind, eventId: "e1", match: {}, payload: {} })

    dispatchTrigger.mockRejectedValueOnce(
      Object.assign(new Error("already 1 active run"), { code: "workflow-concurrency-limit" })
    )
    expect(await fanOutTrigger({ state: s, kind, eventId: "e2", match: {}, payload: {} })).toBe(0)
    expect(dispatchTrigger).toHaveBeenCalledTimes(2)
    expect(refusals()).toEqual([
      expect.objectContaining({ eventId: "e2", reason: "workflow-concurrency-limit" }),
    ])
    release?.(ADMITTED)
    expect(await first).toBe(1)
  })

  it("refuses only the workflow that caused the event, and says so", async () => {
    findMatchingWorkflows.mockReturnValue([match("wf1"), match("wf2")])
    const fired = await fanOutTrigger({
      state: state(),
      kind,
      eventId: "e1",
      match: {},
      payload: {},
      causedBy: new Set(["wf1"]),
    })
    expect(fired).toBe(1)
    expect(dispatchTrigger.mock.calls[0][0]).toMatchObject({ workflowId: "wf2" })
    expect(refusals()).toEqual([
      expect.objectContaining({ workflowId: "wf1", triggerId: "t1", reason: "caused-by-own-run" }),
    ])
  })

  it("records an occurrence the workflow itself declined", async () => {
    dispatchTrigger.mockResolvedValueOnce({ kind: "ignored", reason: "paused" } as never)
    expect(
      await fanOutTrigger({ state: state(), kind, eventId: "e1", match: {}, payload: {} })
    ).toBe(0)
    expect(refusals()).toEqual([expect.objectContaining({ reason: "paused" })])
  })

  it("counts a run that was admitted and failed later as started", async () => {
    dispatchTrigger.mockImplementationOnce(async (_event, opts) => {
      opts?.onAdmitted()
      throw new Error("step 3 failed")
    })
    expect(
      await fanOutTrigger({ state: state(), kind, eventId: "e1", match: {}, payload: {} })
    ).toBe(1)
    expect(refusals()).toEqual([])
  })

  it("logs a row of events without an id once, and counts it when it ends", async () => {
    findMatchingWorkflows.mockReturnValue([match("wf1", { cooldownMs: 1000 })])
    const s = state()
    dispatchTrigger.mockImplementation(async (_event, opts) => {
      opts?.onAdmitted()
      return ADMITTED
    })
    const fire = () => fanOutTrigger({ state: s, kind, match: {}, payload: {} })
    await fire()
    for (let i = 0; i < 50; i += 1) await fire()
    expect(refusals()).toHaveLength(1)

    clock += 1001
    await fire()
    expect(refusals()).toEqual([
      expect.objectContaining({ reason: "cooldown" }),
      expect.objectContaining({ reason: "cooldown", count: 50 }),
    ])
  })

  it("asks for the payload once per target", async () => {
    findMatchingWorkflows.mockReturnValue([match("wf1", { secret: true }), match("wf2")])
    await fanOutTrigger({
      state: state(),
      kind,
      eventId: "e1",
      match: {},
      payload: ({ params }) => (params.secret === true ? { text: "for wf1" } : {}),
    })
    expect(dispatchTrigger.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ workflowId: "wf1", payload: { text: "for wf1", chainDepth: 1 } }),
      expect.objectContaining({ workflowId: "wf2", payload: { chainDepth: 1 } }),
    ])
  })

  it("stops at the chain-depth ceiling", async () => {
    const fired = await fanOutTrigger({
      state: state(),
      kind,
      eventId: "e1",
      match: {},
      payload: {},
      chainDepth: MAX_TRIGGER_CHAIN_DEPTH,
    })
    expect(fired).toBe(0)
    expect(refusals()).toEqual([expect.objectContaining({ reason: "chain-too-deep" })])
  })

  it("isolates one failing workflow from its siblings", async () => {
    findMatchingWorkflows.mockReturnValue([match("wf1"), match("wf2")])
    dispatchTrigger.mockRejectedValueOnce(new Error("wf1 is broken"))
    await expect(
      fanOutTrigger({ state: state(), kind, eventId: "e1", match: {}, payload: {} })
    ).resolves.toBe(1)
    expect(dispatchTrigger).toHaveBeenCalledTimes(2)
    expect(refusals()).toEqual([
      expect.objectContaining({ workflowId: "wf1", reason: "dispatch-failed" }),
    ])
  })

  it("does nothing once disposed", async () => {
    const s = state()
    disposeFanOut(s)
    expect(await fanOutTrigger({ state: s, kind, match: {}, payload: {} })).toBe(0)
  })

  it("runs the bus disposer, and survives one that throws", () => {
    const unsubscribe = jest.fn()
    const s = state()
    s.unsubscribe = unsubscribe
    disposeFanOut(s)
    expect(unsubscribe).toHaveBeenCalled()

    const throwing = state()
    throwing.unsubscribe = () => {
      throw new Error("bus is gone")
    }
    expect(() => disposeFanOut(throwing)).not.toThrow()
  })
})
