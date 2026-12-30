import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

const runs = new Map<string, ExecutionRun>()
const mockSteerSession = jest.fn(async (..._args: unknown[]) => ({ accepted: true as const }))

jest.mock("@/lib/db/execution-runs", () => ({
  getExecutionRun: async (id: string) => runs.get(id),
  listChildExecutionRuns: async (parentRunId: string) =>
    [...runs.values()].filter((run) => run.parentRunId === parentRunId),
  listExecutionRuns: async (query: { sessionId?: string; kinds?: string[] }) =>
    [...runs.values()].filter(
      (run) =>
        (!query.sessionId || run.sessionId === query.sessionId) &&
        (!query.kinds || query.kinds.includes(run.kind))
    ),
}))
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  steerSession: (...args: unknown[]) => mockSteerSession(...args),
}))

import {
  __resetSteerForTesting,
  isSteerTaken,
  liveSessionSquadRun,
  registerRemoteSessionSteerLane,
  registerRunSteerEngine,
  registerHeldSteerSettler,
  registerSessionSteerLane,
  settleHeldSteer,
  steerRun,
  type SessionSteerLane,
} from "./steer"

function run(id: string, patch: Partial<ExecutionRun> = {}): ExecutionRun {
  const value: ExecutionRun = {
    id,
    kind: "agent-turn",
    sourceId: id,
    title: "t",
    status: "running",
    currentRevision: 1,
    startedAt: 1,
    updatedAt: 1,
    ...patch,
  }
  runs.set(id, value)
  return value
}

function lane(busy: boolean | undefined): SessionSteerLane & { queued: unknown[] } {
  const queued: unknown[] = []
  return {
    queued,
    busy: () => busy,
    queueDerived: (sessionId, input) => {
      queued.push({ sessionId, ...input })
      return `entry-${queued.length}`
    },
  }
}

const WAKEUP = { source: "wakeup" as const, producer: "issue-wakeup" as const }

beforeEach(() => {
  runs.clear()
  mockSteerSession.mockReset()
  mockSteerSession.mockResolvedValue({ accepted: true })
  __resetSteerForTesting()
})

describe("T005 steer ownership", () => {
  it.each(["chat", "sidecar"] as const)(
    "keeps an old brief out of the new %s lane after a switch",
    async (laneType) => {
      const chat = lane(laneType === "chat" ? true : undefined)
      registerSessionSteerLane(chat)
      registerRemoteSessionSteerLane({
        async steer() {
          activateAccountDatabase("reselected-owner")
          clearAccountDatabaseSelection()
          return null
        },
      })
      const result = await steerRun({
        target: { sessionId: "s1" },
        origin: "derived",
        content: "old",
        derived: WAKEUP,
      })
      expect(result).toEqual({ status: "degraded", reason: "not_admitted" })
      expect(chat.queued).toEqual([])
      expect(mockSteerSession).not.toHaveBeenCalled()
    }
  )

  it("rechecks an old rule after the remote lookup before reaching the sidecar", async () => {
    let admitted = true
    registerRemoteSessionSteerLane({
      async steer() {
        admitted = false
        return null
      },
    })
    const result = await steerRun(
      { target: { sessionId: "s1" }, origin: "derived", content: "old", derived: WAKEUP },
      async () => admitted
    )
    expect(result).toEqual({ status: "degraded", reason: "not_admitted" })
    expect(mockSteerSession).not.toHaveBeenCalled()
  })

  it("checks ownership between delegation children and keeps the first receipt", async () => {
    run("d", { kind: "delegation" })
    run("first", { kind: "team", parentRunId: "d" })
    run("second", { kind: "team", parentRunId: "d" })
    const sent: string[] = []
    registerRunSteerEngine("team", async (target) => {
      sent.push(target.id)
      activateAccountDatabase("new-child-owner")
      clearAccountDatabaseSelection()
      return { status: "delivered", receiptIds: [target.id] }
    })
    expect(
      await steerRun({ target: { runId: "d" }, origin: "derived", content: "old", derived: WAKEUP })
    ).toEqual({ status: "delivered", receiptIds: ["first"] })
    expect(sent).toEqual(["first"])
  })
})

