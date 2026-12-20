/**
 * Translates a `CaptureStreamEvent` (from `runAndCaptureAssistantReply`'s
 * `onEvent` seam) into reducer actions. Kept pure so the wiring is unit-tested
 * without a live session.
 */
import type { CaptureStreamEvent } from "@/lib/ai/agent/execution/capture-types"
import { usageInfoFromRecord } from "@/lib/usage/usage-info"
import {
  isKnownCanonicalAgentEventKind,
  type AgentEventEnvelope,
  type CanonicalAgentEvent,
} from "@cognia/agent-config-types/agent-execution"

import type { PermissionRequestEvent } from "@cognia/agent-config-types"
import type {
  HostStateSnapshot,
  HostStateMutation,
  HostStateDecision,
} from "@cognia/agent-config-types/host-state"
import type { TuiAction } from "./types"
import { validateContentPart } from "../render/content-part-policy"
import {
  permissionChoicesForRequest,
  initialChoiceIndex,
} from "../components/overlays/PermissionOverlay"

export type CanonicalTuiClassification = "transcript" | "status" | "interactive" | "audit"

/**
 * Explicit routing table for the complete schema-v1 vocabulary. Keeping this
 * as a typed record makes adding a canonical event a compile-time TUI task.
 */
export const CANONICAL_TUI_CLASSIFICATION = {
  lifecycle: "status",
  "user-input": "transcript",
  "text-delta": "transcript",
  "thinking-delta": "transcript",
  "commentary-delta": "transcript",
  "content-part": "transcript",
  "tool-call": "transcript",
  "tool-result": "transcript",
  "permission-request": "interactive",
  "permission-resolved": "interactive",
  subagent: "status",
  usage: "status",
  compact: "transcript",
  checkpoint: "transcript",
  "elicitation-request": "interactive",
  "elicitation-resolved": "interactive",
  retry: "status",
  queue: "status",
  resource: "audit",
  "session-init": "audit",
  activity: "status",
  "session-state": "status",
  hook: "audit",
  "tool-progress": "status",
  "tool-summary": "transcript",
  auth: "status",
  task: "status",
  "task-inventory": "status",
  notification: "status",
  "extension-ui": "status",
  informational: "transcript",
  "commands-changed": "audit",
  "memory-recall": "audit",
  "files-persisted": "audit",
  "model-refusal": "transcript",
  "local-command-output": "transcript",
  "control-progress": "status",
  "prompt-suggestion": "interactive",
  "conversation-reset": "transcript",
  "rate-limit": "status",
  "worker-shutdown": "audit",
  "mirror-error": "audit",
  "session-writes-lost": "audit",
  "plugin-install": "interactive",
  "user-replay": "audit",
  "structured-output": "transcript",
  "model-request": "audit",
  warning: "transcript",
  failure: "transcript",
  "capability-error": "transcript",
  diagnostic: "audit",
} as const satisfies Record<CanonicalAgentEvent["kind"], CanonicalTuiClassification>

export function classifyCanonicalEvent(kind: string): CanonicalTuiClassification | "unsupported" {
  if (!isKnownCanonicalAgentEventKind(kind)) return "unsupported"
  return CANONICAL_TUI_CLASSIFICATION[kind]
}

/** Stable correlation key for a tool call (tool name + serialized input). */
export function toolCallKey(toolName: string, input: Record<string, unknown>): string {
  let serialized = ""
  try {
    serialized = JSON.stringify(input)
  } catch {
    serialized = ""
  }
  return `${toolName}:${serialized}`
}

type UsageAction = Extract<TuiAction, { type: "SET_USAGE" }>
type CompactAction = Extract<TuiAction, { type: "COMPACT_BOUNDARY" }>

function mapTextDelta(delta: string): TuiAction[] {
  return delta ? [{ type: "INFLIGHT_TEXT", delta }] : []
}

function mapThinkingDelta(delta: string): TuiAction[] {
  return delta ? [{ type: "INFLIGHT_THINKING", delta }] : []
}

function mapToolCall(
  callId: string | undefined,
  toolName: string,
  input: Record<string, unknown>
): TuiAction[] {
  return [
    {
      type: "TOOL_CALL",
      // Prefer the SDK's stable `tool_use` id: it pairs a result exactly and,
      // unlike name+input, keeps two concurrent calls with identical args
      // distinct. Fall back to name+input when the provider gives no id.
      callKey: callId ?? toolCallKey(toolName, input),
      toolName,
      input,
    },
  ]
}

