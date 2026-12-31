/**
 * Executes the tool calls a realtime model emits.
 *
 * The shape of a realtime tool round-trip:
 *
 *   function-call-arguments-done   (provider → us)
 *     → parse arguments
 *     → approval, if the policy does not already settle it
 *     → run the plugin tool
 *     → conversation-item-create { function-call-output }   (us → provider)
 *     → response-create, once every outstanding call has answered
 *
 * Three rules here are the difference between "works in a demo" and "works":
 *
 * - **Every path returns an output.** A denial, a parse failure and a crash all
 *   send a `function-call-output` carrying an error. A call that never gets an
 *   output leaves the model waiting forever, mid-conversation, with the
 *   microphone open.
 *
 * - **One `response-create` per batch.** A model can emit several function
 *   calls inside one response. Firing `response-create` per call makes
 *   providers reject the extras ("conversation already has an active
 *   response"), so the runtime counts calls in flight and asks for the
 *   continuation exactly once, when the last one lands.
 *
 * - **An integer epoch discards late work.** The user can end a session and
 *   start another immediately. A result carrying a `callId` the *new* session
 *   never issued makes most providers emit a fatal error frame and kill it, so
 *   results that arrive after {@link RealtimeToolRuntime.reset} are dropped.
 *
 * Whatever a call returns, a result, a task's state or an error, goes through
 * {@link serializeToolOutput}: it is the only way out to the provider, so the
 * privacy check sits there and not at each tool.
 */

import type { Experimental_RealtimeModelV4ClientEvent as RealtimeClientEvent } from "@ai-sdk/provider"
import { gateTextForModel } from "@cognia/redact"

import { readToolOutput } from "@/lib/chat/mentions/tool-output-text"

import type { LiveVoiceAudioGate } from "./audio-gate"
import {
  cancelRealtimeToolApproval,
  realtimeToolWillPrompt,
  requestRealtimeToolApproval,
  type RealtimeToolPolicy,
} from "./approval"

/** A completed `function-call-arguments-done` event, narrowed to what we need. */
export interface RealtimeToolCall {
  callId: string
  name: string
  /** Complete JSON string of the arguments. */
  arguments: string
  /** Provider response id this call belongs to, when available (AV17). */
  responseId?: string
}

export interface RealtimeToolExecutionRequest {
  sessionId: string
  /** Names the tool call within the whole voice call, also across connections. */
  callId: string
  name: string
  args: Record<string, unknown>
  /** Cooperative cancellation; executors must check it before committing side effects. */
  signal: AbortSignal
}

/**
 * What became of what the tool was to bring about. A tool can return in good
 * order and have done nothing, for example because it asks which task is meant.
 */
export interface RealtimeToolEffect {
  done: boolean
  /** In the tool's own fixed words. Nothing the person or a result said. */
  what: string
  /** The number of the task it is about. */
  task?: number
}

export interface RealtimeToolExecutionResult {
  result?: unknown
  error?: string
  /** Set by a tool that is more than a lookup. Kept with the call, not sent. */
  effect?: RealtimeToolEffect
}

/**
 * Who decides whether a call may run. By default this window does, from the
 * session's policy and the conversation's approval cards; a call whose
 * conversation lives in another window (the pet card's) asks there.
 */
export interface RealtimeToolApprovals {
  decide(call: {
    callId: string
    toolName: string
    args: Record<string, unknown>
    signal: AbortSignal
    /** Run once when the person is about to be asked: audio is held from then. */
    onPrompt(): void
  }): Promise<{ approved: boolean }>
  cancel(callId: string): void
}

function policyApprovals(sessionId: string, policy: RealtimeToolPolicy): RealtimeToolApprovals {
  return {
    decide({ callId, toolName, args, signal, onPrompt }) {
      if (realtimeToolWillPrompt(sessionId, toolName, policy, args)) onPrompt()
      return requestRealtimeToolApproval({ sessionId, callId, toolName, args, policy, signal })
    },
    cancel: (callId) => cancelRealtimeToolApproval(sessionId, callId),
  }
}

