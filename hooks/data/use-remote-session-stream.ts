"use client"

/**
 * Remote Session Control — mobile viewer hook.
 *
 * Drives the phone's "remote session" detail view over a desktop-hosted
 * agent session. It:
 *
 *  1. **Attaches** as a live watcher (`session_attach`) so the host routes
 *     non-foreground `permission_request`s to this device instead of
 *     auto-denying — and **detaches** on unmount.
 *  2. **Streams** the session live by subscribing to `claude://message`
 *     (forwarded over `/ws/events` by the host EventBus) and replaying it
 *     through the same `applySdkEvent` adapter the desktop chat hook uses, so
 *     assistant turns / tool calls render with the existing chat components.
 *     Seeded from the synced-down Dexie history for the initial paint.
 *  3. Exposes **control** actions — send a follow-up, interrupt, and resolve a
 *     pending tool-use approval — through the shared `lib/ai/agent/execution/sidecar-client.ts`
 *     surface (`agent_send` / `agent_interrupt` / `agent_resolve_permission`), which
 *     routes to the host sidecar via the companion transport.
 *
 * Observe works for any paired device; the control RPCs require the
 * `allowRemoteControl` capability. If `session_attach` is rejected (403) the
 * hook still streams (read-only) and surfaces `canControl = false`.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import type { UIMessage } from "ai"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { toolResultCallIds } from "@/lib/chat/canonical-projection"
import { applySdkEvent } from "@/lib/chat/sdk-message-adapter"
import {
  approveTool,
  interruptSession,
  rememberRemoteApprovalContext,
  sendPrompt,
} from "@/lib/ai/agent/execution/sidecar-client"
import { isRemoteExecutionContext } from "@/lib/ai/agent/execution/remote-execution"
import type {
  ApprovalDecision,
  ApprovalResponseOptions,
  ClaudeEvent,
  PendingApproval,
  SDKEventEnvelope,
} from "@cognia/agent-config-types"
import type { HostStateMessageBranch } from "@cognia/agent-config-types/host-state"
import {
  enqueueHostStateIntentIfAvailable,
  withdrawUnsentHostStateMessages,
} from "@/lib/db/mobile-outbound-queue"
import { restoreWithdrawnToComposer } from "@/lib/chat/restore-withdrawn"
import { denialMessageForModel, denialReasonOf } from "@/lib/chat/approval-routing"
import {
  uploadSessionAttachment,
  type AttachmentUploadProgress,
  type UploadableAttachment,
  type UploadedAttachment,
} from "@/lib/companion/attachment-upload-client"
import { transport } from "@/lib/tauri"
import { ATTACH_LEASE_RENEW_INTERVAL_MS } from "@/lib/companion/device-presence-registry"
import type { AttachDowngradeReason } from "@/lib/companion/remote-attach-registry"

const SIDECAR_EVENT = "claude://message"

/** What the Host answers to `session_attach`. Every field is optional: a Host
 *  from before lease-backed attach answers `null`. */
interface AttachResponse {
  mode?: string
  downgradeReason?: AttachDowngradeReason | null
  eventPlane?: string
  leaseTtlMs?: number
  sourceHostAgent?: boolean
  renewIntervalMs?: number
}

/**
 * Best-effort device presence for the attach lease. Visibility says nothing
 * about whether this specific prompt is being displayed.
 */
function documentAttention(): "foreground" | "background" | "unknown" {
  if (typeof document === "undefined") return "unknown"
  return document.visibilityState === "visible" ? "foreground" : "background"
}

export type RemoteStreamStatus = "loading" | "idle" | "streaming"

export interface RemoteSendOptions {
  /**
   * Per-file upload progress, keyed by the index in the `attachments` array
   * the caller passed.
   *
   * A phone on a cellular link spends most of a send waiting for bytes to
   * cross, and a composer that shows nothing during it reads as hung. The
   * index rather than an id because the caller already knows the order it
   * handed over, and inventing an id here would be a second identity for
   * something that already has one on the caller's side.
   */
  onUploadProgress?: (index: number, progress: AttachmentUploadProgress) => void
  /**
   * The id the message is sent under, when the caller must recognise it later:
   * a message queued for the next turn is shown as waiting until a transcript
   * row with this id arrives. A fresh id otherwise.
   */
  messageId?: string
}