function mapToolResult(
  callId: string | undefined,
  toolName: string,
  input: Record<string, unknown> | undefined,
  result: unknown,
  isError?: boolean
): TuiAction[] {
  // The same correlation key the TOOL_CALL used, for both the capture stream and
  // canonical envelopes: the provider's call id when present, else name+input
  // when the result carries its originating input. Absent both, no key (A12).
  const callKey = callId ?? (input ? toolCallKey(toolName, input) : undefined)
  return [
    {
      type: "TOOL_RESULT",
      toolName,
      ...(input ? { input } : {}),
      ...(callKey ? { callKey } : {}),
      result,
      ...(isError ? { isError: true } : {}),
    },
  ]
}

function mapUsageEvent(
  partial: boolean | undefined,
  used: unknown,
  size: unknown,
  fullUsage: UsageAction["usage"]
): TuiAction[] {
  if (partial) {
    const usedNum = Number(used)
    const sizeNum = Number(size)
    return Number.isFinite(usedNum) && Number.isFinite(sizeNum) && sizeNum > 0
      ? [{ type: "SET_CONTEXT_USAGE", used: usedNum, size: sizeNum }]
      : []
  }
  return [{ type: "SET_USAGE", usage: fullUsage }]
}

function mapCompactEvent(
  trigger: CompactAction["trigger"],
  preTokens: CompactAction["preTokens"],
  postTokens: CompactAction["postTokens"]
): TuiAction[] {
  return [
    {
      type: "COMPACT_BOUNDARY",
      trigger,
      preTokens,
      postTokens,
    },
  ]
}

export function captureEventToActions(event: CaptureStreamEvent): TuiAction[] {
  switch (event.type) {
    case "text-delta":
      return mapTextDelta(event.delta)
    case "thinking-delta":
      return mapThinkingDelta(event.delta)
    case "tool-call":
      return mapToolCall(event.id, event.toolName, event.input)
    case "tool-result":
      return mapToolResult(event.id, event.toolName, event.input, event.result, event.isError)
    case "usage":
      return mapUsageEvent(
        event.partial,
        event.usage.contextTokens,
        event.usage.contextWindow,
        event.usage
      )
    case "compact":
      return mapCompactEvent(event.trigger, event.preTokens, event.postTokens)
    default:
      return []
  }
}

function eventTitle(event: CanonicalAgentEvent): string {
  switch (event.kind) {
    case "failure":
      return "Agent failure"
    case "warning":
      return "Warning"
    case "capability-error":
      return "Capability unavailable"
    case "model-refusal":
      return "Model refusal"
    case "prompt-suggestion":
      return "Prompt suggestion"
    case "plugin-install":
      return "Plugin installation"
    case "permission-request":
      return "Permission requested"
    case "elicitation-request":
      return "Input requested"
    default:
      return event.kind.replaceAll("-", " ")
  }
}

