"use client"

/**
 * The pet card's connection to the main window (ADR-0273 §5, plan §4.2, §5).
 *
 * 1. Subscribes to the broadcast `claude://message` frames first and buffers
 *    them, then asks the main window for a snapshot; the snapshot's running
 *    turn plus the buffered frames that replay safely become the live tail
 *    (`lib/pet/card/live-tail.ts`). Later frames of the pet conversation are
 *    reduced as they come.
 * 2. A snapshot that times out is retried after 1s, 3s and 7s; then the card
 *    is `unreachable` and offers to open the main window. The main window's
 *    `ready` announcement, a pet change or a clear take a fresh snapshot.
 * 3. While it shows a conversation the card renews its presence lease, which
 *    holds the conversation open in the main window so its permission
 *    requests come here instead of being denied; it drops the lease when the
 *    card goes away.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { UIMessage } from "ai"
import type { PendingApproval, SDKMessage } from "@cognia/agent-config-types"
import { applySdkEvent } from "@/lib/chat/sdk-message-adapter"
import type { TranscriptSource } from "@/lib/chat/transcript/source"
import {
  connectCardBridge,
  petCardFailureOf,
  type CardBridge,
  type PetCardChannelLike,
} from "@/lib/pet/card/bridge"
import { NO_PET_ACTIVITY, type PetActivity } from "@/lib/pet/activity/tray"
import { replayBufferedFrames } from "@/lib/pet/card/live-tail"
import {
  isPetCardSnapshot,
  PET_CARD_PRESENCE_RENEW_MS,
  PET_CARD_RETRY_DELAYS_MS,
  type PetCardConversationState,
  type PetCardDictationUpdate,
  type PetCardEvent,
  type PetCardSnapshot,
} from "@/lib/pet/card/protocol"
import type { LiveVoiceCallUpdate } from "@/lib/voice/live/call"
import { createPetCardTranscriptSource } from "@/lib/pet/card/transcript-source"
import { isTauri } from "@/lib/platform/detect"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"

const FRAME_EVENT = "claude://message"
/** Frames kept while a snapshot is in flight; a turn rarely streams more in one round trip. */
const BUFFER_LIMIT = 2_000

/** Where the card's frames come from (the broadcast sidecar channel on the desktop). */
export interface PetCardFrameSource {
  subscribe(listener: (frame: unknown) => void): () => void
}

/** The broadcast `claude://message` channel, through Tauri's event API. */
export const tauriPetCardFrames: PetCardFrameSource = {
  subscribe(listener) {
    if (!isTauri()) return () => {}
    let disposed = false
    let unlisten: (() => void) | null = null
    void import("@tauri-apps/api/event")
      .then(({ listen }) => listen<unknown>(FRAME_EVENT, (event) => listener(event.payload)))
      .then((stop) => {
        if (disposed) safeUnlisten(stop)
        else unlisten = stop
      })
      .catch((error: unknown) => console.warn("pet card could not listen to the chat", error))
    return () => {
      disposed = true
      if (unlisten) safeUnlisten(unlisten)
    }
  },
}

export type PetCardPhase = "connecting" | "unreachable" | "ready"

export interface PetCardSession {
  phase: PetCardPhase
  /** Snapshot attempts made in this connection (1 on the first). */
  attempt: number
  snapshot: PetCardSnapshot | null
  state: PetCardConversationState | null
  approvals: PendingApproval[]
  /** What the activity tray lists. */
  activity: PetActivity
  /** The running turn as this card has reduced it. */
  tail: UIMessage[]
  request: CardBridge["request"]
  /** Pages the pet conversation's history through the main window. */
  source: TranscriptSource
  /**
   * Follow the files this card handed over: `attachment` when one moved on,
   * `ready` when the main window restarted and holds none of them any more.
   */
  subscribeAttachments(listener: PetCardAttachmentListener): () => void
  /** Follow the dictation this card records for the main window to recognise. */
  subscribeDictation(listener: PetCardDictationListener): () => void
  /** Follow the voice call this card holds. */
  subscribeCall(listener: PetCardCallListener): () => void
  /** Start over after `unreachable`. */
  retry(): void
  /** Take a fresh snapshot (after a write the card made). */
  refresh(): void
  /**
   * Release a finished turn's tail once the timeline holds it. A turn still
   * running is never dropped.
   */
  reconcileTail(): void
}

export type PetCardAttachmentListener = (
  event: Extract<PetCardEvent, { event: "attachment" | "ready" }>
) => void

export type PetCardDictationListener = (dictationId: string, update: PetCardDictationUpdate) => void

export type PetCardCallListener = (callId: string, update: LiveVoiceCallUpdate) => void

export interface PetCardSessionOptions {
  channel?: PetCardChannelLike
  frames?: PetCardFrameSource
  retryDelaysMs?: readonly number[]
  timeoutMs?: number
}

interface FrameEnvelope {
  type?: unknown
  sessionId?: unknown
  event?: unknown
}

