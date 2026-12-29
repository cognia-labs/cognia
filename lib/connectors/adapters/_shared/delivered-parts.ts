import type { AdapterSendOptions } from "@cognia/plugin-contract/types/connectors/adapter"

/**
 * The messages one request becomes, sent in order. Those an earlier attempt
 * already delivered are not sent again, and each new one is reported at once,
 * so the next attempt goes on after it.
 *
 * Ask `alreadyDelivered()` before each message and `confirm` its id after it.
 */
export function deliveredParts(total: number, options?: AdapterSendOptions) {
  // The caller may append to its own list while this attempt runs.
  const before = (options?.deliveredParts ?? []).slice(0, total)
  const ids = before.flatMap((part) => (part.id ? [part.id] : []))
  let next = 0
  return {
    /** Ids of the delivered messages, of this attempt and of earlier ones. */
    ids,
    /** Whether some arrived and nobody recorded which: a repeat would double them. */
    unrecorded: () => next > before.length && !options?.onPartDelivered,
    /** Whether the message now due has arrived. Moves on to the next one if so. */
    alreadyDelivered(): boolean {
      if (next >= before.length) return false
      next += 1
      return true
    },
    async confirm(id: string): Promise<void> {
      next += 1
      ids.push(id)
      if (total > 1) await options?.onPartDelivered?.({ id })
    },
  }
}