function eventSummary(event: CanonicalAgentEvent): string {
  switch (event.kind) {
    case "lifecycle":
      return event.detail ? `${event.phase}: ${event.detail}` : event.phase
    case "user-input":
      return "User input recorded"
    case "permission-request":
      return event.toolName
    case "permission-resolved":
      return `${event.requestId}: ${event.behavior}`
    case "subagent":
      return event.runtimeBinding ? `${event.phase}: ${event.runtimeBinding}` : event.phase
    case "checkpoint":
      return event.checkpointId
    case "elicitation-request":
      return `${event.source}: ${event.prompt}`
    case "elicitation-resolved":
      return `${event.requestId}: ${event.outcome}`
    case "retry":
      return `${event.phase} ${event.attempt}/${event.maxRetries}: ${event.code}`
    case "queue":
      return `${event.phase}: ${event.delivery}${event.reason ? ` (${event.reason})` : ""}`
    case "resource":
      return `${event.phase} ${event.resourceKind}: ${event.origin}`
    case "session-init":
      return event.model ? `model ${event.model}` : "Session initialized"
    case "activity":
      return event.detail ? `${event.phase}: ${event.detail}` : event.phase
    case "session-state":
      return event.state
    case "hook":
      return `${event.hookName}: ${event.phase}${event.outcome ? ` (${event.outcome})` : ""}`
    case "tool-progress":
      return `${event.toolName}: ${Math.max(0, Math.round(event.elapsedMs / 1000))}s`
    case "tool-summary":
      return event.summary
    case "auth":
      return event.error ?? (event.authenticating ? "Authenticating" : "Authentication settled")
    case "task":
      return event.summary ?? event.description ?? `${event.taskId}: ${event.phase}`
    case "task-inventory":
      return `${event.tasks.length} active task${event.tasks.length === 1 ? "" : "s"}`
    case "notification":
      return event.text
    case "informational":
      return event.content
    case "commands-changed":
      return `${event.commands.length} command${event.commands.length === 1 ? "" : "s"} available`
    case "memory-recall":
      return `${event.memories.length} ${event.mode} memory item${event.memories.length === 1 ? "" : "s"}`
    case "files-persisted":
      return `${event.files.length} persisted, ${event.failed?.length ?? 0} failed`
    case "model-refusal":
      return event.explanation ?? event.content
    case "local-command-output":
      return event.content
    case "control-progress":
      return `${event.requestId}: ${event.status}`
    case "prompt-suggestion":
      return event.suggestion
    case "conversation-reset":
      return `New conversation: ${event.newConversationId}`
    case "rate-limit":
      return event.rateLimitType ? `${event.status}: ${event.rateLimitType}` : event.status
    case "worker-shutdown":
      return event.reason
    case "mirror-error":
      return event.error
    case "session-writes-lost":
      return `${event.errorCode}: ${event.lost.join(", ")} not saved`
    case "plugin-install":
      return event.error ?? `${event.name ?? "Plugin"}: ${event.status}`
    case "user-replay":
      return event.preview ?? event.messageId
    case "structured-output":
      return event.status
    case "model-request":
      return `${event.purpose}: ${event.provider}/${event.model}`
    case "warning":
      return `${event.code}: ${event.message}`
    case "failure":
      return `${event.code}: ${event.message}`
    case "capability-error":
      return event.command ? `${event.capability}: ${event.command}` : event.capability
    case "diagnostic":
      return `${event.runtime} diagnostic (details hidden; enable raw diagnostics to inspect)`
    case "text-delta":
    case "thinking-delta":
    case "commentary-delta":
    case "content-part":
    case "tool-call":
    case "tool-result":
    case "usage":
    case "compact":
    case "extension-ui":
      return event.kind
  }
}

function eventLevel(event: CanonicalAgentEvent): "info" | "warning" | "error" {
  if (event.kind === "failure" || event.kind === "capability-error") return "error"
  if (
    event.kind === "warning" ||
    event.kind === "model-refusal" ||
    event.kind === "mirror-error" ||
    event.kind === "session-writes-lost" ||
    (event.kind === "rate-limit" && event.status !== "allowed")
  ) {
    return "warning"
  }
  return "info"
}

