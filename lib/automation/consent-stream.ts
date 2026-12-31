/**
 * The desktop's questions as they come and go: a queue of the prompts that wait
 * for a person, and the one way to answer them. The consent card, the phone
 * sheet and the live voice call (ADR-0290 §6) read the same queue.
 *
 * Prompts are deduplicated by the broker's id, since a reconnect can replay a
 * frame, and leave the queue when the host says so (`automation:consent-settled`):
 * answered on another device, withdrawn by a stop, or out of time.
 */

import type { transport } from "@/lib/tauri"

import { desktop, type ConsentRequestEvent, type ConsentSettledEvent } from "./client"
import {
  CONSENT_REQUEST_EVENT,
  CONSENT_SETTLED_EVENT,
  consentPromptOf,
  isConsentSettled,
  markConsentSettled,
} from "./consent-routing"

export interface PendingConsent extends ConsentRequestEvent {
  /** Wall-clock deadline for the renderer-side countdown. */
  expiresAt: number
  /** Where this device's own answer stands. Absent until one is given. */
  answer?: { state: "sending" } | { state: "failed"; error: string }
}

type ConsentSource = Pick<typeof transport, "subscribe" | "whenSubscribed">

/** `gone`: it is no longer asked, so the answer changed nothing. */
export type ConsentReceipt = "answered" | "failed" | "gone"

export interface ConsentStream {
  /**
   * Resolve a prompt. It stays in the queue until the host has the answer, and
   * stays answerable if the answer did not arrive. `persist` = "don't ask again
   * for this tuple", bounded by `grantDurationMs` (the broker defaults and
   * clamps it, see `consent-durations.ts`).
   */
  respond(
    event: PendingConsent,
    allow: boolean,
    persist?: boolean,
    grantDurationMs?: number
  ): Promise<ConsentReceipt>
  /** Drop what ran out. The host enforces the real timeout; this is tidy-up. */
  sweep(now: number): void
  close(): void
}

export function openConsentStream({
  source,
  isCurrent = () => true,
  onQueue,
  onExpired,
}: {
  source: ConsentSource
  /** False once another computer answers this window's calls. */
  isCurrent?: () => boolean
  /** The queue after every change, oldest first. */
  onQueue: (queue: PendingConsent[]) => void
  /** Nobody answered a prompt in time, so its step was refused. An answer that was on its way hears so itself. */
  onExpired?: (prompt: PendingConsent) => void
}): ConsentStream {
  let queue: PendingConsent[] = []
  let closed = false
  /** Answers on their way, and whether the prompt was over before one arrived. */
  const sending = new Map<string, { late: boolean }>()
  const current = () => !closed && isCurrent()
  const change = (next: PendingConsent[]) => {
    if (closed) return
    queue = next
    onQueue(queue)
  }
  const drop = (id: string) => {
    markConsentSettled(id)
    change(queue.filter((prompt) => prompt.id !== id))
  }

  const receive = (events: ConsentRequestEvent[], budgetStartedAt: number) => {
    if (!current() || events.length === 0) return
    const receivedAt = Date.now()
    const next = [...queue]
    for (const payload of events) {
      if (isConsentSettled(payload.id)) continue
      const expiresAt = budgetStartedAt + payload.timeoutMs
      const index = next.findIndex((prompt) => prompt.id === payload.id)
      if (index >= 0) {
        next[index] = { ...next[index], expiresAt: Math.min(next[index].expiresAt, expiresAt) }
      } else if (expiresAt > receivedAt) {
        next.push({ ...payload, expiresAt })
      }
    }
    change(next.filter((prompt) => prompt.expiresAt > receivedAt && !isConsentSettled(prompt.id)))
  }

  // Subscribe before reading the snapshot: neither side of the async listen
  // boundary can lose the first request. This reads; it never retries actions.
  const unsubRequest = source.subscribe<ConsentRequestEvent>(CONSENT_REQUEST_EVENT, (payload) =>
    receive([payload], Date.now())
  )
  const unsubSettled = source.subscribe<ConsentSettledEvent>(
    CONSENT_SETTLED_EVENT,
    ({ id, outcome }) => {
      if (!current()) return
      const prompt = queue.find((waiting) => waiting.id === id)
      const answer = sending.get(id)
      if (answer) answer.late = outcome !== "answered"
      drop(id)
      if (prompt && !answer && outcome === "expired") onExpired?.(prompt)
    }
  )
  void (async () => {
    try {
      await source.whenSubscribed?.([CONSENT_REQUEST_EVENT])
      if (!current()) return
      const startedAt = Date.now()
      const pending = await desktop.consentPending()
      // The broker returns remaining time. Anchor before the RPC so transit
      // time cannot extend its deadline.
      receive(pending, startedAt)
    } catch (err) {
      if (current()) console.warn("automation_consent_pending failed", err)
    }
  })()

  return {
    async respond(event, allow, persist = false, grantDurationMs) {
      if (
        !current() ||
        isConsentSettled(event.id) ||
        sending.has(event.id) ||
        event.expiresAt <= Date.now()
      ) {
        return "gone"
      }
      const show = (answer: PendingConsent["answer"]) =>
        change(queue.map((prompt) => (prompt.id === event.id ? { ...prompt, answer } : prompt)))
      const mine = { late: false }
      sending.set(event.id, mine)
      show({ state: "sending" })
      try {
        await desktop.consentRespond({
          id: event.id,
          allow,
          persist,
          prompt: persist ? consentPromptOf(event) : undefined,
          grantDurationMs: persist ? grantDurationMs : undefined,
        })
        drop(event.id)
        // The host takes an answer to a prompt that is over, and does nothing with it.
        return mine.late ? "gone" : "answered"
      } catch (err) {
        // The answer may still have arrived and only its receipt been lost. The
        // host knows: a request it no longer lists needs no second answer.
        const waiting = await desktop
          .consentPending()
          .then((pending) => pending.some((prompt) => prompt.id === event.id))
          .catch(() => true)
        if (mine.late) return "gone"
        if (waiting) {
          show({ state: "failed", error: err instanceof Error ? err.message : String(err) })
          return "failed"
        }
        drop(event.id)
        return "answered"
      } finally {
        sending.delete(event.id)
      }
    },
    sweep(now) {
      const left = queue.filter((prompt) => prompt.expiresAt > now - 1000)
      if (left.length !== queue.length) change(left)
    },
    close() {
      closed = true
      unsubRequest()
      unsubSettled()
    },
  }
}