/**
 * The card's end of the bridge as the view holds it: the connected bridge (or
 * none between connections) and the transcript revision listeners. A closure
 * made once per card, so the transcript source built over it stays stable
 * across reconnections.
 */
interface CardLink {
  request: CardBridge["request"]
  attach(bridge: CardBridge): void
  detach(bridge: CardBridge): void
  subscribeRevision(listener: (conversationId: string, revision: number) => void): () => void
  publishRevision(conversationId: string, revision: number): void
  subscribeAttachments(listener: PetCardAttachmentListener): () => void
  publishAttachment(event: Parameters<PetCardAttachmentListener>[0]): void
  subscribeDictation(listener: PetCardDictationListener): () => void
  publishDictation: PetCardDictationListener
  subscribeCall(listener: PetCardCallListener): () => void
  publishCall: PetCardCallListener
}

function createCardLink(): CardLink {
  let current: CardBridge | null = null
  const listeners = new Set<(conversationId: string, revision: number) => void>()
  const attachmentListeners = new Set<PetCardAttachmentListener>()
  const dictationListeners = new Set<PetCardDictationListener>()
  const callListeners = new Set<PetCardCallListener>()
  return {
    request: (kind, body, requestOptions) => {
      if (!current) return Promise.reject(new Error("pet card bridge is not connected"))
      return current.request(kind, body, requestOptions)
    },
    attach(bridge) {
      current = bridge
    },
    detach(bridge) {
      if (current === bridge) current = null
    },
    subscribeRevision(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    publishRevision(conversationId, revision) {
      for (const listener of listeners) listener(conversationId, revision)
    },
    subscribeAttachments(listener) {
      attachmentListeners.add(listener)
      return () => attachmentListeners.delete(listener)
    },
    publishAttachment(event) {
      for (const listener of attachmentListeners) listener(event)
    },
    subscribeDictation(listener) {
      dictationListeners.add(listener)
      return () => dictationListeners.delete(listener)
    },
    publishDictation(dictationId, update) {
      for (const listener of [...dictationListeners]) listener(dictationId, update)
    },
    subscribeCall(listener) {
      callListeners.add(listener)
      return () => callListeners.delete(listener)
    },
    publishCall(callId, update) {
      for (const listener of [...callListeners]) listener(callId, update)
    },
  }
}

export function usePetCardSession(options: PetCardSessionOptions = {}): PetCardSession {
  // The seams are fixed for the card's life: a caller that passes a fresh
  // options object per render must not reconnect on every render.
  const [{ channel, frames = tauriPetCardFrames, timeoutMs, retryDelaysMs }] = useState(options)
  const retryDelays = retryDelaysMs ?? PET_CARD_RETRY_DELAYS_MS
  const [phase, setPhase] = useState<PetCardPhase>("connecting")
  const [attempt, setAttempt] = useState(0)
  const [snapshot, setSnapshot] = useState<PetCardSnapshot | null>(null)
  const [state, setState] = useState<PetCardConversationState | null>(null)
  const [approvals, setApprovals] = useState<PendingApproval[]>([])
  const [activity, setActivity] = useState<PetActivity>(NO_PET_ACTIVITY)
  const [tail, setTail] = useState<UIMessage[]>([])
  const [generation, setGeneration] = useState(0)

  const [link] = useState(createCardLink)
  const tailRef = useRef<UIMessage[]>([])
  const turnCompleteRef = useRef(false)
  const loadRef = useRef<(() => void) | null>(null)

  const request = link.request
  const source = useMemo(
    () =>
      createPetCardTranscriptSource({
        request: link.request,
        subscribeRevision: link.subscribeRevision,
      }),
    [link]
  )

  useEffect(() => {
    let disposed = false
    let conversationId: string | null = null
    let buffering = true
    let buffer: { sessionId: string; event: SDKMessage }[] = []
    let inFlight = false
    let again = false
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let presenceTimer: ReturnType<typeof setInterval> | null = null
    let commitFrame: number | null = null

    const commitTail = () => {
      if (commitFrame !== null) return
      const run = () => {
        commitFrame = null
        if (!disposed) setTail(tailRef.current)
      }
      if (typeof requestAnimationFrame === "function") commitFrame = requestAnimationFrame(run)
      else run()
    }

    const stopPresence = () => {
      if (presenceTimer !== null) clearInterval(presenceTimer)
      presenceTimer = null
    }

    const renewPresence = () => {
      void bridge.request("presence", {}).catch(() => {
        // A missed renewal is absorbed by the lease; the next one may land.
      })
    }

    const startPresence = () => {
      stopPresence()
      renewPresence()
      presenceTimer = setInterval(renewPresence, PET_CARD_PRESENCE_RENEW_MS)
    }

    const onEvent = (event: PetCardEvent) => {
      if (disposed) return
      switch (event.event) {
        case "ready":
          link.publishAttachment(event)
          load(0)
          return
        case "conversation-changed":
          load(0)
          return
        case "attachment":
          link.publishAttachment(event)
          return
        case "dictation":
          link.publishDictation(event.dictationId, event.update)
          return
        case "call":
          link.publishCall(event.callId, event.update)
          return
        case "activity":
          setActivity(event.activity)
          return
        case "state":
          if (event.state.conversationId !== conversationId) return
          setState(event.state)
          link.publishRevision(event.state.conversationId, event.state.revision)
          return
        case "approvals":
          if (event.conversationId === conversationId) setApprovals(event.approvals)
          return
      }
    }

    const bridge = connectCardBridge({
      ...(channel ? { channel } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      onEvent,
    })
    link.attach(bridge)

    const stopFrames = frames.subscribe((raw) => {
      const frame = raw as FrameEnvelope | null
      if (!frame || frame.type !== "event" || typeof frame.sessionId !== "string") return
      const event = frame.event as SDKMessage | undefined
      if (!event || typeof event !== "object") return
      if (buffering) {
        // The conversation is not known until the snapshot lands: keep every
        // conversation's frames and pick the pet's out of them then.
        buffer.push({ sessionId: frame.sessionId, event })
        if (buffer.length > BUFFER_LIMIT) buffer = buffer.slice(-BUFFER_LIMIT)
        return
      }
      if (frame.sessionId !== conversationId) return
      const reduced = applySdkEvent(tailRef.current, event)
      if (reduced.turnComplete) turnCompleteRef.current = true
      else if (reduced.messages !== tailRef.current) turnCompleteRef.current = false
      if (reduced.messages !== tailRef.current) {
        tailRef.current = reduced.messages
        commitTail()
      }
    })

    function load(nextAttempt: number) {
      if (disposed) return
      if (retryTimer !== null) clearTimeout(retryTimer)
      retryTimer = null
      if (inFlight) {
        again = true
        return
      }
      inFlight = true
      buffering = true
      buffer = []
      setAttempt(nextAttempt + 1)
      if (nextAttempt === 0) setPhase((current) => (current === "ready" ? current : "connecting"))
      void bridge
        .request("snapshot", {})
        .then((value) => {
          if (disposed) return
          if (!isPetCardSnapshot(value)) throw new Error("malformed pet card snapshot")
          conversationId = value.conversationId
          const own = conversationId
            ? buffer
                .filter((entry) => entry.sessionId === conversationId)
                .map((entry) => entry.event)
            : []
          const replayed = replayBufferedFrames(value.liveTail, own)
          tailRef.current = replayed.messages
          turnCompleteRef.current = replayed.turnComplete
          buffer = []
          buffering = false
          setSnapshot(value)
          setState(value.state)
          setApprovals(value.approvals)
          setActivity(value.activity)
          setTail(replayed.messages)
          setPhase("ready")
          if (conversationId) startPresence()
          else stopPresence()
        })
        .catch((error: unknown) => {
          if (disposed) return
          const failure = petCardFailureOf(error)
          if (failure === "disposed") return
          buffering = false
          buffer = []
          if (nextAttempt < retryDelays.length) {
            setPhase((current) => (current === "ready" ? current : "connecting"))
            retryTimer = setTimeout(() => load(nextAttempt + 1), retryDelays[nextAttempt])
          } else {
            setPhase("unreachable")
          }
        })
        .finally(() => {
          inFlight = false
          if (again && !disposed) {
            again = false
            load(0)
          }
        })
    }
    loadRef.current = () => load(0)
    load(0)

    const leave = () => {
      if (conversationId) void bridge.request("presence", { leaving: true }).catch(() => {})
    }
    if (typeof window !== "undefined") window.addEventListener("pagehide", leave)

    return () => {
      disposed = true
      loadRef.current = null
      if (typeof window !== "undefined") window.removeEventListener("pagehide", leave)
      leave()
      stopPresence()
      if (retryTimer !== null) clearTimeout(retryTimer)
      if (commitFrame !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(commitFrame)
      }
      stopFrames()
      bridge.dispose()
      link.detach(bridge)
    }
  }, [channel, frames, timeoutMs, retryDelays, generation, link])

  const retry = useCallback(() => {
    setPhase("connecting")
    setGeneration((value) => value + 1)
  }, [])

  const refresh = useCallback(() => loadRef.current?.(), [])

  const reconcileTail = useCallback(() => {
    if (!turnCompleteRef.current || tailRef.current.length === 0) return
    tailRef.current = []
    turnCompleteRef.current = false
    setTail([])
  }, [])

  return {
    phase,
    attempt,
    snapshot,
    state,
    approvals,
    activity,
    tail,
    request,
    source,
    subscribeAttachments: link.subscribeAttachments,
    subscribeDictation: link.subscribeDictation,
    subscribeCall: link.subscribeCall,
    retry,
    refresh,
    reconcileTail,
  }
}
