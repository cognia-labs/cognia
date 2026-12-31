/**
 * One external-agent turn, read from its events the same way everywhere.
 *
 * What the agent answered, which tools it ran, what it spent and how the turn
 * ended were each worked out separately by the collect-all `execute()`, the
 * manager's streaming path and the paired client, and the three disagreed.
 */

import type {
  AcpContentBlock,
  AcpStopReason,
  ExternalAgentEvent,
  ExternalAgentResult,
  ExternalAgentTaskPause,
  ExternalAgentTokenUsage,
} from "@cognia/agent-contracts/external-agent"

/**
 * Fold a context-window `usage_update` into the running usage.
 *
 * The protocol reports OCCUPANCY (`used` / `size`) and a cumulative cost, not a
 * prompt/completion split — see `canonical-contract.ts`. So `used` becomes
 * `contextTokens`, `size` becomes the window, and `totalTokens` is only filled
 * when nothing better has arrived: overwriting a real breakdown with an
 * occupancy figure would silently halve a caller's token accounting.
 *
 * Agents that DO report accounting (Devin's `cognition.ai/*` usage meta) attach
 * a turn-relative `tokenUsage` — those figures win outright: each observation
 * is cumulative-within-the-turn, so the latest replaces rather than sums.
 */
export function foldUsageUpdate(
  current: ExternalAgentTokenUsage | undefined,
  event: {
    used: number
    size: number
    cost?: { amount: number; currency: string } | null
    usageScope?: "session_context"
    tokenUsage?: ExternalAgentTokenUsage
  }
): ExternalAgentTokenUsage {
  const base: ExternalAgentTokenUsage = current ?? {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  }
  const live = event.tokenUsage
  const sessionContextOnly = event.usageScope === "session_context"
  const totalTokens = live?.totalTokens ?? base.totalTokens
  return {
    ...base,
    promptTokens: live?.promptTokens ?? base.promptTokens,
    completionTokens: live?.completionTokens ?? base.completionTokens,
    totalTokens: !sessionContextOnly && totalTokens === 0 ? event.used : totalTokens,
    ...(live?.reasoningTokens === undefined ? {} : { reasoningTokens: live.reasoningTokens }),
    ...(live?.cacheReadTokens === undefined ? {} : { cacheReadTokens: live.cacheReadTokens }),
    ...(live?.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: live.cacheWriteTokens }),
    contextTokens: event.used,
    ...(event.size > 0 ? { modelContextWindow: event.size } : {}),
    // `event.cost` is the CUMULATIVE session figure; a per-turn delta carried
    // by the vendor tokenUsage wins over it for turn accounting. When the
    // producer marks `usageScope: "session_context"`, cumulative session cost
    // stays out of turn spend altogether.
    ...(!sessionContextOnly && event.cost
      ? { providerCost: { amount: event.cost.amount, currency: event.cost.currency } }
      : {}),
    ...(live?.providerCost === undefined ? {} : { providerCost: live.providerCost }),
  }
}

/**
 * The turn's usage: the terminal figure when there is one, otherwise the last
 * streamed one.
 *
 * Not a deep merge. When `done` reports usage it is the adapter's final,
 * authoritative accounting and must not be diluted by an earlier partial —
 * except for the two fields `done` structurally cannot carry on some adapters
 * (the live context window, and a provider-reported cost that only ever
 * arrives on a `usage_update`), which are carried forward when the final
 * figure is silent about them.
 */
export function mergeTurnUsage(
  final: ExternalAgentTokenUsage | undefined,
  streamed: ExternalAgentTokenUsage | undefined
): ExternalAgentTokenUsage | undefined {
  if (!final) return streamed
  if (!streamed) return final
  return {
    ...final,
    ...(final.contextTokens === undefined && streamed.contextTokens !== undefined
      ? { contextTokens: streamed.contextTokens }
      : {}),
    ...(final.modelContextWindow === undefined && streamed.modelContextWindow !== undefined
      ? { modelContextWindow: streamed.modelContextWindow }
      : {}),
    ...(final.providerCost === undefined && streamed.providerCost !== undefined
      ? { providerCost: streamed.providerCost }
      : {}),
  }
}