export interface RealtimeToolRuntimeOptions {
  sessionId: string
  /** Read from `AppSettings.agentPermissions` when the session starts. */
  policy: RealtimeToolPolicy
  /** Decides instead of `policy` when given. */
  approvals?: RealtimeToolApprovals
  /**
   * Exact set of tool names advertised to the provider for this connection.
   * When present, any model call targeting an unadvertised tool is rejected
   * before approval or execution (AV11).
   */
  allowedToolNames?: ReadonlySet<string>
  gate: LiveVoiceAudioGate
  send(event: RealtimeClientEvent): void
  /** Runs the tool. Must not throw — mirrors `handlePluginToolExec`. */
  execute(request: RealtimeToolExecutionRequest): Promise<RealtimeToolExecutionResult>
  onError?(error: Error): void
  onRecord?(record: RealtimeToolRecord): void
  now?(): number
}

export type RealtimeToolStatus = "completed" | "rejected" | "failed" | "cancelled"

export interface RealtimeToolRecord {
  /** Names the tool call within the whole voice call, also across connections. */
  callId: string
  name: string
  /** How the tool came back. `completed` only says that it did. */
  status: RealtimeToolStatus
  effect?: RealtimeToolEffect
  durationMs: number
}

/** Sent back when the user declines, so the model stops waiting on the call. */
export const REALTIME_TOOL_DENIED_ERROR = "denied by user"

interface ResponseToolBatch {
  open: boolean
  inFlight: number
  completedAny: boolean
  continued: boolean
  abandoned: boolean
}

export class RealtimeToolRuntime {
  private epoch = 0
  private inFlight = 0
  private readonly seenCallIds = new Set<string>()
  private readonly pendingCalls = new Map<
    string,
    { name: string; responseId?: string; startedAt: number; abortController: AbortController }
  >()
  private readonly responseBatches = new Map<string, ResponseToolBatch>()
  private readonly lifecycleRecords: RealtimeToolRecord[] = []
  private allowedToolNames?: ReadonlySet<string>

  private readonly approvals: RealtimeToolApprovals

  constructor(private readonly options: RealtimeToolRuntimeOptions) {
    this.approvals = options.approvals ?? policyApprovals(options.sessionId, options.policy)
    this.allowedToolNames = options.allowedToolNames
  }

  /**
   * A provider may count its calls from the start again on a new connection.
   * Everything on this side, a task made for a call or its line in the history,
   * needs a name of its own (N08).
   */
  private nameOf(callId: string): string {
    return this.epoch ? `${callId}@${this.epoch}` : callId
  }

  /** Update the advertised tool allowlist whenever the active connection changes (AV11). */
  setAllowedToolNames(allowedToolNames: ReadonlySet<string> | undefined): void {
    this.allowedToolNames = allowedToolNames
  }

  /** Calls still awaiting approval or execution. Exposed for assertions. */
  get pending(): number {
    return this.inFlight
  }

  get records(): readonly RealtimeToolRecord[] {
    return this.lifecycleRecords
  }

  /** Mark a provider response open so `response-create` waits for `endResponse` (AV17). */
  beginResponse(responseId: string): void {
    if (!responseId) return
    this.responseBatches.set(responseId, {
      open: true,
      inFlight: 0,
      completedAny: false,
      continued: false,
      abandoned: false,
    })
  }

  /**
   * Mark a provider response finished. Emits at most one `response-create`
   * once every tool call emitted by that response has returned (AV17).
   */
  endResponse(responseId: string): void {
    if (!responseId) return
    const batch = this.responseBatches.get(responseId)
    if (!batch) return
    batch.open = false
    this.maybeRequestContinuation(responseId, batch)
  }

  /**
   * Mark a response abandoned (e.g. user barged in or response failed/cancelled):
   * late completions from this response will never trigger a surprise
   * `response-create` (AV17).
   */
  abandonResponse(responseId: string | null | undefined): void {
    if (!responseId) return
    const existing = this.responseBatches.get(responseId)
    if (existing) {
      existing.open = false
      existing.abandoned = true
    } else {
      this.responseBatches.set(responseId, {
        open: false,
        inFlight: 0,
        completedAny: false,
        continued: false,
        abandoned: true,
      })
    }
  }

  /**
   * Invalidate everything in flight, e.g. because the session ended or
   * disconnected (AV06). Results that land afterwards are dropped rather than
   * sent to whatever session replaces this one, and `seenCallIds` is cleared
   * so a fresh connection that restarts its call-id counter still works (CR2).
   */
  reset(): void {
    const now = (this.options.now ?? Date.now)()
    for (const [callId, pending] of this.pendingCalls) {
      pending.abortController.abort(new Error("live voice tool call was cancelled"))
      this.approvals.cancel(this.nameOf(callId))
      this.record({
        callId: this.nameOf(callId),
        name: pending.name,
        status: "cancelled",
        durationMs: Math.max(0, now - pending.startedAt),
      })
    }
    this.epoch += 1
    this.pendingCalls.clear()
    this.seenCallIds.clear()
    this.responseBatches.clear()
    this.inFlight = 0
  }

