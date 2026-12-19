import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import { randomUUID } from "node:crypto"

import type { SendOptions } from "../../shared/wire/inbound.ts"
import type { AnthropicTurnState, SessionContext } from "./runtime-types.ts"

export { drainPendingRoundTrips } from "../common/round-trips.ts"
import { drainPendingRoundTrips } from "../common/round-trips.ts"

export interface UserMessageMeta {
  origin?: SDKUserMessage["origin"]
  isSynthetic?: boolean
  clientComposed?: boolean
}

/**
 * SDK user-message provenance for a send, exactly as the host declared it.
 *
 * The Claude Agent SDK treats an omitted `origin` as unattributed and fails
 * closed at strict `isHuman()` trust gates (including auto mode); a host must
 * stamp `{ kind: "human" }` explicitly, and only on keyboard input a person
 * typed. So nothing here invents an origin: an automated, derived, scheduled
 * or replayed turn that names none stays unattributed. As a second fence, an
 * unattended `permissionProfile` run or a worker-fenced run never carries a
 * human origin, whatever its options say.
 */
export function defaultUserMessageMeta(sendOptions: SendOptions | undefined): UserMessageMeta {
  const composed = sendOptions?.clientComposed === true ? { clientComposed: true } : {}
  const declared = sendOptions?.messageOrigin
  const unattendedOrWorker =
    sendOptions?.permissionProfile !== undefined || sendOptions?.workerToolAdmission === true
  const origin = declared?.kind === "human" && unattendedOrWorker ? undefined : declared
  return {
    ...(origin ? { origin } : {}),
    ...(sendOptions?.isSynthetic === true ? { isSynthetic: true } : {}),
    ...composed,
  }
}

export function createAnthropicSession({
  q,
  inputStream,
  doomGuard,
  sessionId,
  emit,
  pendingApprovals,
  pendingPluginToolCalls,
  pendingPluginHookCalls,
  sendOptions,
  finishRuntime,
}: SessionContext) {
  let steerCloseTimer: ReturnType<typeof setTimeout> | undefined
  const closeInput = () => {
    if (steerCloseTimer) clearTimeout(steerCloseTimer)
    steerCloseTimer = undefined
    inputStream.close()
  }
  // A single result can answer a batch of prompts or consume a steer between
  // tool rounds. Track the SDK's join keys, never a predicted result count.
  const state: AnthropicTurnState = { pendingPromptIds: new Set() }
  const session = {
    _ended: false,
    q,
    pushUserMessage: (
      content: SDKUserMessage["message"]["content"],
      priority?: SDKUserMessage["priority"],
      meta?: UserMessageMeta
    ) => {
      // Per-turn doom-guard reset (parity with the ai-sdk path, which builds a
      // fresh guard each turn). Without this, a legitimate identical call made
      // once per turn — e.g. reading the same config at each turn's start —
      // crosses the threshold on the 3rd TURN of a multi-turn session and
      // forces approval prompts forever after.
      doomGuard.reset()
      const resolvedMeta = meta ?? defaultUserMessageMeta(sendOptions)
      const uuid = randomUUID()
      const accepted = inputStream.push({
        type: "user",
        uuid,
        message: { role: "user", content },
        parent_tool_use_id: null,
        session_id: sessionId,
        ...(priority ? { priority } : {}),
        ...(resolvedMeta.origin ? { origin: resolvedMeta.origin } : {}),
        ...(resolvedMeta.isSynthetic === true ? { isSynthetic: true } : {}),
        ...(resolvedMeta.clientComposed === true ? { client_composed: true } : {}),
      })
      if (accepted !== false) state.pendingPromptIds.add(uuid)
      return accepted
    },
    // Manual compaction: the Agent SDK owns compaction and intercepts a
    // `/compact [focus]` user turn (emitting its own `compact_boundary`). We
    // unify the manual entry point by pushing that turn — no bespoke summary.
    // Marked synthetic (not human prose) and intentionally without
    // `client_composed: true` so the CLI still dispatches `/compact`.
    requestCompact: (focus?: string) => {
      const trimmed = typeof focus === "string" ? focus.trim() : ""
      session.pushUserMessage(trimmed ? `/compact ${trimmed}` : "/compact", undefined, {
        isSynthetic: true,
      })
    },
    closeInput,
    finishRuntime,
    // A streaming query that receives a second user message remains open for
    // more input after emitting that response. Keep a short burst window for
    // adjacent steers, then close THIS query's input so its result can settle;
    // later messages fall back to the durable next-turn lane.
    scheduleSteerInputClose: () => {
      if (steerCloseTimer) clearTimeout(steerCloseTimer)
      steerCloseTimer = setTimeout(closeInput, 250)
    },
    // Immediate teardown drain for the host's interrupt/close handlers. The SDK
    // `q.interrupt()` doesn't settle `pendingPluginToolCalls`, so without this a
    // closed/crashed renderer would keep the turn alive until the per-call
    // timeout. See `drainPendingRoundTrips`.
    drainPending: (reason?: string) => {
      // Every drain is a stop this process asked for (a host interrupt or
      // close, an aborted protected query, a fence denial), so a turn that
      // ends after one without a finished `result` was interrupted. A cause
      // recorded first (a budget, a fence) is kept.
      state.stopCause ??= "interrupted"
      const effectiveReason = typeof reason === "string" && reason !== "" ? reason : "interrupted"
      drainPendingRoundTrips(
        { pendingApprovals, pendingPluginToolCalls, pendingPluginHookCalls },
        reason,
        (requestId) =>
          emit({
            type: "permission_interrupted",
            sessionId,
            requestId,
            reason: effectiveReason,
          }),
        (toolUseId) =>
          emit({
            type: "plugin_tool_cancel",
            sessionId,
            toolUseId,
            reason: effectiveReason,
          })
      )
    },
    pendingApprovals,
    pendingPluginToolCalls,
    pendingPluginHookCalls,
    sendOptions,
  }

  return { session, state }
}
