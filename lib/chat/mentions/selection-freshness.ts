/**
 * Are the staged context chips still describing what they claim to?
 *
 * A staged entity selection is a SNAPSHOT: the body is read once, when the user
 * picks it, and the chip carries that text until it is sent. That is the right
 * default — what the user read in the picker is what the model gets, and it is
 * the only version that can be shown on a chip synchronously — but it means the
 * source can move underneath it. Referencing a plan and then advancing three of
 * its steps before hitting send would quietly send the old plan.
 *
 * So the snapshot stays frozen and the DIVERGENCE is reported, on both sides:
 * the chip grows a badge and a refresh control, and the prompt block says when
 * the copy was taken. Silently re-reading at send time would be worse — the
 * user would have approved one body and sent another.
 */

import type {
  ContextSelectionRef,
  EntitySelectionRef,
} from "@cognia/plugin-contract/types/artifact/artifact"
import { checkEntitySelection } from "./entity-sources"

interface Checked {
  selection: ContextSelectionRef
  /** The check could not say whether the chip is current. */
  unchecked: boolean
}

/** A selection with its freshness re-evaluated, or the original when unchanged. */
async function refreshOne(selection: ContextSelectionRef): Promise<Checked> {
  // Only entity selections have a source that can be asked. A file, web or
  // external excerpt was captured from a surface with no version to compare.
  if (selection.kind !== "entity") return { selection, unchecked: false }
  const check = await checkEntitySelection(selection).catch(() => "unchecked" as const)
  // Unknown is not a verdict: a chip already flagged stale stays flagged, and
  // one that was current is not flagged on a check that could not run.
  if (check === "unchecked") return { selection, unchecked: true }
  const stale = check === "stale"
  if (stale === Boolean(selection.stale)) return { selection, unchecked: false }
  const next: EntitySelectionRef = { ...selection, stale }
  // `stale: false` is the default; storing it would make every unchanged chip
  // a new object and re-render the bar on every check.
  if (!stale) delete next.stale
  return { selection: next, unchecked: false }
}

export interface FreshnessPass {
  /** The list, with `stale` re-evaluated. Reference-equal when nothing moved. */
  selections: ContextSelectionRef[]
  /** True when at least one selection's staleness flipped. */
  changed: boolean
  /**
   * The entity selections this pass could not check (as they appear in
   * `selections`): their state is unknown, which is not the same as current.
   */
  unchecked: ContextSelectionRef[]
}

/**
 * Re-check every staged selection.
 *
 * Returns the SAME array reference when nothing changed, so a caller can use it
 * as a render guard without diffing. Failures resolve to the selection
 * unchanged rather than rejecting: a fingerprint read that throws must not lose
 * the user's staged context. Such a selection, and one with no version to
 * check, is listed in `unchecked`.
 */
export async function refreshSelectionFreshness(
  selections: readonly ContextSelectionRef[]
): Promise<FreshnessPass> {
  if (selections.length === 0) {
    return { selections: selections as ContextSelectionRef[], changed: false, unchecked: [] }
  }
  const checked = await Promise.all(selections.map(refreshOne))
  const next = checked.map((entry) => entry.selection)
  const changed = next.some((selection, index) => selection !== selections[index])
  return {
    selections: changed ? next : (selections as ContextSelectionRef[]),
    changed,
    unchecked: checked.filter((entry) => entry.unchecked).map((entry) => entry.selection),
  }
}
