import type { ChatSession } from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type {
  Project,
  ProjectCoordinatorConfig,
} from "@cognia/plugin-contract/types/plugin/_compat"
import type { ChatStatus } from "@cognia/plugin-contract/stores/chat/chat-store"
import {
  __resetProjectCoordinatorHostAdapterForTesting,
  createNoopProjectCoordinatorHostAdapter,
  registerProjectCoordinatorHostAdapter,
} from "./host-adapter"
import {
  checkThreadCreation,
  countActiveThreads,
  defaultThreadRuntimeDeps,
  isThreadStopping,
  messageThread,
  reopenThread,
  resolveThread,
  resumeProjectThreads,
  sendCoordinatorMessage,
  sendToThread,
  startThread,
  stopThread,
  type ThreadRuntimeDeps,
} from "./thread-runtime"

const NOW = new Date(2026, 8, 29, 15).getTime()

function thread(id: string, extra: Partial<ChatSession> = {}): ChatSession {
  return {
    id,
    projectId: "p1",
    title: id,
    projectRole: "thread",
    projectThread: { coordinatorSessionId: "coord", brief: "b", proposedBy: "coordinator" },
    attachedChild: {
      parentSessionId: "coord",
      lifecycleOwnerSessionId: "coord",
      context: { mode: "none" },
      workspace: "independent",
      status: "staged",
      createdAt: NOW,
    },
    spawnedTask: { mode: "aside", pendingPrompt: "# Do the thing" },
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  } as ChatSession
}

function setup(
  rows: ChatSession[],
  coordinator: ProjectCoordinatorConfig = { enabled: true },
  statuses: Record<string, ChatStatus> = {}
) {
  const table = new Map(rows.map((r) => [r.id, r]))
  const held = new Set<string>()
  const patchChild = (id: string, status: "running" | "interrupted") => {
    const row = table.get(id)!
    table.set(id, { ...row, attachedChild: { ...row.attachedChild!, status } })
  }
  const deps: ThreadRuntimeDeps = {
    getProject: () => ({ id: "p1", coordinator }) as Project,
    getSession: async (id) => table.get(id),
    updateSession: jest.fn(async (id, patch) => {
      table.set(id, { ...table.get(id)!, ...patch })
    }),
    listThreads: async () => [...table.values()].filter((row) => row.archivedAt === undefined),
    listCreatedThreads: async () => [...table.values()],
    markRunning: jest.fn(async (id) => patchChild(id, "running")),
    interrupt: jest.fn(async (id) => patchChild(id, "interrupted")),
    consumeStagedPrompt: jest.fn(async (id, mode) => {
      table.set(id, { ...table.get(id)!, spawnedTask: { mode } })
    }),
    send: jest.fn(() => Promise.resolve(true)),
    transcriptHasBrief: jest.fn(async () => false),
    stopTurn: jest.fn(async () => true),
    cancelQueued: jest.fn(() => false),
    hold: jest.fn((id) => held.add(id)),
    release: jest.fn((id) => held.delete(id)),
    statusOf: (id) => statuses[id] ?? "idle",
    now: () => NOW,
  }
  return { deps, table, held }
}

describe("startThread", () => {
  it("holds the thread, submits its brief through send and retires the prompt", async () => {
    const { deps, table, held } = setup([thread("t1")])
    await expect(startThread("t1", "coordinator", deps)).resolves.toEqual({ kind: "started" })
    expect(deps.send).toHaveBeenCalledWith("t1", "# Do the thing")
    expect(held.has("t1")).toBe(true)
    expect(table.get("t1")?.attachedChild?.status).toBe("running")
    expect(table.get("t1")?.spawnedTask).toEqual({ mode: "aside" })
  })

  it("records the start but keeps the brief when the runtime is not mounted", async () => {
    const { deps, table, held } = setup([thread("t1")])
    ;(deps.send as jest.Mock).mockReturnValue(null)
    await expect(startThread("t1", "coordinator", deps)).resolves.toEqual({
      kind: "pending-runtime",
    })
    expect(held.has("t1")).toBe(false)
    expect(table.get("t1")?.attachedChild?.status).toBe("running")
    expect(table.get("t1")?.spawnedTask?.pendingPrompt).toBe("# Do the thing")
  })

  it("stages a coordinator start over the soft limit, but starts a user's", async () => {
    const { deps } = setup(
      [thread("busy", { attachedChild: undefined }), thread("t1")],
      { enabled: true, preferences: { maxConcurrentThreads: 1 } },
      { busy: "streaming" }
    )
    await expect(startThread("t1", "coordinator", deps)).resolves.toEqual({
      kind: "stage",
      reason: "over-concurrency",
    })
    expect(deps.send).not.toHaveBeenCalled()
    await expect(startThread("t1", "user", deps)).resolves.toEqual({ kind: "started" })
  })

  it("refuses when paused and rejects non-startable sessions", async () => {
    const paused = setup([thread("t1")], { enabled: true, paused: { at: 1 } })
    await expect(startThread("t1", "user", paused.deps)).resolves.toEqual({
      kind: "refuse",
      reason: "paused",
    })
    const { deps } = setup([
      thread("started", { spawnedTask: { mode: "aside" } }),
      thread("plain", { projectRole: undefined }),
    ])
    await expect(startThread("missing", "user", deps)).resolves.toMatchObject({ reason: "missing" })
    await expect(startThread("plain", "user", deps)).resolves.toMatchObject({
      reason: "not-thread",
    })
    await expect(startThread("started", "user", deps)).resolves.toMatchObject({
      reason: "already-started",
    })
  })
})

