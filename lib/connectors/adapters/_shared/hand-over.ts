/**
 * Handing a platform's messages to the bus: each one is on disk before anything
 * slow happens to it, and one conversation's messages arrive in the order they
 * were sent.
 */

import type { AdapterContext } from "@cognia/plugin-contract/types/connectors/adapter"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type {
  ConnectorCallbackDecision,
  ConnectorCallbackEvent,
} from "@cognia/plugin-contract/types/connectors/interaction"
import { getBus, registerInboundAcceptanceHook } from "@/lib/connectors/bus"

const RETRY_MIN_MS = 250
const RETRY_MAX_MS = 30_000
/** About a minute in all. */
const RETRY_TIMES = 8

/**
 * Resolves once the bus has the event on disk. Its attachments are downloaded
 * after that, in the conversation's own queue: what follows it there waits for
 * them, other conversations do not, and a restart takes them up again through
 * `registerInboundMediaEnricher`.
 *
 * `mayRetry` is for a feed that sends each message once: the bus is asked again
 * for about a minute while it cannot take one.
 */
export async function handOver(
  ctx: Pick<AdapterContext, "emit">,
  event: NormalizedInboundEvent,
  options: {
    enrich: (event: NormalizedInboundEvent) => Promise<void>
    mayRetry?: () => boolean
  }
): Promise<void> {
  await forAMinute(
    () =>
      new Promise<void>((accept, reject) => {
        registerInboundAcceptanceHook(event, {
          onAccepted: accept,
          afterAccepted: () => options.enrich(event),
        })
        void ctx.emit(event).then(accept, reject)
      }),
    options.mayRetry
  )
}

/**
 * Hands over a click from a platform that sends each one once. It is asked
 * about again until the bus has an answer, which `onDecision` reports, and
 * rejects when there is none within about a minute.
 */
export async function handOverClick(
  callback: ConnectorCallbackEvent,
  options: {
    mayRetry: () => boolean
    onDecision?: (decision: ConnectorCallbackDecision) => void
  }
): Promise<void> {
  await forAMinute(async () => {
    const outcome = await getBus().dispatchConnectorCallback(callback, {
      onDecision: (decision) => {
        // Another press of the same button is being answered: ask again.
        if (decision.status !== "in_flight") options.onDecision?.(decision)
      },
    })
    if (outcome === "retry") throw new Error("the click could not be recorded")
  }, options.mayRetry)
}

async function forAMinute(take: () => Promise<void>, mayRetry?: () => boolean): Promise<void> {
  for (let failures = 0; ;) {
    try {
      return await take()
    } catch (error) {
      if (++failures > RETRY_TIMES || !mayRetry?.()) throw error
      await new Promise((resolve) => setTimeout(resolve, RETRY_MIN_MS * 2 ** (failures - 1)))
      if (!mayRetry()) throw error
    }
  }
}

/**
 * Repeats `take` until it goes through, for a feed that can wait with what
 * follows: nothing behind the failed one is taken in before it. Resolves early
 * when `signal` aborts.
 */
export async function untilTaken(
  signal: AbortSignal,
  take: () => Promise<void>,
  onFailure: () => void
): Promise<void> {
  for (let wait = RETRY_MIN_MS; !signal.aborted; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
    try {
      return await take()
    } catch {
      if (signal.aborted) return
      onFailure()
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          signal.removeEventListener("abort", finish)
          resolve()
        }
        const timer = setTimeout(finish, wait)
        signal.addEventListener("abort", finish, { once: true })
      })
    }
  }
}

/**
 * Keeps one conversation's messages in the order they arrived when some take
 * longer to make ready than others. `ready` is already running, so they are
 * made ready side by side; only `deliver` waits for the ones before it.
 */
export function createArrivalOrder(): <T>(
  conversation: string,
  ready: Promise<T>,
  deliver: (value: T) => Promise<void>
) => Promise<void> {
  const last = new Map<string, Promise<void>>()
  return async (conversation, ready, deliver) => {
    // It may fail long before its turn; the failure is reported then.
    ready.catch(() => undefined)
    const turn = (last.get(conversation) ?? Promise.resolve()).then(async () =>
      deliver(await ready)
    )
    const settled = turn.catch(() => undefined)
    last.set(conversation, settled)
    try {
      await turn
    } finally {
      if (last.get(conversation) === settled) last.delete(conversation)
    }
  }
}