/** Map the preferred canonical stream without falling back to legacy events. */
export function canonicalEnvelopeToActions(
  envelope: AgentEventEnvelope,
  options: { permissionHandledByGate?: boolean; autonomous?: boolean } = {}
): TuiAction[] {
  const event = envelope.event
  // The Pi adapter marks noninteractive UI/lifecycle bookkeeping as diagnostics.
  // Persistence receives this envelope before rendering; a placeholder here
  // would turn the audit-only event back into a visible transcript row.
  if (event.kind === "diagnostic" && event.runtime === "pi-rpc") return []
  // Built-in sessions answer through the raw IPC permission gate. Replaying
  // the canonical mirror would reopen/reset its overlay, or resolve a newer
  // queued prompt. The envelope still reaches persistence before this mapper.
  if (
    (event.kind === "permission-request" || event.kind === "permission-resolved") &&
    options.permissionHandledByGate
  )
    return []
  if (!isKnownCanonicalAgentEventKind(event.kind)) {
    return [
      {
        type: "CANONICAL_EVENT_NOTICE",
        eventId: envelope.eventId,
        level: "warning",
        title: "Unsupported event",
        summary: String(event.kind),
      },
    ]
  }

  switch (event.kind) {
    case "lifecycle":
      if (!options.autonomous) return []
      if (event.phase === "started") return [{ type: "TURN_START", prompt: "", echo: false }]
      return event.phase === "interrupted"
        ? [{ type: "TURN_ABORTED" }]
        : [
            {
              type: "TURN_COMMIT",
              result: {
                text: "",
                messageId: envelope.eventId,
                a2uiSurfaces: {},
                a2uiSurfaceOrder: [],
              },
            },
          ]
    case "user-input":
      return options.autonomous
        ? [
            {
              type: "REMOTE_USER_INPUT",
              text: [event.text, ...(event.attachments ?? []).map((item) => `@${item.ref}`)]
                .filter(Boolean)
                .join("\n"),
            },
          ]
        : []
    case "failure":
      if (options.autonomous)
        return [{ type: "TURN_ERROR", message: event.message, category: event.code }]
      return [
        {
          type: "CANONICAL_EVENT_NOTICE",
          eventId: envelope.eventId,
          level: "error",
          title: eventTitle(event),
          summary: event.message,
        },
      ]
    case "extension-ui":
      return [
        {
          type: "EXTENSION_UI_UPDATE",
          event: {
            type: "extension_ui_update",
            id: event.id,
            update: event.update,
            timestamp: new Date(envelope.timestamp),
            sessionId: envelope.sessionId,
          },
        },
      ]
    case "rate-limit":
      return [
        {
          type: "SET_AGENT_RATE_LIMIT",
          event,
          ...(Number.isFinite(Date.parse(envelope.timestamp))
            ? { receivedAt: Date.parse(envelope.timestamp) }
            : {}),
        },
      ]
    case "text-delta":
      return mapTextDelta(event.delta)
    case "thinking-delta":
      return mapThinkingDelta(event.delta)
    case "commentary-delta":
      return event.delta || event.done
        ? [
            {
              type: "COMMENTARY_DELTA",
              eventId: envelope.eventId,
              messageId: event.messageId ?? envelope.eventId,
              delta: event.delta,
              done: event.done ?? false,
            },
          ]
        : []
    case "content-part":
      if (event.operation === "remove") {
        return [{ type: "CONTENT_PART_REMOVE", partId: event.partId }]
      }
      if (!event.part) {
        return [
          {
            type: "CANONICAL_EVENT_NOTICE",
            eventId: envelope.eventId,
            level: "warning",
            title: "Invalid content part",
            summary: `${event.partId}: upsert payload missing`,
          },
        ]
      }
      const validated = validateContentPart(event.part)
      return validated.ok
        ? [{ type: "CONTENT_PART_UPSERT", partId: event.partId, part: validated.part }]
        : [
            {
              type: "CANONICAL_EVENT_NOTICE",
              eventId: envelope.eventId,
              level: "warning",
              title: "Rejected content part",
              summary: validated.reason,
            },
          ]
    case "tool-call":
      // A canonical tool-call is still a real ordering boundary. Mapping it
      // to TOOL_UPDATE left the preceding assistant text in `inflight`, so
      // every tool card rendered first and all prose was committed at turn
      // end. The reducer makes repeated snapshots idempotent by callKey and
      // enriches their input in place.
      return mapToolCall(event.toolCallId, event.toolName, event.input)
    case "tool-result":
      return mapToolResult(
        event.toolCallId,
        event.toolName,
        event.input,
        event.result,
        event.isError
      )
    case "usage":
      // Live occupancy arrives as `used`/`size`, or as the capture stream's
      // `contextTokens`/`contextWindow` (external agents). The built-in
      // sidecar's block is snake_case; reading it as UsageInfo showed every
      // completed turn as 0 tokens.
      return mapUsageEvent(
        event.partial,
        event.usage.used ?? event.usage.contextTokens,
        event.usage.size ?? event.usage.contextWindow,
        usageInfoFromRecord(event.usage) ?? {}
      )
    case "compact":
      return mapCompactEvent(event.trigger, event.preTokens ?? 0, event.postTokens ?? 0)
    case "activity":
      // The runtime's live phase belongs on the status line, not in a toast —
      // "requesting"/"compacting" fire per request and would spam the stack.
      return [
        {
          type: "SET_TURN_ACTIVITY",
          activity:
            event.phase === "idle"
              ? null
              : {
                  phase: event.phase,
                  ...(event.detail ? { detail: event.detail } : {}),
                  ...(event.compactResult ? { compactResult: event.compactResult } : {}),
                },
        },
      ]
    case "permission-request": {
      const req: PermissionRequestEvent = {
        type: "permission_request",
        sessionId: envelope.sessionId,
        requestId: event.requestId,
        toolUseID: event.requestId,
        toolName: event.toolName,
        input: event.input ?? {},
        defaultToNo: event.defaultToNo,
        suppressAlwaysAllowRule: event.suppressAlwaysAllowRule,
      }
      const choices = permissionChoicesForRequest(req)
      return [
        {
          type: "OVERLAY_OPEN",
          overlay: {
            kind: "permission",
            req,
            choices,
            index: initialChoiceIndex(req.toolName, req.input, choices, req.defaultToNo),
          },
        },
      ]
    }
    case "permission-resolved":
      return [{ type: "REMOTE_PERMISSION_RESOLVED", requestId: event.requestId }]
    default: {
      const classification = CANONICAL_TUI_CLASSIFICATION[event.kind]
      return [
        ...(event.kind === "auth" ? [{ type: "CLEAR_AGENT_RATE_LIMITS" } as const] : []),
        {
          type: "CANONICAL_EVENT_NOTICE",
          eventId: envelope.eventId,
          level: eventLevel(event),
          title: eventTitle(event),
          summary: eventSummary(event),
          ...(classification === "status" || classification === "interactive"
            ? { ephemeral: true }
            : {}),
        },
      ]
    }
  }
}

