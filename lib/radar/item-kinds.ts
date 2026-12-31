/** What an item asks of the person. */

import type { RadarDataItem } from "@cognia/plugin-contract/types/radar/index"

/** Mail nobody has opened. That it waits for an answer, nothing says. */
export function isUnreadMail(item: Pick<RadarDataItem, "source" | "kind">): boolean {
  return item.source === "external" && item.kind === "external-email"
}

/** Something to do or attend. */
export function isCommitment(item: Pick<RadarDataItem, "source" | "kind">): boolean {
  return item.source === "obligation" || (item.source === "external" && !isUnreadMail(item))
}