export interface RemoteSessionStream {
  /** Reconstructed conversation, source-of-truth for the chat renderer. */
  messages: UIMessage[]
  status: RemoteStreamStatus
  /**
   * The tool-use approval to show, if any: the oldest one still answerable,
   * else the oldest interrupted one (shown so the user sees why it ended).
   */
  pendingApproval: PendingApproval | null
  /** How many other asks are queued behind `pendingApproval`. */
  approvalsWaiting: number
  /** Take an interrupted approval's card down. */
  dismissApproval: (requestId: string) => void
  /** False when this device was attached as an observer rather than a
   *  controller — it lacks the capability, or its event stream is not caught
   *  up. `attachDowngrade` says which. */
  /** The desktop controls an agent which cannot take a builtin follow-up. */
  sourceHostAgent?: boolean
  canControl: boolean
  /**
   * Why control was refused, as the Host reported it, or null when the device
   * is controlling (or never asked). The two cases need different UI: a missing
   * grant is permanent until someone toggles it on the desktop, while an
   * event-plane that is not ready clears itself on reconnect.
   */
  attachDowngrade: AttachDowngradeReason | null
  /**
   * True once the host session has terminated (`session_ended`) or the host
   * sidecar exited — the composer/interrupt controls lock out and the view
   * shows an "ended" notice instead of looking deceptively live.
   */
  sessionEnded: boolean
  /**
   * True when `session_attach` failed because the session no longer exists on
   * the desktop (404). Distinct from a permission denial (which downgrades to
   * observe-only with `canControl=false` but a still-valid session).
   */
  notFound: boolean
  /**
   * Send a follow-up prompt into the host session.
   *
   * Attachments are uploaded to the Host first and the message carries only the
   * refs that come back — the bytes never enter the action ledger, the replay
   * stream, or a queue row that might be retried. Rejects if any part fails, so
   * the composer keeps the text and the files instead of clearing them for a
   * send that did not happen.
   */
  send: (
    text: string,
    attachments?: readonly UploadableAttachment[],
    options?: RemoteSendOptions
  ) => Promise<void>
  /**
   * Hand `text` to the Host's running turn as a steer (`turn.steer`, text
   * only). Resolves whether it went out; `false` when no HostState Host can
   * take one, so the composer queues the message as the next turn instead.
   */
  steer: (text: string) => Promise<boolean>
  /**
   * Regenerate the reply to `question`, the conversation's last one, on the
   * Host as a branch: the replies it had stay as siblings. Needs a Host that
   * advertises `HOST_STATE_MESSAGE_BRANCH_OPERATION`.
   */
  regenerate: (question: { id: string; text: string }) => Promise<void>
  /**
   * Send `text` in place of the question `messageId` on the Host as a branch:
   * the original and its replies stay as a sibling. Same Host requirement.
   */
  editResend: (messageId: string, text: string) => Promise<void>
  /** Interrupt the in-flight turn. */
  interrupt: () => Promise<void>
  /**
   * Resolve the pending approval (allow / allow_always / deny). A deny's
   * `options.message` reaches the model too: with the refusal on the direct
   * path, as a follow-up steer on a HostState Host (whose answer has a fixed
   * wire shape).
   */
  respond: (decision: ApprovalDecision, options?: ApprovalResponseOptions) => Promise<void>
  /**
   * Release a completed live turn after the transcript controller has adopted
   * the host revision that contains it. Active turns are never discarded.
   */
  reconcileTranscript: () => void
}

function isForSession(evt: ClaudeEvent, sessionId: string): boolean {
  return (evt as { sessionId?: string }).sessionId === sessionId
}

function frameType(evt: unknown): string | undefined {
  return (evt as { type?: string } | null)?.type
}

function errReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * A control RPC was rejected because this device lacks (or just lost) the
 * `allowRemoteControl` capability. Matches the structured `CompanionError.code`
 * the host returns and falls back to message text for generic errors.
 */
function isControlForbidden(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code
  if (code === "remote_control_forbidden" || code === "http_403") return true
  const msg = errReason(err)
  return /\b403\b/.test(msg) || /forbidden/i.test(msg)
}