/** A send whose admission the test settles by hand (the chat's async refusal or acceptance). */
function deferredSend() {
  let settle!: (admitted: boolean) => void
  let markSent!: () => void
  const sent = new Promise<void>((resolve) => {
    markSent = resolve
  })
  const admission = new Promise<boolean>((resolve) => {
    settle = resolve
  })
  return {
    send: () => {
      markSent()
      return admission
    },
    sent,
    settle,
  }
}

describe("brief delivery waits for the chat to admit it", () => {
  it("keeps a brief the chat refused because the project paused mid-Start, and a later Start delivers it", async () => {
    const config: ProjectCoordinatorConfig = { enabled: true }
    const { deps, table, held } = setup([thread("t1")], config)
    const pending = deferredSend()
    ;(deps.send as jest.Mock).mockImplementationOnce(pending.send)

    const start = startThread("t1", "user", deps)
    await pending.sent
    expect(deps.send).toHaveBeenCalledWith("t1", "# Do the thing")
    // Admission passed, the send is in flight; the project is paused before
    // the chat controller reaches its own paused check, which refuses it.
    expect(table.get("t1")?.spawnedTask?.pendingPrompt).toBe("# Do the thing")
    config.paused = { at: 1 }
    pending.settle(false)

    await expect(start).resolves.toEqual({ kind: "refuse", reason: "paused" })
    expect(table.get("t1")?.spawnedTask?.pendingPrompt).toBe("# Do the thing")
    expect(table.get("t1")?.attachedChild?.status).toBe("staged")
    expect(held.has("t1")).toBe(false)
    expect(deps.consumeStagedPrompt).not.toHaveBeenCalled()

    delete config.paused
    await expect(startThread("t1", "user", deps)).resolves.toEqual({ kind: "started" })
    expect(deps.send).toHaveBeenCalledTimes(2)
    expect(deps.send).toHaveBeenLastCalledWith("t1", "# Do the thing")
    expect(table.get("t1")?.spawnedTask).toEqual({ mode: "aside" })
    expect(table.get("t1")?.attachedChild?.status).toBe("running")
  })

  it("reports any other refusal as not delivered and leaves the thread startable", async () => {
    const { deps, table } = setup([thread("t1")])
    ;(deps.send as jest.Mock).mockResolvedValueOnce(false)
    await expect(startThread("t1", "coordinator", deps)).resolves.toEqual({
      kind: "not-delivered",
    })
    expect(table.get("t1")?.attachedChild?.status).toBe("staged")
    expect(table.get("t1")?.spawnedTask?.pendingPrompt).toBe("# Do the thing")
  })

  it("retires an admitted brief exactly once, after recording the start", async () => {
    const { deps, table } = setup([thread("t1")])
    const pending = deferredSend()
    ;(deps.send as jest.Mock).mockImplementationOnce(pending.send)

    const first = startThread("t1", "user", deps)
    await pending.sent
    // A second Start (the coordinator, another pane) while the first is in flight.
    await expect(startThread("t1", "coordinator", deps)).resolves.toEqual({
      kind: "not-startable",
      reason: "already-started",
    })
    expect(table.get("t1")?.spawnedTask?.pendingPrompt).toBe("# Do the thing")

    pending.settle(true)
    await expect(first).resolves.toEqual({ kind: "started" })
    expect(deps.send).toHaveBeenCalledTimes(1)
    expect(deps.consumeStagedPrompt).toHaveBeenCalledTimes(1)
    expect(deps.consumeStagedPrompt).toHaveBeenCalledWith("t1", "aside")
    expect((deps.markRunning as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (deps.consumeStagedPrompt as jest.Mock).mock.invocationCallOrder[0]
    )
    await expect(startThread("t1", "user", deps)).resolves.toMatchObject({
      reason: "already-started",
    })
    // Retired: a reload in the middle of the admitted turn redelivers nothing.
    await resumeProjectThreads("coord", deps)
    expect(deps.send).toHaveBeenCalledTimes(1)
  })

  it("keeps a brief the chat refused on resume, and the next resume delivers it", async () => {
    const running = { ...thread("x").attachedChild!, status: "running" as const }
    const { deps, table, held } = setup([thread("t1", { attachedChild: running })])
    ;(deps.send as jest.Mock).mockResolvedValueOnce(false)

    await resumeProjectThreads("coord", deps)
    expect(deps.send).toHaveBeenCalledTimes(1)
    expect(table.get("t1")?.spawnedTask?.pendingPrompt).toBe("# Do the thing")
    expect(table.get("t1")?.attachedChild?.status).toBe("running")
    expect(held.has("t1")).toBe(false)

    await resumeProjectThreads("coord", deps)
    expect(deps.send).toHaveBeenCalledTimes(2)
    expect(table.get("t1")?.spawnedTask).toEqual({ mode: "aside" })
    expect(deps.consumeStagedPrompt).toHaveBeenCalledTimes(1)
    expect(held.has("t1")).toBe(true)
  })
})

describe("sendToThread", () => {
  it("holds, sends and re-marks a finished thread running", async () => {
    const { deps, table } = setup([
      thread("t1", {
        spawnedTask: { mode: "aside" },
        attachedChild: { ...thread("x").attachedChild!, status: "completed" },
      }),
    ])
    await expect(sendToThread("t1", "Fix CI", deps)).resolves.toBe(true)
    expect(deps.send).toHaveBeenCalledWith("t1", "Fix CI")
    expect(table.get("t1")?.attachedChild?.status).toBe("running")
  })

  it("delivers nothing while paused or when the runtime is missing", async () => {
    const paused = setup([thread("t1")], { enabled: true, paused: { at: 1 } })
    await expect(sendToThread("t1", "x", paused.deps)).resolves.toBe(false)
    const { deps, held } = setup([thread("t1")])
    ;(deps.send as jest.Mock).mockReturnValue(null)
    await expect(sendToThread("t1", "x", deps)).resolves.toBe(false)
    expect(held.size).toBe(0)
  })

  it("reports a send the chat refused, dropping the hold only when no turn is live", async () => {
    const idle = setup([thread("t1", { spawnedTask: { mode: "aside" } })])
    ;(idle.deps.send as jest.Mock).mockResolvedValue(false)
    await expect(sendToThread("t1", "x", idle.deps)).resolves.toBe(false)
    expect(idle.held.has("t1")).toBe(false)
    expect(idle.deps.markRunning).not.toHaveBeenCalled()

    // A steer refused mid-turn must not take the hold the live turn runs under.
    const live = setup([thread("t1")], { enabled: true }, { t1: "streaming" })
    live.held.add("t1")
    ;(live.deps.send as jest.Mock).mockResolvedValue(false)
    await expect(sendToThread("t1", "x", live.deps)).resolves.toBe(false)
    expect(live.held.has("t1")).toBe(true)
  })
})

describe("messageThread", () => {
  const proposeFirst: ProjectCoordinatorConfig = {
    enabled: true,
    preferences: { proposeBeforeStart: true },
  }

  it("does not start a thread that waits for the user, whatever message it is sent", async () => {
    const { deps, table } = setup([thread("t1")], proposeFirst)
    await expect(messageThread("t1", "go", deps)).resolves.toEqual({
      kind: "stage",
      reason: "propose-first",
    })
    await expect(sendToThread("t1", "go", deps)).resolves.toBe(false)
    expect(deps.send).not.toHaveBeenCalled()
    expect(table.get("t1")?.attachedChild?.status).toBe("staged")
  })

  it("does not let stopping an unstarted thread turn it into a started one", async () => {
    const { deps, table } = setup([thread("t1")], proposeFirst)
    await stopThread("t1", deps)
    await expect(messageThread("t1", "go", deps)).resolves.toMatchObject({ kind: "stage" })
    expect(deps.send).not.toHaveBeenCalled()
    // The user can still start it.
    await expect(startThread("t1", "user", deps)).resolves.toEqual({ kind: "started" })
    expect(table.get("t1")?.attachedChild?.status).toBe("running")
  })

  it("holds a first message over the concurrency limit", async () => {
    const { deps } = setup(
      [thread("busy", { spawnedTask: { mode: "aside" } }), thread("t1")],
      { enabled: true, preferences: { maxConcurrentThreads: 1 } },
      { busy: "streaming" }
    )
    await expect(messageThread("t1", "go", deps)).resolves.toEqual({
      kind: "stage",
      reason: "over-concurrency",
    })
  })

  it("submits the brief before the message when the thread may start", async () => {
    const { deps } = setup([thread("t1")])
    await expect(messageThread("t1", "and also this", deps)).resolves.toEqual({ kind: "sent" })
    expect((deps.send as jest.Mock).mock.calls).toEqual([
      ["t1", "# Do the thing"],
      ["t1", "and also this"],
    ])
  })

  it("messages a thread that already ran without asking again", async () => {
    const { deps } = setup(
      [
        thread("t1", {
          spawnedTask: { mode: "aside" },
          attachedChild: { ...thread("x").attachedChild!, status: "interrupted" },
        }),
      ],
      proposeFirst
    )
    await expect(messageThread("t1", "go on", deps)).resolves.toEqual({ kind: "sent" })
    expect(deps.send).toHaveBeenCalledTimes(1)
  })
})

describe("stopThread", () => {
  it("withdraws the queued turn, stops a live one, interrupts and releases", async () => {
    const { deps, table, held } = setup([thread("t1")], { enabled: true }, { t1: "streaming" })
    held.add("t1")
    await stopThread("t1", deps)
    expect(deps.cancelQueued).toHaveBeenCalledWith("t1")
    expect(deps.stopTurn).toHaveBeenCalledWith("t1")
    expect(deps.interrupt).toHaveBeenCalledWith("t1", "coord")
    expect(table.get("t1")?.attachedChild?.status).toBe("interrupted")
    expect(held.has("t1")).toBe(false)
  })

  it("still interrupts and releases the hold when stopping the turn fails", async () => {
    const { deps, table, held } = setup([thread("t1")], { enabled: true }, { t1: "streaming" })
    held.add("t1")
    ;(deps.stopTurn as jest.Mock).mockRejectedValueOnce(new Error("runtime gone"))
    await expect(stopThread("t1", deps)).rejects.toThrow("runtime gone")
    expect(table.get("t1")?.attachedChild?.status).toBe("interrupted")
    expect(held.has("t1")).toBe(false)
    expect(isThreadStopping("t1")).toBe(false)
  })

  it("releases the hold even when marking the thread interrupted fails", async () => {
    const { deps, held } = setup([thread("t1")])
    held.add("t1")
    ;(deps.interrupt as jest.Mock).mockRejectedValueOnce(new Error("db closed"))
    await expect(stopThread("t1", deps)).rejects.toThrow("db closed")
    expect(held.has("t1")).toBe(false)
  })
})

describe("counts and creation admission", () => {
  it("counts active threads and today's creations against the cap", async () => {
    const yesterday = NOW - 24 * 60 * 60 * 1000
    const { deps } = setup(
      [thread("a"), thread("b", { createdAt: yesterday }), thread("c")],
      { enabled: true, preferences: { dailyThreadCap: 2 } },
      { a: "awaiting_approval" }
    )
    await expect(countActiveThreads("coord", deps)).resolves.toBe(1)
    await expect(checkThreadCreation("p1", "coord", deps)).resolves.toEqual({
      kind: "refuse",
      reason: "daily-cap",
    })
  })

  it("keeps counting a thread archived the day it was created", async () => {
    const { deps } = setup([thread("a", { archivedAt: NOW })], {
      enabled: true,
      preferences: { dailyThreadCap: 1 },
    })
    await expect(checkThreadCreation("p1", "coord", deps)).resolves.toEqual({
      kind: "refuse",
      reason: "daily-cap",
    })
  })
})

describe("resumeProjectThreads", () => {
  it("redelivers undelivered briefs and interrupts turns that died with the process", async () => {
    const running = { ...thread("x").attachedChild!, status: "running" as const }
    const { deps, table } = setup(
      [
        thread("undelivered", { attachedChild: running }),
        thread("dead", { attachedChild: running, spawnedTask: { mode: "aside" } }),
        thread("live", { attachedChild: running, spawnedTask: { mode: "aside" } }),
        thread("staged"),
      ],
      { enabled: true },
      { live: "streaming" }
    )
    await resumeProjectThreads("coord", deps)
    expect(deps.send).toHaveBeenCalledTimes(1)
    expect(deps.send).toHaveBeenCalledWith("undelivered", "# Do the thing")
    expect(table.get("dead")?.attachedChild?.status).toBe("interrupted")
    expect(table.get("live")?.attachedChild?.status).toBe("running")
    expect(table.get("staged")?.attachedChild?.status).toBe("staged")
  })

  it("leaves undelivered briefs alone while paused", async () => {
    const running = { ...thread("x").attachedChild!, status: "running" as const }
    const { deps } = setup([thread("undelivered", { attachedChild: running })], {
      enabled: true,
      paused: { at: 1 },
    })
    await resumeProjectThreads("coord", deps)
    expect(deps.send).not.toHaveBeenCalled()
  })

  it("recovers and flushes completed thread reports whose coalesce window was interrupted by reload", async () => {
    const completedUndelivered = thread("done-lost", {
      spawnedTask: { mode: "aside" },
      projectThread: {
        coordinatorSessionId: "coord",
        brief: "b",
        proposedBy: "coordinator",
        lastCompletedTurnAt: 200,
        lastCompletedTurnOutcome: "completed",
      },
      attachedChild: {
        parentSessionId: "coord",
        lifecycleOwnerSessionId: "coord",
        context: { mode: "none" },
        workspace: "independent",
        status: "completed",
        createdAt: 100,
        result: { summary: "Finished refactor", completedAt: 200 },
      },
    })
    const alreadyReported = thread("done-reported", {
      spawnedTask: { mode: "aside" },
      projectThread: {
        coordinatorSessionId: "coord",
        brief: "b",
        proposedBy: "coordinator",
        lastCompletedTurnAt: 200,
        lastReportAt: 205,
      },
      attachedChild: {
        parentSessionId: "coord",
        lifecycleOwnerSessionId: "coord",
        context: { mode: "none" },
        workspace: "independent",
        status: "completed",
        createdAt: 100,
        result: { summary: "Old", completedAt: 200 },
      },
    })
    const permanentlyRejected = thread("done-pii", {
      spawnedTask: { mode: "aside" },
      projectThread: {
        coordinatorSessionId: "coord",
        brief: "b",
        proposedBy: "coordinator",
        lastCompletedTurnAt: 200,
        lastReportError: "Error: pii",
      },
      attachedChild: {
        parentSessionId: "coord",
        lifecycleOwnerSessionId: "coord",
        context: { mode: "none" },
        workspace: "independent",
        status: "completed",
        createdAt: 100,
      },
    })
    const transientlyFailed = thread("done-transient", {
      spawnedTask: { mode: "aside" },
      projectThread: {
        coordinatorSessionId: "coord",
        brief: "b",
        proposedBy: "coordinator",
        lastCompletedTurnAt: 200,
        lastCompletedTurnOutcome: "completed",
        lastReportError: "Error: database temporarily locked",
      },
      attachedChild: {
        parentSessionId: "coord",
        lifecycleOwnerSessionId: "coord",
        context: { mode: "none" },
        workspace: "independent",
        status: "completed",
        createdAt: 100,
        result: { summary: "Recovered after lock", completedAt: 200 },
      },
    })
    const { deps } = setup([
      completedUndelivered,
      alreadyReported,
      permanentlyRejected,
      transientlyFailed,
    ])
    const reportUndelivered = jest.fn()
    const flushReports = jest.fn(async () => undefined)
    deps.reportUndelivered = reportUndelivered
    deps.flushReports = flushReports

    await resumeProjectThreads("coord", deps)

    expect(reportUndelivered).toHaveBeenCalledTimes(2)
    expect(reportUndelivered).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "done-lost",
        coordinatorSessionId: "coord",
        outcome: "completed",
        summary: "Finished refactor",
      })
    )
    expect(reportUndelivered).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "done-transient",
        coordinatorSessionId: "coord",
        outcome: "completed",
        summary: "Recovered after lock",
      })
    )
    expect(flushReports).toHaveBeenCalledWith("coord")
  })
})

