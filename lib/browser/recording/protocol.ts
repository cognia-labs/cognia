import type {
  DoubleClickStep,
  FillStep,
  RecordedFlow,
  RecordedStep,
  RecordedTarget,
  ScrollStep,
  SelectStep,
} from "@cognia/plugin-contract/lib/browser/recording/protocol"
export type {
  ClickStep,
  DoubleClickStep,
  FillStep,
  HoverStep,
  NavigateStep,
  PressKeyStep,
  RecordedFlow,
  RecordedStep,
  RecordedTarget,
  ScrollStep,
  SelectStep,
  WaitForStep,
} from "@cognia/plugin-contract/lib/browser/recording/protocol"

/**
 * The step that survives when `next` collapses into `prev`, or null when the two
 * are distinct interactions that must both replay. Successive `fill`/`select` on
 * the same element are edits of one value, and replaying the intermediate ones
 * is both slower and less faithful (the page only ever saw the settled value on
 * `change`). Successive scrolls of one box in one direction are one scroll, read
 * in pieces.
 *
 * Why this returns the survivor instead of a boolean: for a `fill`, deciding
 * "these collapse" and deciding "what survives" cannot be separated without
 * letting the `secret` flag be dropped on the floor. Secrecy is a property of
 * the FIELD, not of one `change` event — a user can hit the reveal toggle on a
 * password input (it becomes `type="text"`), fix a typo, and the overlay then
 * reports a plaintext `change` on the same selector. If the caller derived the
 * survivor itself it would naturally pick `next` and silently downgrade a
 * credential to plaintext. Funnelling both decisions through here makes that
 * state unrepresentable: you cannot learn that a collapse applies without also
 * being handed the correctly-merged step.
 */
function collapsed(prev: RecordedStep, next: RecordedStep): RecordedStep | null {
  if (prev.act !== next.act) return null
  if (next.act === "scroll") {
    const start = prev as ScrollStep
    const same =
      start.direction === next.direction && start.target?.selector === next.target?.selector
    return same ? { ...next, amount: start.amount + next.amount } : null
  }
  if (next.act !== "fill" && next.act !== "select") return null
  const a = prev as FillStep | SelectStep
  const b = next as FillStep | SelectStep
  if (a.target.selector !== b.target.selector) return null
  if (next.act === "select") return b
  // Secrecy is a one-way latch: if either side of the collapse is secret, the
  // survivor is. `value: ""` is re-asserted rather than taken from `b`, because
  // a plaintext step carries the credential in `value` — keeping it would put it
  // at rest in Dexie and into the exports (a literal in the Playwright spec, a
  // model prompt in the agent export). Never downgrade; only ever latch on.
  const secret = (prev as FillStep).secret === true || (next as FillStep).secret === true
  return secret ? { ...(b as FillStep), secret: true, value: "" } : b
}

/** ADR-0072 bounds a whole take, including its opening navigation. */
export const MAX_RECORD_STEPS = 500

/**
 * Take the two clicks a double click is made of back out of `steps`. They are
 * recorded, and often read, before the browser reports the double click. The
 * first one's target is kept: it was read before either click changed the page.
 */
function foldOwnClicks(steps: RecordedStep[], next: DoubleClickStep): DoubleClickStep {
  let target = next.target
  let clicks = 0
  for (let index = steps.length - 1; index >= 0 && clicks < 2; index--) {
    const step = steps[index]
    if (step.act === "hover") continue
    if (step.act !== "click" || step.target.selector !== next.target.selector) break
    target = step.target
    steps.splice(index, 1)
    clicks++
  }
  return { ...next, target }
}

/** Copy the accumulated history once per drain, one step per gesture. */
export function appendSteps(
  steps: RecordedStep[],
  batch: readonly RecordedStep[],
  limit = MAX_RECORD_STEPS
): RecordedStep[] {
  const result = steps.slice(0, limit)
  for (const recorded of batch) {
    const next = recorded.act === "double_click" ? foldOwnClicks(result, recorded) : recorded
    const prev = result.at(-1)
    const merged = prev && collapsed(prev, next)
    if (merged) result[result.length - 1] = merged
    else if (prev?.act === "navigate" && next.act === "navigate" && prev.url === next.url) continue
    else if (result.length < limit) result.push(next)
    else break
  }
  return result
}

export function appendStep(steps: RecordedStep[], next: RecordedStep): RecordedStep[] {
  return appendSteps(steps, [next])
}

/** A flow is replayable only if it actually does something. */
export function isReplayable(flow: RecordedFlow): boolean {
  return flow.steps.some((s) => s.act !== "wait_for")
}

/**
 * Stable key for a secret field, used both as the env-var name in exports and
 * as the lookup key in the replayer's secrets map — they must agree, or an
 * exported spec would read a variable the UI never told the user to set.
 */
export function secretKey(target: RecordedTarget): string {
  const source = target.name?.trim() || target.selector
  const slug = source
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .toUpperCase()
  return slug || "SECRET"
}

const MAX_ROW_LABEL = 120

/** A recorded row as a person reads it in a message or a step list. */
export function rowLabel(row: string): string {
  return `"${row.length > MAX_ROW_LABEL ? `${row.slice(0, MAX_ROW_LABEL)}…` : row}"`
}

/** Secret fields in the flow, deduped by {@link secretKey} — what replay must be given. */
export function requiredSecrets(flow: RecordedFlow): string[] {
  const keys = flow.steps
    .filter((s): s is FillStep => s.act === "fill" && s.secret === true)
    .map((s) => secretKey(s.target))
  return [...new Set(keys)]
}

/**
 * Resolve a recorded `url` for replay. Navigations are captured absolute, so
 * this only has to rescue a relative one (hand-edited flows, exports round-
 * tripped through JSON) by resolving it against the flow's base.
 */
export function resolveStepUrl(flow: RecordedFlow, url: string): string {
  try {
    return new URL(url).toString()
  } catch {
    try {
      return new URL(url, flow.baseUrl).toString()
    } catch {
      return url
    }
  }
}
