/**
 * Chat controller for the local workflow Host. The paired renderer owns
 * presentation only. Sidecar events, execution handles and writes belong to
 * the same Host that admitted the turn.
 */
import { createTranslator, type Messages } from "next-intl"
import { loggers } from "@cognia/logging"
import { createAgentExecutionHandleDirectory } from "@/components/providers/agent-execution-handle-provider"
import { respondToChatApproval } from "@/hooks/chat/agent-chat-approvals"
import {
  enqueueAgentChatEvent,
  type AgentChatEventQueueContext,
} from "@/hooks/chat/agent-chat-event-queue"
import { abortRunningChatTurn, stopChatTurn } from "@/hooks/chat/agent-chat-session-controls"
import type { AgentChatSendContext } from "@/hooks/chat/agent-chat-send"
import { loadMessages } from "@/i18n/messages"
import type { PermissionRequestEvent, PendingApproval } from "@cognia/agent-config-types"
import { workflowPermissionTool } from "@/lib/plugin/bridge/remote-workflow-tools"
import { recordChatToolApprovalDecision } from "@/lib/policy/action-review/chat-tool-channel"
import { remoteWorkflowSession } from "@/lib/task-workspace/remote-workflow"
import type { WorkflowTarget, WorkflowView } from "@/lib/task-workspace/workflow-channel"
import { displayField } from "./workflow-stream"
import {
  hasCaptureResponder,
  isSessionCaptured,
} from "@/lib/ai/agent/execution/hitl/approval-registry"
import { approveTool, onClaudeMessage } from "@/lib/ai/agent/execution/sidecar-client"
import { SessionCoalescingRegistry } from "@/lib/chat/stream-coalescing"
import { createTranscriptRuntimeFence } from "@/lib/chat/transcript/revision-events"
import { abortPluginToolCallsForSession } from "@/lib/claude/plugin-tool-dispatch-bridge"
import { mergeInboundMessagesForStream } from "@/lib/db/inbound-stored-parts"
import { listMessages, persistStreamingMessages } from "@/lib/db/messages"
import { currentLocale } from "@/lib/i18n/runtime-translator"
import { useChatStore } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import { subscribePluginToolDispatch } from "./plugin-tool-dispatch"

type Controller = AgentChatSendContext & AgentChatEventQueueContext