describe("resolveThread / reopenThread", () => {
  it("stamps the resolution, releases the hold, and a follow-up reopens it", async () => {
    const { deps, table, held } = setup([thread("t1", { spawnedTask: { mode: "aside" } })])
    held.add("t1")
    await expect(resolveThread("t1", "user", deps)).resolves.toBe(true)
    expect(table.get("t1")?.projectThread).toMatchObject({ resolvedAt: NOW, resolvedBy: "user" })
    expect(held.has("t1")).toBe(false)

    await sendToThread("t1", "one more thing", deps)
    expect(table.get("t1")?.projectThread?.resolvedAt).toBeUndefined()
    expect(table.get("t1")?.projectThread?.resolvedBy).toBeUndefined()
    await expect(resolveThread("missing", "user", deps)).resolves.toBe(false)
    await reopenThread("t1", deps)
  })
})

describe("sendCoordinatorMessage", () => {
  afterEach(() => __resetProjectCoordinatorHostAdapterForTesting())

  it("submits through the registered host adapter and returns null when no adapter is mounted", async () => {
    expect(sendCoordinatorMessage("thread-1", "PR checks failed")).toBeNull()
    const submitMessage = jest.fn(async () => true)
    registerProjectCoordinatorHostAdapter({
      ...createNoopProjectCoordinatorHostAdapter(),
      submitMessage,
    })
    await expect(sendCoordinatorMessage("thread-1", "PR checks failed")).resolves.toBe(true)
    expect(submitMessage).toHaveBeenCalledWith("thread-1", "PR checks failed")
  })
})

