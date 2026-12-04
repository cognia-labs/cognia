import type { PendingApproval } from "@cognia/agent-config-types"
import type { useChatStore } from "@/stores/chat"
import { respondToChatApproval, type AgentChatApprovalContext } from "./agent-chat-approvals"
import {
  __resetAgentTraceEmitterForTesting,
  setAgentTraceWriter,
} from "@cognia/agent-trace/emitter"
import type { AgentTraceSpan } from "@cognia/agent-trace/types"
import {
  __resetToolSpansForTesting,
  handleSdkEventForToolSpans,
  noteToolPermissionRequested,
} from "@cognia/agent-trace/chat-tool-spans"

const authorizeSharedSessionApproval = jest.fn()
jest.mock("@/lib/collab/shared-run-coordinator", () => ({
  authorizeSharedSessionApproval: (...args: unknown[]) => authorizeSharedSessionApproval(...args),
}))

const resolveApproval = jest.fn()
const grantSessionBypass = jest.fn()
jest.mock("@/lib/ai/agent/execution/hitl/approval-registry", () => ({
  resolveApproval: (...args: unknown[]) => resolveApproval(...args),
  grantSessionBypass: (...args: unknown[]) => grantSessionBypass(...args),
}))

const grantDesktopSkillSessionBypass = jest.fn()
jest.mock("@/lib/skills/built-in/desktop-hitl", () => ({
  isBuiltInSkillApprovalRequestId: (id: string) => id.startsWith("builtin-skill:"),
  grantDesktopSkillSessionBypass: (...args: unknown[]) => grantDesktopSkillSessionBypass(...args),
}))

const recordChatToolApprovalDecision = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/policy/action-review/chat-tool-channel", () => ({
  recordChatToolApprovalDecision: (...args: unknown[]) => recordChatToolApprovalDecision(...args),
}))

const approveTool = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  approveTool: (...args: unknown[]) => approveTool(...args),
}))

const rememberDenial = jest.fn()
jest.mock("@/lib/ai/agent/execution/permissions/session-denials", () => ({
  rememberDenial: (...args: unknown[]) => rememberDenial(...args),
}))

const saveSettings = jest.fn(async (..._args: unknown[]) => undefined)
const toggleAlwaysAllow = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/stores/settings", () => ({
  useSettingsStore: {
    getState: () => ({
      settings: { agentPermissions: {} },
      save: (...args: unknown[]) => saveSettings(...args),
      toggleAlwaysAllow: (...args: unknown[]) => toggleAlwaysAllow(...args),
    }),
  },
}))

jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: async () => false,
}))
jest.mock("@/lib/chat/canonical-sink", () => ({ recordChatCanonicalEvents: jest.fn() }))
const loadPort = jest.fn(async (..._args: unknown[]): Promise<unknown> => null)
jest.mock("@/lib/modules/ports", () => ({
  loadPort: (...args: unknown[]) => loadPort(...args),
}))
const resolveRemotePermission = jest.fn(
  async (..._args: unknown[]): Promise<{ resolved: boolean; reason?: string }> => ({
    resolved: true,
  })
)
jest.mock("@/lib/ai/agent/external/runtimes/remote/remote-run-client", () => ({
  resolveRemotePermission: (...args: unknown[]) => resolveRemotePermission(...args),
}))

import {
  __resetExternalApprovalsForTests,
  registerExternalApproval,
} from "@/lib/ai/agent/external/session/chat-decision-bridge"

function approval(requestId: string, extra: Partial<PendingApproval> = {}): PendingApproval {
  return {
    sessionId: "chat",
    requestId,
    toolUseID: "tool-1",
    toolName: "Bash",
    input: {},
    ...extra,
  }
}

function context(pendingApprovals: PendingApproval[] = []) {
  const clearApproval = jest.fn()
  const store = {
    getState: () => ({
      clearApproval,
      setSessionDiagnostic: jest.fn(),
      sessions: { chat: { pendingApprovals } },
      pendingApprovals: [],
    }),
  } as unknown as typeof useChatStore
  const send = jest.fn(async () => true)
  const ctx: AgentChatApprovalContext = {
    store,
    sendRef: { current: send },
    getExecutionHandle: () => undefined,
  }
  return { ctx, clearApproval, send }
}

