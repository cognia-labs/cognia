/**
 * Route an external agent's blocking decisions into the chat surface.
 *
 * The Composer's external branch streamed events through
 * `applyExternalAgentEventToParts`, which deliberately does NOT turn a
 * `permission_request` into a message part — its docstring says the caller
 * routes those "through dedicated UI channels (e.g. the existing
 * pendingApprovals store)". Nothing did. So on the chat surface an external
 * agent that asked for permission got no dialog and no answer: the adapter
 * waited until its own timeout and the turn stalled. The only working decision
 * UI lived on the External Agents manager page, which a user in the Composer is
 * not looking at.
 *
 * This matters most for Pi, whose native `edit` / `write` / `bash` calls are
 * intercepted by the bundled Cognia extension precisely so they can be asked
 * about (ADR-0119). Under `default` or `acceptEdits`, "ask" is the expected
 * verdict for those tools, so the unanswered path was the common path.
 *
 * The same is true of `elicitation_request` — the question a Pi `confirm` /
 * `select` / `input` / `editor` call arrives as. Both kinds are handled here,
 * but they ride different transports on purpose: an approval is a
 * `PendingApproval` and joins the chat store's existing per-session queue
 * (which already gives it the durable journal and the attention sorting),
 * while an elicitation carries a schema the chat store has no shape for and
 * lives in its own small store instead of widening a slice five call sites
 * deep.
 *
 * The shape here is the one the two existing in-renderer approval families
 * already use (`lib/skills/built-in/desktop-hitl.ts`,
 * `lib/voice/live/approval.ts`): a prefixed requestId that
 * `respondToApproval` recognises and resolves locally, and which must never
 * reach `approveTool` — there is no sidecar-side waiter for these, so
 * forwarding one would hang the dialog and leave the agent waiting anyway.
 *
 * `allow_always` gets the same treatment as the voice path, for the same
 * reason: `deriveAllowRuleFromApproval` writes rules the **sidecar** consumes,
 * and an external agent never talks to the sidecar. Persisting a grant there
 * would record the user's choice and then ignore it forever. Instead the
 * remembered choice is expressed in the protocol the agent actually speaks —
 * an `allow_always` option when the agent offers one, plus
 * `rememberChoice`/`scope` on the response.
 */

import type {
  AcpElicitationPropertySchema,
  AcpElicitationRequest,
  AcpElicitationResponse,
  AcpPermissionOption,
  AcpPermissionRequest,
  AcpPermissionResponse,
  ExternalAgentAsyncQuestionsEvent,
  ExternalAgentElicitationRequestEvent,
  ExternalAgentPermissionRequestEvent,
} from "@cognia/plugin-contract/types/agent/external-agent"
import type { PendingExternalElicitation } from "@/stores/agent/external-elicitation-store"
import type { ApprovalDecision, PendingApproval } from "@cognia/agent-config-types"

/**
 * Marks a requestId as belonging to an external agent session.
 * `respondToApproval` branches on this and answers the adapter directly.
 */
export const EXTERNAL_AGENT_APPROVAL_PREFIX = "external-agent:"

export function isExternalAgentApprovalRequestId(requestId: string): boolean {
  return requestId.startsWith(EXTERNAL_AGENT_APPROVAL_PREFIX)
}

/** Where an answer has to be delivered, captured when the request arrives. */
export interface ExternalApprovalTarget {
  /** The manager's agent id — `respondToPermission`'s first argument. */
  agentId: string
  /**
   * The agent's OWN session id, which is not the chat session id. The answer
   * goes to the session that asked, so a user switching panes mid-turn cannot
   * misroute it.
   */
  externalSessionId: string
  /** The id the adapter is waiting on (`request.requestId ?? request.id`). */
  responseRequestId: string
  /** The chat session whose pane shows the dialog; used only for cleanup. */
  chatSessionId: string
  options?: AcpPermissionOption[]
  requiresHumanApproval?: boolean
  /**
   * Set when the agent is running on a paired HOST rather than in this shell.
   *
   * The answer then cannot go through the local manager — there is no adapter
   * here to hand it to — so it travels as `external_agent_resolve_decision`
   * instead. Its presence is what the caller branches on; everything else about
   * the entry, including the dialog it renders, is identical.
   */
  remoteDecisionId?: string
}

