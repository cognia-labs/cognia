/**
 * Count memories that reached a prompt or an answer, so ranking and forgetting
 * follow real use. Finding a candidate is not use: a duplicate check, a preview
 * or a hit that did not fit the budget must not keep a memory alive.
 *
 * Best effort, in the background: a missed count only affects ranking.
 */
export function noteMemoriesUsed(ids: readonly string[]): void {
  if (ids.length === 0) return
  void import("@/lib/db/memories")
    .then(({ touchMemories }) => touchMemories([...new Set(ids)]))
    .catch(() => undefined)
}