/** A send the test answers when it wants to. */
function answerLater(deps: ThreadRuntimeDeps) {
  let answer!: (taken: boolean) => void
  ;(deps.send as jest.Mock).mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)))
  return { answer: (taken: boolean) => answer(taken) }
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("the project's thread limit (P01)", () => {
  const one = { enabled: true, preferences: { maxConcurrentThreads: 1 } }

  it("lets one of two starts at once take the last place", async () => {
    const { deps } = setup([thread("t1"), thread("t2")], one)
    const { answer } = answerLater(deps)
    const both = [startThread("t1", "coordinator", deps), startThread("t2", "coordinator", deps)]
    await flush()
    answer(true)
    await expect(Promise.all(both)).resolves.toEqual([
      { kind: "started" },
      { kind: "stage", reason: "over-concurrency" },
    ])
    expect(deps.send).toHaveBeenCalledTimes(1)
  })

  it("gives the place back when the chat refused the brief", async () => {
    const { deps } = setup([thread("t1"), thread("t2")], one)
    ;(deps.send as jest.Mock).mockResolvedValueOnce(false)
    await expect(startThread("t1", "coordinator", deps)).resolves.toEqual({ kind: "not-delivered" })
    await expect(startThread("t2", "coordinator", deps)).resolves.toEqual({ kind: "started" })
  })

  it("counts a started thread that waits for the chat runtime", async () => {
    const { deps } = setup([thread("t1"), thread("t2")], one)
    ;(deps.send as jest.Mock).mockReturnValue(null)
    await expect(startThread("t1", "coordinator", deps)).resolves.toEqual({
      kind: "pending-runtime",
    })
    await expect(startThread("t2", "coordinator", deps)).resolves.toMatchObject({ kind: "stage" })
  })
})