describe("steerRun: a conversation's turn", () => {
  it("delivers a person's input live into the sidecar, with the command's fields", async () => {
    await expect(
      steerRun({
        target: { sessionId: "s1" },
        origin: "person",
        content: "use staging",
        sourceMessageId: "om-1",
        priority: "next",
        commandId: "cmd-1",
      })
    ).resolves.toEqual({ status: "delivered", receiptIds: [] })
    expect(mockSteerSession).toHaveBeenCalledWith("s1", "use staging", "om-1", {
      priority: "next",
      commandId: "cmd-1",
    })
  })

  it("reports the PII gate's refusal as that, and any other refusal as no live lane", async () => {
    mockSteerSession.mockRejectedValueOnce(new Error("rejected by the renderer PII gate"))
    await expect(
      steerRun({ target: { sessionId: "s1" }, origin: "person", content: "x" })
    ).resolves.toEqual({ status: "degraded", reason: "pii_blocked" })
    mockSteerSession.mockRejectedValueOnce(new Error("no active query"))
    await expect(
      steerRun({ target: { sessionId: "s1" }, origin: "person", content: "x" })
    ).resolves.toEqual({ status: "degraded", reason: "provider_unsupported" })
  })

  it("holds a derived input for a busy conversation's boundary instead of going live", async () => {
    const chat = lane(true)
    registerSessionSteerLane(chat)
    await expect(
      steerRun({
        target: { sessionId: "s1" },
        origin: "derived",
        content: "Wakeup brief",
        derived: { ...WAKEUP, dedupeKey: "k" },
      })
    ).resolves.toEqual({ status: "queued", receiptIds: [], entryId: "entry-1" })
    expect(chat.queued).toEqual([
      {
        sessionId: "s1",
        text: "Wakeup brief",
        source: "wakeup",
        producer: "issue-wakeup",
        dedupeKey: "k",
      },
    ])
    expect(mockSteerSession).not.toHaveBeenCalled()
  })

  it("has no turn for a derived input to join when the conversation is idle", async () => {
    registerSessionSteerLane(lane(false))
    await expect(
      steerRun({ target: { sessionId: "s1" }, origin: "derived", content: "b", derived: WAKEUP })
    ).resolves.toEqual({ status: "degraded", reason: "no_active_run" })
    expect(mockSteerSession).not.toHaveBeenCalled()
  })

  it("leaves a derived input to the sidecar where no chat runtime knows the conversation", async () => {
    registerSessionSteerLane(lane(undefined))
    await expect(
      steerRun({ target: { sessionId: "s1" }, origin: "derived", content: "b", derived: WAKEUP })
    ).resolves.toEqual({ status: "delivered", receiptIds: [] })
    // Flagged derived: the sidecar joins it to the turn unattributed, never
    // under the person's human origin.
    expect(mockSteerSession).toHaveBeenCalledWith("s1", "b", undefined, { derived: true })
  })

  it("never lets a person's input wait in the derived queue", async () => {
    const chat = lane(true)
    registerSessionSteerLane(chat)
    await steerRun({ target: { sessionId: "s1" }, origin: "person", content: "now" })
    expect(chat.queued).toEqual([])
    expect(mockSteerSession).toHaveBeenCalled()
  })

  it("asks a remote lane first, and falls through when it does not carry the conversation", async () => {
    const remote = jest.fn(async (sessionId: string) =>
      sessionId === "shared" ? { status: "delivered" as const, receiptIds: ["evt-1"] } : null
    )
    registerRemoteSessionSteerLane({ steer: remote })
    await expect(
      steerRun({ target: { sessionId: "shared" }, origin: "person", content: "x" })
    ).resolves.toEqual({ status: "delivered", receiptIds: ["evt-1"] })
    expect(mockSteerSession).not.toHaveBeenCalled()
    await steerRun({ target: { sessionId: "local" }, origin: "person", content: "x" })
    expect(mockSteerSession).toHaveBeenCalledWith("local", "x", undefined, {})
  })

  it("sends input to the Squad run the conversation is holding for", async () => {
    run("execution:team:r1", { kind: "team", sessionId: "s1", sourceId: "r1" })
    const team = jest.fn(async () => ({ status: "delivered" as const, receiptIds: ["rcpt"] }))
    registerRunSteerEngine("team", team)
    await expect(
      steerRun({ target: { sessionId: "s1" }, origin: "person", content: "focus on auth" })
    ).resolves.toEqual({ status: "delivered", receiptIds: ["rcpt"] })
    expect(team).toHaveBeenCalledWith(
      expect.objectContaining({ id: "execution:team:r1" }),
      expect.objectContaining({ target: { runId: "execution:team:r1" }, content: "focus on auth" })
    )
    expect(mockSteerSession).not.toHaveBeenCalled()
  })
})

