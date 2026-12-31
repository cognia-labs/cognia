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
import { isCommitment, isUnreadMail } from "./item-kinds"

type SourceRef = NonNullable<RadarReport["sources"]>[number]

/** The same for an item as long as it stands as it did. */
export function sourceRefKey(ref: SourceRef): string {
  return `${ref.source}|${ref.id}|${ref.rev ?? ref.at}`
}

export interface RadarNews {
  /** Things to do or attend that the last report did not list, or not as they are now. */
  commitments: RadarDataItem[]
  /** Unread mail it did not list. */
  mails: RadarDataItem[]
  /** How many memories and captures saved since it are worth listing. */
  saved: number
}

/** `last` is the latest report; without one everything is new. */
export function newSince(
  last: Pick<RadarReport, "generatedAt" | "sources" | "unlisted"> | undefined,
  { items, unlisted }: { items: readonly RadarDataItem[]; unlisted: readonly RadarDataItem[] }
): RadarNews {
  const known = new Set([...(last?.sources ?? []).map(sourceRefKey), ...(last?.unlisted ?? [])])
  const fresh = [...items, ...unlisted].filter((item) => !known.has(sourceRefKey(item)))
  return {
    commitments: fresh.filter(isCommitment),
    mails: fresh.filter(isUnreadMail),
    // Of an old one the last report had no room for, only the room is new.
    saved: fresh.filter(
      (item) =>
        (item.source === "memory" || item.source === "capture") &&
        (!last || item.at > last.generatedAt)
    ).length,
  }
}

/** Whether that is worth a report: one commitment, or as much to read as a first report needs. */
export function isNews({ commitments, mails, saved }: RadarNews): boolean {
  return commitments.length > 0 || saved + mails.length >= RADAR_MIN_ITEMS
}

/**
 * Every source answered in full, and none holds anything left to do. A plain
 * meeting is not to be done, nor is mail that was not opened.
 */
export function isAllClear(
  items: readonly RadarDataItem[],
  coverage: readonly RadarSourceCoverage[]
): boolean {
  return (
    coverage.every((row) => row.status === "ok" || row.onlyMail === true) &&
    !items.some((item) => isCommitment(item) && item.kind !== "external-calendar")
  )
}
