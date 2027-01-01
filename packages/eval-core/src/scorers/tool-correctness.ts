/**
 * Deterministic tool-use scorers (L1 tier — no LLM).
 *
 * Mirrors the fine-grained tool-use metric family from TRAJECT-Bench / BFCL /
 * DeepEval `ToolCorrectness`: selection accuracy, argument correctness, call
 * order, redundancy, and whether the expected tools returned. All are pure
 * functions over an {@link EvalSample} so they run in the CI deterministic tier
 * every change.
 *
 * Looking a tool up ({@link isToolDiscovery}) is how a run reaches a tool that
 * was not in its request, decided by a setting and the size of the tool set.
 * It is no choice of a wrong tool, so it is left out of the verdicts and
 * counted on its own; the selection score keeps the value of the whole path.
 *
 * Reference-based scorers (selection / args / order) return a `not-applicable`
 * Score when the case carries no matching reference, rather than throwing —
 * the report aggregator excludes them from means, pass-rates and the verdict.
 *
 * `tool-redundancy` is reference-FREE but only meaningful once the agent
 * actually called something: a run with zero tool calls reports `measurement`,
 * not a pass. It used to return `passed: true` there, which meant a plain
 * question/answer dataset (no tools at all) got a free passing verdict on
 * every case — half of the reason such runs reported 100%.
 *
 * It also honours the `EvalToolCall.args` contract: an EMPTY bag means the
 * arguments are unknown (content capture was off, or the span never recorded
 * them), not that the call took none. Comparing two unknown bags as equal
 * turned two `Read`s of different files into a "repeat" and failed the run
 * (audit A13); unknown calls are left out of the comparison instead.
 */

import type { EvalCase, EvalSample, Score, Scorer } from "../domain/eval"

/** Stable JSON stringify (sorted keys) for deterministic value comparison. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`
}

/** Unknown arguments are neither a match nor evidence of a wrong call. */
export function matchToolArguments(
  call: EvalSample["toolCalls"][number],
  expected: Record<string, unknown>
): boolean | undefined {
  if (call.argsKnown === false) return undefined
  const empty = Object.keys(call.args).length === 0
  if (empty && (call.argsGroup !== undefined || call.argsDigest)) {
    return Object.keys(expected).length ? undefined : false
  }
  if (empty && call.argsKnown !== true) return undefined
  const keys = Object.keys(expected)
  return keys.length === 0
    ? empty
    : keys.every(
        (key) =>
          Object.hasOwn(call.args, key) &&
          stableStringify(expected[key]) === stableStringify(call.args[key])
      )
}

const DISCOVERY_TOOLS: ReadonlySet<string> = new Set([
  "ToolSearch",
  "tool_search",
  // Recorded under its own name only when it named no tool to run.
  "call_deferred_tool",
])

/** A call that looks for a tool rather than doing the task. */
export function isToolDiscovery(name: string): boolean {
  return DISCOVERY_TOOLS.has(name)
}

/** The calls in order that a reference judges: lookups count only where it names one. */
export function judgedToolNames(sample: EvalSample, expected: readonly string[]): string[] {
  return [...sample.toolCalls]
    .sort((a, b) => a.index - b.index)
    .map((call) => call.name)
    .filter((name) => !isToolDiscovery(name) || expected.includes(name))
}

/** Counts that tell how a run got to its result, apart from whether it was right. */
export interface ToolUseCounts {
  /** Calls that did the task's work. */
  calls: number
  discoveryCalls: number
  /** Of `calls`, those that came back as an error. */
  erroredCalls: number
  /** Of all calls, those repeating an earlier one with the same arguments. */
  repeatedCalls: number
}

export function countToolUse(sample: EvalSample): ToolUseCounts {
  const work = sample.toolCalls.filter((call) => !isToolDiscovery(call.name))
  return {
    calls: work.length,
    discoveryCalls: sample.toolCalls.length - work.length,
    erroredCalls: work.filter((call) => call.errored).length,
    repeatedCalls: comparedRepeats(sample).repeated,
  }
}