const targets = new Map<string, ExternalApprovalTarget>()

/**
 * The chat-side requestId for one external request.
 *
 * The agent's own id is embedded rather than replaced by a random one so a
 * duplicate request (an adapter that re-emits after a reconnect) collapses onto
 * the same pending entry instead of stacking a second identical dialog.
 */
export function externalApprovalRequestId(agentId: string, responseRequestId: string): string {
  return `${EXTERNAL_AGENT_APPROVAL_PREFIX}${agentId}:${responseRequestId}`
}

/**
 * Pick the option id to send for a decision.
 *
 * ACP agents advertise their own option ids and some adapters require one; when
 * the agent offers no options at all the boolean `granted` carries the answer.
 * `allow_always` falls back to `allow_once` rather than to nothing: the user
 * asked to proceed, and losing the "always" nuance is better than losing the
 * approval.
 */
export function pickPermissionOptionId(
  decision: ApprovalDecision,
  options?: AcpPermissionOption[]
): string | undefined {
  if (!options?.length) return undefined
  const byKind = (kind: string) => options.find((opt) => opt.kind === kind)?.optionId

  if (decision === "deny") {
    return byKind("reject_once") ?? byKind("reject_always")
  }
  if (decision === "allow_always") {
    return byKind("allow_always") ?? byKind("allow_once")
  }
  // A default-marked allow is the agent's own recommendation; prefer it.
  const defaultAllow = options.find((opt) => opt.isDefault && opt.kind.startsWith("allow"))
  return defaultAllow?.optionId ?? byKind("allow_once") ?? byKind("allow_always")
}

/** The response to hand `respondToPermission` for a decision. */
export function toPermissionResponse(
  decision: ApprovalDecision,
  target: ExternalApprovalTarget
): AcpPermissionResponse {
  if (target.requiresHumanApproval && decision === "allow_always") decision = "allow"
  return {
    requestId: target.responseRequestId,
    granted: decision !== "deny",
    // Expressed in the agent's protocol, not in the sidecar ruleset the agent
    // cannot read. "session" rather than "always": a click in a chat pane is
    // consent for this conversation, and a persistent cross-session grant to a
    // third-party agent process should be a deliberate settings action.
    ...(decision === "allow_always" ? { rememberChoice: true, scope: "session" as const } : {}),
    optionId: target.requiresHumanApproval
      ? target.options?.find(
          (option) => option.kind === (decision === "deny" ? "reject_once" : "allow_once")
        )?.optionId
      : pickPermissionOptionId(decision, target.options),
  }
}

/**
 * The arguments the approval shows. The wire `rawInput` wins when it says
 * anything; an empty or missing one falls back to the adapter's recovered
 * `inputPreview` (Kimi Code streams its arguments as text and sends `rawInput`
 * only after the answer), so the dialog shows the command instead of `{}`.
 * Display only: permission rules read the real `rawInput`, never this.
 */
export function approvalInput(request: ExternalAgentPermissionRequestEvent["request"]) {
  const raw = request.rawInput
  if (raw && Object.keys(raw).length > 0) return raw
  return request.inputPreview ?? request.toolInfo?.parameters ?? raw ?? {}
}

/**
 * Build the chat-store entry for an incoming request, and remember where the
 * answer must go. Returns `null` when the event carries no usable id — an
 * approval with no id could never be answered, so surfacing a dialog for it
 * would be a dead end that blocks the pane.
 */
export function registerExternalApproval(params: {
  agentId: string
  chatSessionId: string
  event: ExternalAgentPermissionRequestEvent
  /** See `ExternalApprovalTarget.remoteDecisionId`. */
  remoteDecisionId?: string
}): PendingApproval | null {
  const { agentId, chatSessionId, event, remoteDecisionId } = params
  const request = event.request
  const responseRequestId = request.requestId || request.id
  if (!responseRequestId) return null

  const requestId = externalApprovalRequestId(agentId, responseRequestId)
  targets.set(requestId, {
    agentId,
    // `event.sessionId` is the agent's session; fall back to the request's own
    // copy before the chat id, which would be the wrong process entirely.
    externalSessionId: event.sessionId || request.sessionId || chatSessionId,
    responseRequestId,
    chatSessionId,
    options: request.options,
    ...(request.requiresHumanApproval ? { requiresHumanApproval: true } : {}),
    ...(remoteDecisionId ? { remoteDecisionId } : {}),
  })

  return {
    // The dialog is rendered per chat session, so this must be the CHAT id or
    // the card never appears in the pane the user is looking at.
    sessionId: chatSessionId,
    requestId,
    toolUseID: request.toolCallId ?? responseRequestId,
    toolName: request.toolInfo?.name ?? "unknown",
    input: approvalInput(request),
    title: request.title,
    displayName: request.toolInfo?.name,
    description: request.toolInfo?.description ?? request.reason,
    status: "pending",
    ...(request.requiresHumanApproval
      ? {
          requiresPerCallApproval: true,
          suppressAlwaysAllowRule: true,
        }
      : {}),
  }
}

