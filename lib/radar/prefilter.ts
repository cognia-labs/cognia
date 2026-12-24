/**
 * Which items a report is written from.
 *
 * Two kinds of input share its budget and are chosen differently. An
 * obligation or a calendar signal is one particular thing to do: it is never
 * merged with another that happens to read the same, and it is seated first.
 * Memories and captures are knowledge: they fill what is left, best first,
 * skipping near-duplicates.
 */

import type { RadarDataItem } from "@cognia/plugin-contract/types/radar/index"
import { radarItemPromptText } from "./prompts"

/** N-gram size for the Jaccard similarity dedup. */
const NGRAM_SIZE = 3
/** Items above this Jaccard similarity are treated as near-duplicates. */
const SIMILARITY_THRESHOLD = 0.8

/**
 * Salience score for an item. Base = memory importance (1..10) or a neutral 3;
 * richer text scores slightly higher (a longer note carries more signal).
 */
export function computeImportance(item: RadarDataItem): number {
  let score = item.importance ?? 3
  const len = item.text.trim().length
  if (len > 200) score += 1
  if (len > 600) score += 1
  // Captured items are explicit user saves — a small salience bump.
  if (item.source === "capture") score += 1
  return score
}

/** Character n-gram set of the normalized text. */
export function ngrams(text: string, n = NGRAM_SIZE): Set<string> {
  const norm = text.toLowerCase().replace(/\s+/g, " ").trim()
  const out = new Set<string>()
  if (norm.length < n) {
    if (norm) out.add(norm)
    return out
  }
  for (let i = 0; i <= norm.length - n; i++) out.add(norm.slice(i, i + n))
  return out
}

/** Whether two n-gram sets are at least `threshold` alike (Jaccard). */
export function alike(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
  threshold = SIMILARITY_THRESHOLD
): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  if (large.size === 0) return true
  // Sets this different in size cannot reach the threshold.
  if (small.size < threshold * large.size) return false
  // The overlap that puts intersection / union at the threshold.
  const needed = (threshold / (1 + threshold)) * (small.size + large.size)
  let shared = 0
  let left = small.size
  for (const gram of small) {
    if (large.has(gram)) shared += 1
    left -= 1
    if (shared >= needed) return true
    if (shared + left < needed) return false
  }
  return shared >= needed
}

/** Highest score first; among equals, the most recent. */
export function bySalience(a: RadarDataItem, b: RadarDataItem): number {
  return computeImportance(b) - computeImportance(a) || b.at - a.at
}

export function isCommitment(item: RadarDataItem): boolean {
  return item.source === "obligation" || item.source === "external"
}

/**
 * The best `budget` knowledge items, near-duplicates left out in favour of the
 * better one. `admit` is the privacy gate: it returns the item as it may be
 * used, or `null`.
 *
 * Stops as soon as the budget is filled, so each candidate is gated and
 * compared with at most `budget` others however much the person has saved.
 * Compared is what the model will read of an item, not its full text.
 */
export function selectKnowledge(
  candidates: readonly RadarDataItem[],
  budget: number,
  admit: (item: RadarDataItem) => RadarDataItem | null
): RadarDataItem[] {
  const kept: { item: RadarDataItem; grams: Set<string> }[] = []
  for (const candidate of [...candidates].sort(bySalience)) {
    if (kept.length >= budget) break
    const item = admit(candidate)
    if (!item) continue
    const grams = ngrams(radarItemPromptText(item))
    if (kept.some((other) => alike(other.grams, grams))) continue
    kept.push({ item, grams })
  }
  return kept.map(({ item }) => item)
}