function uniqueOrdered(names: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const n of names) {
    if (!seen.has(n)) {
      seen.add(n)
      out.push(n)
    }
  }
  return out
}

function notApplicable(scorerId: string, reason: string): Score {
  return {
    scorerId,
    dimension: "tool-use",
    status: "not-applicable",
    value: 0,
    passed: false,
    error: `not-applicable: ${reason}`,
  }
}

export const toolSelectionScorer: Scorer = {
  id: "tool-selection",
  dimension: "tool-use",
  requiresLlm: false,
  gating: true,
  score(sample: EvalSample, evalCase: EvalCase): Score {
    const expected = evalCase.reference?.expectedTools
    if (!expected) {
      return notApplicable(this.id, "no expectedTools reference")
    }
    const names = judgedToolNames(sample, expected)
    const { precision, recall, value } = setMatch(names, expected)
    const expectedLookup = new Set(expected)
    const calledLookup = new Set(names)
    return {
      scorerId: this.id,
      dimension: "tool-use",
      status: "scored",
      value,
      passed: value >= 1,
      metadata: {
        precision,
        recall,
        missingTools: uniqueOrdered(expected).filter((n) => !calledLookup.has(n)),
        extraTools: uniqueOrdered(names).filter((n) => !expectedLookup.has(n)),
        /** The same score over every call, lookups included. */
        pathValue: setMatch(
          sample.toolCalls.map((call) => call.name),
          expected
        ).value,
        ...(names.length > 0 && expected.length > 0
          ? { firstTool: names[0], firstToolExpected: expectedLookup.has(names[0]) }
          : {}),
      },
    }
  },
}

/** Set F1 of the called names against the expected ones. */
function setMatch(
  called: readonly string[],
  expected: readonly string[]
): { precision: number; recall: number; value: number } {
  const calledSet = new Set(called)
  const expectedSet = new Set(expected)
  const tp = [...calledSet].filter((n) => expectedSet.has(n)).length
  const precision = calledSet.size > 0 ? tp / calledSet.size : 0
  const recall = expectedSet.size > 0 ? tp / expectedSet.size : 0
  const value =
    !expectedSet.size && !calledSet.size
      ? 1
      : precision + recall > 0
        ? (2 * precision * recall) / (precision + recall)
        : 0
  return { precision, recall, value }
}

/**
 * Whether each expected tool worked at least once. Selection is about the name
 * alone: the right tool called and failing every time scores 1 there.
 */
export const toolSuccessScorer: Scorer = {
  id: "tool-success",
  dimension: "tool-use",
  requiresLlm: false,
  gating: true,
  score(sample: EvalSample, evalCase: EvalCase): Score {
    const expected = new Set(evalCase.reference?.expectedTools ?? [])
    if (expected.size === 0) {
      return notApplicable(this.id, "the case expects no tool")
    }
    const succeeded = new Set(
      sample.toolCalls.filter((call) => !call.errored).map((call) => call.name)
    )
    const failedTools = [...expected].filter((name) => !succeeded.has(name))
    const value = (expected.size - failedTools.length) / expected.size
    return {
      scorerId: this.id,
      dimension: "tool-use",
      status: "scored",
      value,
      passed: failedTools.length === 0,
      metadata: { failedTools, ...countToolUse(sample) },
    }
  },
}

export const toolArgsScorer: Scorer = {
  id: "tool-args",
  dimension: "tool-use",
  requiresLlm: false,
  gating: true,
  score(sample: EvalSample, evalCase: EvalCase): Score {
    const expectedArgs = evalCase.reference?.expectedToolArgs
    if (!expectedArgs || Object.keys(expectedArgs).length === 0) {
      return notApplicable(this.id, "no expectedToolArgs reference")
    }
    const toolNames = Object.keys(expectedArgs)
    let unknown = 0
    let matched = 0
    for (const toolName of toolNames) {
      const outcomes = sample.toolCalls
        .filter((call) => call.name === toolName)
        .map((call) => matchToolArguments(call, expectedArgs[toolName]))
      if (outcomes.includes(true)) matched++
      else if (outcomes.includes(undefined)) unknown++
    }
    const argsUnknown = unknown > 0
    if (argsUnknown && matched + unknown === toolNames.length) {
      return {
        ...notApplicable(this.id, "tool arguments were not recorded"),
        insufficientEvidence: true,
        metadata: { matched, total: toolNames.length, argsUnknown },
      }
    }
    const value = toolNames.length > 0 ? matched / toolNames.length : 0
    return {
      scorerId: this.id,
      dimension: "tool-use",
      status: "scored",
      value,
      passed: value >= 1,
      metadata: { matched, total: toolNames.length, argsUnknown },
    }
  },
}

