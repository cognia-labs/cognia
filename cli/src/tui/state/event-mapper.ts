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
import {
  createEmptyHostStateSession,
  reduceHostStateMutation,
  type AllowedHostStateIntent,
  type HostStateSnapshot,
  type HostStateMutation,
  type HostStateDecision,
} from "@cognia/agent-config-types/host-state"
import { createHostQuestion } from "../../agent/elicitation-ask-user"
import type { AskUserAnswer, AskUserRequest } from "@/lib/ai/agent/execution/ask-user-tool"
import { createCliTranslator } from "../i18n"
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

export type HostPrompt = (
  PermissionOverlay | { kind: "askUser"; request: AskUserRequest; requestId: string }
) & { host: true }

interface PendingSend {
  actionId: string
  prompt: string
  finish: (action: TuiAction | undefined) => void
}

// Match the desktop bridge's bounded agent replay ring.
const MAX_EARLY_FRAMES = 1024

/**
 * HostState revisions own turn boundaries and answerability. The independently
 * delivered agent stream supplies the transcript, detailed requests and usage.
 * An agent end must never close a later HostState turn, even for a reused id.
 */
export function createAttachedProjection(
  dispatch: (action: TuiAction) => void,
  onIdle?: () => void,
  onPrompt?: (prompt: HostPrompt | undefined) => void,
  t: (key: string) => string = createCliTranslator(undefined, "cliHostState"),
  onUnavailable?: () => void
) {
  let confirmed = createEmptyHostStateSession("", "")
  let revision = -1
  let generation: number | undefined
  const permissions = new Map<string, PermissionOverlay>()
  const questions = new Map<string, Extract<CanonicalAgentEvent, { kind: "elicitation-request" }>>()
  const responding = new Set<string>()
  let question: ReturnType<typeof createHostQuestion> | undefined
  let visible: HostPrompt | undefined
  let visibleId: string | undefined
  let aborting: symbol | undefined

  function reconcile() {
    const open =
      aborting || confirmed.turn === "stopping"
        ? undefined
        : confirmed.decisions.find(
            (d) =>
              d.status === "pending" &&
              !d.hostOnly &&
              !responding.has(d.requestId) &&
              (d.kind === "tool-approval" || d.kind === "elicitation")
          )
    const id = open?.requestId
    let next: HostPrompt | undefined
    if (open?.kind === "tool-approval") {
      const detail =
        permissions.get(open.requestId) ?? summaryPermission(confirmed.sessionId, open).overlay
      permissions.set(open.requestId, detail)
      if (visible?.kind === "permission" && visible.req === detail.req) return
      next = { ...detail, host: true }
    }
    if (open?.kind === "elicitation") {
      if (visibleId !== id || !question)
        question = createHostQuestion(open, questions.get(open.requestId), t)
      if (visible?.kind === "askUser" && visible.request === question.request) return
      next = { kind: "askUser", requestId: question.key, request: question.request, host: true }
    } else question = undefined
    if (!next && !visible) return
    const previous = visibleId
    if (visible?.kind === "permission" && previous && previous !== id) {
      // A prompt restored after a failed abort or reply needs a fresh
      // identity. Input callbacks from its previous display can still run.
      const detail = permissions.get(previous)
      if (detail) permissions.set(previous, { ...detail, req: { ...detail.req } })
    }
    visible = next
    visibleId = id
    if (onPrompt) onPrompt(next)
    else {
      if (previous && previous !== id)
        dispatch({ type: "REMOTE_PERMISSION_RESOLVED", requestId: previous })
      if (next) dispatch({ type: "OVERLAY_OPEN", overlay: next })
    }
  }
  function resolve(id: string) {
    responding.add(id)
    reconcile()
  }
  function refresh() {
    // A confirmed transition replaces the optimistic claim. If the Host later
    // rolls it back to pending, the retained details are immediately usable.
    for (const d of confirmed.decisions) {
      if (d.status !== "pending") responding.delete(d.requestId)
      if (d.status !== "pending" && d.status !== "responding") {
        permissions.delete(d.requestId)
        questions.delete(d.requestId)
      }
    }
    reconcile()
  }

  const sends: PendingSend[] = []
  let turnId: string | undefined
  let owner: PendingSend | undefined
  let active = false
  let initialReplay = true
  let echo: string | undefined
  let text = ""
  let usage: UsageAction["usage"] | undefined
  let agentEnded: string | undefined
  const early: AgentEventEnvelope[] = []
  let incomplete = false
  let earlyOverflow = false
  let detached = false
  const unsubmitted = new Set<() => void>()
  let scheduled = 0
  let serial = Promise.resolve()
  let wake: (() => void) | undefined
  function projectFrame(envelope: AgentEventEnvelope) {
    // The Host derives startedAt from the start envelope. A reused id alone
    // does not make an older frame part of the new turn.
    if (confirmed.activeTurn && Date.parse(envelope.timestamp) < confirmed.activeTurn.startedAt)
      return
    const event = envelope.event
    if (
      !envelope.parentRunId &&
      ((event.kind === "lifecycle" && event.phase !== "started") ||
        (event.kind === "session-state" &&
          event.state !== "running" &&
          event.state !== "requires-action"))
    )
      agentEnded = envelope.turnId
    if (event.kind === "lifecycle" || event.kind === "failure") return
    if (event.kind === "user-input" && event.text === echo && owner) {
      echo = undefined
      return
    }
    for (const action of canonicalEnvelopeToActions(envelope, { autonomous: true })) {
      if (!envelope.parentRunId && action.type === "INFLIGHT_TEXT") text += action.delta
      if (!envelope.parentRunId && action.type === "SET_USAGE") usage = action.usage
      dispatch(action)
    }
  }
  const open = (prompt?: string) => {
    initialReplay = false
    active = true
    echo = prompt
    dispatch({
      type: "TURN_START",
      prompt: echo ?? "",
      ...(echo === undefined ? { echo: false } : {}),
    })
  }
  const resetTurn = () => {
    turnId = undefined
    owner = undefined
    text = ""
    usage = undefined
    agentEnded = undefined
    aborting = undefined
    incomplete = false
  }
  const delivery = () => {
    const send = sends[0]
    if (!send || confirmed.queue.some((item) => item.actionId === send.actionId)) return
    return confirmed.operations.find((op) => op.actionId === send.actionId)
  }
  const start = (id: string) => {
    if (turnId === id) return
    if (turnId) {
      // A gap may skip a settle and reveal the next active turn. Never
      // transfer the previous caller or its partial reply to that turn.
      const interrupted = { type: "TURN_ERROR", message: t("incompleteResult") } as const
      dispatch(interrupted)
      if (owner) sends.shift()?.finish(interrupted)
      resetTurn()
      active = false
    }
    if (!active) open()
    turnId = id
    // The shared reducer acknowledges and removes the delivered enqueue at
    // turn.started, or earlier for runtimes emitting explicit queue events.
    if (delivery()?.status === "acknowledged") owner = sends[0]
    incomplete ||= earlyOverflow
    earlyOverflow = false
    const pending = early.splice(0)
    for (const frame of pending) {
      if (frame.turnId === id) projectFrame(frame)
      else early.push(frame)
    }
  }
  const finish = (action: TuiAction, force = false) => {
    if (!active) return
    if (sends.length && !owner && !force) {
      // The local outbox can be ahead of the Host ledger. A different
      // client's turn, or a replay of the previous terminal snapshot, does
      // not settle the promise just because our id is absent from the queue.
      if (turnId) {
        dispatch(action)
        resetTurn()
        dispatch({ type: "TURN_START", prompt: "", echo: false })
      }
      return
    }
    resetTurn()
    active = false
    dispatch(action)
    sends.shift()?.finish(action)
    if (sends.length) open(sends[0]?.prompt)
    else {
      wake?.()
      wake = undefined
      onIdle?.()
    }
  }
  function fail(actionId: string, message: string) {
    if (sends[0]?.actionId !== actionId) return
    const action = { type: "TURN_ERROR", message } as const
    if (turnId && !owner) {
      // A refusal concerns our enqueue alone. Preserve the running turn's
      // stop target, transcript and idle boundary.
      sends.shift()?.finish(action)
      dispatch({ type: "NOTICE", severity: "error", message })
    } else finish(action, true)
  }
  const settle = (turn: string, errorCode?: string) => {
    if (turn === "completed")
      finish({
        type: "TURN_COMMIT",
        result: {
          text,
          messageId: turnId ?? sends[0]?.actionId ?? confirmed.sessionId,
          ...(usage ? { usage: incomplete ? { ...usage, incomplete: true } : usage } : {}),
          a2uiSurfaces: {},
          a2uiSurfaceOrder: [],
        },
      })
    else if (turn === "aborted") finish({ type: "TURN_ABORTED" })
    else finish({ type: "TURN_ERROR", message: errorCode ?? turn })
  }
  function end(action?: TuiAction) {
    detached = true
    for (const cancel of unsubmitted) cancel()
    unsubmitted.clear()
    if (active && action) dispatch(action)
    for (const send of sends.splice(0)) send.finish(action)
    active = false
    resetTurn()
    early.length = 0
    wake?.()
    wake = undefined
    confirmed = createEmptyHostStateSession("", "")
    reconcile()
  }
  function unavailable() {
    if (!active) dispatch({ type: "NOTICE", severity: "warn", message: t("unavailable") })
    end({ type: "TURN_ERROR", message: t("unavailable") })
    onUnavailable?.()
  }
  return {
    get turnId() {
      return turnId
    },
    get needsAgentReplay() {
      return active && !!turnId && agentEnded !== turnId
    },
    get busy() {
      return !detached && (active || scheduled > 0)
    },
    get permission() {
      return visible?.kind === "permission" ? visible : undefined
    },
    /** Close synchronously before the next key in the same terminal read. */
    beginAbort() {
      if (aborting || confirmed.turn === "stopping" || detached) return
      const token = Symbol()
      aborting = token
      reconcile()
      return () => {
        if (aborting !== token) return
        aborting = undefined
        reconcile()
      }
    },
    agentGap() {
      if (active) incomplete = true
    },
    get question() {
      return visible?.kind === "askUser" ? visible : undefined
    },
    resolve,
    release(id: string) {
      responding.delete(id)
      reconcile()
    },
    answer(request: AskUserRequest, answer: AskUserAnswer): AllowedHostStateIntent | undefined {
      if (!visibleId || question?.request !== request) return
      const response = question.answer(answer)
      if (response === undefined) {
        reconcile()
        return
      }
      const requestId = visibleId
      resolve(requestId)
      return { kind: "elicitation.respond", requestId, response }
    },
    /** Reserve the next outbox handoff synchronously, including commands
     * like /retry that do not pass through the composer's busy check. */
    serialize<T>(send: (handoff: () => void) => Promise<T>, cancel: () => void) {
      if (detached) {
        cancel()
        return Promise.resolve(null)
      }
      unsubmitted.add(cancel)
      const handoff = () => {
        unsubmitted.delete(cancel)
      }
      scheduled++
      const job = serial
        .then(async () => {
          while (active)
            await new Promise<void>((ready) => {
              wake = ready
            })
          return detached ? null : send(handoff)
        })
        .finally(() => {
          handoff()
          scheduled--
        })
      serial = job.then(
        () => undefined,
        () => undefined
      )
      return job
    },
    end,
    fail,
    begin(actionId: string, prompt: string) {
      return new Promise<TuiAction | undefined>((finish) => {
        sends.push({ actionId, prompt, finish })
        if (!active) open(prompt)
      })
    },
    snapshot(snapshot: HostStateSnapshot) {
      const state = snapshot.state
      if (state.kind !== "session" || detached) return
      if (generation !== undefined && generation !== snapshot.hostGeneration) return unavailable()
      if (snapshot.hostGeneration === generation && snapshot.revision <= revision) return
      if (state.tombstone) return unavailable()
      generation = snapshot.hostGeneration
      revision = snapshot.revision
      confirmed = state
      if (state.turn === "stopping") aborting = undefined
      responding.clear()
      const operation = delivery()
      if (state.activeTurn) start(state.activeTurn.turnId)
      if (operation && ["failed", "expired", "superseded"].includes(operation.status))
        fail(operation.actionId, operation.errorCode ?? operation.status)
      if (
        !state.activeTurn &&
        active &&
        ["completed", "aborted", "retryable-error", "fatal-error"].includes(state.turn)
      ) {
        if (operation?.status === "acknowledged" && !owner)
          finish({ type: "TURN_ERROR", message: t("incompleteResult") }, true)
        else {
          if (agentEnded !== turnId) incomplete = true
          settle(state.turn, state.turnErrorCode)
        }
      }
      refresh()
    },
    mutation(mutation: HostStateMutation) {
      if (detached || mutation.revision <= revision) return
      revision = mutation.revision
      confirmed = reduceHostStateMutation(confirmed, mutation)
      switch (mutation.kind) {
        case "session.tombstoned":
          return unavailable()
        case "operation.accepted":
          if (mutation.operation.kind === "turn.abort") aborting = undefined
          break
        case "turn.started":
          start(mutation.turnId)
          break
        case "turn.settled":
          settle(mutation.turn, mutation.errorCode)
          break
        case "runtime.changed":
          if (mutation.runtime !== "ready")
            finish({ type: "TURN_ERROR", message: mutation.runtime }, true)
          break
        case "message.dropped":
          fail(mutation.actionId, mutation.errorCode)
          break
      }
      refresh()
    },
    agent(envelope: AgentEventEnvelope) {
      if (detached) return
      const event = envelope.event
      if (event.kind === "permission-resolved" || event.kind === "elicitation-resolved")
        return resolve(event.requestId)
      if (event.kind === "elicitation-request") {
        questions.set(event.requestId, event)
        if (visibleId === event.requestId) question = undefined
        return reconcile()
      }
      if (event.kind === "permission-request") {
        if (!event.input) return
        for (const action of canonicalEnvelopeToActions(envelope, { autonomous: true })) {
          if (action.type === "OVERLAY_OPEN" && action.overlay.kind === "permission")
            permissions.set(event.requestId, action.overlay)
        }
        return reconcile()
      }
      if (initialReplay) {
        // An idle attachment can replay history before its first live turn.
        // These frames belong on screen, outside any new send's result.
        if (event.kind !== "lifecycle" && event.kind !== "failure")
          for (const action of canonicalEnvelopeToActions(envelope, { autonomous: true }))
            dispatch(action)
        return
      }
      if (turnId !== envelope.turnId) {
        if (early.length === MAX_EARLY_FRAMES) {
          early.shift()
          earlyOverflow = true
        }
        early.push(envelope)
        return
      }
      projectFrame(envelope)
    },
  }
}