describe("liveSessionSquadRun", () => {
  it("finds the conversation's own live Squad turn, and a retry's replacement", async () => {
    run("execution:team:done", { kind: "team", sessionId: "s1", status: "completed" })
    await expect(liveSessionSquadRun("s1")).resolves.toBeUndefined()
    run("execution:team:retry", {
      kind: "team",
      sessionId: "s1",
      parentRunId: "execution:team:done",
    })
    await expect(liveSessionSquadRun("s1")).resolves.toMatchObject({ id: "execution:team:retry" })
  })

  it("ignores a Squad another run launched as its child", async () => {
    run("execution:team:child", {
      kind: "team",
      sessionId: "s1",
      parentRunId: "execution:delegation:d1",
    })
    await expect(liveSessionSquadRun("s1")).resolves.toBeUndefined()
  })
})

describe("steerRun: a run row", () => {
  it("answers run_not_found for an unknown run", async () => {
    await expect(
      steerRun({ target: { runId: "nope" }, origin: "person", content: "x" })
    ).resolves.toEqual({ status: "run_not_found" })
  })

  it("steers an agent-turn row through its conversation", async () => {
    run("execution:agent:a1", { sessionId: "s9" })
    await steerRun({ target: { runId: "execution:agent:a1" }, origin: "person", content: "x" })
    expect(mockSteerSession).toHaveBeenCalledWith("s9", "x", undefined, {})
  })

  it("degrades an agent-turn row with no conversation", async () => {
    run("execution:agent:a2")
    await expect(
      steerRun({ target: { runId: "execution:agent:a2" }, origin: "person", content: "x" })
    ).resolves.toEqual({ status: "degraded", reason: "no_active_run" })
  })

  it("refuses a kind with no steer", async () => {
    run("execution:job:j1", { kind: "job" })
    await expect(
      steerRun({ target: { runId: "execution:job:j1" }, origin: "person", content: "x" })
    ).resolves.toEqual({ status: "unsupported_for_kind", kind: "job" })
  })

  it("fans a delegation's input out to its live children, steered when any one took it", async () => {
    run("execution:delegation:d1", { kind: "delegation" })
    run("execution:agent:c1", { parentRunId: "execution:delegation:d1", sessionId: "c1" })
    run("execution:agent:c2", { parentRunId: "execution:delegation:d1", sessionId: "c2" })
    run("execution:agent:c3", {
      parentRunId: "execution:delegation:d1",
      sessionId: "c3",
      status: "completed",
    })
    mockSteerSession.mockImplementation(async (sessionId: unknown) => {
      if (sessionId === "c1") throw new Error("closed")
      return { accepted: true }
    })
    await expect(
      steerRun({ target: { runId: "execution:delegation:d1" }, origin: "person", content: "x" })
    ).resolves.toEqual({ status: "delivered", receiptIds: [] })
    expect(mockSteerSession.mock.calls.map((call) => call[0]).sort()).toEqual(["c1", "c2"])
  })

  it("keeps a delegation's input held when its children only hold it (F06)", async () => {
    // A queued child receipt promoted to a delivery let the chat call a
    // message no model had seen "accepted" and skip its fallback.
    run("execution:delegation:dq", { kind: "delegation" })
    run("execution:team:tq1", { kind: "team", parentRunId: "execution:delegation:dq" })
    run("execution:team:tq2", { kind: "team", parentRunId: "execution:delegation:dq" })
    registerRunSteerEngine("team", async (child) =>
      child.id === "execution:team:tq1"
        ? { status: "queued", receiptIds: ["held-1"] }
        : { status: "degraded", reason: "no_active_run" }
    )
    await expect(
      steerRun({ target: { runId: "execution:delegation:dq" }, origin: "person", content: "x" })
    ).resolves.toEqual({ status: "queued", receiptIds: ["held-1"] })
  })

  it("calls a delegation delivered when one child took it live, keeping every receipt", async () => {
    run("execution:delegation:dm", { kind: "delegation" })
    run("execution:team:tm1", { kind: "team", parentRunId: "execution:delegation:dm" })
    run("execution:team:tm2", { kind: "team", parentRunId: "execution:delegation:dm" })
    registerRunSteerEngine("team", async (child) =>
      child.id === "execution:team:tm1"
        ? { status: "queued", receiptIds: ["held-1"] }
        : { status: "delivered", receiptIds: ["live-2"] }
    )
    const outcome = await steerRun({
      target: { runId: "execution:delegation:dm" },
      origin: "person",
      content: "x",
    })
    expect(outcome.status).toBe("delivered")
    expect(outcome.status === "delivered" && [...outcome.receiptIds].sort()).toEqual([
      "held-1",
      "live-2",
    ])
  })

  it("degrades a delegation when no child took it, with the last child's reason", async () => {
    run("execution:delegation:d2", { kind: "delegation" })
    await expect(
      steerRun({ target: { runId: "execution:delegation:d2" }, origin: "person", content: "x" })
    ).resolves.toEqual({ status: "degraded", reason: "no_active_run" })
    run("execution:agent:c4", { parentRunId: "execution:delegation:d2", sessionId: "c4" })
    mockSteerSession.mockRejectedValue(new Error("PII"))
    await expect(
      steerRun({ target: { runId: "execution:delegation:d2" }, origin: "person", content: "x" })
    ).resolves.toEqual({ status: "degraded", reason: "pii_blocked" })
  })

  it("reports an engine that threw as a degradation, never a throw", async () => {
    run("execution:team:t1", { kind: "team" })
    registerRunSteerEngine("team", async () => {
      throw new Error("coordinator down")
    })
    await expect(
      steerRun({ target: { runId: "execution:team:t1" }, origin: "person", content: "x" })
    ).resolves.toEqual({ status: "degraded", reason: "provider_unsupported" })
  })

  it("unregisters only its own engine", async () => {
    run("execution:team:t2", { kind: "team" })
    const first = registerRunSteerEngine("team", async () => ({
      status: "delivered",
      receiptIds: ["a"],
    }))
    registerRunSteerEngine("team", async () => ({ status: "delivered", receiptIds: ["b"] }))
    first()
    await expect(
      steerRun({ target: { runId: "execution:team:t2" }, origin: "person", content: "x" })
    ).resolves.toEqual({ status: "delivered", receiptIds: ["b"] })
  })
})

