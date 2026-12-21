import type { ChatSession } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"
import {
  __resetProjectCoordinatorHostAdapterForTesting,
  createNoopProjectCoordinatorHostAdapter,
  registerProjectCoordinatorHostAdapter,
  type ThreadSliceView,
} from "./host-adapter"
import { settledThreadTurns, toThreadReport, watchProjectThreadTurns } from "./thread-watcher"

const thread = {
  id: "t1",
  title: "Fix login",
  createdAt: 1,
  updatedAt: 1,
  projectRole: "thread",
  projectThread: {
    coordinatorSessionId: "coord",
    brief: "b",
    proposedBy: "coordinator",
    declaredState: "ready-for-review",
  },
} as ChatSession

const assistant = (text: string): UIMessage => ({
  id: "a",
  role: "assistant",
  parts: [{ type: "text", text }],
})

const slice = (status: "idle" | "streaming" | "error" | "awaiting_approval", extra = {}) => ({
  status,
  messages: [] as UIMessage[],
  errorMessage: null as string | null,
  ...extra,
})

describe("settledThreadTurns", () => {
  const threadOf = (id: string) => (id === "t1" ? thread : undefined)

  it("reports a finished turn with its final assistant text", () => {
    expect(
      settledThreadTurns(
        { t1: slice("streaming") },
        { t1: slice("idle", { messages: [assistant("All green")] }) },
        threadOf
      )
    ).toEqual([{ thread, outcome: "completed", summary: "All green" }])
  })

  it("reports an error turn, and ignores non-threads and non-transitions", () => {
    expect(
      settledThreadTurns(
        { t1: slice("awaiting_approval"), other: slice("streaming") },
        { t1: slice("error", { errorMessage: "boom" }), other: slice("idle") },
        threadOf
      )
    ).toEqual([{ thread, outcome: "error", summary: "boom" }])
    expect(settledThreadTurns({ t1: slice("idle") }, { t1: slice("idle") }, threadOf)).toEqual([])
    expect(
      settledThreadTurns({ t1: slice("streaming") }, { t1: slice("awaiting_approval") }, threadOf)
    ).toEqual([])
  })

  it("reports failed, unknown-outcome, diagnostic, and interrupted idle transitions accurately", () => {
    const failedUser: UIMessage = {
      id: "u1",
      role: "user",
      parts: [{ type: "text", text: "go" }],
      metadata: { chatTurnOutcome: { state: "failed", revision: 1, retryable: true } },
    }
    const unknownUser: UIMessage = {
      id: "u2",
      role: "user",
      parts: [{ type: "text", text: "go" }],
      metadata: {
        turnAdmission: {
          state: "outcome_unknown",
          runId: "rer_1",
          detail: "transport dropped",
          at: 1,
        },
      },
    }
    const interruptedUser: UIMessage = {
      id: "u3",
      role: "user",
      parts: [{ type: "text", text: "go" }],
      metadata: { chatTurnOutcome: { state: "interrupted", revision: 1, retryable: true } },
    }

    expect(
      settledThreadTurns(
        { t1: slice("streaming") },
        {
          t1: slice("idle", {
            messages: [failedUser],
            errorDiagnostic: { message: "turn limit reached" },
          }),
        },
        threadOf
      )
    ).toEqual([{ thread, outcome: "error", summary: "turn limit reached" }])

    expect(
      settledThreadTurns(
        { t1: slice("streaming") },
        { t1: slice("idle", { messages: [unknownUser] }) },
        threadOf
      )
    ).toEqual([{ thread, outcome: "error", summary: "transport dropped" }])

    expect(
      settledThreadTurns(
        { t1: slice("streaming") },
        { t1: slice("idle", { messages: [interruptedUser, assistant("partial")] }) },
        threadOf
      )
    ).toEqual([{ thread, outcome: "interrupted", summary: "partial" }])
  })
})

describe("toThreadReport", () => {
  it("carries the declared state and needs a coordinator", () => {
    expect(toThreadReport({ thread, outcome: "completed", summary: "s" })).toEqual({
      threadId: "t1",
      coordinatorSessionId: "coord",
      title: "Fix login",
      outcome: "completed",
      summary: "s",
      declaredState: "ready-for-review",
    })
    expect(
      toThreadReport({
        thread: { ...thread, projectThread: undefined },
        outcome: "completed",
        summary: "s",
      })
    ).toBeUndefined()
  })
})

describe("watchProjectThreadTurns", () => {
  afterEach(() => __resetProjectCoordinatorHostAdapterForTesting())

  it("reports and releases on settle via the registered host adapter, but not for a thread being stopped", () => {
    const listeners = new Set<
      (
        next: Readonly<Record<string, ThreadSliceView>>,
        prev: Readonly<Record<string, ThreadSliceView>>
      ) => void
    >()
    let current: Record<string, ThreadSliceView> = {}
    const emit = (next: Record<string, ThreadSliceView>) => {
      const prev = current
      current = next
      for (const listener of listeners) listener(next, prev)
    }
    registerProjectCoordinatorHostAdapter({
      ...createNoopProjectCoordinatorHostAdapter(),
      subscribeSessions: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    })

    const report = jest.fn()
    const release = jest.fn()
    let stopping = false
    const stop = watchProjectThreadTurns((id) => (id === "t1" ? thread : undefined), {
      report,
      release,
      isStopping: () => stopping,
    })
    emit({ t1: slice("streaming") })
    emit({ t1: slice("idle", { messages: [assistant("Done")] }) })
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "t1", summary: "Done" })
    )
    expect(release).toHaveBeenCalledWith("t1")

    stopping = true
    emit({ t1: slice("streaming") })
    emit({ t1: slice("idle") })
    expect(report).toHaveBeenCalledTimes(1)
    stop()
  })
})
