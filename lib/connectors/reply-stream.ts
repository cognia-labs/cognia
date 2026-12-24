/** Live reply previews; final delivery stays in the outbound queue. */
import type {
  PlatformAdapter,
  StreamReplyRequest,
} from "@cognia/plugin-contract/types/connectors/adapter"
import type { ConversationReference } from "@cognia/plugin-contract/types/connectors/event"
import { hasNoLeakingPii } from "@cognia/redact"
import { DIGITAL_TWIN_DISCLOSURE, twinShareProvenance } from "@/lib/twin/outbound-disclosure"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import type { PersonalSinkContext } from "@/lib/execution/personal-sink"
import { getAdapterInstance } from "@/lib/db/adapter-instances"
import { readForResolution } from "@/lib/db/conversation-overrides"
import { isInQuietRange } from "@/lib/notifications/policy/quiet-hours"
import { checkConnectorPersonalSink, personalDeliveryNotice } from "./personal-delivery"
import { resolveInboxSuppression } from "./policy-resolve"

export interface PreviewGate {
  /** Whether the next frame may be shown. The first yes begins the preview. */
  admit(): Promise<boolean>
  /** The chat shows part of this answer already. */
  begun(): boolean
}

/**
 * When a reply may be previewed, by the settings in force at each frame.
 *
 * Quiet hours hold a reply that has not begun to appear: no preview, and its
 * final waits in the queue. One the person is already reading is finished,
 * final included (`finishesPreview` on its job). Muting stops both at once.
 */
export function createPreviewGate(adapterId: string, conversationKey: string): PreviewGate {
  let begun = false
  return {
    begun: () => begun,
    async admit() {
      try {
        const [adapter, override] = await Promise.all([
          getAdapterInstance(adapterId),
          readForResolution(conversationKey),
        ])
        const { muted, quietHours } = resolveInboxSuppression(adapter ?? {}, override)
        if (muted) return false
        if (
          !begun &&
          quietHours &&
          isInQuietRange(Date.now(), quietHours.from, quietHours.to, quietHours.tz)
        )
          return false
        begun = true
        return true
      } catch {
        return false
      }
    },
  }
}

/**
 * Frames for an adapter whose stream needs no cancel (WeCom). One frame is on
 * its way at a time and only the newest text waits, so a slow check never
 * sends an older text after a newer one.
 */
export function createFrameSender(
  gate: PreviewGate,
  send: (text: string) => Promise<void>
): { offer(text: string): Promise<void>; close(): Promise<void> } {
  let latest: string | undefined
  let closed = false
  let running: Promise<void> | undefined
  const drain = async () => {
    while (latest !== undefined) {
      const text = latest
      latest = undefined
      if (!(await gate.admit()) || closed) continue
      await send(text).catch(() => undefined)
    }
    running = undefined
  }
  return {
    offer(text) {
      if (closed) return Promise.resolve()
      latest = text
      return (running ??= drain())
    },
    /** The answer is complete: no frame may follow its final message. */
    close() {
      closed = true
      latest = undefined
      return running ?? Promise.resolve()
    },
  }
}

/** A fixed leading disclosure preserves QQ's immutable delivered prefix. */
export function discloseReplyStreamText(text: string, twinId?: string): string {
  return twinId && !text.includes(DIGITAL_TWIN_DISCLOSURE)
    ? `${DIGITAL_TWIN_DISCLOSURE}\n\n${text}`
    : text
}

export function discloseReplyStreamSegments(segments: MessageSegment[], twinId: string) {
  const result = segments.map((segment) => ({ ...segment }))
  const first = result.find((segment) => segment.type === "text" || segment.type === "markdown")
  if (first?.type === "text") first.text = discloseReplyStreamText(first.text, twinId)
  else if (first?.type === "markdown") first.md = discloseReplyStreamText(first.md, twinId)
  else result.unshift({ type: "text", text: DIGITAL_TWIN_DISCLOSURE })
  return { segments: result, provenance: twinShareProvenance(twinId) }
}