describe("held steer settlement", () => {
  beforeEach(() => __resetSteerForTesting())

  it("asks the registered settler, and only its own registration unregisters", async () => {
    const settler = jest.fn(async () => "applied" as const)
    const unregister = registerHeldSteerSettler(settler)
    await expect(settleHeldSteer(["r1"])).resolves.toBe("applied")
    expect(settler).toHaveBeenCalledWith(["r1"])
    unregister()
    await expect(settleHeldSteer(["r1"])).resolves.toBe("unknown")
  })

  it("answers unknown with nothing to settle, no settler, or a settler that threw", async () => {
    await expect(settleHeldSteer(["r1"])).resolves.toBe("unknown")
    registerHeldSteerSettler(async () => {
      throw new Error("store down")
    })
    await expect(settleHeldSteer(["r1"])).resolves.toBe("unknown")
    const settler = jest.fn(async () => "withdrawn" as const)
    registerHeldSteerSettler(settler)
    await expect(settleHeldSteer([])).resolves.toBe("unknown")
    expect(settler).not.toHaveBeenCalled()
  })
})

describe("isSteerTaken", () => {
  it("takes a delivery or a run's durable hold, never a refusal or an empty hold", () => {
    expect(isSteerTaken({ status: "delivered", receiptIds: [] })).toBe(true)
    expect(isSteerTaken({ status: "queued", receiptIds: ["r1"] })).toBe(true)
    // A derived input waiting in the session queue is not a run's hold.
    expect(isSteerTaken({ status: "queued", receiptIds: [], entryId: "e1" })).toBe(false)
    expect(isSteerTaken({ status: "degraded", reason: "store_failed" })).toBe(false)
    expect(isSteerTaken({ status: "unsupported_for_kind", kind: "job" })).toBe(false)
    expect(isSteerTaken({ status: "run_not_found" })).toBe(false)
  })
})