  /** Invalidate one provider-cancelled call without disturbing its siblings. */
  cancel(callId: string): void {
    const pending = this.pendingCalls.get(callId)
    if (!pending) return
    pending.abortController.abort(new Error("provider cancelled the live voice tool call"))
    this.approvals.cancel(this.nameOf(callId))
    this.pendingCalls.delete(callId)
    this.inFlight = Math.max(0, this.inFlight - 1)
    if (pending.responseId) {
      const batch = this.responseBatches.get(pending.responseId)
      if (batch) {
        batch.inFlight = Math.max(0, batch.inFlight - 1)
        this.maybeRequestContinuation(pending.responseId, batch)
      }
    }
    this.record({
      callId: this.nameOf(callId),
      name: pending.name,
      status: "cancelled",
      durationMs: Math.max(0, (this.options.now ?? Date.now)() - pending.startedAt),
    })
  }

  /** Handle one `function-call-arguments-done`. Never rejects. */
  async handleToolCall(call: RealtimeToolCall): Promise<void> {
    if (this.seenCallIds.has(call.callId)) return
    this.seenCallIds.add(call.callId)
    const epoch = this.epoch
    const batch = call.responseId ? this.responseBatches.get(call.responseId) : undefined
    if (batch?.abandoned) return

    this.pendingCalls.set(call.callId, {
      name: call.name,
      responseId: call.responseId,
      startedAt: (this.options.now ?? Date.now)(),
      abortController: new AbortController(),
    })
    this.inFlight += 1
    if (batch) batch.inFlight += 1

    let outcome: RealtimeToolExecutionResult
    try {
      outcome = await this.runCall(call)
    } catch (error) {
      // Defence in depth: `execute` is contracted not to throw, but a broken
      // implementation must not leave the model hanging.
      const err = error instanceof Error ? error : new Error(String(error))
      this.options.onError?.(err)
      outcome = { error: err.message }
    }

    this.completeCall(epoch, call, outcome)
  }

  private async runCall(call: RealtimeToolCall): Promise<RealtimeToolExecutionResult> {
    const { sessionId, gate } = this.options
    const allowedToolNames = this.allowedToolNames

    if (allowedToolNames && !allowedToolNames.has(call.name)) {
      return { error: `tool "${call.name}" is not available in this session` }
    }

    const parsed = parseToolArguments(call.arguments)
    if ("error" in parsed) return { error: parsed.error }
    const signal = this.pendingCalls.get(call.callId)?.abortController.signal
    if (!signal || signal.aborted) return { error: "tool call is no longer active" }

    // Only hold the microphone while a dialog is actually up. Muting around a
    // tool that auto-allows, or while an approved one runs, would cut the user
    // off for no reason they can see.
    let release: (() => void) | undefined
    let approval: { approved: boolean }
    const callId = this.nameOf(call.callId)
    try {
      approval = await this.approvals.decide({
        callId,
        toolName: call.name,
        args: parsed.args,
        signal,
        onPrompt: () => (release ??= gate.suspend()),
      })
    } finally {
      release?.()
    }
    if (signal.aborted) return { error: "tool call is no longer active" }
    if (!approval.approved) return { error: REALTIME_TOOL_DENIED_ERROR }

    return await this.options.execute({
      sessionId,
      callId,
      name: call.name,
      args: parsed.args,
      signal,
    })
  }