/**
 * One turn's token usage, read from its events the same way everywhere: the
 * host's collect-all `execute()`, the external manager's streaming path and a
 * run budget all settle on {@link TurnUsageTracker.current}.
 *
 * `usage_update` and `message_end` are the running figure, `done` the
 * authoritative final one; {@link mergeTurnUsage} combines them.
 */
export interface TurnUsageTracker {
  /** Fold one event in. True when the turn's figure changed. */
  observe(event: ExternalAgentEvent): boolean
  current(): ExternalAgentTokenUsage | undefined
}

export function createTurnUsageTracker(): TurnUsageTracker {
  let finalUsage: ExternalAgentTokenUsage | undefined
  let streamedUsage: ExternalAgentTokenUsage | undefined
  let sessionContext: { contextTokens: number; modelContextWindow?: number } | undefined
  return {
    observe(event) {
      switch (event.type) {
        case "usage_update":
          if (event.usageScope === "session_context" && !event.tokenUsage) {
            // Occupancy & cumulative session cost stay in the session gauge and
            // must not fabricate turn token or cost spend.
            sessionContext = {
              contextTokens: event.used,
              ...(event.size > 0 ? { modelContextWindow: event.size } : {}),
            }
            return false
          }
          // A context-window report. It carries occupancy rather than a
          // prompt/completion split, so it can only FILL what nothing else
          // has said — never overwrite a real breakdown with zeros.
          streamedUsage = foldUsageUpdate(streamedUsage, event)
          return true
        case "message_end":
          // Folded, not assigned. `message_end` carries a prompt/completion
          // breakdown and, on several adapters, nothing else — so replacing
          // outright discards the live context window and the provider cost a
          // preceding `usage_update` had already established.
          if (!event.tokenUsage) return false
          streamedUsage = mergeTurnUsage(event.tokenUsage, streamedUsage)
          return true
        case "done":
          if (!event.tokenUsage) return false
          finalUsage = event.tokenUsage
          return true
        default:
          return false
      }
    },
    current() {
      const resolved = mergeTurnUsage(finalUsage, streamedUsage)
      if (!resolved || !sessionContext) return resolved
      return {
        ...resolved,
        ...(resolved.contextTokens === undefined
          ? { contextTokens: sessionContext.contextTokens }
          : {}),
        ...(resolved.modelContextWindow === undefined &&
        sessionContext.modelContextWindow !== undefined
          ? { modelContextWindow: sessionContext.modelContextWindow }
          : {}),
      }
    },
  }
}

export type TurnOutcomeStatus =
  "completed" | "paused" | "failed" | "cancelled" | "timed_out" | "incomplete"

/** How a turn ended. Only `completed` and `paused` are successful. */
export interface TurnOutcome {
  status: TurnOutcomeStatus
  success: boolean
  error?: string
  errorCode?: string
  stopReason?: AcpStopReason
  taskPause?: ExternalAgentTaskPause
}

/**
 * The stream ended without a terminal frame. The agent took the prompt and may
 * have finished it, so nobody may send it again on their own.
 */
export const TURN_INCOMPLETE_ERROR_CODE = "turn_incomplete"

/** The owner stopped the turn, and the agent did not say that its work ended. */
export const TURN_STOP_UNCONFIRMED_ERROR_CODE = "turn_stop_unconfirmed"

/** The prompt went out and nothing says whether the agent took it. */
export const TURN_DELIVERY_UNCERTAIN_ERROR_CODE = "turn_delivery_uncertain"

/**
 * Whether a failed turn (its result or what it threw) may have run although it
 * failed. Such a turn is reported, never sent again or handed to another
 * engine. {@link provesPromptAccepted} answers the same question from the
 * events the agent did send.
 */