/** The attached session no longer exists on the desktop. */
function isNotFound(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code
  if (code === "http_404" || code === "session_not_found") return true
  const msg = errReason(err)
  return /\b404\b/.test(msg) || /not[_\s-]?found/i.test(msg)
}

export function useRemoteSessionStream(sessionId: string | null): RemoteSessionStream {
  const t = useTranslations("mobile.remoteSessions")
  const [messages, setMessages] = useState<UIMessage[]>([])
  const [status, setStatus] = useState<RemoteStreamStatus>("loading")
  // Every ask the Host routed here, in arrival order. A run with parallel
  // tool calls can ask more than once at a time; a single slot dropped the
  // earlier ask, and the answer to it then cleared the later one.
  const [approvals, setApprovals] = useState<PendingApproval[]>([])
  const [owner, setOwner] = useState<{ id: string; sourceHostAgent: boolean }>()
  const sourceHostAgent = owner?.id === sessionId ? owner.sourceHostAgent : undefined
  const [canControl, setCanControl] = useState(true)
  const [attachDowngrade, setAttachDowngrade] = useState<AttachDowngradeReason | null>(null)
  const [sessionEnded, setSessionEnded] = useState(false)
  const [notFound, setNotFound] = useState(false)
  // Keep the freshest message list for the long-lived stream handler without
  // resubscribing on every token. Seeded in the effect and maintained by the
  // stream handler — never written during render.
  const messagesRef = useRef<UIMessage[]>([])
  const liveTurnCompleteRef = useRef(false)
  // Mirror of `status` for the control callbacks: their closures must read the
  // live value (e.g. the interrupt guard) without being recreated per token.
  const statusRef = useRef<RemoteStreamStatus>("loading")
  const setStatusBoth = useCallback((next: RemoteStreamStatus) => {
    statusRef.current = next
    setStatus(next)
  }, [])

  useEffect(() => {
    let unsub: (() => void) | null = null
    let renewal: ReturnType<typeof setInterval> | null = null
    let renewalIntervalMs = ATTACH_LEASE_RENEW_INTERVAL_MS
    // Downgraded to `observe` for the life of this effect once the Host has
    // refused control once; re-asking every renewal is a guaranteed 403.
    let requestedMode: "control" | "observe" = "control"
    let cancelled = false
    let messageCommitFrame: number | null = null

    const scheduleMessageCommit = () => {
      if (messageCommitFrame !== null) return
      messageCommitFrame = requestAnimationFrame(() => {
        messageCommitFrame = null
        if (!cancelled) setMessages(messagesRef.current)
      })
    }

    // History comes from the transcript timeline; this stream carries only
    // the live turn. Start empty, then attach + stream.
    void (async () => {
      if (!sessionId) {
        setStatusBoth("idle")
        return
      }
      if (!cancelled) {
        messagesRef.current = []
        liveTurnCompleteRef.current = false
        setMessages([])
        setStatusBoth("idle")
      }

      // Attach as a live watcher. Branch on the failure: a permission denial
      // (403) downgrades to observe-only with a still-valid session; a 404
      // means the session is gone; a network error is left optimistic and the
      // transport reconnect (surfaced by the detail view's connection UI)
      // recovers it rather than falsely flagging observe-only.
      const attach = async (): Promise<void> => {
        const result = (await transport.call("session_attach", {
          sessionId,
          // Ask for control first. The Host grants it only if this device holds
          // Remote Control AND its event stream has caught up, and answers with
          // what it actually gave — so the fallback to a read-only view is the
          // Host's decision, made against state only it can see, rather than a
          // guess made here. Once a 403 has proved this device has no Remote
          // Control grant, `requestedMode` sticks at `observe`.
          mode: requestedMode,
          attention: documentAttention(),
        })) as AttachResponse | null
        if (cancelled) return
        // An older Host answers `null`; a current one reports the mode it
        // actually granted, plus why it narrowed the request.
        const agent = result?.sourceHostAgent
        setOwner((current) =>
          agent === undefined
            ? undefined
            : current?.id === sessionId && current.sourceHostAgent === agent
              ? current
              : { id: sessionId, sourceHostAgent: agent }
        )
        setCanControl(requestedMode === "control" && result?.mode !== "observe")
        setAttachDowngrade(
          requestedMode === "observe" ? "missing-capability" : (result?.downgradeReason ?? null)
        )
        // The Host owns the lease cadence. Adopting the interval it reports
        // means a change there does not need a client release to take effect —
        // and a client renewing on a stale constant would silently lose its
        // attachment between renewals.
        const reported = result?.renewIntervalMs
        if (typeof reported === "number" && reported > 0 && reported !== renewalIntervalMs) {
          renewalIntervalMs = reported
          scheduleRenewal()
        }
      }

      /**
       * Attach, and fall back to an observe attachment on a control refusal.
       *
       * A control request is authorized at the RPC gate against
       * `workspace.write`, so a device without Remote Control never reaches the
       * attach handler at all: without this retry it held NO attachment — not
       * even the read-only one the mode exists for — and the renewal timer
       * re-issued the same 403 every interval for as long as the view was open.
       */
      const attachWithObserveFallback = async (): Promise<void> => {
        try {
          await attach()
        } catch (err) {
          if (cancelled) return
          if (requestedMode === "control" && isControlForbidden(err)) {
            requestedMode = "observe"
            setCanControl(false)
            setAttachDowngrade("missing-capability")
            await attach()
            return
          }
          throw err
        }
      }

      const scheduleRenewal = (): void => {
        if (renewal !== null) clearInterval(renewal)
        renewal = setInterval(() => {
          void attachWithObserveFallback().catch(() => {
            // A failed renewal is not a downgrade: the lease still has ~60s
            // left and the next tick may succeed. Only an explicit rejection
            // clears `canControl`.
          })
        }, renewalIntervalMs)
      }

      try {
        await attachWithObserveFallback()
      } catch (err) {
        if (cancelled) return
        if (isNotFound(err)) {
          setNotFound(true)
          setCanControl(false)
        } else if (isControlForbidden(err)) {
          setCanControl(false)
        }
        // else: retryable/network — stay optimistic, let transport reconnect.
      }

      // The Host's attachment is a lease, not a registration: it lapses after
      // `ATTACH_LEASE_TTL_MS` so a device that vanished stops collecting
      // approval prompts it will never answer. Re-attaching is the renewal —
      // it is idempotent and refreshes the expiry — and at a third of the TTL
      // two consecutive failures can be absorbed before the lease drops.
      scheduleRenewal()

      unsub = transport.subscribe<ClaudeEvent>(SIDECAR_EVENT, (evt) => {
        // `resync_required` is a synthetic, non-session-scoped frame the
        // transport dispatches after a cursor gap. History is the transcript
        // timeline's, so the gap needs nothing here.
        if (frameType(evt) === "resync_required") return
        // `sidecar_exited` is also non-session-scoped but terminal for every
        // host session — treat it as an end for the one we're watching.
        if (frameType(evt) === "sidecar_exited") {
          setSessionEnded(true)
          setStatusBoth("idle")
          setApprovals(NO_APPROVALS)
          return
        }
        if (!isForSession(evt, sessionId)) return
        switch (evt.type) {
          case "event": {
            const env = evt as SDKEventEnvelope
            const { messages: next, turnComplete } = applySdkEvent(messagesRef.current, env.event)
            if (next !== messagesRef.current) {
              messagesRef.current = next
              scheduleMessageCommit()
            }
            liveTurnCompleteRef.current = turnComplete
            setStatusBoth(turnComplete ? "idle" : "streaming")
            // An ask ends when its call does: the call's result (answered on
            // another device, or denied by the Host's backstop) or the end of
            // the turn. Any other progress is not an answer — parallel calls
            // and subagents keep streaming while one call waits.
            if (turnComplete) {
              setApprovals(NO_APPROVALS)
            } else {
              const settled = toolResultCallIds(env.event)
              if (settled.size > 0) {
                setApprovals((cur) => withoutApprovals(cur, (a) => settled.has(a.toolUseID)))
              }
            }
            return
          }
          case "permission_interrupted": {
            // The Host's waiter is gone and the call was already denied. Keep
            // the card as an honest notice the user dismisses, not an ask.
            setApprovals((cur) =>
              cur.some((a) => a.requestId === evt.requestId && a.status !== "interrupted")
                ? cur.map((a) =>
                    a.requestId === evt.requestId
                      ? { ...a, status: "interrupted" as const, interruptReason: evt.reason }
                      : a
                  )
                : cur
            )
            return
          }
          case "permission_request": {
            if (
              "remoteExecutionContext" in evt &&
              isRemoteExecutionContext(evt.remoteExecutionContext)
            ) {
              rememberRemoteApprovalContext(
                evt.sessionId,
                evt.requestId,
                evt.remoteExecutionContext
              )
            }
            const asked: PendingApproval = {
              sessionId: evt.sessionId,
              requestId: evt.requestId,
              toolUseID: evt.toolUseID,
              toolName: evt.toolName,
              input: evt.input,
              title: evt.title,
              displayName: evt.displayName,
              description: evt.description,
              blockedPath: evt.blockedPath,
              decisionReason: evt.decisionReason,
              // A per-call ask (ADR-0201, an enforced outbound call ADR-0239)
              // offers no standing grant here either.
              ...(evt.defaultToNo ? { defaultToNo: true } : {}),
              ...(evt.suppressAlwaysAllowRule || evt.requiresPerCallApproval
                ? { suppressAlwaysAllowRule: true }
                : {}),
              ...(evt.requiresPerCallApproval ? { requiresPerCallApproval: true } : {}),
            }
            // A repeated delivery of the same ask replaces it in place.
            setApprovals((cur) =>
              cur.some((a) => a.requestId === asked.requestId)
                ? cur.map((a) => (a.requestId === asked.requestId ? asked : a))
                : [...cur, asked]
            )
            return
          }
          case "session_ended": {
            setSessionEnded(true)
            setStatusBoth("idle")
            setApprovals(NO_APPROVALS)
            return
          }
          default:
            return
        }
      })
    })()

    return () => {
      cancelled = true
      if (renewal !== null) clearInterval(renewal)
      if (messageCommitFrame !== null) cancelAnimationFrame(messageCommitFrame)
      unsub?.()
      if (!sessionId) return
      // Best-effort detach so the host stops routing approvals here. No
      // `deviceId`: the Host releases the authenticated caller's own lease and
      // ignores any id in the payload, so sending one only invited spoofing.
      void transport.call("session_detach", { sessionId }).catch(() => {})
    }
  }, [sessionId, setStatusBoth])

  const send = useCallback(
    async (
      text: string,
      attachments: readonly UploadableAttachment[] = [],
      options?: RemoteSendOptions
    ) => {
      // An attachment with no caption is a message. Requiring text would make
      // "here, look at this screenshot" impossible to send from a phone.
      if (!sessionId || (!text.trim() && attachments.length === 0)) return
      if (sourceHostAgent) throw new Error(t("detail.continueOnSource"))
      try {
        // Bytes first, refs second. The Host refuses a `message.enqueue` whose
        // ref does not resolve, so uploading after enqueueing would guarantee
        // the rejection; and doing it here rather than inside the queue keeps
        // a 10 MB screenshot out of the durable action row entirely.
        const uploaded: UploadedAttachment[] = []
        for (const [index, attachment] of attachments.entries()) {
          uploaded.push(
            await uploadSessionAttachment(sessionId, attachment, {
              hash: attachment.hash,
              onProgress: (progress) => options?.onUploadProgress?.(index, progress),
            })
          )
        }
        const queued = await enqueueHostStateIntentIfAvailable({
          sessionId,
          action: {
            kind: "message.enqueue",
            messageId: options?.messageId ?? crypto.randomUUID(),
            text,
            attachments: uploaded.map(({ ref, name, mediaType, size, hash }) => ({
              ref,
              name,
              mediaType,
              size,
              hash,
            })),
          },
        })
        // The durable write must win the race with optimism. A negotiated
        // HostState target now owns dispatch; old Hosts retain the direct path.
        setStatusBoth("streaming")
        if (queued) return
        // No HostState target: the direct path has no ref to resolve, so an
        // attachment cannot ride it. Refusing the whole send would be worse
        // than saying so — the text is still worth delivering, and the user is
        // told the files were not.
        if (uploaded.length > 0) toast.warning(t("detail.attachmentsNeedHost"))
        // The direct path sends the same resolved options the chat controller
        // would. A bare `sendPrompt(sessionId, text)` reached the sidecar as
        // `options: {}`: no model, cwd, system prompt, tools, permission ruleset
        // or resume id, so each phone turn was a context-free, tool-less query
        // against the default model while the composer already said streaming.
        const [{ getSession }, { buildSendOptions }] = await Promise.all([
          import("@/lib/db/sessions"),
          import("@/hooks/chat/agent-chat-send-options"),
        ])
        const session = await getSession(sessionId)
        if (!session) throw new Error("session is not synced to this device yet")
        // The legacy paired transport has no accepted Host run receipt yet.
        // A client-side session (or another live run) cannot authorize this turn.
        const sendOptions = await buildSendOptions(session, text, undefined, undefined, undefined, {
          executionRunId: "",
        })
        await sendPrompt(sessionId, text, sendOptions)
      } catch (err) {
        setStatusBoth("idle")
        if (isControlForbidden(err)) {
          setCanControl(false)
          toast.warning(t("detail.controlLost"))
        } else {
          toast.error(t("detail.sendFailed", { reason: errReason(err) }))
        }
        throw err
      }
    },
    [sessionId, setStatusBoth, sourceHostAgent, t]
  )

  /**
   * Send a finished turn again as a branch, the way the desktop regenerates
   * and edits: the Host keeps what it replaces as siblings
   * (`HostStateMessageBranch`). Only a HostState Host that advertises the
   * field can take one; the view offers neither otherwise. The status moves
   * when the Host starts the turn, not here: a branch it refuses (the
   * conversation moved on, a turn started) starts nothing, and the outbox
   * shows the refusal.
   */
  const sendBranch = useCallback(
    async (messageId: string, text: string, branch: HostStateMessageBranch) => {
      if (sourceHostAgent) throw new Error(t("detail.continueOnSource"))
      if (!sessionId) return
      try {
        const queued = await enqueueHostStateIntentIfAvailable({
          sessionId,
          action: { kind: "message.enqueue", messageId, text, attachments: [], branch },
        })
        if (!queued) toast.warning(t("detail.branchNeedsHost"))
      } catch (err) {
        if (isControlForbidden(err)) {
          setCanControl(false)
          toast.warning(t("detail.controlLost"))
        } else {
          toast.error(t("detail.sendFailed", { reason: errReason(err) }))
        }
        throw err
      }
    },
    [sessionId, sourceHostAgent, t]
  )

  /** Regenerate the reply to `question`, the conversation's last one. */
  const regenerate = useCallback(
    (question: { id: string; text: string }) =>
      sendBranch(question.id, question.text, { kind: "regenerate" }),
    [sendBranch]
  )

  /** Send `text` in place of the question `messageId`, as a new sibling. */
  const editResend = useCallback(
    (messageId: string, text: string) =>
      sendBranch(crypto.randomUUID(), text, { kind: "edit", editsMessageId: messageId }),
    [sendBranch]
  )

  /**
   * Hand `text` to the Host's running turn as a person's steer (`turn.steer`,
   * audit F05). Resolves whether it went out: `false` when no HostState Host
   * can take one, so the composer queues the message instead. Text only — a
   * steer carries no files.
   */
  const steer = useCallback(
    async (text: string): Promise<boolean> => {
      if (sourceHostAgent || !sessionId || !text.trim()) return false
      try {
        const queued = await enqueueHostStateIntentIfAvailable({
          sessionId,
          action: { kind: "turn.steer", text },
        })
        return queued !== null
      } catch (err) {
        if (isControlForbidden(err)) {
          setCanControl(false)
          toast.warning(t("detail.controlLost"))
        } else {
          toast.error(t("detail.sendFailed", { reason: errReason(err) }))
        }
        throw err
      }
    },
    [sessionId, sourceHostAgent, t]
  )

  const interrupt = useCallback(async () => {
    if (!sessionId) return
    // Nothing in flight — don't fire a spurious interrupt RPC.
    if (statusRef.current !== "streaming") return
    try {
      // Stop goes out ahead of the sends still waiting in the outbox (it names
      // the turn it was pressed against), and those sends would otherwise each
      // start a new turn right after it. They come back to the composer.
      const withdrawn = await withdrawUnsentHostStateMessages(sessionId)
      const queued = await enqueueHostStateIntentIfAvailable({
        sessionId,
        action: { kind: "turn.abort" },
      })
      if (withdrawn.length > 0) {
        const ids = new Set(withdrawn.map((message) => message.messageId))
        messagesRef.current = messagesRef.current.filter((message) => !ids.has(message.id))
        setMessages(messagesRef.current)
        void restoreWithdrawnToComposer(sessionId, withdrawn).catch((error) =>
          console.error("restoring unsent messages failed", error)
        )
        toast.info(t("detail.unsentRestored", { count: withdrawn.length }))
      }
      if (queued) {
        setStatusBoth("idle")
        return
      }
      await interruptSession(sessionId)
      setStatusBoth("idle")
    } catch (err) {
      if (isControlForbidden(err)) {
        setCanControl(false)
        toast.warning(t("detail.controlLost"))
      } else {
        toast.error(t("detail.interruptFailed", { reason: errReason(err) }))
      }
    }
  }, [sessionId, setStatusBoth, t])

  const pendingApproval = approvals.find((a) => a.status !== "interrupted") ?? approvals[0] ?? null
  const approvalsWaiting = pendingApproval ? approvals.length - 1 : 0

  const dismissApproval = useCallback((requestId: string) => {
    setApprovals((cur) => withoutApprovals(cur, (a) => a.requestId === requestId))
  }, [])

  const respond = useCallback(
    async (decision: ApprovalDecision, options?: ApprovalResponseOptions) => {
      const approval = pendingApproval
      if (!approval) return
      // The answer clears the card it was given for, never one that arrived
      // while it was in flight.
      const clearAnswered = () =>
        setApprovals((cur) => withoutApprovals(cur, (a) => a.requestId === approval.requestId))
      // An interrupted ask was already denied on the Host; there is nothing
      // left to answer.
      if (approval.status === "interrupted") {
        clearAnswered()
        return
      }
      const reason = denialReasonOf(decision, options)
      try {
        const queued = options?.updatedInput
          ? false
          : await enqueueHostStateIntentIfAvailable({
              sessionId: approval.sessionId,
              action: {
                kind: "approval.respond",
                requestId: approval.requestId,
                decision,
              },
            })
        if (queued) {
          clearAnswered()
          if (reason) {
            await enqueueHostStateIntentIfAvailable({
              sessionId: approval.sessionId,
              action: { kind: "turn.steer", text: reason },
            })
          }
          return
        }
        const approvalArgs = [
          approval.sessionId,
          approval.requestId,
          decision === "allow_always" ? "allow" : decision,
        ] as const
        const message = reason ? denialMessageForModel(reason) : undefined
        if (options?.updatedInput) {
          await approveTool(...approvalArgs, message, options.updatedInput)
        } else if (message) {
          await approveTool(...approvalArgs, message)
        } else {
          await approveTool(...approvalArgs)
        }
        clearAnswered()
      } catch (err) {
        if (isControlForbidden(err)) {
          setCanControl(false)
          clearAnswered()
          toast.warning(t("detail.controlLost"))
        } else {
          // Keep the card mounted so the user can retry the decision.
          toast.error(t("approval.respondFailed", { reason: errReason(err) }))
        }
      }
    },
    [pendingApproval, t]
  )

  const reconcileTranscript = useCallback(() => {
    if (!liveTurnCompleteRef.current) return
    liveTurnCompleteRef.current = false
    messagesRef.current = []
    setMessages([])
  }, [])

  return {
    messages,
    status,
    pendingApproval,
    approvalsWaiting,
    dismissApproval,
    sourceHostAgent,
    canControl,
    attachDowngrade,
    sessionEnded,
    notFound,
    send,
    steer,
    regenerate,
    editResend,
    interrupt,
    respond,
    reconcileTranscript,
  }
}

const NO_APPROVALS: PendingApproval[] = []

/** `cur` without the entries `drop` matches; the same array when none do. */
function withoutApprovals(
  cur: PendingApproval[],
  drop: (approval: PendingApproval) => boolean
): PendingApproval[] {
  const next = cur.filter((approval) => !drop(approval))
  return next.length === cur.length ? cur : next.length === 0 ? NO_APPROVALS : next
}
