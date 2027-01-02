/** @jest-environment jsdom */
import type { UIMessage } from "ai"

import type { WorkSubmissionRow } from "@/lib/db/work-submissions"
import { interruptedTurnResumeMessage } from "@/lib/chat/interrupted-turn"
import {
  runEditAndResend,
  runRegenerate,
  runResumeInterrupted,
  warnMessagesNotResent,
  type AgentChatEditRegenerateContext,
} from "./agent-chat-edit-regenerate"

const warning = jest.fn()
jest.mock("sonner", () => ({ toast: { warning: (m: string) => warning(m) } }))
let status = "idle"
jest.mock("@/lib/chat/steer-runtime", () => ({ sessionStatusOf: () => status }))
let queued = false
jest.mock("@/lib/execution/chat-lease", () => ({ isChatTurnQueued: () => queued }))
const persistMessages = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/db/messages", () => ({
  persistMessages: (...args: unknown[]) => persistMessages(...args),
}))
jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn(async () => null) }))
const resendableAttachments = jest.fn(async () => ({ blocks: [], manifest: [], unavailable: [] }))
const resendableUserTurn = jest.fn(async () => ({
  content: "rebuilt",
  manifest: [],
  unavailable: ["lost.pdf"],
}))
jest.mock("@/lib/chat/attachments/resend", () => ({
  resendableAttachments: () => resendableAttachments(),
  resendableUserTurn: () => resendableUserTurn(),
}))

let submissions: Partial<WorkSubmissionRow>[] = []
const listWorkSubmissions = jest.fn(async (_query: unknown) => submissions)
jest.mock("@/lib/db/work-submissions", () => ({
  listWorkSubmissions: (query: unknown) => listWorkSubmissions(query),
}))
const closeParkedAgentTurnRun = jest.fn(async (_runId: string, _summary: string) => true)
jest.mock("@/lib/execution/direct-chat-run", () => ({
  closeParkedAgentTurnRun: (runId: string, summary: string) =>
    closeParkedAgentTurnRun(runId, summary),
}))

const thread: UIMessage[] = [
  { id: "u1", role: "user", parts: [{ type: "text", text: "first" }] },
  { id: "a1", role: "assistant", parts: [{ type: "text", text: "answer" }] },
]
const chat = {
  activeSessionId: "s1",
  sessions: { s1: { messages: thread } } as Record<string, { messages: UIMessage[] }>,
  replaceSessionMessages: jest.fn(),
  setSessionDiagnostic: jest.fn(),
}
jest.mock("@/stores/chat", () => ({ useChatStore: { getState: () => chat } }))

function context(): AgentChatEditRegenerateContext {
  return {
    store: { getState: () => chat } as unknown as AgentChatEditRegenerateContext["store"],
    tAttachments: ((key: string) => key) as never,
    refuseCapturedTurn: jest.fn(() => false),
    messagesMirrorRef: { current: new Map([["s1", []]]) },
    lastUserContentRef: { current: new Map() },
    lastResourceContextRef: { current: new Map() },
    registry: { release: jest.fn() } as never,
    send: jest.fn(async () => true) as never,
    warnNotResent: jest.fn(),
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  status = "idle"
  queued = false
  submissions = []
})

it("names the attachments a resend could not carry", () => {
  warnMessagesNotResent(context(), [])
  expect(warning).not.toHaveBeenCalled()
  warnMessagesNotResent(context(), ["a.pdf"])
  expect(warning).toHaveBeenCalledWith("notResent")
})

it("leaves an unconfirmed remote run intact when replay is requested", async () => {
  const ctx = context()
  chat.sessions.s1.messages = [
    {
      ...thread[0],
      metadata: { turnAdmission: { state: "outcome_unknown", runId: "r1", at: 12 } },
    },
  ]
  try {
    await runEditAndResend(ctx, "u1", "first")
    await runRegenerate(ctx, "s1")
    expect(ctx.registry.release).not.toHaveBeenCalled()
    expect(ctx.send).not.toHaveBeenCalled()
    expect(chat.replaceSessionMessages).not.toHaveBeenCalled()
  } finally {
    chat.sessions.s1.messages = thread
  }
})