/** The recorded target for a chat-side requestId, if it is still pending. */
export function getExternalApprovalTarget(requestId: string): ExternalApprovalTarget | undefined {
  return targets.get(requestId)
}

/**
 * Record where an `async_questions` card's answer must go, when the event
 * backs a pending server request (`event.requestId`, Codex `requestUserInput`
 * with `isBlocking: false`). No `PendingApproval` is pushed — the inline card
 * IS the surface — but the target shares the registry so the answer lands on
 * the same channel an approval card would have used.
 *
 * Returns the chat-side requestId the card stores on its part data, or `null`
 * when the event carries nothing to answer with (a plain `delivery:"async"`
 * message — those are answered by an ordinary user turn instead).
 */
export function registerExternalQuestionTarget(params: {
  agentId: string
  chatSessionId: string
  event: ExternalAgentAsyncQuestionsEvent
  /** See `ExternalApprovalTarget.remoteDecisionId`. */
  remoteDecisionId?: string
}): string | null {
  const { agentId, chatSessionId, event, remoteDecisionId } = params
  if (!event.requestId) return null
  const requestId = externalApprovalRequestId(agentId, event.requestId)
  targets.set(requestId, {
    agentId,
    externalSessionId: event.sessionId || chatSessionId,
    responseRequestId: event.requestId,
    chatSessionId,
    ...(remoteDecisionId ? { remoteDecisionId } : {}),
  })
  return requestId
}

/**
 * Answer one RPC-backed async question. `answers` is `questionId → texts`
 * (the `requestUserInput` response shape); `granted: true` keeps the wire
 * reply on the answered path rather than the denied one.
 *
 * Resolves the WHOLE request — `requestUserInput` takes a single `{answers}`
 * reply covering every question it asked — so once one answer lands the card
 * is settled and remaining questions can only be read, not answered.
 *
 * Returns false when the id is unknown (already resolved elsewhere, or the
 * session ended); the card then marks itself closed rather than reporting a
 * send failure for an answer that could never have arrived.
 */
export async function resolveExternalQuestion(
  requestId: string,
  answers: Record<string, string[]>
): Promise<boolean> {
  const target = targets.get(requestId)
  if (!target) return false
  const response: AcpPermissionResponse = {
    requestId: target.responseRequestId,
    granted: true,
    answers,
  }
  if (target.remoteDecisionId) {
    const { resolveRemoteAnswers, remoteExternalDecisionOrigin } =
      await import("../runtimes/remote/remote-run-client")
    const outcome = await resolveRemoteAnswers(
      target.remoteDecisionId,
      answers,
      "allow",
      remoteExternalDecisionOrigin(target.remoteDecisionId)
    )
    if (!outcome.resolved && outcome.reason === "wrong-device") {
      throw new Error("This device is not the one that was asked.")
    }
    targets.delete(requestId)
    return outcome.resolved
  }
  const { getExternalAgentManager } = await import("../manager")
  await getExternalAgentManager().respondToPermission(
    target.agentId,
    target.externalSessionId,
    response
  )
  targets.delete(requestId)
  return true
}

/**
 * Answer one external approval. Returns false when the id is unknown here, or
 * when `respond` reports that the runtime no longer held the request (a paired
 * Host that already denied it on expiry, or whose run settled): the answer was
 * not applied, so the caller records no decision and sends no follow-up. A
 * `respond` that throws leaves the target in place for a retry.
 */