export function isDeliveryUncertain(failure: unknown): boolean {
  if (typeof failure !== "object" || failure === null) return false
  const { deliveryUncertain, errorCode, code, message } = failure as Record<string, unknown>
  return (
    deliveryUncertain === true ||
    [errorCode, code].some(
      (value) =>
        value === TURN_DELIVERY_UNCERTAIN_ERROR_CODE || value === TURN_INCOMPLETE_ERROR_CODE
    ) ||
    (typeof message === "string" &&
      message.toLowerCase().includes(TURN_DELIVERY_UNCERTAIN_ERROR_CODE))
  )
}

/**
 * Events an agent can send without having taken the prompt: what it says about
 * its session, its input queue and itself, and an ending that carries nothing.
 */
const EVENTS_BEFORE_ACCEPTANCE: ReadonlySet<ExternalAgentEvent["type"]> = new Set([
  "session_start",
  "session_info_update",
  "commands_update",
  "config_options_update",
  "mode_update",
  "extension_ui_update",
  "input_queue_cleared",
  "nes_suggestion",
  "nes_closed",
  "hook_fire",
  "permission_response",
  "elicitation_complete",
  "error",
])

/**
 * Whether this event shows that the agent took the prompt. From then on the
 * same work may run twice if anyone sends the prompt again, to this agent or
 * to another engine, so nobody does so on their own.
 *
 * Everything counts unless it is known not to. The other way round, an event
 * type nobody thought of (a new kind of output) read as "nothing happened yet"
 * and the prompt went out a second time.
 */
export function provesPromptAccepted(event: ExternalAgentEvent): boolean {
  switch (event.type) {
    case "done":
      return (
        (event.tokenUsage?.totalTokens ?? 0) > 0 ||
        (event.success && event.stopReason !== undefined) ||
        // The agent's own id for this turn: it began one.
        event.nativeTurnId !== undefined ||
        event.taskPause !== undefined
      )
    case "session_end":
      return false
    case "usage_update":
      // Occupancy of the session as it stood says nothing about this turn.
      return event.usageScope !== "session_context" || event.tokenUsage !== undefined
    default:
      return !EVENTS_BEFORE_ACCEPTANCE.has(event.type)
  }
}

export interface TurnAccumulator {
  observe(event: ExternalAgentEvent): void
  /** Whether the agent has reported the end of the turn, however it went. */
  readonly ended: boolean
  /** Assistant-visible text: no user echo, no reasoning. */
  readonly text: string
  readonly thinking: string
  /** Assistant media blocks, then the latest snapshot of each artifact. */
  mediaBlocks(): AcpContentBlock[]
  toolCalls(): ExternalAgentResult["toolCalls"]
  usage(): ExternalAgentTokenUsage | undefined
  /** Read once the stream has ended: before that, a live turn reads as incomplete. */
  outcome(): TurnOutcome
}

type AccumulatedToolCall = ExternalAgentResult["toolCalls"][number]

