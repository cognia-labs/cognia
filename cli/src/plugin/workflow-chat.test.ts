/** @jest-environment node */
import type { ClaudeEvent } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"
import { onClaudeMessage } from "@/lib/ai/agent/execution/sidecar-client"
import { abortPluginToolCallsForSession } from "@/lib/claude/plugin-tool-dispatch-bridge"
import { listMessages, persistStreamingMessages } from "@/lib/db/messages"
import { enqueueAgentChatEvent } from "@/hooks/chat/agent-chat-event-queue"
import { stopChatTurn } from "@/hooks/chat/agent-chat-session-controls"
import { respondToChatApproval } from "@/hooks/chat/agent-chat-approvals"
import { useChatStore } from "@/stores/chat"
import { subscribePluginToolDispatch } from "./plugin-tool-dispatch"
import { createWorkflowChat } from "./workflow-chat"
import { approveTool } from "@/lib/ai/agent/execution/sidecar-client"
import { recordChatToolApprovalDecision } from "@/lib/policy/action-review/chat-tool-channel"
jest.mock("@/lib/policy/action-review/chat-tool-channel", () => ({
  recordChatToolApprovalDecision: jest.fn(),
}))
import { remoteWorkflowSession } from "@/lib/task-workspace/remote-workflow"
jest.mock("@/lib/task-workspace/remote-workflow", () => ({ remoteWorkflowSession: jest.fn() }))

jest.mock("next-intl", () => ({ createTranslator: () => (key: string) => key }))
jest.mock("@/lib/claude/plugin-tool-dispatch-bridge", () => ({
  abortPluginToolCallsForSession: jest.fn(),
}))
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  onClaudeMessage: jest.fn(),
  approveTool: jest.fn(),
}))
jest.mock("@/lib/db/messages", () => ({
  listMessages: jest.fn(),
  persistStreamingMessages: jest.fn(),
}))
jest.mock("@/hooks/chat/agent-chat-event-queue", () => ({ enqueueAgentChatEvent: jest.fn() }))
jest.mock("@/hooks/chat/agent-chat-session-controls", () => ({ stopChatTurn: jest.fn() }))
jest.mock("@/hooks/chat/agent-chat-approvals", () => ({ respondToChatApproval: jest.fn() }))
jest.mock("./plugin-tool-dispatch", () => ({ subscribePluginToolDispatch: jest.fn() }))

const history: UIMessage[] = [{ id: "q", role: "user", parts: [{ type: "text", text: "Read" }] }]
const unsubscribe = jest.fn()
const releaseTools = jest.fn()
let emit: Parameters<typeof onClaudeMessage>[0]
beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(approveTool).mockResolvedValue(undefined)
  jest.mocked(respondToChatApproval).mockResolvedValue(undefined)
  jest.mocked(listMessages).mockResolvedValue(history)
  jest.mocked(persistStreamingMessages).mockResolvedValue(undefined)
  jest.mocked(enqueueAgentChatEvent).mockResolvedValue(undefined)
  jest.mocked(subscribePluginToolDispatch).mockResolvedValue(releaseTools)
  jest.mocked(onClaudeMessage).mockImplementation(async (listener) => {
    emit = listener
    return unsubscribe
  })
})

it("hydrates the bound session, filters other sessions and flushes the latest partial response", async () => {
  const { chat, stopChat, dispose } = await createWorkflowChat("s")
  expect(useChatStore.getState().sessions.s.messages).toEqual(history)
  expect(listMessages).toHaveBeenCalledWith("s")
  expect(subscribePluginToolDispatch).toHaveBeenCalledTimes(1)
  emit({ type: "session_ended", sessionId: "other" } as ClaudeEvent)
  expect(enqueueAgentChatEvent).not.toHaveBeenCalled()
  const terminal = { type: "session_ended", sessionId: "s" } as ClaudeEvent
  emit(terminal)
  expect(enqueueAgentChatEvent).toHaveBeenCalledWith(
    expect.objectContaining({ registry: chat.registry }),
    terminal
  )
  await stopChat()
  expect(stopChatTurn).toHaveBeenCalledWith(
    expect.objectContaining({ registry: chat.registry }),
    "s"
  )
  // Cancelling the turn from an execution list takes the same way.
  await chat.stopRef.current?.("s")
  expect(stopChatTurn).toHaveBeenCalledTimes(2)
  const next: UIMessage[] = [
    ...history,
    { id: "a", role: "assistant", parts: [{ type: "text", text: "Answer" }] },
  ]
  chat.registry.get("s").commit.call(next)
  chat.registry.get("s").persist.call(next)
  expect(chat.store.getState().sessions.s.messages).toEqual(next)
  const stopWatching = jest.fn()
  chat.squadWatchersRef.current.set("s", stopWatching)
  await dispose()
  await dispose()
  expect(abortPluginToolCallsForSession).toHaveBeenCalledWith("s", expect.any(String))
  emit(terminal)
  expect(enqueueAgentChatEvent).toHaveBeenCalledTimes(1)
  expect(unsubscribe).toHaveBeenCalledTimes(1)
  expect(releaseTools).toHaveBeenCalledTimes(1)
  expect(stopWatching).toHaveBeenCalledTimes(1)
  expect(persistStreamingMessages).toHaveBeenCalledWith("s", next, undefined)
})

it("denies a remaining interactive tool ask without granting a write on the renderer's behalf", async () => {
  const { chat, dispose } = await createWorkflowChat("permission")
  const request = {
    type: "permission_request",
    sessionId: "permission",
    requestId: "ask",
    toolName: "exec",
    input: {},
  } as ClaudeEvent
  jest.mocked(enqueueAgentChatEvent).mockImplementationOnce(async () => {
    chat.store.getState().pushApproval({
      sessionId: "permission",
      requestId: "ask",
      toolName: "exec",
      toolUseID: "call",
      input: {},
    })
  })
  await chat.enqueueClaudeEvent(request)
  expect(respondToChatApproval).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ requestId: "ask" }),
    "deny"
  )
  await dispose()
})