export async function resolveExternalApproval(
  requestId: string,
  decision: ApprovalDecision,
  respond: (
    agentId: string,
    sessionId: string,
    response: AcpPermissionResponse
  ) => Promise<boolean | void>
): Promise<boolean> {
  const target = targets.get(requestId)
  if (!target) return false
  const applied = await respond(
    target.agentId,
    target.externalSessionId,
    toPermissionResponse(decision, target)
  )
  targets.delete(requestId)
  return applied !== false
}

/**
 * Answer one external approval wherever its agent runs: a host-run agent has
 * no adapter in this shell, so the answer goes back as an RPC; a local one
 * goes to the manager's adapter. Same contract as
 * {@link resolveExternalApproval}: false when the answer was not applied.
 * Throws when a paired Host says another device was asked.
 */
export async function deliverExternalApproval(
  requestId: string,
  decision: ApprovalDecision
): Promise<boolean> {
  const remoteDecisionId = targets.get(requestId)?.remoteDecisionId
  return resolveExternalApproval(
    requestId,
    decision,
    remoteDecisionId
      ? async () => {
          const { resolveRemotePermission } = await import("../runtimes/remote/remote-run-client")
          const outcome = await resolveRemotePermission(remoteDecisionId, decision)
          // `wrong-device` cannot happen for the client that started the run.
          // `unknown` means the host already decided (the 120s auto-deny, or
          // the run settled): this answer was not applied (audit F3).
          if (!outcome.resolved && outcome.reason === "wrong-device") {
            throw new Error("This device is not the one that was asked.")
          }
          return outcome.resolved
        }
      : async (agentId, agentSessionId, response) => {
          const { getExternalAgentManager } = await import("../manager")
          await getExternalAgentManager().respondToPermission(agentId, agentSessionId, response)
        }
  )
}

/**
 * Drop every pending target for a chat session.
 *
 * Called when a turn ends or a session closes: the adapter's waiter is gone, so
 * an entry left behind would be an unanswerable dialog pinned over the pane.
 * Returns the chat-side request ids so the caller can clear the store entries
 * it pushed.
 */
export function releaseExternalApprovals(
  chatSessionId: string,
  shouldRelease?: (decisionId: string) => boolean
): string[] {
  const released: string[] = []
  for (const [requestId, target] of targets) {
    if (target.chatSessionId !== chatSessionId) continue
    if (shouldRelease && (!target.remoteDecisionId || !shouldRelease(target.remoteDecisionId)))
      continue
    released.push(requestId)
    targets.delete(requestId)
  }
  return released
}

/** Test seam: forget every registration. */
export function __resetExternalApprovalsForTests(): void {
  targets.clear()
}

// ---- Structured user-input / MCP elicitation permission requests -----------

interface StructuredUserInputOption {
  label: string
  description?: string
  preview?: string
}

interface StructuredUserInputQuestion {
  id: string
  prompt: string
  header?: string
  options: StructuredUserInputOption[]
  isOther: boolean
  multiple: boolean
  secret: boolean
  required: boolean
}

function parseStructuredUserInputQuestions(
  request: AcpPermissionRequest
): StructuredUserInputQuestion[] | null {
  const raw = request.metadata?.codexUserInput as { questions?: unknown } | undefined
  if (!Array.isArray(raw?.questions) || raw.questions.length === 0) return null
  const parsed: StructuredUserInputQuestion[] = []
  for (const item of raw.questions) {
    if (!item || typeof item !== "object") return null
    const q = item as {
      id?: unknown
      header?: unknown
      question?: unknown
      title?: unknown
      options?: unknown
      isOther?: unknown
      multiple?: unknown
      isSecret?: unknown
      secret?: unknown
      required?: unknown
    }
    if (typeof q.id !== "string" || !q.id) return null
    const options: StructuredUserInputOption[] = Array.isArray(q.options)
      ? q.options.flatMap((entry) => {
          if (typeof entry === "string" && entry) return [{ label: entry }]
          if (entry && typeof entry === "object") {
            const option = entry as { label?: unknown; description?: unknown; preview?: unknown }
            if (typeof option.label === "string" && option.label) {
              return [
                {
                  label: option.label,
                  ...(typeof option.description === "string"
                    ? { description: option.description }
                    : {}),
                  ...(typeof option.preview === "string" ? { preview: option.preview } : {}),
                },
              ]
            }
          }
          return []
        })
      : []
    const prompt =
      (typeof q.question === "string" && q.question) ||
      (typeof q.header === "string" && q.header) ||
      (typeof q.title === "string" && q.title) ||
      q.id
    parsed.push({
      id: q.id,
      prompt,
      ...(typeof q.header === "string" && q.header ? { header: q.header } : {}),
      options,
      isOther: q.isOther !== false,
      multiple: q.multiple === true,
      secret: q.isSecret === true || q.secret === true,
      required: q.required !== false,
    })
  }
  return parsed.length > 0 ? parsed : null
}