/** The caller owns the local sidecar transport and durable profile. */
export async function createWorkflowChat(sessionId: string) {
  const locale = await currentLocale()
  const [messages, history] = await Promise.all([loadMessages(locale), listMessages(sessionId)])
  const intl: { locale: string; messages: Messages } = { locale, messages }
  const store = useChatStore
  const readSettings = () => useSettingsStore.getState().settings
  const directory = createAgentExecutionHandleDirectory()
  const pending = new Set<Promise<void>>()
  let disposed = false
  function observe(task: Promise<void>) {
    pending.add(task)
    void task
      .catch((error) => loggers.chat.error("Workflow chat task failed", error))
      .finally(() => pending.delete(task))
  }
  type Prompt = NonNullable<WorkflowView["permission"]>
  type Listener = (value: Prompt | undefined) => void
  let handler: Listener | undefined
  let squadId: string | undefined
  let opened = false
  const asks = new Map<
    string,
    {
      prompt: Prompt
      event: PermissionRequestEvent
      timer: ReturnType<typeof setTimeout>
      resolve: (approved: boolean, authority?: "human" | "system" | "timeout") => void
    }
  >()
  function closeTools() {
    handler = undefined
    for (const item of asks.values()) item.resolve(false, "system")
    if (opened) store.getState().closeSession(sessionId)
    opened = false
  }
  const tools = {
    attach(target: WorkflowTarget, listen: Listener) {
      if (disposed || handler || target.sessionId !== sessionId)
        throw new Error("Invalid workflow permission target")
      handler = listen
      squadId = target.squadId
      opened = !store.getState().openSessionIds.includes(sessionId)
      if (opened) store.getState().openSession(sessionId)
      return closeTools
    },
    permit(id: string, approved: boolean) {
      const first = asks.values().next().value
      if (first?.prompt.id === id) first.resolve(approved, "human")
    },
  }
  function lookup(id: string) {
    try {
      return remoteWorkflowSession(id)
    } catch {
      return undefined
    }
  }
  function requestPermission(event: PermissionRequestEvent, approval?: PendingApproval) {
    const child = event.sessionId !== sessionId
    const owner = lookup(sessionId)
    const lease = lookup(event.sessionId)
    // A Squad loan is issued only after the native parent/child execution
    // identity check. Never answer another controller's permission event.
    if (
      child &&
      (!handler ||
        !squadId ||
        !owner ||
        !lease ||
        owner.squadId !== squadId ||
        owner.proposalKey !== lease.proposalKey ||
        lease.propose ||
        hasCaptureResponder(event))
    )
      return
    if (!child && !approval) return
    const answer = async (
      approved: boolean,
      authority: "human" | "system" | "timeout" = "system"
    ) => {
      if (approval) return respondToChatApproval(chat, approval, approved ? "allow" : "deny")
      // The sidecar can dispatch a child read before approveTool returns. Settle
      // the exact Action Review first, as the native approval dialog does.
      if (authority === "human") {
        await recordChatToolApprovalDecision(event, approved ? "allow" : "deny")
        approved =
          approved &&
          !!handler &&
          !disposed &&
          lookup(sessionId) === owner &&
          lookup(event.sessionId) === lease
      }
      await approveTool(
        event.sessionId,
        event.requestId,
        approved ? "allow" : "deny",
        undefined,
        undefined,
        undefined,
        { authority }
      )
    }
    const tool = lease && workflowPermissionTool(lease, event.toolName, event.input)
    if (
      !handler ||
      !lease ||
      !owner ||
      !tool ||
      owner.squadId !== squadId ||
      child !== !!squadId ||
      (approval && approval.toolName !== event.toolName)
    )
      return answer(false)
    if (
      [...asks.values()].some(
        (row) => row.event.requestId === event.requestId && row.event.sessionId === event.sessionId
      )
    )
      return
    const id = crypto.randomUUID()
    const expiresAt = Date.now() + 120000
    const prompt: Prompt = {
      id,
      tool,
      workflowId: lease.workflowId,
      child,
      input: JSON.parse(JSON.stringify(event.input, displayField)),
    }
    const timer = setTimeout(() => resolve(false, "timeout"), 120000)
    timer.unref?.()
    function resolve(approved: boolean, authority: "human" | "system" | "timeout" = "system") {
      if (!asks.delete(id)) return
      clearTimeout(timer)
      const live =
        !!handler &&
        !disposed &&
        Date.now() < expiresAt &&
        lookup(sessionId) === owner &&
        lookup(event.sessionId) === lease
      if (
        !approval ||
        store
          .getState()
          .sessions[sessionId]?.pendingApprovals.some(
            (a) =>
              a.requestId === event.requestId &&
              a.sessionId === sessionId &&
              a.status !== "interrupted"
          )
      ) {
        observe(
          answer(approved && live, live ? authority : authority === "human" ? "system" : authority)
        )
      }
      handler?.(asks.values().next().value?.prompt)
    }
    asks.set(id, { event, prompt, timer, resolve })
    if (asks.size === 1) handler(prompt)
  }
  const registry = new SessionCoalescingRegistry({
    onCommit(id, delta) {
      const state = store.getState()
      const merged = mergeInboundMessagesForStream(delta, state.sessions[id]?.messages ?? [])
      state.replaceSessionMessages(id, merged)
      store.getState().syncToolTimestamps(id, merged)
    },
    onPersist(id, delta, options) {
      observe(persistStreamingMessages(id, delta, options))
    },
    persistDelayMs: 250,
  })
  const fence = createTranscriptRuntimeFence((id) => {
    if (id !== sessionId) return
    registry.release(id)
    chat.messagesMirrorRef.current.delete(id)
  })
  const chat: Controller = {
    store,
    readSettings,
    tRouting: createTranslator({ ...intl, namespace: "providers.routingView" }),
    tInlineErr: createTranslator({ ...intl, namespace: "chat.inlineError" }),
    tAside: createTranslator({ ...intl, namespace: "contextWorkbench.asides" }),
    tDiagnostics: createTranslator({ ...intl, namespace: "diagnostics" }),
    tPiPackages: createTranslator({ ...intl, namespace: "plugins.piPackages" }),
    tVideo: createTranslator({ ...intl, namespace: "chat.composer.attachments.video" }),
    tCollab: createTranslator({ ...intl, namespace: "chatCollaboration" }),
    tWorkspaceLayout: createTranslator({ ...intl, namespace: "chat.workspaceLayout" }),
    refuseCapturedTurn: isSessionCaptured,
    warnUndeliveredAttachments(recipient) {
      loggers.chat.warn("Attachments not delivered on workflow turn", { recipient })
    },
    activeRef: { current: sessionId },
    messagesMirrorRef: { current: new Map() },
    lastUserContentRef: { current: new Map() },
    lastResourceContextRef: { current: new Map() },
    asideContextDispatchRef: { current: new Map() },
    skillAttemptByTurnRef: { current: new Map() },
    pendingBranchTagRef: { current: new Map() },
    pendingBranchOwnerRef: { current: new Map() },
    // Workspace grants admit local, explicit turns. No background producer
    // or steer replay can borrow the renderer's authority.
    ownedContinuationRef: { current: null },
    stopRef: { current: null },
    sendRef: { current: null },
    continueFromLeaseRef: { current: null },
    sharedApprovalResponseRef: { current: null },
    squadWatchersRef: { current: new Map() },
    standaloneAbortRef: { current: new Map() },
    externalGatewayAbortRef: { current: new Map() },
    checkoutAbortRef: { current: new Map() },
    hostStateTurnsRef: { current: new Set() },
    externalTurnSettlementsRef: { current: new Map() },
    externalToolHostsRef: { current: new Map() },
    async releaseExternalToolHost(id) {
      const entry = chat.externalToolHostsRef.current.get(id)
      if (!entry) return
      chat.externalToolHostsRef.current.delete(id)
      await entry.host.close()
    },
    executionHandlesRef: { current: new Map() },
    executionHandleDirectory: directory,
    getExecutionHandle: (id) => chat.executionHandlesRef.current.get(id) ?? directory.get(id),
    eventQueuesRef: { current: new Map() },
    allowListRef: {
      get current() {
        return readSettings()?.alwaysAllowTools ?? []
      },
    },
    registry,
    transcriptFenceRef: { current: fence },
    silenceWatchdogRef: { current: null },
    async enqueueClaudeEvent(event) {
      if (disposed) return
      if (event.type === "permission_request" && event.sessionId !== sessionId)
        return requestPermission(event)
      if (
        event.type === "permission_interrupted" ||
        event.type === "session_ended" ||
        event.type === "sidecar_exited"
      ) {
        for (const item of asks.values()) {
          if (
            event.type === "sidecar_exited" ||
            (item.event.sessionId === event.sessionId &&
              (event.type === "session_ended" || item.event.requestId === event.requestId))
          ) {
            clearTimeout(item.timer)
            asks.delete(item.prompt.id)
            handler?.(asks.values().next().value?.prompt)
          }
        }
      }
      if (
        disposed ||
        (event.type !== "sidecar_exited" &&
          (!("sessionId" in event) || event.sessionId !== sessionId))
      )
        return
      await enqueueAgentChatEvent(
        chat,
        event.type === "permission_request"
          ? { ...event, requiresPerCallApproval: true, suppressAlwaysAllowRule: true }
          : event
      )
      if (event.type === "permission_request") {
        // Only prompts still pending after the normal policy enter the local UI.
        const ask = store
          .getState()
          .sessions[sessionId]?.pendingApprovals.find(
            (approval) => approval.requestId === event.requestId && approval.sessionId === sessionId
          )
        if (ask) await requestPermission(event, ask)
      }
    },
  }

  const tSteer = createTranslator({ ...intl, namespace: "chat.steer" })
  async function stopChat() {
    if (disposed) return
    await stopChatTurn(
      {
        ...chat,
        tSteer,
        abortRunningTurn: (id, queued) => abortRunningChatTurn(chat, id, queued),
      },
      sessionId
    )
  }
  chat.stopRef.current = stopChat
  // The shared dispatcher deduplicates sidecar requests across owners. It
  // must also hear child execution ids allocated by the Squad controller.
  const releaseTools = await subscribePluginToolDispatch()
  try {
    store.getState().replaceSessionMessages(sessionId, history)
    store.getState().setSessionMessagesLoading(sessionId, false)
    const unsubscribe = await onClaudeMessage((event) => observe(chat.enqueueClaudeEvent(event)))
    return {
      chat,
      tools,
      stopChat,
      async dispose() {
        if (disposed) return
        disposed = true
        closeTools()
        unsubscribe()
        abortPluginToolCallsForSession(sessionId, "Workflow Host disconnected")
        releaseTools()
        for (const stop of chat.squadWatchersRef.current.values()) stop()
        chat.squadWatchersRef.current.clear()
        for (const ref of [
          chat.standaloneAbortRef,
          chat.externalGatewayAbortRef,
          chat.checkoutAbortRef,
        ]) {
          for (const controller of ref.current.values()) controller.abort()
          ref.current.clear()
        }
        await Promise.allSettled(pending)
        registry.get(sessionId).commit.flush()
        registry.flushAllPersist()
        await Promise.allSettled(pending)
        registry.clear()
        directory.unregister(sessionId)
        chat.executionHandlesRef.current.clear()
        fence.dispose()
        await chat.releaseExternalToolHost(sessionId)
      },
    }
  } catch (error) {
    releaseTools()
    fence.dispose()
    throw error
  }
}