/** Length of the longest common subsequence of two name sequences. */
function lcsLength(a: string[], b: string[]): number {
  const m = a.length
  const n = b.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1])
    }
  }
  return dp[m][n]
}

export const toolOrderScorer: Scorer = {
  id: "tool-order",
  dimension: "tool-use",
  requiresLlm: false,
  gating: true,
  score(sample: EvalSample, evalCase: EvalCase): Score {
    const expected = evalCase.reference?.expectedTools
    if (!expected) {
      return notApplicable(this.id, "no expectedTools reference")
    }
    const called = judgedToolNames(sample, expected)
    const lcs = lcsLength(called, expected)
    const value = expected.length > 0 ? lcs / expected.length : Number(!called.length)
    return {
      scorerId: this.id,
      dimension: "tool-use",
      status: "scored",
      value,
      passed: value >= 1,
      metadata: { lcs, expectedLength: expected.length },
    }
  },
}

/** How many calls have known arguments, and how many of those repeat an earlier call. */
function comparedRepeats(sample: EvalSample): { compared: number; repeated: number } {
  // Distinguish unknown, genuinely empty `{}`, and preimage-free equivalence
  // groups (audit A13). Legacy callers omitting `argsKnown` keep empty `args`
  // without `argsGroup` / `argsDigest` as unknown.
  const isComparable = (tc: EvalSample["toolCalls"][number]): boolean => {
    if (tc.argsKnown === false) return false
    if (tc.argsKnown === true) return true
    return (
      typeof tc.argsGroup === "number" || Boolean(tc.argsDigest) || Object.keys(tc.args).length > 0
    )
  }
  const known = sample.toolCalls.filter(isComparable)
  const seen = new Set<string>()
  let repeated = 0
  for (const tc of known) {
    // Prefer `argsGroup` when present so calls within one trace remain
    // comparable even if one call's `inputPreview` was PII-redacted and another's wasn't.
    const hasRawArgs = Object.keys(tc.args).length > 0
    const key =
      typeof tc.argsGroup === "number"
        ? `${tc.name}#g${tc.argsGroup}`
        : !hasRawArgs && tc.argsDigest
          ? `${tc.name}#${tc.argsDigest}`
          : `${tc.name}::${stableStringify(tc.args)}`
    if (seen.has(key)) repeated += 1
    else seen.add(key)
  }
  return { compared: known.length, repeated }
}

export const redundancyScorer: Scorer = {
  id: "tool-redundancy",
  dimension: "tool-use",
  requiresLlm: false,
  gating: true,
  score(sample: EvalSample): Score {
    const total = sample.toolCalls.length
    if (total === 0) {
      // Nothing was called, so there is nothing to be redundant about. This is
      // information, NOT a passing verdict — see the module docblock.
      return {
        scorerId: this.id,
        dimension: "tool-use",
        status: "measurement",
        value: 1,
        passed: false,
        metadata: { redundantCount: 0, totalCalls: 0 },
      }
    }
    const { compared, repeated } = comparedRepeats(sample)
    const argsUnknownCount = total - compared
    if (compared === 0) {
      return {
        ...notApplicable(this.id, "tool arguments were not recorded"),
        metadata: { redundantCount: 0, totalCalls: total, argsUnknownCount },
      }
    }
    const value = (compared - repeated) / compared
    return {
      scorerId: this.id,
      dimension: "tool-use",
      status: "scored",
      value,
      passed: value >= 1,
      metadata: {
        redundantCount: repeated,
        totalCalls: total,
        comparedCalls: compared,
        argsUnknownCount,
      },
    }
  },
}