/**
 * True when a `permission_request` carries structured user-input questions
 * (Codex blocking `requestUserInput`, Codex MCP elicitation forms, or OpenCode
 * `question.*`) rather than an approve/deny tool capability ask.
 */
export function hasStructuredUserInput(request: AcpPermissionRequest | undefined): boolean {
  return Boolean(request && parseStructuredUserInputQuestions(request))
}

/**
 * Project a structured `permission_request` (`metadata.codexUserInput`) onto
 * the elicitation dialog store so free-text, secret, single/multi-select and
 * MCP multi-field forms render with full inputs and reply with `{ answers }`.
 */
export function registerExternalUserInputPermission(params: {
  agentId: string
  chatSessionId: string
  event: ExternalAgentPermissionRequestEvent
  remoteDecisionId?: string
  /** Set when the paired Host lacks `external_agent_resolve_decision_answers`. */
  hostAnswersUnsupported?: boolean
}): PendingExternalElicitation | null {
  const { agentId, chatSessionId, event, remoteDecisionId, hostAnswersUnsupported } = params
  const request = event.request
  const responseRequestId = request.requestId || request.id
  if (!responseRequestId) return null
  const questions = parseStructuredUserInputQuestions(request)
  if (!questions) return null

  const mcpMeta = request.metadata?.codexMcpElicitation as
    | {
        fields?: Record<
          string,
          {
            type?: string
            required?: boolean
            minimum?: number
            maximum?: number
            minLength?: number
            maxLength?: number
            minItems?: number
            maxItems?: number
            format?: string
            defaultValue?: unknown
          }
        >
      }
    | undefined
  const mcpFields = mcpMeta?.fields

  const properties: Record<string, AcpElicitationPropertySchema> = {}
  const propertyOrder: string[] = []
  const required: string[] = []
  const choiceOrText: Array<{
    id: string
    notesField?: string
    question: string
    required: boolean
    options: StructuredUserInputOption[]
  }> = []
  const targetQuestions: NonNullable<
    PendingExternalElicitation["permissionAnswerTarget"]
  >["questions"] = []

  for (const q of questions) {
    const label = q.header && q.header !== q.prompt ? `${q.header}: ${q.prompt}` : q.prompt
    const hasChoices = q.options.length > 0
    const usesChoiceOrText = hasChoices && q.isOther
    const notesField = usesChoiceOrText ? `${q.id}__other` : undefined
    const mcpField = mcpFields?.[q.id]

    if (hasChoices && q.multiple) {
      properties[q.id] = {
        type: "array",
        title: label,
        ...(typeof mcpField?.minItems === "number" ? { minItems: mcpField.minItems } : {}),
        ...(typeof mcpField?.maxItems === "number" ? { maxItems: mcpField.maxItems } : {}),
        ...(Array.isArray(mcpField?.defaultValue)
          ? { default: mcpField.defaultValue as string[] }
          : {}),
        items: {
          type: "string",
          oneOf: q.options.map((opt) => ({ const: opt.label, title: opt.label })),
        },
      }
    } else if (hasChoices) {
      const defaultStr =
        typeof mcpField?.defaultValue === "boolean"
          ? mcpField.defaultValue
            ? "true"
            : "false"
          : typeof mcpField?.defaultValue === "string"
            ? mcpField.defaultValue
            : undefined
      properties[q.id] = {
        type: "string",
        title: label,
        ...(defaultStr !== undefined ? { default: defaultStr } : {}),
        oneOf: q.options.map((opt) => ({ const: opt.label, title: opt.label })),
      }
    } else {
      const fieldType =
        mcpField?.type === "integer"
          ? ("integer" as const)
          : mcpField?.type === "number"
            ? ("number" as const)
            : ("string" as const)
      properties[q.id] = {
        type: fieldType,
        title: label,
        ...(q.secret ? { writeOnly: true } : {}),
        ...(typeof mcpField?.minimum === "number" ? { minimum: mcpField.minimum } : {}),
        ...(typeof mcpField?.maximum === "number" ? { maximum: mcpField.maximum } : {}),
        ...(typeof mcpField?.minLength === "number" ? { minLength: mcpField.minLength } : {}),
        ...(typeof mcpField?.maxLength === "number" ? { maxLength: mcpField.maxLength } : {}),
        ...(typeof mcpField?.format === "string" ? { format: mcpField.format } : {}),
        ...(typeof mcpField?.defaultValue === "string" || typeof mcpField?.defaultValue === "number"
          ? { default: mcpField.defaultValue }
          : {}),
      }
    }
    propertyOrder.push(q.id)

    if (notesField) {
      properties[notesField] = {
        type: "string",
        title: label,
        ...(q.secret ? { writeOnly: true } : {}),
      }
      propertyOrder.push(notesField)
      choiceOrText.push({
        id: q.id,
        notesField,
        question: q.prompt,
        required: q.required,
        options: q.options,
      })
    } else {
      if (hasChoices && q.options.some((opt) => opt.description || opt.preview)) {
        choiceOrText.push({
          id: q.id,
          question: q.prompt,
          required: q.required,
          options: q.options,
        })
      }
      if (q.required) required.push(q.id)
    }

    targetQuestions.push({
      id: q.id,
      ...(notesField ? { notesField } : {}),
      ...(q.multiple ? { multiple: true } : {}),
    })
  }

  const message = request.title || questions[0]?.prompt || "Input requested"
  const meta: Record<string, unknown> = {}
  if (choiceOrText.length > 0) meta.userInput = { questions: choiceOrText }
  if (mcpMeta) meta.mcpElicitation = true

  const elicitationRequest: AcpElicitationRequest = {
    id: responseRequestId,
    elicitationId: responseRequestId,
    mode: "form",
    message,
    requestedSchema: {
      type: "object",
      ...(request.title ? { title: request.title } : {}),
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
    propertyOrder,
    raw: request as unknown as Record<string, unknown>,
    ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
  }

  return {
    chatSessionId,
    agentId,
    request: elicitationRequest,
    ...(remoteDecisionId ? { remoteDecisionId } : {}),
    ...(hostAnswersUnsupported ? { hostAnswersUnsupported: true } : {}),
    permissionAnswerTarget: {
      externalSessionId: event.sessionId || request.sessionId || chatSessionId,
      responseRequestId,
      questions: targetQuestions,
    },
  }
}

/** Convert submitted `ElicitationForm` values back into Codex/OpenCode `answers`. */
export function extractPermissionAnswersFromElicitation(
  target: NonNullable<PendingExternalElicitation["permissionAnswerTarget"]>,
  content: AcpElicitationResponse["content"]
): Record<string, string[]> {
  const answers: Record<string, string[]> = {}
  const values = content ?? {}
  for (const q of target.questions) {
    const rawValue = values[q.id]
    const rawNotes = q.notesField ? values[q.notesField] : undefined
    const notes = typeof rawNotes === "string" ? rawNotes.trim() : ""

    if (q.multiple) {
      const selected = Array.isArray(rawValue)
        ? rawValue.filter((item): item is string => typeof item === "string" && item.length > 0)
        : []
      const combined = notes ? [...selected, notes] : selected
      if (combined.length > 0) answers[q.id] = combined
      continue
    }

    if (notes) {
      answers[q.id] = [notes]
      continue
    }

    if (typeof rawValue === "boolean") {
      answers[q.id] = [rawValue ? "true" : "false"]
    } else if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
      answers[q.id] = [String(rawValue)]
    } else if (typeof rawValue === "string" && rawValue.trim().length > 0) {
      answers[q.id] = [rawValue]
    }
  }
  return answers
}

