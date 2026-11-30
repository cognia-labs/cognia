/**
 * A stable digest of a JSON value, for binding a person's decision to the
 * exact text they saw (a plan revision, a readiness report).
 *
 * Not a security boundary: the host checks that a decision names the
 * revision it was asked at, and this only has to change whenever what the
 * person reads changes. FNV-1a over canonical JSON, two 32-bit lanes, so it
 * runs the same in every plugin runtime without Web Crypto.
 */

/** JSON with object keys sorted at every level. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`
}

function fnv1a(text: string, seed: number): number {
  let hash = seed >>> 0
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/** 16 hex characters. */
export function digestOf(value: unknown): string {
  const text = canonicalJson(value)
  const high = fnv1a(text, 0x811c9dc5)
  const low = fnv1a(text, 0x050c5d1f)
  return `${high.toString(16).padStart(8, "0")}${low.toString(16).padStart(8, "0")}`
}