it("releases the tool dispatcher if attaching the sidecar event queue fails", async () => {
  jest.mocked(onClaudeMessage).mockRejectedValueOnce(new Error("disconnected"))
  await expect(createWorkflowChat("lost")).rejects.toThrow("disconnected")
  expect(releaseTools).toHaveBeenCalledTimes(1)
})

it("routes one explicit decision to the native chat approval, never a standing permission", async () => {
  const sessionId = "permission-bound"
  const { tools, chat, dispose } = await createWorkflowChat(sessionId)
  const evt = {
    type: "permission_request" as const,
    sessionId,
    requestId: "one",
    toolUseID: "t",
    toolName: "mcp__cognia-plugin-tools__wf_read_graph",
    input: { workflowId: "wf" },
  }
  const lease = {
    providerId: "provider",
    workflowId: "wf",
    proposalKey: "scope",
    tools: [evt.toolName],
  }
  jest
    .mocked(remoteWorkflowSession)
    .mockReturnValue(lease as unknown as NonNullable<ReturnType<typeof remoteWorkflowSession>>)
  jest.mocked(enqueueAgentChatEvent).mockImplementationOnce(async () => {
    useChatStore.getState().pushApproval(evt)
  })
  const show = jest.fn()
  const off = tools.attach({ sessionId }, show)
  try {
    await chat.enqueueClaudeEvent(evt)
    const view = show.mock.calls.at(-1)?.[0]
    expect(view).toMatchObject({ tool: "wf_read_graph", child: false, workflowId: "wf" })
    expect(respondToChatApproval).not.toHaveBeenCalled()
    tools.permit("wrong", true)
    expect(respondToChatApproval).not.toHaveBeenCalled()
    tools.permit(view.id, true)
    tools.permit(view.id, true)
    expect(respondToChatApproval).toHaveBeenCalledTimes(1)
    expect(respondToChatApproval).toHaveBeenCalledWith(
      chat,
      expect.objectContaining({ requestId: "one" }),
      "allow"
    )
  } finally {
    off()
    await dispose()
  }
})
it("restricts Squad prompts to live borrowed reads, times out, and denies on disconnect", async () => {
  const sessionId = "permission-squad",
    squadId = "sq"
  const { tools, chat, dispose } = await createWorkflowChat(sessionId)
  const ask = {
    type: "permission_request" as const,
    sessionId: "child",
    requestId: "ask",
    toolUseID: "t",
    toolName: "mcp__cognia-plugin-tools__wf_read_graph",
    input: { workflowId: "wf" },
  }
  const parent = {
    providerId: "provider",
    squadId,
    workflowId: "wf",
    proposalKey: "key",
    tools: [ask.toolName],
  }
  const child = { ...parent, squadId: undefined }
  jest
    .mocked(remoteWorkflowSession)
    .mockImplementation(
      (id) =>
        (id === sessionId ? parent : id === "child" ? child : undefined) as unknown as ReturnType<
          typeof remoteWorkflowSession
        >
    )
  const show = jest.fn()
  const off = tools.attach({ sessionId, squadId }, show)
  jest.useFakeTimers()
  try {
    await chat.enqueueClaudeEvent({ ...ask, sessionId: "foreign" })
    expect(approveTool).not.toHaveBeenCalled()
    await chat.enqueueClaudeEvent({ ...ask, requestId: "mismatch", input: { workflowId: "bad" } })
    expect(jest.mocked(approveTool).mock.calls[0]?.slice(0, 3)).toEqual([
      "child",
      "mismatch",
      "deny",
    ])
    await chat.enqueueClaudeEvent(ask)
    const view = show.mock.calls.at(-1)?.[0]
    expect(view).toMatchObject({ tool: "wf_read_graph", child: true, workflowId: "wf" })
    let projected!: () => void
    jest.mocked(recordChatToolApprovalDecision).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        projected = resolve
      })
    )
    tools.permit(view.id, true)
    expect(recordChatToolApprovalDecision).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "child", requestId: "ask" }),
      "allow"
    )
    expect(approveTool).toHaveBeenCalledTimes(1)
    projected()
    await jest.advanceTimersByTimeAsync(0)
    expect(jest.mocked(approveTool).mock.calls[1]?.slice(0, 3)).toEqual(["child", "ask", "allow"])
    await chat.enqueueClaudeEvent({ ...ask, requestId: "expires" })
    await jest.advanceTimersByTimeAsync(120001)
    expect(jest.mocked(approveTool).mock.calls[2]?.slice(0, 3)).toEqual([
      "child",
      "expires",
      "deny",
    ])
    await chat.enqueueClaudeEvent({ ...ask, requestId: "interrupted" })
    const interrupted = show.mock.calls.at(-1)?.[0]
    await chat.enqueueClaudeEvent({ ...ask, requestId: "closed" })
    await chat.enqueueClaudeEvent({
      type: "permission_interrupted",
      sessionId: "child",
      requestId: "interrupted",
      reason: "cancelled",
    })
    expect(show.mock.calls.at(-1)?.[0].id).not.toBe(interrupted.id)
    tools.permit(interrupted.id, true)
    expect(approveTool).toHaveBeenCalledTimes(3)
    off()
    expect(jest.mocked(approveTool).mock.calls[3]?.slice(0, 3)).toEqual(["child", "closed", "deny"])
  } finally {
    jest.useRealTimers()
    await dispose()
  }
})