// ---- Elicitations ----------------------------------------------------------

/**
 * Record a question and return the entry the pane should render, or `null`
 * when the request carries no id to answer with.
 *
 * Unlike an approval this needs no id rewriting: the elicitation dialog is a
 * dedicated component reading a dedicated store, so nothing has to distinguish
 * these ids from the sidecar's.
 */
export function registerExternalElicitation(params: {
  agentId: string
  chatSessionId: string
  event: ExternalAgentElicitationRequestEvent
  /** See `ExternalApprovalTarget.remoteDecisionId`. */
  remoteDecisionId?: string
}): PendingExternalElicitation | null {
  const { agentId, chatSessionId, event, remoteDecisionId } = params
  if (!event.request?.id) return null
  return {
    chatSessionId,
    agentId,
    request: event.request,
    ...(remoteDecisionId ? { remoteDecisionId } : {}),
  }
}

/**
 * Answer one question.
 *
 * A dismissal is a `cancel`, never a `decline` — the agent reads decline as a
 * deliberate "no" and cancel as "the user walked away". The dialog already
 * makes that distinction; this only has to preserve it.
 */
export async function resolveExternalElicitation(
  entry: PendingExternalElicitation,
  response: AcpElicitationResponse,
  respond: (agentId: string, response: AcpElicitationResponse) => Promise<void>
): Promise<void> {
  await respond(entry.agentId, response)
}

