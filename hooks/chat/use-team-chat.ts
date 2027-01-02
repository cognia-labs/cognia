"use client"

/**
 * Team rooms, for the shells that have a React tree.
 *
 * This hook used to *be* the orchestration: routing, transcript building,
 * round planning, supervisor dispatch, streaming, all in 1800 lines of
 * closures. That is now `lib/chat/room/runner.ts` (ADR-0177), and this file
 * is the adapter that hands it store-backed sinks and the sidecar events.
 *
 * Two shapes, chosen once per mount:
 *
 * - **Host** (desktop renderer). The turn runs here, on the process-wide
 *   runner from `runner-host.ts`, which the `room_send` RPC arm shares so a
 *   phone's turn and a local turn on one room never race.
 * - **Companion** (Capacitor, web companion). The turn runs on the paired
 *   host. `send` becomes a `room_send` call, `stop` a `room_stop`, and the
 *   hook only projects the member sub-session events it already receives on
 *   the mirrored channel into the store, so streaming text still renders.
 *   Durable rows arrive through the sync mirror. Before this the phone ran
 *   the whole loop itself and lost the round when it went to sleep.
 *
 * Mount this hook once at the shell level alongside `useAgentChat`. The two
 * partition the event stream with `decodeSubSession` so they never both
 * react to the same event.
 */

import type { ChatTemplateRun } from "@/lib/chat/template/run"
import type { ContextRef } from "@/lib/chat/mentions/types"
import type { PromptPreambleSummary } from "@/lib/chat/prompt-preamble"
import { useCallback, useEffect, useMemo } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import type { UnlistenFn } from "@tauri-apps/api/event"
import type { AttachmentManifestEntry } from "@/lib/chat/attachments/dispatch"
import { toDiagnostic } from "@/lib/diagnostics/to-diagnostic"
import { createDiagnostic } from "@cognia/diagnostics"
import type { TurnRoute } from "@/lib/chat/turn-route/types"
import { onClaudeMessage } from "@/lib/ai/agent/execution/sidecar-client"
import { makeUserMessage } from "@/lib/chat/sdk-message-adapter"
import type {
  ApprovalDecision,
  ApprovalResponseOptions,
  PendingApproval,
  SendContent,
  SendOptions,
  MessageReplyTo,
} from "@cognia/agent-config-types"
import {
  getCompanionRoomProjector,
  getHostRoomRunner,
  type CompanionRoomProjector,
} from "@/lib/chat/room/runner-host"
import type { RoomRunner } from "@/lib/chat/room/runner"
import { withMetadata } from "@/lib/chat/room/runner"
import {
  onRoomTurnSettled,
  roomSendRefusalOf,
  sendRoomTurn,
  stopRoomTurn,
  type RoomSendRequest,
  type RoomSendResult,
} from "@/lib/companion/room-send-client"
import { maybeDrainSteer } from "@/lib/chat/steer-runtime"
import type { FollowUpIntent } from "@/lib/chat/steer"
import { selectComposerEphemeralSkillIds, useChatStore } from "@/stores/chat"
import { isCompanionShell } from "@/lib/chat/room/shell"
import { isTauri } from "@/lib/tauri"
import { isCapacitor } from "@/lib/platform/detect"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { loggers } from "@cognia/logging"
import { putBackOnStop } from "./stop-put-back"
import { canSendRoomTurn } from "./use-chat-runtime-gate"

const chatLog = loggers.chat

/** Options for a team send. `sessionId` targets a background pane (defaults
 * to the active session). See `RoomSendOptions` for the rest. */