describe("a stop while text is on its way (P02)", () => {
  it("wins over a receipt that comes later, and stops the turn the chat started", async () => {
    const statuses: Record<string, ChatStatus> = {}
    const { deps, table, held } = setup([thread("t1")], undefined, statuses)
    const { answer } = answerLater(deps)
    const start = startThread("t1", "user", deps)
    await flush()
    await stopThread("t1", deps)
    expect(deps.stopTurn).not.toHaveBeenCalled()
    statuses.t1 = "streaming"
    answer(true)
    await expect(start).resolves.toEqual({ kind: "stopped" })
    expect(deps.markRunning).not.toHaveBeenCalled()
    expect(deps.stopTurn).toHaveBeenCalledWith("t1")
    expect(table.get("t1")).toMatchObject({
      attachedChild: { status: "interrupted" },
      spawnedTask: { mode: "aside" },
    })
    expect(held.has("t1")).toBe(false)
  })

  it("keeps the brief for a later start when the chat had not taken it", async () => {
    const { deps, table } = setup([thread("t1")])
    const { answer } = answerLater(deps)
    const start = startThread("t1", "user", deps)
    await flush()
    await stopThread("t1", deps)
    answer(false)
    await expect(start).resolves.toEqual({ kind: "stopped" })
    expect(table.get("t1")?.spawnedTask?.pendingPrompt).toBe("# Do the thing")
    ;(deps.send as jest.Mock).mockResolvedValue(true)
    await expect(startThread("t1", "user", deps)).resolves.toEqual({ kind: "started" })
  })

  it("wins while the start is being recorded", async () => {
    const { deps, table } = setup([thread("t1")])
    const mark = (deps.markRunning as jest.Mock).getMockImplementation()!
    ;(deps.markRunning as jest.Mock).mockImplementation(async (id: string) => {
      await stopThread("t1", deps)
      await mark(id)
    })
    await expect(startThread("t1", "user", deps)).resolves.toEqual({ kind: "stopped" })
    expect(table.get("t1")?.attachedChild?.status).toBe("interrupted")
  })

  it("sends nothing when the stop came before the send", async () => {
    const { deps } = setup([thread("t1")])
    const list = deps.listThreads
    deps.listThreads = async (id) => {
      await stopThread("t1", deps)
      return list(id)
    }
    await expect(startThread("t1", "user", deps)).resolves.toEqual({ kind: "stopped" })
    expect(deps.send).not.toHaveBeenCalled()
  })

  it("holds for a follow-up too", async () => {
    const { deps, table } = setup([
      thread("t1", {
        spawnedTask: { mode: "aside" },
        attachedChild: { ...thread("x").attachedChild!, status: "completed" },
      }),
    ])
    const { answer } = answerLater(deps)
    const sending = messageThread("t1", "and the docs", deps)
    await flush()
    await stopThread("t1", deps)
    answer(true)
    await expect(sending).resolves.toEqual({ kind: "stopped" })
    expect(table.get("t1")?.attachedChild?.status).toBe("interrupted")
  })
})