/**
 * Deliver one answer to wherever the agent actually is.
 *
 * Both shells that render the dialog call this instead of reaching for the
 * manager themselves: the branch is one fact — is this agent in this process
 * or on a paired host — and having it in two places is how the two shells
 * would eventually disagree.
 *
 * Lifecycle cleanup stays best effort: the agent may already be gone. Explicit
 * user responses opt into strict delivery so the UI keeps the question and
 * answer available when transport fails.
 *
 * Resolves `false` when a paired Host no longer holds the question (it expired
 * and was cancelled there, or the run settled): the answer was not applied and
 * no retry can apply it, so the caller takes the question down instead of
 * keeping a dialog that can only fail again.
 */
export async function deliverExternalElicitation(
  entry: PendingExternalElicitation,
  response: AcpElicitationResponse,
  options: { strict?: boolean } = {}
): Promise<boolean> {
  try {
    if (entry.permissionAnswerTarget) {
      const target = entry.permissionAnswerTarget
      const accepted = response.action === "accept"
      const answers = accepted
        ? extractPermissionAnswersFromElicitation(target, response.content)
        : undefined
      if (entry.remoteDecisionId) {
        const { resolveRemoteAnswers, resolveRemotePermission, remoteExternalDecisionOrigin } =
          await import("../runtimes/remote/remote-run-client")
        const origin = remoteExternalDecisionOrigin(entry.remoteDecisionId)
        const outcome = accepted
          ? await resolveRemoteAnswers(entry.remoteDecisionId, answers ?? {}, "allow", origin)
          : await resolveRemotePermission(entry.remoteDecisionId, "deny", origin)
        if (outcome.resolved) return true
        if (options.strict && outcome.reason === "wrong-device") {
          throw new Error(`External elicitation response was not accepted: ${outcome.reason}`)
        }
        return false
      }
      const { getExternalAgentManager } = await import("../manager")
      await getExternalAgentManager().respondToPermission(entry.agentId, target.externalSessionId, {
        requestId: target.responseRequestId,
        granted: accepted,
        ...(accepted && answers ? { answers } : {}),
      })
      return true
    }
    if (entry.remoteDecisionId) {
      const { resolveRemoteElicitation, remoteExternalDecisionOrigin } =
        await import("../runtimes/remote/remote-run-client")
      const outcome = await resolveRemoteElicitation(
        entry.remoteDecisionId,
        response,
        remoteExternalDecisionOrigin(entry.remoteDecisionId)
      )
      if (outcome.resolved) return true
      if (options.strict && outcome.reason === "wrong-device") {
        throw new Error(`External elicitation response was not accepted: ${outcome.reason}`)
      }
      return false
    }
    const { getExternalAgentManager } = await import("../manager")
    await getExternalAgentManager().respondToElicitation(entry.agentId, response)
    return true
  } catch (error) {
    if (options.strict) throw error
    return false
  }
}

/**
 * The response to send when a turn ends with a question still on screen.
 *
 * `cancel` rather than `decline` for the same reason as a dismissal: the user
 * never answered. Sent on a best-effort basis — the adapter is usually already
 * gone, which is why the caller ignores the failure.
 */
export function elicitationCancelResponse(
  entry: PendingExternalElicitation
): AcpElicitationResponse {
  return { requestId: entry.request.id, action: "cancel" }
}