describe("runEditAndResend", () => {
  it("tags the original as a sibling and sends the edit as the new variant", async () => {
    const ctx = context()
    await runEditAndResend(ctx, "u1", "edited")

    expect(ctx.registry.release).toHaveBeenCalledWith("s1")
    expect(ctx.messagesMirrorRef.current.has("s1")).toBe(false)
    expect(chat.replaceSessionMessages).toHaveBeenCalledWith("s1", expect.any(Array))
    expect(persistMessages).toHaveBeenCalledWith("s1", expect.any(Array))
    expect(ctx.send).toHaveBeenCalledWith(
      "edited",
      undefined,
      expect.objectContaining({
        sessionId: "s1",
        branchTag: expect.objectContaining({ edit: expect.objectContaining({ messageId: "u1" }) }),
      })
    )
  })

  it("leaves a live or queued turn alone", async () => {
    for (const set of [() => (status = "streaming"), () => (queued = true)]) {
      set()
      const ctx = context()
      await runEditAndResend(ctx, "u1", "edited")
      expect(ctx.send).not.toHaveBeenCalled()
      status = "idle"
      queued = false
    }
  })

  describe("while the original's files are read", () => {
    afterEach(() => {
      chat.sessions.s1.messages = thread
    })
    /** Run an edit, and `change` the conversation before its files are back. */
    async function editWhile(change: () => void) {
      const ctx = context()
      resendableAttachments.mockImplementationOnce(async () => {
        change()
        return { blocks: [], manifest: [], unavailable: [] }
      })
      await runEditAndResend(ctx, "u1", "edited")
      return ctx
    }

    it("keeps a message that arrived", async () => {
      const arrived: UIMessage = {
        id: "u2",
        role: "user",
        parts: [{ type: "text", text: "from the phone" }],
      }
      const ctx = await editWhile(() => {
        chat.sessions.s1.messages = [...thread, arrived]
      })
      const written = persistMessages.mock.calls[0][1] as UIMessage[]
      expect(written.map((message) => message.id)).toEqual(["u1", "a1", "u2"])
      expect(chat.replaceSessionMessages).toHaveBeenCalledWith("s1", written)
      expect(ctx.send).toHaveBeenCalled()
    })

    it("does not bring back a message that was deleted", async () => {
      await editWhile(() => {
        chat.sessions.s1.messages = [thread[0]]
      })
      const written = persistMessages.mock.calls[0][1] as UIMessage[]
      expect(written.map((message) => message.id)).toEqual(["u1"])
    })

    it.each([
      ["the question was deleted", () => void (chat.sessions.s1.messages = [thread[1]])],
      ["a turn started", () => void (status = "streaming")],
      ["a turn was queued", () => void (queued = true)],
    ])("writes nothing when %s", async (_what, change) => {
      const ctx = await editWhile(change)
      expect(persistMessages).not.toHaveBeenCalled()
      expect(chat.replaceSessionMessages).not.toHaveBeenCalled()
      expect(ctx.registry.release).not.toHaveBeenCalled()
      expect(ctx.send).not.toHaveBeenCalled()
    })
  })
})

describe("runRegenerate", () => {
  it("resends the cached last turn as a regenerated branch", async () => {
    const ctx = context()
    ctx.lastUserContentRef.current.set("s1", { messageId: "u1", content: "cached" } as never)
    await runRegenerate(ctx)

    expect(ctx.send).toHaveBeenCalledWith(
      "cached",
      undefined,
      expect.objectContaining({
        sessionId: "s1",
        skipUserAppend: true,
        regenerateBranch: { anchorId: "u1" },
      })
    )
  })

  it("rebuilds a turn this controller did not send from its row", async () => {
    const ctx = context()
    await runRegenerate(ctx, "s1")

    expect(ctx.warnNotResent).toHaveBeenCalledWith(["lost.pdf"])
    expect(ctx.send).toHaveBeenCalledWith("rebuilt", undefined, expect.anything())
  })

  it("refuses a captured turn", async () => {
    const ctx = context()
    ;(ctx.refuseCapturedTurn as jest.Mock).mockReturnValue(true)
    await runRegenerate(ctx)
    expect(ctx.send).not.toHaveBeenCalled()
  })
})

describe("team file inputs (ADR-0262 S6)", () => {
  const teamFileInputs = [
    {
      workspaceId: "ws_1",
      workspaceName: "Design",
      entryId: "tfe_1",
      versionId: "tfv_1",
      path: "a.csv",
      byteLength: 1,
      sha256: "a".repeat(64),
      mediaType: "text/csv",
    },
  ]
  const original = thread[0]!

  beforeEach(() => {
    chat.sessions.s1!.messages = [
      { ...original, metadata: { teamFileInputs } } as UIMessage,
      thread[1]!,
    ]
  })

  afterEach(() => {
    chat.sessions.s1!.messages = thread
  })

  it("an edit fetches the turn's team files again", async () => {
    const ctx = context()
    await runEditAndResend(ctx, "u1", "edited")
    expect(ctx.send).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({ teamFileInputs })
    )
  })

  it("a regenerate fetches them again too", async () => {
    const ctx = context()
    await runRegenerate(ctx, "s1")
    expect(ctx.send).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({ teamFileInputs, skipUserAppend: true })
    )
  })

  it("a turn sent without any carries none", async () => {
    chat.sessions.s1!.messages = thread
    const ctx = context()
    await runRegenerate(ctx, "s1")
    expect(jest.mocked(ctx.send).mock.calls[0]![2]).not.toHaveProperty("teamFileInputs")
  })
})