beforeEach(() => {
  jest.clearAllMocks()
  __resetExternalApprovalsForTests()
  resolveRemotePermission.mockResolvedValue({ resolved: true })
  loadPort.mockResolvedValue(null)
  authorizeSharedSessionApproval.mockImplementation(async (_approval, decision) => decision)
  resolveApproval.mockReturnValue(true)
})

it("does nothing when a shared session refuses this person's answer", async () => {
  authorizeSharedSessionApproval.mockResolvedValue(null)
  const { ctx, clearApproval, send } = context()

  await respondToChatApproval(ctx, approval("external-tool-host:1"), "allow")

  expect(resolveApproval).not.toHaveBeenCalled()
  expect(approveTool).not.toHaveBeenCalled()
  expect(clearApproval).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

it("answers a renderer tool host approval in the renderer and keeps the session bypass", async () => {
  const { ctx, clearApproval } = context()

  await respondToChatApproval(ctx, approval("external-tool-host:1"), "allow_always")

  expect(grantSessionBypass).toHaveBeenCalledWith("chat", "Bash")
  expect(resolveApproval).toHaveBeenCalledWith("chat", "external-tool-host:1", {
    decision: "allow_always",
  })
  expect(recordChatToolApprovalDecision).toHaveBeenCalled()
  expect(clearApproval).toHaveBeenCalledWith("external-tool-host:1", "chat")
  expect(approveTool).not.toHaveBeenCalled()
})

it("never turns an approval that forbids a standing rule into always-allow", async () => {
  const { ctx } = context()

  await respondToChatApproval(
    ctx,
    approval("external-tool-host:2", { suppressAlwaysAllowRule: true }),
    "allow_always"
  )

  expect(authorizeSharedSessionApproval).toHaveBeenCalledWith(expect.anything(), "allow")
  expect(grantSessionBypass).not.toHaveBeenCalled()
  expect(resolveApproval).toHaveBeenCalledWith("chat", "external-tool-host:2", {
    decision: "allow",
  })
})

it("denies a built-in skill consent in the renderer and sends the reason as a follow-up", async () => {
  const { ctx, clearApproval, send } = context()

  await respondToChatApproval(ctx, approval("builtin-skill:7"), "deny", {
    message: "  back it up first  ",
  })

  expect(grantDesktopSkillSessionBypass).not.toHaveBeenCalled()
  expect(resolveApproval).toHaveBeenCalledWith("chat", "builtin-skill:7", { decision: "deny" })
  expect(clearApproval).toHaveBeenCalledWith("builtin-skill:7", "chat")
  expect(send).toHaveBeenCalledWith("back it up first", undefined, { sessionId: "chat" })
  expect(approveTool).not.toHaveBeenCalled()
})

describe("an answer that arrives after its ask is gone", () => {
  function remoteAsk() {
    return registerExternalApproval({
      agentId: "codex",
      chatSessionId: "chat",
      remoteDecisionId: "rer_1:req-9",
      event: { sessionId: "codex-sess", request: { id: "req-9" } } as never,
    })!
  }

  it("records a paired Host's applied answer and follows a reasoned denial up", async () => {
    const ask = remoteAsk()
    const { ctx, clearApproval, send } = context()

    await respondToChatApproval(ctx, ask, "deny", { message: "use the staging bucket" })

    expect(resolveRemotePermission).toHaveBeenCalledWith("rer_1:req-9", "deny")
    expect(recordChatToolApprovalDecision).toHaveBeenCalled()
    expect(clearApproval).toHaveBeenCalledWith(ask.requestId, "chat")
    expect(send).toHaveBeenCalledWith("use the staging bucket", undefined, { sessionId: "chat" })
  })

  // Audit F3: the Host had already denied on expiry; the user's late allow was
  // recorded as if it had been applied, and a late reasoned deny sent a turn.
  it("records nothing and sends nothing when the paired Host already decided", async () => {
    resolveRemotePermission.mockResolvedValue({ resolved: false, reason: "unknown" })
    const allowAsk = remoteAsk()
    const { ctx, clearApproval, send } = context()

    await respondToChatApproval(ctx, allowAsk, "allow")
    const denyAsk = remoteAsk()
    await respondToChatApproval(ctx, denyAsk, "deny", { message: "do it differently" })

    expect(recordChatToolApprovalDecision).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(clearApproval).toHaveBeenCalledTimes(2)
  })

  it("keeps the card for a retry when the paired Host could not be reached", async () => {
    resolveRemotePermission.mockRejectedValueOnce(new Error("host-unreachable"))
    const ask = remoteAsk()
    const { ctx, clearApproval } = context()

    await respondToChatApproval(ctx, ask, "allow")
    expect(clearApproval).not.toHaveBeenCalled()
    expect(recordChatToolApprovalDecision).not.toHaveBeenCalled()

    await respondToChatApproval(ctx, ask, "allow")
    expect(resolveRemotePermission).toHaveBeenCalledTimes(2)
    expect(recordChatToolApprovalDecision).toHaveBeenCalledTimes(1)
    expect(clearApproval).toHaveBeenCalledWith(ask.requestId, "chat")
  })

  it("a late always-allow on a renderer ask grants nothing and only takes the card down", async () => {
    resolveApproval.mockReturnValue(false)
    const { ctx, clearApproval } = context()

    await respondToChatApproval(ctx, approval("external-tool-host:late"), "allow_always")

    expect(grantSessionBypass).not.toHaveBeenCalled()
    expect(recordChatToolApprovalDecision).not.toHaveBeenCalled()
    expect(clearApproval).toHaveBeenCalledWith("external-tool-host:late", "chat")
  })

  it("a late denial with a reason sends no follow-up into the next turn", async () => {
    resolveApproval.mockReturnValue(false)
    const { ctx, clearApproval, send } = context()

    await respondToChatApproval(ctx, approval("external-tool-host:gone"), "deny", {
      message: "do it differently",
    })
    await respondToChatApproval(ctx, approval("builtin-skill:gone"), "deny", {
      message: "do it differently",
    })

    expect(send).not.toHaveBeenCalled()
    expect(recordChatToolApprovalDecision).not.toHaveBeenCalled()
    expect(clearApproval).toHaveBeenCalledTimes(2)
  })

  it("a late always-allow on a built-in skill ask grants no session bypass", async () => {
    resolveApproval.mockReturnValue(false)
    const { ctx } = context()

    await respondToChatApproval(ctx, approval("builtin-skill:late"), "allow_always")

    expect(grantDesktopSkillSessionBypass).not.toHaveBeenCalled()
  })

  it("an interrupted card is dismissed, never dispatched or remembered", async () => {
    const interrupted = approval("sidecar-1", { status: "interrupted" })
    const { ctx, clearApproval } = context([interrupted])

    // The caller's snapshot predates the interrupt; the store's entry decides.
    await respondToChatApproval(ctx, approval("sidecar-1"), "allow_always")

    expect(approveTool).not.toHaveBeenCalled()
    expect(saveSettings).not.toHaveBeenCalled()
    expect(toggleAlwaysAllow).not.toHaveBeenCalled()
    expect(recordChatToolApprovalDecision).not.toHaveBeenCalled()
    expect(clearApproval).toHaveBeenCalledWith("sidecar-1", "chat")
  })

  it("a dispatch the runtime refuses leaves no standing rule or remembered denial", async () => {
    const { ctx, clearApproval } = context()
    approveTool.mockRejectedValueOnce(new Error("stale request"))
    await expect(
      respondToChatApproval(
        ctx,
        approval("sidecar-2", { input: { command: "git status" } }),
        "allow_always"
      )
    ).rejects.toThrow("stale request")

    approveTool.mockRejectedValueOnce(new Error("stale request"))
    await expect(respondToChatApproval(ctx, approval("sidecar-3"), "deny")).rejects.toThrow(
      "stale request"
    )

    expect(saveSettings).not.toHaveBeenCalled()
    expect(toggleAlwaysAllow).not.toHaveBeenCalled()
    expect(rememberDenial).not.toHaveBeenCalled()
    expect(recordChatToolApprovalDecision).not.toHaveBeenCalled()
    expect(clearApproval).not.toHaveBeenCalled()
  })

  it("an accepted always-allow writes its rule after the runtime took the answer", async () => {
    const order: string[] = []
    approveTool.mockImplementationOnce(async () => {
      order.push("dispatch")
    })
    saveSettings.mockImplementationOnce(async () => {
      order.push("rule")
    })
    toggleAlwaysAllow.mockImplementationOnce(async () => {
      order.push("rule")
    })
    const { ctx, clearApproval } = context()

    await respondToChatApproval(
      ctx,
      approval("sidecar-4", { input: { command: "git status" } }),
      "allow_always"
    )

    expect(order).toEqual(["dispatch", "rule"])
    expect(approveTool).toHaveBeenCalledWith("chat", "sidecar-4", "allow")
    expect(clearApproval).toHaveBeenCalledWith("sidecar-4", "chat")
  })
})

// Audit F07: the card's answer reaches the tool span when the person gives
// it — before the reply's round trip, which a denied call's error result can
// beat — and a dispatch that fails leaves no answer on the span.
describe("permission wait on the tool span", () => {
  function toolFrame(type: "assistant" | "user") {
    handleSdkEventForToolSpans({
      sessionId: "chat",
      traceId: "trace-1",
      parentSpanId: "1111222233334444",
      event:
        type === "assistant"
          ? { type, message: { content: [{ type: "tool_use", id: "tool-1", name: "Bash" }] } }
          : {
              type,
              message: {
                content: [{ type: "tool_result", tool_use_id: "tool-1", is_error: true }],
              },
            },
    })
  }

  function openAsk(requestId: string): AgentTraceSpan[] {
    const spans: AgentTraceSpan[] = []
    setAgentTraceWriter((span) => spans.push(span))
    toolFrame("assistant")
    noteToolPermissionRequested({ sessionId: "chat", requestId, toolUseId: "tool-1" })
    return spans
  }

  beforeEach(() => {
    __resetAgentTraceEmitterForTesting()
    __resetToolSpansForTesting()
  })
  afterAll(() => {
    __resetAgentTraceEmitterForTesting()
    __resetToolSpansForTesting()
  })

  it("keeps a denial whose error result closed the span before the dispatch returned", async () => {
    const spans = openAsk("sidecar-race")
    approveTool.mockImplementationOnce(async () => {
      toolFrame("user")
    })
    const { ctx } = context()

    await respondToChatApproval(ctx, approval("sidecar-race"), "deny")

    const resolved = spans[0].events?.filter((event) => event.name === "permission.resolved")
    expect(resolved).toHaveLength(1)
    expect(resolved?.[0].attributes).toMatchObject({ decision: "deny" })
  })

  it("leaves no answer on the span when the dispatch fails", async () => {
    const spans = openAsk("sidecar-stale")
    approveTool.mockRejectedValueOnce(new Error("stale request"))
    const { ctx } = context()

    await expect(respondToChatApproval(ctx, approval("sidecar-stale"), "allow")).rejects.toThrow(
      "stale request"
    )
    toolFrame("user")

    expect(spans[0].events?.map((event) => event.name)).toEqual(["permission.requested"])
  })
})

describe("realtime voice tool approvals (AV10, AV11)", () => {
  it("downgrades allow_always on a per-call voice approval without persisting a standing rule (AV11)", async () => {
    const allowToolAlways = jest.fn(() => ({}))
    loadPort.mockResolvedValueOnce({
      live: {
        isToolApprovalRequest: (id: string) => id.startsWith("realtime-tool:"),
        allowToolAlways,
      },
    })
    const { ctx, clearApproval } = context()

    await respondToChatApproval(
      ctx,
      approval("realtime-tool:call_1", {
        toolName: "send_wire",
        requiresPerCallApproval: true,
        suppressAlwaysAllowRule: true,
      }),
      "allow_always"
    )

    expect(resolveApproval).toHaveBeenCalledWith("chat", "realtime-tool:call_1", {
      decision: "allow",
    })
    expect(allowToolAlways).not.toHaveBeenCalled()
    expect(saveSettings).not.toHaveBeenCalled()
    expect(clearApproval).toHaveBeenCalledWith("realtime-tool:call_1", "chat")
  })

  it("remembers denials on rejected voice tool approvals (AV10)", async () => {
    loadPort.mockResolvedValueOnce({
      live: {
        isToolApprovalRequest: (id: string) => id.startsWith("realtime-tool:"),
        allowToolAlways: jest.fn(),
      },
    })
    const { ctx } = context()

    await respondToChatApproval(
      ctx,
      approval("realtime-tool:call_2", {
        toolName: "read_file",
        input: { path: "/secret/env" },
      }),
      "deny"
    )

    expect(rememberDenial).toHaveBeenCalledWith("chat", "read_file", { path: "/secret/env" })
  })
})