describe("a brief the chat already took (P03)", () => {
  it("is retired, not sent again, when retiring it failed the first time", async () => {
    const { deps, table } = setup([thread("t1")])
    ;(deps.consumeStagedPrompt as jest.Mock).mockRejectedValueOnce(new Error("disk full"))
    await expect(startThread("t1", "user", deps)).rejects.toThrow("disk full")
    await resumeProjectThreads("coord", deps)
    expect(deps.send).toHaveBeenCalledTimes(1)
    expect(table.get("t1")?.spawnedTask).toEqual({ mode: "aside" })
  })

  it("is found in the transcript after a restart", async () => {
    const running = { ...thread("x").attachedChild!, status: "running" as const }
    const { deps, table } = setup([thread("t1", { attachedChild: running })])
    ;(deps.transcriptHasBrief as jest.Mock).mockResolvedValue(true)
    await resumeProjectThreads("coord", deps)
    expect(deps.transcriptHasBrief).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      "# Do the thing"
    )
    expect(deps.send).not.toHaveBeenCalled()
    // The turn it started died with the old process.
    expect(table.get("t1")).toMatchObject({
      attachedChild: { status: "interrupted" },
      spawnedTask: { mode: "aside" },
    })
  })

  describe("in the stored transcript", () => {
    const fixture = createDbTestFixture({ seeded: false })
    beforeAll(fixture.initialize)
    beforeEach(fixture.restore)
    afterAll(fixture.dispose)

    const row = (over: Record<string, unknown> = {}) =>
      getDb().messages.put({
        id: "m1",
        sessionId: "t1",
        role: "user",
        parts: [{ type: "text", text: "# Do the thing" }],
        metadata: { automatedTurn: { producer: "project-coordinator" } },
        createdAt: NOW + 1,
        ...over,
      } as never)
    const has = () => defaultThreadRuntimeDeps().transcriptHasBrief(thread("t1"), "# Do the thing ")

    it.each([
      ["the coordinator's own message", {}, true],
      ["the same words typed by a person", { metadata: {} }, false],
      ["another text", { parts: [{ type: "text", text: "other" }] }, false],
      ["history a fork brought along", { createdAt: NOW - 1 }, false],
    ])("%s", async (_name, over, expected) => {
      await row(over)
      await expect(has()).resolves.toBe(expected)
    })
  })
})
