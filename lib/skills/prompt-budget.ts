/**
 * Token budget + degradation ladder for the skills block of a system prompt.
 *
 * The skills block grows with the user's library and nothing bounded it: both
 * `renderSkillsSection` (full bodies) and `renderSkillsCatalog` (one line per
 * skill) emitted everything they were given.
 *
 * Degradation here is NAMED, not silent. A caller that shrinks the block gets
 * a level back and can say so; a block that shrank without anyone noticing is
 * indistinguishable from a skill the user forgot to enable.
 *
 * Two ladders, because the two blocks fail differently:
 *
 *   - a CATALOG line is `id — name: description`. The description is the
 *     droppable part, so it degrades gradually before any skill is lost.
 *   - a BODY is an instruction. Truncating one mid-sentence produces
 *     confident, wrong guidance, which is worse than the skill being absent —
 *     so bodies are only ever kept whole or omitted whole.
 *
 * Pure: no I/O, no Dexie. Token costs come from `estimateCJKTokenCount` unless
 * the caller passes a tokenizer (`estimateTokens`).
 */

import { estimateCJKTokenCount } from "@cognia/rag/cjk-tokenizer"

/**
 * How far the block had to degrade, worst level reached.
 *
 * Ordered: each level is strictly more lossy than the one before it.
 */
export const SKILL_PROMPT_LEVELS = [
  "under-budget",
  "shortened-descriptions",
  "dropped-descriptions",
  "omitted-skills",
] as const

export type SkillPromptLevel = (typeof SKILL_PROMPT_LEVELS)[number]

/**
 * Default ceiling for the name-only catalog, in tokens.
 *
 * 4,000 is ~2% of a 200k context — the share a discovery index can justify
 * before it starts costing more than the skills it advertises. Callers that
 * know the live model's context window should compute their own share and
 * pass it; this is the floor-of-last-resort for callers that do not.
 */
export const DEFAULT_SKILL_CATALOG_TOKEN_BUDGET = 4_000

/** Characters a description is shortened to at the `shortened-descriptions` level. */
export const SHORTENED_DESCRIPTION_CHARS = 80

export interface SkillPromptBudget {
  /**
   * Token ceiling for the rendered block. Omit — or pass a non-finite /
   * non-positive value — to keep the historical unbounded behaviour.
   */
  maxTokens?: number
  /**
   * Ids somebody chose for this run. They survive every level, even when they
   * alone exceed the ceiling: the run was asked to use them.
   */
  protectedIds?: readonly string[]
  /**
   * Counts tokens of rendered text. The default heuristic reads ids and list
   * punctuation as prose and comes out about a quarter low on a catalog, so a
   * caller that can afford to load a tokenizer passes it here.
   */
  estimateTokens?: (text: string) => number
}

export interface BudgetOutcome<T> {
  /** The entries that survived, in their original relative order. */
  kept: T[]
  /** Worst level the ladder had to reach. */
  level: SkillPromptLevel
  /** Ids omitted entirely, in the order they were dropped. */
  omitted: string[]
  /** Estimated tokens of the rendered result. */
  tokens: number
}

/** One catalog row, already split so the droppable part is addressable. */
export interface CatalogEntry {
  id: string
  /** The part that must survive if the row survives at all. */
  head: string
  /** The droppable tail (a description), without leading punctuation. */
  description?: string
}

/** Estimate `text` with the budget's own counter. */
export function estimateSkillPromptTokens(text: string, budget?: SkillPromptBudget): number {
  return text ? (budget?.estimateTokens ?? estimateCJKTokenCount)(text) : 0
}

/**
 * Cost of `parts` joined by `separator`. Summed part by part: a tokenizer
 * falls back to the heuristic on one long text, which is what a full catalog
 * is.
 */
function joinedCost(
  parts: readonly string[],
  separator: string,
  budget: SkillPromptBudget | undefined
): number {
  return parts.reduce(
    (total, part, index) =>
      total + estimateSkillPromptTokens(index > 0 ? separator + part : part, budget),
    0
  )
}

function budgetIsOff(budget: SkillPromptBudget | undefined): boolean {
  const max = budget?.maxTokens
  return max === undefined || !Number.isFinite(max) || max <= 0
}

/**
 * Keep entries while they fit, protected ones first and unconditionally.
 * Survivors come back in the caller's order, not in protection order.
 */
