/**
 * Shared state types and safe field-extraction helpers for SDK-to-canonical event mapping.
 */

export type { CanonicalEvent } from "../../../shared/wire/outbound.ts"

/** Per-attempt state tracked while projecting raw SDK messages into canonical events. */
export interface SdkMappingState {
  sawStreamEvents: boolean
  activeStreamMessageId?: string
  streamedMessageIds?: Set<string>
  childStreams?: Map<string, SdkMappingState>
  emittedToolCallIds?: Set<string>
  expectStructuredOutput?: boolean
}

/** Narrow an unknown value to a plain string-keyed record, returning `{}` otherwise. */
export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

/** Return the value if it is a string, or `undefined`. */
export const asString = (v: unknown) => (typeof v === "string" ? v : undefined)

/** Return the value if it is a finite number, or `undefined`. */
export const asNumber = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined

/** Drop undefined values so envelopes stay stable across emitters. */
export function compact<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v
  return out as T
}
