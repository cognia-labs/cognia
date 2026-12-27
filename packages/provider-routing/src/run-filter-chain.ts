/**
 * Executor for an ordered deployment-filter chain, built-in and plugin. The
 * engine resolves filter ids → filters (skipping unknown ids) and this runs
 * them in order, merging notes. A throwing or slow filter is skipped — one broken plugin filter can
 * never break dispatch — and an early-emptied list short-circuits.
 *
 * A filter may remove and reorder candidates, never add one: the engine checked
 * the ones it handed out against the data policy, billing and the breaker, and
 * nothing checks the list again.
 */

import type {
  DeploymentCandidate,
  DeploymentFilter,
  FilterContext,
  FilterNotes,
  FilterOutcome,
  FilterRequest,
} from "@cognia/provider-types/deployment-filter"

function mergeNotes(into: FilterNotes, from: FilterNotes | undefined): void {
  if (!from) return
  if (from.overBudget) into.overBudget = from.overBudget
  if (from.windowFallback) into.windowFallback = true
  if (from.affinityPinned) into.affinityPinned = from.affinityPinned
  if (from.filterErrors) into.filterErrors = [...(into.filterErrors ?? []), ...from.filterErrors]
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return Boolean(
    value &&
    typeof value === "object" &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

async function withTimeout<T>(value: T | Promise<T>, timeoutMs: number): Promise<T> {
  if (!isPromiseLike(value)) return value
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      value,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("routing-plugin-timeout")), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * What a filter answered, as the entries it was given, in its order. `added` is
 * whether it named one it was not given.
 */
function survivorsOf(
  answer: readonly DeploymentCandidate[],
  given: readonly DeploymentCandidate[]
): { survivors: DeploymentCandidate[]; added: boolean } {
  const left = [...given]
  const survivors = answer.flatMap((candidate) => {
    const index = left.findIndex(
      (entry) => entry.providerId === candidate.providerId && entry.modelId === candidate.modelId
    )
    return index < 0 ? [] : left.splice(index, 1)
  })
  return { survivors, added: survivors.length < answer.length }
}

/** Run `chain` over `candidates`; returns the survivors and merged notes. */
export async function runFilterChain(
  chain: ReadonlyArray<DeploymentFilter>,
  candidates: ReadonlyArray<DeploymentCandidate>,
  req: FilterRequest,
  ctx: FilterContext,
  timeoutMs: number
): Promise<FilterOutcome> {
  let working: DeploymentCandidate[] = [...candidates]
  const notes: FilterNotes = {}
  const prunedBy: string[] = []
  for (const filter of chain) {
    if (working.length === 0) break
    try {
      const outcome = await withTimeout(
        filter.filterAsync
          ? filter.filterAsync(working, req, ctx)
          : filter.filter(working, req, ctx),
        timeoutMs
      )
      if (
        !outcome ||
        !Array.isArray(outcome.candidates) ||
        !outcome.candidates.every(
          (candidate) =>
            typeof candidate?.providerId === "string" && typeof candidate?.modelId === "string"
        )
      ) {
        notes.filterErrors = [
          ...(notes.filterErrors ?? []),
          { filterId: filter.id, kind: "invalid" },
        ]
        continue
      }
      const { survivors, added } = survivorsOf(outcome.candidates, working)
      if (added) {
        notes.filterErrors = [
          ...(notes.filterErrors ?? []),
          { filterId: filter.id, kind: "invalid" },
        ]
      }
      if (survivors.length < working.length) prunedBy.push(filter.id)
      working = survivors
      mergeNotes(notes, outcome.notes)
    } catch (error) {
      notes.filterErrors = [
        ...(notes.filterErrors ?? []),
        {
          filterId: filter.id,
          kind:
            error instanceof Error && error.message === "routing-plugin-timeout"
              ? "timeout"
              : "error",
        },
      ]
    }
  }
  if (prunedBy.length > 0) notes.prunedBy = prunedBy
  return { candidates: working, notes }
}