function keepWhatFits<T extends { id: string }>(
  entries: readonly T[],
  textOf: (entry: T) => string,
  separator: string,
  budget: SkillPromptBudget,
  overheadTokens: number
): { kept: T[]; omitted: string[]; tokens: number } {
  const maxTokens = budget.maxTokens as number
  const isProtected = new Set(budget.protectedIds ?? [])
  const keptIds = new Set<string>()
  const omitted: string[] = []
  let tokens = overheadTokens
  const protectedFirst = [...entries].sort(
    (a, b) => Number(isProtected.has(b.id)) - Number(isProtected.has(a.id))
  )
  for (const entry of protectedFirst) {
    const text = textOf(entry)
    const next = tokens + estimateSkillPromptTokens(keptIds.size ? separator + text : text, budget)
    if (next > maxTokens && !isProtected.has(entry.id)) {
      omitted.push(entry.id)
      continue
    }
    keptIds.add(entry.id)
    tokens = next
  }
  return { kept: entries.filter((entry) => keptIds.has(entry.id)), omitted, tokens }
}

/** Render one catalog row at a given level. */
function renderEntry(entry: CatalogEntry, level: SkillPromptLevel): string {
  if (level === "dropped-descriptions" || !entry.description) return entry.head
  if (
    level === "shortened-descriptions" &&
    entry.description.length > SHORTENED_DESCRIPTION_CHARS
  ) {
    return `${entry.head}: ${entry.description.slice(0, SHORTENED_DESCRIPTION_CHARS).trimEnd()}…`
  }
  return `${entry.head}: ${entry.description}`
}

/**
 * Fit catalog rows into `maxTokens`, walking the ladder.
 *
 * Descriptions are shortened, then dropped, before any skill is omitted — a
 * model can still discover a skill from its name alone, but not from nothing.
 *
 * @param entries rows in display order
 * @param budget  omit or leave `maxTokens` unset to render everything
 * @param overheadTokens cost of the surrounding heading/prose the caller adds
 */
export function budgetCatalogEntries(
  entries: readonly CatalogEntry[],
  budget?: SkillPromptBudget,
  overheadTokens = 0
): BudgetOutcome<string> {
  const render = (level: SkillPromptLevel, rows: readonly CatalogEntry[]) =>
    rows.map((entry) => renderEntry(entry, level))
  const cost = (lines: readonly string[]) => overheadTokens + joinedCost(lines, "\n", budget)

  if (!budget || budgetIsOff(budget) || entries.length === 0) {
    const kept = render("under-budget", entries)
    return { kept, level: "under-budget", omitted: [], tokens: cost(kept) }
  }

  for (const level of ["under-budget", "shortened-descriptions", "dropped-descriptions"] as const) {
    const kept = render(level, entries)
    const tokens = cost(kept)
    if (tokens <= (budget.maxTokens as number)) return { kept, level, omitted: [], tokens }
  }

  // Still over at the leanest row shape: start omitting from the tail.
  const bare = (entry: CatalogEntry) => renderEntry(entry, "dropped-descriptions")
  const { kept, omitted, tokens } = keepWhatFits(entries, bare, "\n", budget, overheadTokens)
  return { kept: kept.map(bare), level: "omitted-skills", omitted, tokens }
}

/** One full-body skill block, kept whole or omitted whole. */
export interface BodyEntry {
  id: string
  /** The fully rendered `## Name` + body block. */
  text: string
}

/**
 * Fit full skill bodies into `maxTokens` by omitting whole skills.
 *
 * There is no partial level: a truncated instruction is worse than a missing
 * one, so the ladder is `under-budget` → `omitted-skills` and nothing between.
 */
export function budgetSkillBodies(
  entries: readonly BodyEntry[],
  budget?: SkillPromptBudget,
  overheadTokens = 0
): BudgetOutcome<string> {
  const whole = entries.map((entry) => entry.text)
  const wholeTokens = overheadTokens + joinedCost(whole, "\n\n", budget)
  if (
    !budget ||
    budgetIsOff(budget) ||
    entries.length === 0 ||
    wholeTokens <= (budget.maxTokens as number)
  ) {
    return { kept: whole, level: "under-budget", omitted: [], tokens: wholeTokens }
  }

  const { kept, omitted, tokens } = keepWhatFits(
    entries,
    (entry) => entry.text,
    "\n\n",
    budget,
    overheadTokens
  )
  return { kept: kept.map((entry) => entry.text), level: "omitted-skills", omitted, tokens }
}

/** True when the outcome lost something a reader would want to know about. */
export function didDegrade(outcome: BudgetOutcome<unknown>): boolean {
  return outcome.level !== "under-budget"
}