export function createTurnAccumulator(): TurnAccumulator {
  let text = ""
  let thinking = ""
  const blocks: AcpContentBlock[] = []
  const artifacts = new Map<string, AcpContentBlock[]>()
  const tools = new Map<string, AccumulatedToolCall>()
  const usage = createTurnUsageTracker()

  let error: { message: string; recoverable: boolean } | undefined
  let errorCode: string | undefined
  // Whether the agent went on after the last error it reported.
  let continuedAfterError = false
  let terminal: { status: "completed" | "failed" | "cancelled" | "timed_out" } | undefined
  let stopReason: AcpStopReason | undefined
  let taskPause: ExternalAgentTaskPause | undefined

  const hasOutput = () =>
    text !== "" || blocks.length > 0 || [...artifacts.values()].some((held) => held.length > 0)

  const append = (chunk: string) => {
    if (!chunk) return
    text += chunk
    continuedAfterError = true
  }

  // An adapter may announce one call several times while it settles its input
  // (OpenCode: pending, running, completed), so a call is keyed by its id.
  const tool = (id: string, name: string): AccumulatedToolCall => {
    let call = tools.get(id)
    if (!call) {
      call = { id, name, input: {}, status: "pending" }
      tools.set(id, call)
    }
    return call
  }

  return {
    observe(event) {
      usage.observe(event)
      switch (event.type) {
        case "artifact_update":
          artifacts.set(event.artifactId, event.blocks)
          if (event.blocks.length > 0) continuedAfterError = true
          break
        case "content_block_start":
        case "content_block_delta":
          if (event.role === "user") break
          if (event.channel === "thought") {
            if (event.block.type === "text") thinking += event.block.text
          } else if (event.block.type === "text") {
            append(event.block.text)
          } else {
            blocks.push(event.block)
            continuedAfterError = true
          }
          break
        case "message_delta":
          if (event.role === "user") break
          if (event.delta.type === "text") append(event.delta.text)
          else if (event.delta.type === "thinking") thinking += event.delta.text
          break
        case "thinking":
          thinking += event.thinking
          break
        case "tool_use_start": {
          const known = tools.has(event.toolUseId)
          const call = tool(event.toolUseId, event.toolName)
          if (event.rawInput) call.input = event.rawInput
          if (!known) continuedAfterError = true
          break
        }
        case "tool_use_end": {
          const call = tools.get(event.toolUseId)
          if (call) call.input = event.input
          break
        }
        case "tool_result": {
          const call = tools.get(event.toolUseId)
          if (!call) break
          call.result = event.result
          call.status = event.isError ? "error" : "completed"
          if (event.isError) {
            call.error =
              typeof event.result === "string" ? event.result : JSON.stringify(event.result)
          } else {
            delete call.error
          }
          break
        }
        case "error":
          error = { message: event.error, recoverable: event.recoverable === true }
          if (event.code) errorCode = event.code
          continuedAfterError = false
          break
        case "done":
          if (event.stopReason) stopReason = event.stopReason
          if (event.taskPause) taskPause = event.taskPause
          terminal = {
            status:
              event.stopReason === "cancelled"
                ? "cancelled"
                : event.success
                  ? "completed"
                  : "failed",
          }
          break
        case "session_end":
          // The session closing after its turn settled says nothing new.
          if (terminal) break
          if (event.error && !error) error = { message: event.error, recoverable: false }
          if (event.reason === "cancelled") stopReason = "cancelled"
          terminal = {
            status:
              event.reason === "cancelled"
                ? "cancelled"
                : event.reason === "timeout"
                  ? "timed_out"
                  : event.reason === "completed"
                    ? "completed"
                    : "failed",
          }
          break
      }
    },
    get ended() {
      return terminal !== undefined
    },
    get text() {
      return text
    },
    get thinking() {
      return thinking
    },
    mediaBlocks: () => [...blocks, ...[...artifacts.values()].flat()],
    toolCalls: () => [...tools.values()],
    usage: () => usage.current(),
    outcome() {
      const details = {
        ...(stopReason ? { stopReason } : {}),
        ...(taskPause ? { taskPause } : {}),
      }
      const failure = {
        success: false,
        ...(error ? { error: error.message } : {}),
        ...(errorCode ? { errorCode } : {}),
        ...details,
      }
      if (!terminal) {
        if (error) return { status: "failed", ...failure }
        return {
          status: "incomplete",
          ...failure,
          error: "The agent stopped sending updates before it reported how the turn ended",
          errorCode: TURN_INCOMPLETE_ERROR_CODE,
        }
      }
      if (terminal.status !== "completed") {
        return {
          status: terminal.status,
          ...failure,
          ...(terminal.status === "timed_out" && !error
            ? { error: "The agent reported that the turn timed out" }
            : {}),
        }
      }
      // A success frame cannot take back an error the agent never got past. Pi
      // settles every turn with `done{success: true}`, also one the provider
      // refused, and trusting it printed an empty reply and exited 0. An agent
      // that retried and then answered is the success it says it is, and so is
      // one that answered and then reported something it calls recoverable.
      if (error && !continuedAfterError && !(error.recoverable && hasOutput())) {
        return { status: "failed", ...failure }
      }
      return { status: taskPause ? "paused" : "completed", success: true, ...details }
    },
  }
}
