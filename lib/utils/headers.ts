/**
 * Lowercase HTTP header map normalization shared by host-neutral HTTP clients.
 */

export function lowerHeaders(
  headers: Iterable<[string, string]> | Record<string, unknown>
): Record<string, string> {
  const out: Record<string, string> = {}
  const entries: Iterable<[string, unknown]> =
    typeof (headers as Iterable<[string, string]>)[Symbol.iterator] === "function"
      ? (headers as Iterable<[string, string]>)
      : Object.entries(headers as Record<string, unknown>)
  for (const [k, v] of entries) out[k.toLowerCase()] = typeof v === "string" ? v : String(v)
  return out
}