/**
 * Reconcile TUI approval state from a HostState session snapshot (used on
 * initial attach and after an agent-event gap resync so approvals opened or
 * settled during a dropped window are reflected cleanly).
 */
export function hostStateSnapshotToActions(snapshot: HostStateSnapshot): TuiAction[] {
  if (snapshot.state.kind !== "session") return []
  const actions: TuiAction[] = []
  const { sessionId, decisions } = snapshot.state
  for (const decision of decisions) {
    if (decision.kind !== "tool-approval") continue
    if (
      decision.status === "resolved" ||
      decision.status === "expired" ||
      decision.status === "interrupted"
    ) {
      actions.push({ type: "REMOTE_PERMISSION_RESOLVED", requestId: decision.requestId })
    }
  }
  for (const decision of decisions) {
    if (decision.kind === "tool-approval" && decision.status === "pending" && !decision.hostOnly)
      actions.push(summaryPermission(sessionId, decision))
  }
  return actions
}

type PermissionOverlay = Extract<
  Extract<TuiAction, { type: "OVERLAY_OPEN" }>["overlay"],
  { kind: "permission" }
>

function summaryPermission(sessionId: string, decision: HostStateDecision) {
  // The snapshot contains a label, never the full arguments. Only the
  // matching canonical request can upgrade this to an actionable approval.
  const req: PermissionRequestEvent = {
    type: "permission_request",
    sessionId,
    requestId: decision.requestId,
    toolUseID: decision.requestId,
    toolName: decision.label ?? "tool",
    input: {},
    defaultToNo: true,
    suppressAlwaysAllowRule: true,
  }
  const choices = permissionChoicesForRequest(req).filter((choice) => choice.value === "deny")
  return { type: "OVERLAY_OPEN", overlay: { kind: "permission", req, choices, index: 0 } } as const
}

/** Keep the two independent subscriptions scoped to one attachment. */
/**
 * Project an attached Host session onto the TUI. `onIdle` runs each time a
 * running turn ends — one this client sent or one the Host started (a turn
 * already running at attach, another client's message) — so follow-ups queued
 * meanwhile are delivered at that boundary, as `onSettled` does for a local
 * session.
 */