export interface TeamSendOptions {
  continuationOf?: string
  attachmentManifest?: readonly AttachmentManifestEntry[]
  /** Template provenance retained only on the user transcript row. */
  templateRun?: ChatTemplateRun
  sessionId?: string
  skipPersistUserTurn?: boolean
  steerDrain?: boolean
  branchTag?: { groupId: string; index: number }
  /** What the person picked for a message sent while the room's turn runs (audit F05). */
  followUpIntent?: FollowUpIntent
  webSearchContext?: SendOptions["webSearchContext"]
  /** The message this turn answers (ADR-0177). */
  replyTo?: MessageReplyTo
  /** The members the composer picked to answer (ADR-0177), in pick order. */
  targetMemberIds?: readonly string[]
  /** What the context envelope carries (`lib/chat/prompt-preamble.ts`). */
  promptPreamble?: PromptPreambleSummary
  /** The records this turn cites, from the composer's sent chips. */
  citations?: readonly ContextRef[]
  /**
   * A runtime route (`@claude` / `@codex` / `@<Squad member>`,
   * `lib/chat/turn-route/`) belongs to direct chats: a room routes `@Name`
   * through its own router and has no lane to move one turn to. Declared only
   * so a route that reaches this send through a shared path is REFUSED with
   * the reason — spread into these options it would otherwise be dropped
   * without a word and the room would get "@codex …" as plain text.
   */
  turnRoute?: TurnRoute | null
}

/**
 * Resolves `false` when the turn was refused before it reached the room (no
 * conversation, a runtime route, a host or runner that turned it away), so a
 * composer can give the user their draft back; `true` once the room took it.
 */
type TeamSendFn = (content: SendContent, opts?: TeamSendOptions) => Promise<boolean>

function captureRoomSkills(sessionId: string) {
  const ids = selectComposerEphemeralSkillIds(useChatStore.getState(), sessionId)
  if (!ids.length) return
  const held = new Set(ids)
  let previous = ids
  const unsubscribe = useChatStore.subscribe((state) => {
    const current = selectComposerEphemeralSkillIds(state, sessionId)
    if (current === previous) return
    previous = current
    for (const id of held) if (!current.includes(id)) held.delete(id)
  })
  return {
    ids: [...ids],
    unsubscribe,
    accept() {
      unsubscribe()
      if (held.size === 0) return
      const state = useChatStore.getState()
      const current = selectComposerEphemeralSkillIds(state, sessionId)
      state.setEphemeralSkillIds(
        current.filter((id) => !held.has(id)),
        sessionId
      )
    },
  }
}

function checkRoomAdmission(
  result: RoomSendResult,
  pending: ReturnType<CompanionRoomProjector["markSending"]>
) {
  if (!result.accepted) throw new Error("room_send was not accepted")
  if (result.replyExpected === false || result.settlementUnavailable) pending.finish()
  else if (result.settlementId) pending.watch(result.settlementId)
}

/**
 * A host's refusal (a shared room, a session that is no team room) keeps its
 * own code instead of reading as a fault.
 */
function reportRoomSendFailure(
  sessionId: string,
  err: unknown,
  finishPending: () => boolean
): void {
  if (!finishPending()) return
  const refusal = roomSendRefusalOf(err)
  useChatStore
    .getState()
    .setSessionDiagnostic(
      sessionId,
      refusal
        ? createDiagnostic(refusal, { source: "agent-team", meta: { sessionId } })
        : toDiagnostic(err, { source: "agent-team", meta: { sessionId } }),
      { preserveTurnOutcome: true }
    )
}