describe("pinned desktop controls", () => {
  const pin = {
    referenceId: "r1",
    reference: {
      platform: "macos",
      app: { pid: 42, name: "Mail" },
      window: { title: "Inbox" },
      isWindow: false,
      name: "Send",
      bounds: { x: 1, y: 2, width: 3, height: 4 },
      locator: "ael1:abc",
      fingerprint: "6f131ffc4056fe1b",
      capturedAt: 5,
    },
  }
  const original = thread[0]!

  beforeEach(() => {
    chat.sessions.s1!.messages = [
      { ...original, metadata: { desktopElements: [pin] } } as UIMessage,
      thread[1]!,
    ]
  })

  afterEach(() => {
    chat.sessions.s1!.messages = thread
  })

  it("an edit keeps the turn's pins on the replacement row", async () => {
    const ctx = context()
    await runEditAndResend(ctx, "u1", "edited")
    expect(ctx.send).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({ desktopElements: [pin] })
    )
  })

  it("a regenerate re-sends nothing: the anchor row keeps them", async () => {
    const ctx = context()
    await runRegenerate(ctx, "s1")
    expect(jest.mocked(ctx.send).mock.calls[0]![2]).not.toHaveProperty("desktopElements")
  })

  it("forwards a one-off modelOverride on regenerate without mutating the session", async () => {
    const ctx = context()
    await runRegenerate(ctx, "s1", undefined, {
      modelOverride: { providerId: "openai", modelId: "gpt-5" },
    })
    expect(ctx.send).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({
        skipUserAppend: true,
        regenerateBranch: { anchorId: "u1" },
        modelOverride: { providerId: "openai", modelId: "gpt-5" },
      })
    )
  })
})

describe("runResumeInterrupted", () => {
  const parked: Partial<WorkSubmissionRow> = {
    runId: "run-parked",
    sourceKind: "chat",
    dispatchState: "settled",
    terminalOutcome: "recovery_required",
    errorCode: "unconfirmed-attempt",
  }

  it("continues the parked turn silently, then closes its parked run", async () => {
    submissions = [parked]
    const ctx = context()
    let closedBeforeSend = false
    ;(ctx.send as jest.Mock).mockImplementation(async () => {
      closedBeforeSend = closeParkedAgentTurnRun.mock.calls.length > 0
      return true
    })

    await expect(runResumeInterrupted(ctx, "s1")).resolves.toBe(true)

    expect(listWorkSubmissions).toHaveBeenCalledWith({ sessionId: "s1", limit: 1 })
    // No new user message: the conversation already holds it and the partial reply.
    expect(ctx.send).toHaveBeenCalledWith(
      interruptedTurnResumeMessage(),
      undefined,
      expect.objectContaining({ skipUserAppend: true, sessionId: "s1" })
    )
    expect(closedBeforeSend).toBe(false)
    expect(closeParkedAgentTurnRun).toHaveBeenCalledWith("run-parked", "Continued in a new turn")
  })

  it("keeps the parked run when the continuation was refused", async () => {
    submissions = [parked]
    const ctx = context()
    ;(ctx.send as jest.Mock).mockResolvedValue(false)
    await expect(runResumeInterrupted(ctx, "s1")).resolves.toBe(false)
    expect(closeParkedAgentTurnRun).not.toHaveBeenCalled()
  })

  it.each([
    ["no submission", []],
    ["a newer turn that settled", [{ ...parked, terminalOutcome: "completed" as const }]],
    ["a turn still open", [{ ...parked, dispatchState: "dispatched" as const }]],
    ["work that is not a chat turn", [{ ...parked, sourceKind: "schedule" as never }]],
  ])("does nothing for %s", async (_label, rows) => {
    submissions = rows as Partial<WorkSubmissionRow>[]
    const ctx = context()
    await expect(runResumeInterrupted(ctx, "s1")).resolves.toBe(false)
    expect(ctx.send).not.toHaveBeenCalled()
  })

  it("leaves a live, queued or captured turn alone", async () => {
    submissions = [parked]
    for (const setup of [
      () => (status = "streaming"),
      () => (status = "awaiting_approval"),
      () => (queued = true),
    ]) {
      status = "idle"
      queued = false
      setup()
      const ctx = context()
      await expect(runResumeInterrupted(ctx, "s1")).resolves.toBe(false)
      expect(ctx.send).not.toHaveBeenCalled()
    }
    status = "idle"
    queued = false
    const ctx = context()
    ;(ctx.refuseCapturedTurn as jest.Mock).mockReturnValue(true)
    await expect(runResumeInterrupted(ctx, "s1")).resolves.toBe(false)
    expect(listWorkSubmissions).not.toHaveBeenCalled()
  })
})