  private completeCall(
    epoch: number,
    call: RealtimeToolCall,
    outcome: RealtimeToolExecutionResult
  ): void {
    // The session this call belonged to is gone. Sending a callId the current
    // session never issued is fatal on most providers.
    if (epoch !== this.epoch || !this.pendingCalls.has(call.callId)) return

    this.inFlight = Math.max(0, this.inFlight - 1)
    const pending = this.pendingCalls.get(call.callId)
    this.pendingCalls.delete(call.callId)
    this.record({
      callId: this.nameOf(call.callId),
      name: call.name,
      status:
        outcome.error === REALTIME_TOOL_DENIED_ERROR
          ? "rejected"
          : outcome.error !== undefined
            ? "failed"
            : "completed",
      ...(outcome.effect ? { effect: outcome.effect } : {}),
      durationMs: pending ? Math.max(0, (this.options.now ?? Date.now)() - pending.startedAt) : 0,
    })

    const batch = call.responseId ? this.responseBatches.get(call.responseId) : undefined
    if (batch) {
      batch.inFlight = Math.max(0, batch.inFlight - 1)
      batch.completedAny = true
    }

    this.options.send({
      type: "conversation-item-create",
      item: {
        type: "function-call-output",
        callId: call.callId,
        // Google routes tool responses by name, not just call id.
        name: call.name,
        output: serializeToolOutput(outcome),
      },
    })

    if (batch) {
      this.maybeRequestContinuation(call.responseId!, batch)
    } else if (this.inFlight === 0) {
      // Fallback for providers/tests that emit tool calls without response-created/done.
      this.options.send({ type: "response-create" })
    }
  }

  private maybeRequestContinuation(responseId: string, batch: ResponseToolBatch): void {
    if (
      batch.abandoned ||
      batch.continued ||
      batch.open ||
      !batch.completedAny ||
      batch.inFlight > 0
    ) {
      return
    }
    batch.continued = true
    this.responseBatches.delete(responseId)
    this.options.send({ type: "response-create" })
  }

  private record(record: RealtimeToolRecord): void {
    this.lifecycleRecords.push(record)
    this.options.onRecord?.(record)
  }
}

/**
 * Parse the model's argument JSON.
 *
 * Models do emit malformed JSON, and a throw here would skip the output the
 * model is waiting on — so the failure is turned into a tool error instead.
 */
export function parseToolArguments(
  raw: string
): { args: Record<string, unknown> } | { error: string } {
  // An empty string is how providers spell "no arguments"; JSON.parse rejects it.
  if (raw.trim() === "") return { args: {} }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { error: "tool arguments must be a JSON object" }
    }
    return { args: parsed as Record<string, unknown> }
  } catch {
    return { error: "tool arguments were not valid JSON" }
  }
}

const WITHHELD_ERROR = "the tool output was withheld because it holds personal data or a secret"

/**
 * Bytes written as text: a data URL, a base64 run too long to be a word, the
 * same wrapped into lines, and what ripgrep reports for a line that is not
 * UTF-8. Encoded, they would pass the privacy check unread.
 */
const ENCODED_BYTES = [
  /data:[^\s,"')]{0,200};base64,[A-Za-z0-9+/=_-]*/g,
  /[A-Za-z0-9+/_-]{512,}={0,2}/g,
  /(?:[A-Za-z0-9+/]{60,}\r?\n){3,}[A-Za-z0-9+/]*={0,2}/g,
  /"bytes": ?"[^"]*"/g,
]

/** The start of a key whose end a tool cut off, which no pattern for a whole key finds. */
const CUT_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/

/**
 * What the provider receives for a call, as the JSON string every provider
 * takes. An output is read as text with its field names, because a secret is
 * often known only by the name beside it or spreads over several values. The
 * check runs on all of that text, and the cut to the length of a voice turn
 * comes after it. Images and other bytes are left out: only text was agreed to.
 */
export function serializeToolOutput({ result, error }: RealtimeToolExecutionResult): string {
  let text: string
  try {
    // What JSON makes of a value is what a tool means by it: a date, a class.
    const json = JSON.stringify(result ?? null)
    text = error ?? (readToolOutput({ output: JSON.parse(json) }, Infinity).text || json)
  } catch {
    // Circular or otherwise unserializable results — report the shape problem
    // rather than sending a frame the provider will reject.
    return JSON.stringify({ error: "tool result could not be serialized" })
  }
  for (const bytes of ENCODED_BYTES) text = text.replace(bytes, "[binary data left out]")
  const gated = gateTextForModel(text)
  if (!gated.ok || CUT_PRIVATE_KEY.test(gated.text))
    return JSON.stringify({ error: WITHHELD_ERROR })
  const cut = readToolOutput({ output: gated.text }).text
  return JSON.stringify(error === undefined ? { result: cut } : { error: cut })
}

export function createRealtimeToolRuntime(
  options: RealtimeToolRuntimeOptions
): RealtimeToolRuntime {
  return new RealtimeToolRuntime(options)
}
