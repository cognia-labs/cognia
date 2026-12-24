/**
 * What is new since the last report. A schedule can look often and still write
 * only when there is something to say, without a model deciding that.
 */

import {
  RADAR_MIN_ITEMS,
  type RadarDataItem,
  type RadarReport,
  type RadarSourceCoverage,
} from "@cognia/plugin-contract/types/radar/index"
import { isCommitment } from "./prefilter"

type SourceRef = NonNullable<RadarReport["sources"]>[number]

/** The same for an item as long as it stands as it did. */
export function sourceRefKey(ref: SourceRef): string {
  return `${ref.source}|${ref.id}|${ref.rev ?? ref.at}`
}

export interface RadarNews {
  /** Things to do or attend that the last report did not list, or not as they are now. */
  commitments: RadarDataItem[]
  /** How many memories and captures were saved since it. */
  saved: number
}

/** `last` is the latest report; without one everything is new. */
export function newSince(
  last: Pick<RadarReport, "generatedAt" | "sources"> | undefined,
  { items, activity }: { items: readonly RadarDataItem[]; activity: readonly number[] }
): RadarNews {
  const known = new Set(last?.sources?.map(sourceRefKey))
  return {
    commitments: items.filter((item) => isCommitment(item) && !known.has(sourceRefKey(item))),
    saved: last ? activity.filter((at) => at > last.generatedAt).length : activity.length,
  }
}

/** Whether that is worth a report: as many saved items as a first report needs, or one commitment. */
export function isNews({ commitments, saved }: RadarNews): boolean {
  return commitments.length > 0 || saved >= RADAR_MIN_ITEMS
}

/** Every source answered in full, and none holds anything left to do. A plain meeting is not to be done. */
export function isAllClear(
  items: readonly RadarDataItem[],
  coverage: readonly RadarSourceCoverage[]
): boolean {
  return (
    coverage.every((row) => row.status === "ok") &&
    !items.some((item) => isCommitment(item) && item.kind !== "external-calendar")
  )
}