export function useTeamChat() {
  const tInlineErr = useTranslations("chat.inlineError")
  const tAttachments = useTranslations("chat.composer.attachments")
  const tSteer = useTranslations("chat.steer")
  const companion = isCompanionShell()
  const engine = useMemo<{ runner: RoomRunner; projector: CompanionRoomProjector | null }>(
    () =>
      companion
        ? { runner: getCompanionRoomProjector().runner, projector: getCompanionRoomProjector() }
        : { runner: getHostRoomRunner(), projector: null },
    [companion]
  )

  // Subscribe to sidecar events. Same sources as direct chat: Tauri events on
  // desktop, the mirrored companion WebSocket on Capacitor / web-companion.
  // Plain web has none.
  useEffect(() => {
    if (!isTauri() && !isCapacitor() && !hasWebCompanionTarget()) return
    let unlisten: UnlistenFn | null = null
    let cancelled = false
    const { runner, projector } = engine
    const stopSettlements = projector
      ? onRoomTurnSettled((frame) => projector.handleSettlement(frame))
      : undefined

    onClaudeMessage((evt) => (projector ? projector.handleEvent(evt) : runner.handleEvent(evt)))
      .then((u) => {
        if (cancelled) u()
        else unlisten = u
      })
      .catch((err) => {
        chatLog.error("listen team events failed", err)
      })

    return () => {
      cancelled = true
      stopSettlements?.()
      unlisten?.()
    }
  }, [engine])

  /**
   * Companion send: show the message straight away, hand the turn to the
   * host. The host persists the row and the sync mirror brings it back, so
   * this append is store-only on purpose — and is taken back when the host
   * does not take the turn, since the caller then restores the draft and a
   * retry would otherwise leave a second bubble behind the first.
   */
  const sendViaHost = useCallback(
    async (
      sessionId: string,
      content: SendContent,
      opts?: TeamSendOptions & Pick<RoomSendRequest, "ephemeralSkillIds">
    ) => {
      const projector = engine.projector
      if (!projector || !canSendRoomTurn()) return false
      let optimisticId: string | null = null
      if (!opts?.skipPersistUserTurn && !opts?.steerDrain) {
        const optimistic = withMetadata(
          makeUserMessage(content, undefined, opts?.attachmentManifest),
          {
            senderKind: "user",
            ...(opts?.replyTo ? { replyTo: opts.replyTo } : {}),
            ...(opts?.templateRun ? { templateRun: opts.templateRun } : {}),
            // Optimistic only: the Host persists the row from the content, and
            // the envelope inside it is what keeps the bubble honest after the
            // sync mirror replaces this one.
            ...(opts?.promptPreamble ? { promptPreamble: opts.promptPreamble } : {}),
            ...(opts?.citations && opts.citations.length > 0
              ? { mentions: [...opts.citations] }
              : {}),
          }
        )
        optimisticId = optimistic.id
        const before = useChatStore.getState().sessions[sessionId]?.messages ?? []
        useChatStore.getState().replaceSessionMessages(sessionId, [...before, optimistic])
      }
      const pending = projector.markSending(sessionId)
      try {
        const result = await sendRoomTurn({
          sessionId,
          content,
          webSearchContext: opts?.webSearchContext,
          attachmentManifest: opts?.attachmentManifest,
          ...(opts?.templateRun ? { templateRun: opts.templateRun } : {}),
          ...(opts?.replyTo ? { replyTo: opts.replyTo } : {}),
          ...(opts?.targetMemberIds && opts.targetMemberIds.length > 0
            ? { targetMemberIds: [...opts.targetMemberIds] }
            : {}),
          ...(opts?.ephemeralSkillIds?.length ? { ephemeralSkillIds: opts.ephemeralSkillIds } : {}),
          ...(opts?.promptPreamble ? { promptPreamble: opts.promptPreamble } : {}),
          ...(opts?.citations && opts.citations.length > 0
            ? { citations: [...opts.citations] }
            : {}),
        })
        checkRoomAdmission(result, pending)
        return true
      } catch (err) {
        if (optimisticId) {
          const id = optimisticId
          const current = useChatStore.getState().sessions[sessionId]?.messages ?? []
          if (current.some((message) => message.id === id)) {
            useChatStore.getState().replaceSessionMessages(
              sessionId,
              current.filter((message) => message.id !== id)
            )
          }
        }
        reportRoomSendFailure(sessionId, err, pending.finish)
        return false
      }
    },
    [engine]
  )

  /**
   * Send a user prompt to a team session (the active one by default, or
   * `opts.sessionId` for a background pane). Returns once every member has
   * either replied or errored on a host, or once the host accepted the turn
   * on a companion. `false` means the turn never reached the room.
   */
  const send = useCallback<TeamSendFn>(
    async (content, opts) => {
      const sessionId = opts?.sessionId ?? useChatStore.getState().activeSessionId
      if (!sessionId) {
        useChatStore.getState().setError(tInlineErr("noSession"))
        return false
      }
      if (!canSendRoomTurn()) return false
      if (opts?.turnRoute) {
        // Same code and reason the direct controller uses for a route into a
        // conversation that cannot take one; nothing is written to the room.
        useChatStore.getState().setSessionDiagnostic(
          sessionId,
          createDiagnostic("turnRouteUnavailable", {
            source: "agent-team",
            meta: {
              sessionId,
              extra: { handle: opts.turnRoute.handle, reason: "unroutable-session" },
            },
          })
        )
        return false
      }
      const { turnRoute: _route, ...roomOpts } = opts ?? {}
      const skills =
        roomOpts.steerDrain || roomOpts.skipPersistUserTurn
          ? undefined
          : captureRoomSkills(sessionId)
      const turn = skills ? { ...roomOpts, ephemeralSkillIds: skills.ids } : roomOpts
      // The runner resolves when the turn is over, refused or not: a refusal
      // (the concurrency cap, a session that is no local team room, a missing
      // team) only writes a diagnostic. Its admission callback is the one word
      // on whether the room took the turn — the same signal `room_send`
      // answers a companion with.
      let accepted = false
      const onAccepted = () => {
        accepted = true
        skills?.accept()
      }
      try {
        if (engine.projector) {
          if (await sendViaHost(sessionId, content, turn)) onAccepted()
        } else {
          await engine.runner.send(content, { ...turn, sessionId, onAccepted })
        }
      } catch (err) {
        // Before admission nothing reached the room and the caller hears why.
        // After it the user's turn is in the room, and the runner has already
        // put the failure on the room as a diagnostic.
        if (!accepted) throw err
        chatLog.error("team turn failed after admission", err)
      } finally {
        if (!accepted) skills?.unsubscribe()
      }
      return accepted
    },
    [engine, sendViaHost, tInlineErr]
  )

  const drainSteerInto = useCallback(
    (sessionId: string) => {
      maybeDrainSteer(
        sessionId,
        (payload, webSearchContext, replyTo, references) =>
          sendViaHost(sessionId, payload, {
            steerDrain: true,
            webSearchContext,
            ...(replyTo ? { replyTo } : {}),
            ...(references?.attachmentManifest
              ? { attachmentManifest: references.attachmentManifest }
              : {}),
            ...(references?.citations ? { citations: references.citations } : {}),
            ...(references?.promptPreamble ? { promptPreamble: references.promptPreamble } : {}),
            ...(references?.targetMemberIds?.length
              ? { targetMemberIds: references.targetMemberIds }
              : {}),
            ...(references?.ephemeralSkillIds?.length
              ? { ephemeralSkillIds: references.ephemeralSkillIds }
              : {}),
          }),
        true
      )
    },
    [sendViaHost]
  )

  /** Replay a session's queued steer NOW, without a turn boundary. */
  const flushSteer = useCallback(
    (targetSessionId?: string) => {
      const sessionId = targetSessionId ?? useChatStore.getState().activeSessionId
      if (!sessionId || !canSendRoomTurn()) return
      if (engine.projector) {
        drainSteerInto(sessionId)
        return
      }
      engine.runner.flushSteer(sessionId)
    },
    [engine, drainSteerInto]
  )

  /** Cancel an in-flight team turn (the active session's by default). */
  const stop = useCallback(
    async (targetSessionId?: string) => {
      const sessionId = targetSessionId ?? useChatStore.getState().activeSessionId
      if (!sessionId) return
      // Stop does not replay queued follow-ups, but it does not drop them
      // either: they go back into the composer with everything they carried.
      const queuedSteers = useChatStore.getState().sessions[sessionId]?.steerQueue ?? []
      const putBack = (stopped: Promise<unknown>) =>
        void putBackOnStop({
          sessionId,
          queued: queuedSteers,
          tSteer,
          stopped,
          sendQueued: flushSteer,
        }).catch((error) => chatLog.error("steer put-back on stop failed", error))
      if (engine.projector) {
        engine.projector.markStopped(sessionId)
        const stopping = stopRoomTurn(sessionId).catch((err) =>
          chatLog.error("room_stop failed", err)
        )
        putBack(stopping)
        await stopping
        return
      }
      const stopping = engine.runner.stop(sessionId)
      putBack(stopping)
      await stopping
    },
    [engine, tSteer, flushSteer]
  )

  /** Cut the running turn short so its settle replays the queued steer. */
  const interruptAndSteer = useCallback(
    async (targetSessionId?: string) => {
      const sessionId = targetSessionId ?? useChatStore.getState().activeSessionId
      if (!sessionId || !canSendRoomTurn()) return
      if (engine.projector) {
        const queued = useChatStore.getState().sessions[sessionId]?.steerQueue ?? []
        if (queued.length === 0) return
        await stopRoomTurn(sessionId).catch((err) => chatLog.error("room_stop failed", err))
        drainSteerInto(sessionId)
        return
      }
      await engine.runner.interruptAndSteer(sessionId)
    },
    [engine, drainSteerInto]
  )

  /**
   * Name the files an edit or a regenerate could not send again. The runner
   * that rebuilt the turn reports them: this device's own, or the host's
   * through `room_send`'s result.
   */
  const warnNotResent = useCallback(
    (filenames: readonly string[] | undefined) => {
      if (!filenames?.length) return
      toast.warning(
        tAttachments("notResent", { count: filenames.length, names: filenames.join(", ") })
      )
    },
    [tAttachments]
  )

  /** Re-issue the most recent user turn, keeping the old replies as branches. */
  const regenerate = useCallback(
    async (targetSessionId?: string) => {
      const sessionId = targetSessionId ?? useChatStore.getState().activeSessionId
      if (!sessionId || !canSendRoomTurn()) return
      if (engine.projector) {
        const pending = engine.projector.markSending(sessionId)
        try {
          const result = await sendRoomTurn({ sessionId, regenerate: true })
          checkRoomAdmission(result, pending)
          warnNotResent(result.notResent)
        } catch (err) {
          reportRoomSendFailure(sessionId, err, pending.finish)
        }
        return
      }
      await engine.runner.regenerate(sessionId, undefined, warnNotResent)
    },
    [engine, warnNotResent]
  )

  /** Edit a sent user message without destroying the team turn below it. */
  const editAndResend = useCallback(
    async (messageId: string, newContent: SendContent, targetSessionId?: string) => {
      const sessionId = targetSessionId ?? useChatStore.getState().activeSessionId
      if (!sessionId || !canSendRoomTurn()) return
      if (engine.projector) {
        const pending = engine.projector.markSending(sessionId)
        try {
          const result = await sendRoomTurn({
            sessionId,
            content: newContent,
            editMessageId: messageId,
          })
          checkRoomAdmission(result, pending)
          warnNotResent(result.notResent)
        } catch (err) {
          reportRoomSendFailure(sessionId, err, pending.finish)
        }
        return
      }
      await engine.runner.editAndResend(sessionId, messageId, newContent, {
        onNotResent: warnNotResent,
      })
    },
    [engine, warnNotResent]
  )

  /** Approve or deny a tool call. Routes to the member sub-session. */
  const respondToApproval = useCallback(
    async (
      approval: PendingApproval,
      decision: ApprovalDecision,
      options?: ApprovalResponseOptions
    ) => {
      await engine.runner.respondToApproval(approval, decision, options)
    },
    [engine]
  )

  return {
    send,
    stop,
    regenerate,
    editAndResend,
    respondToApproval,
    interruptAndSteer,
    flushSteer,
  }
}