/** Per-capture ownership for QQ previews. */
export function createReplyStream(input: {
  adapter?: PlatformAdapter
  conversationRef: ConversationReference
  streamKey: string
  enabled: boolean
  gate: PreviewGate
  signal?: AbortSignal
  sendOptions?: StreamReplyRequest["sendOptions"]
  conversationKey?: string
  personalContext: PersonalSinkContext
  /** Test seam; production always checks the live Host run on each frame. */
  checkPersonal?: typeof checkConnectorPersonalSink
}) {
  const { adapter, conversationRef, streamKey, signal } = input
  const intent = {
    ...(input.sendOptions ? { sendOptions: structuredClone(input.sendOptions) } : {}),
    ...(input.conversationKey ? { conversationKey: input.conversationKey } : {}),
  }
  if (
    !input.enabled ||
    adapter?.meta.type !== "qq-official" ||
    conversationRef.scene !== "c2c" ||
    !adapter.streamReply
  )
    return undefined
  let accepting = true
  let cancelled = false
  let started = false
  let handedOff = false
  let cancellation: Promise<void> | undefined
  let inFlight: Promise<void> | undefined
  let latest: { text: string; final: boolean } | undefined
  let lastOffered: string | undefined
  let lastSentText = ""
  let personalStopped = false
  const cancel = (): Promise<void> => {
    cancelled = true
    accepting = false
    latest = undefined
    signal?.removeEventListener("abort", aborted)
    if (handedOff) return inFlight ?? Promise.resolve()
    cancellation ??= (inFlight ?? Promise.resolve())
      .then(() =>
        started && !handedOff
          ? adapter.cancelStreamReply?.({ conversationRef, streamKey, ...intent })
          : undefined
      )
      .catch(() => undefined)
    return cancellation
  }
  const drain = (): Promise<void> => {
    if (inFlight) return inFlight
    inFlight = (async () => {
      while (latest && !personalStopped && !cancelled && !signal?.aborted) {
        const frame = latest
        latest = undefined
        const decision = await (input.checkPersonal ?? checkConnectorPersonalSink)(
          input.personalContext,
          adapter.id,
          input.conversationKey,
          frame.text,
          { adapter }
        )
        if (cancelled || signal?.aborted) return
        if (decision.outcome !== "allow") {
          personalStopped = true
          accepting = false
          const notice = await personalDeliveryNotice(false)
          if (cancelled || signal?.aborted) return
          await adapter.streamReply!({
            conversationRef,
            streamKey,
            text: lastSentText ? `${lastSentText}\n\n${notice}` : notice,
            ...intent,
          })
          await adapter.cancelStreamReply?.({ conversationRef, streamKey, ...intent })
          handedOff = true
          signal?.removeEventListener("abort", aborted)
          return
        }
        // A final refresh always checks live taint, without replaying identical preview bytes.
        if (!frame.final || frame.text !== lastSentText) {
          const admitted = await input.gate.admit()
          if (cancelled || signal?.aborted) return
          if (!admitted) continue
          started = true
          await adapter.streamReply!({ conversationRef, streamKey, text: frame.text, ...intent })
          lastSentText = frame.text
        }
      }
    })()
      .catch(() => {
        personalStopped = true
        accepting = false
      })
      .finally(() => {
        inFlight = undefined
        // A capture/partial can arrive after the loop exits but before this
        // promise settles. Include that latest frame in the returned drain.
        if (latest && !personalStopped && !cancelled && !signal?.aborted) return drain()
      })
    return inFlight
  }
  const aborted = () => {
    void cancel()
  }
  signal?.addEventListener("abort", aborted, { once: true })
  return {
    streamKey,
    onPartial: (text: string): Promise<void> => {
      if (!accepting || cancelled || signal?.aborted || !hasNoLeakingPii(text))
        return Promise.resolve()
      lastOffered = text
      latest = { text, final: false }
      return drain()
    },
    captured: () => {
      accepting = false
      if (!personalStopped && !cancelled && lastOffered !== undefined)
        latest = { text: latest?.text ?? lastOffered, final: true }
      return drain()
    },
    handoff: () => {
      accepting = false
      handedOff = true
      signal?.removeEventListener("abort", aborted)
    },
    cancel,
  }
}