export function createAttachedProjection(
  dispatch: (action: TuiAction) => void,
  onIdle?: () => void
) {
  const pending = new Map<string, PermissionOverlay>()
  const closed = new Set<string>()
  let sessionId = ""
  let turnId: string | undefined
  let active = false
  let finish: ((action: TuiAction | undefined) => void) | undefined
  let currentAction: string | undefined
  let optimisticPrompt: string | undefined
  let lastSettled: string | undefined
  const head = () => pending.values().next().value
  const show = () => {
    const overlay = head()
    if (overlay) dispatch({ type: "OVERLAY_OPEN", overlay })
  }
  const resolve = (requestId: string) => {
    closed.add(requestId)
    const visible = head()?.req.requestId === requestId
    pending.delete(requestId)
    if (visible) {
      dispatch({ type: "REMOTE_PERMISSION_RESOLVED", requestId })
      show()
    }
  }
  const request = (overlay: PermissionOverlay) => {
    const id = overlay.req.requestId
    if (closed.has(id)) return
    pending.set(id, overlay)
    if (head() === overlay) show()
  }
  const end = (action?: TuiAction) => {
    const wasActive = active
    if (action && active) dispatch(action)
    if (turnId) lastSettled = turnId
    turnId = undefined
    active = false
    currentAction = undefined
    optimisticPrompt = undefined
    finish?.(action)
    finish = undefined
    // A repeated settle of the same turn finds it already idle: no second drain.
    if (wasActive && action) onIdle?.()
  }
  function start(id: string) {
    if (id === lastSettled) return
    turnId = id
    if (!active) {
      active = true
      dispatch({ type: "TURN_START", prompt: "", echo: false })
      show()
    }
  }
  const settle = (turn: string, errorCode?: string) => {
    if (turn === "completed")
      end({
        type: "TURN_COMMIT",
        result: {
          text: "",
          messageId: turnId ?? currentAction ?? sessionId,
          a2uiSurfaces: {},
          a2uiSurfaceOrder: [],
        },
      })
    else if (turn === "aborted") end({ type: "TURN_ABORTED" })
    else end({ type: "TURN_ERROR", message: errorCode ?? turn })
  }
  return {
    get turnId() {
      return turnId
    },
    get busy() {
      return active
    },
    get permission() {
      return head()
    },
    resolve,
    end,
    /**
     * Show the sent prompt as a running turn. Resolves with the action that
     * ended it (`TURN_COMMIT`, `TURN_ABORTED`, `TURN_ERROR`), or `undefined`
     * when the attachment ended first — the same outcomes a local turn has.
     */
    begin(actionId: string, prompt: string) {
      currentAction = actionId
      optimisticPrompt = prompt
      active = true
      dispatch({ type: "TURN_START", prompt })
      return new Promise<TuiAction | undefined>((done) => {
        finish = done
      })
    },
    snapshot(snapshot: HostStateSnapshot) {
      const state = snapshot.state
      if (state.kind !== "session") return
      sessionId = state.sessionId
      if (state.activeTurn) start(state.activeTurn.turnId)
      else if (active && !state.queue.length) settle(state.turn, state.turnErrorCode)
      const open = new Set(
        state.decisions.filter((d) => d.status === "pending" && !d.hostOnly).map((d) => d.requestId)
      )
      for (const id of pending.keys()) if (!open.has(id)) resolve(id)
      for (const d of state.decisions) if (!open.has(d.requestId)) resolve(d.requestId)
      for (const action of hostStateSnapshotToActions(snapshot)) {
        if (
          action.type === "OVERLAY_OPEN" &&
          action.overlay.kind === "permission" &&
          !pending.has(action.overlay.req.requestId)
        )
          request(action.overlay)
      }
    },
    mutation(mutation: HostStateMutation) {
      switch (mutation.kind) {
        case "turn.started":
          start(mutation.turnId)
          break
        case "turn.settled":
          settle(mutation.turn, mutation.errorCode)
          break
        case "message.dropped":
          if (mutation.actionId === currentAction)
            end({ type: "TURN_ERROR", message: mutation.errorCode })
          break
        case "decision.requested": {
          const d = mutation.decision
          if (d.kind !== "tool-approval") break
          if (d.hostOnly || d.status !== "pending") resolve(d.requestId)
          else if (!pending.has(d.requestId)) request(summaryPermission(sessionId, d).overlay)
          break
        }
        case "decision.settled":
        case "decision.responding":
          resolve(mutation.requestId)
          break
      }
    },
    agent(envelope: AgentEventEnvelope) {
      const event = envelope.event
      if (event.kind === "permission-resolved") return resolve(event.requestId)
      if (event.kind === "permission-request" && !event.input) {
        if (!pending.has(event.requestId))
          request(
            summaryPermission(envelope.sessionId, {
              kind: "tool-approval",
              status: "pending",
              requestedAt: 0,
              requestId: event.requestId,
              label: event.toolName,
            }).overlay
          )
        return
      }
      if (event.kind === "lifecycle" && event.phase === "started") return start(envelope.turnId)
      if (event.kind === "user-input" && event.text === optimisticPrompt) {
        optimisticPrompt = undefined
        return
      }
      for (const action of canonicalEnvelopeToActions(envelope, { autonomous: true })) {
        if (action.type === "OVERLAY_OPEN" && action.overlay.kind === "permission")
          request(action.overlay)
        else if (
          action.type === "TURN_COMMIT" ||
          action.type === "TURN_ERROR" ||
          action.type === "TURN_ABORTED"
        ) {
          if ((turnId && turnId !== envelope.turnId) || lastSettled === envelope.turnId) continue
          turnId = envelope.turnId
          end(action)
        } else dispatch(action)
      }
    },
  }
}
