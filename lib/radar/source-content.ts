/** What a report's source leads to, read when it is shown: a report keeps no copy. */

import { getCapturedItem } from "@/lib/db/captured-items"
import { getMemory } from "@/lib/db/memories"
import type { ObligationKind } from "@/lib/db/obligations"
import { readRadarObligation } from "./collect"
import { captureText, type RadarSourceRef } from "./live-sources"

/** As much of a source as a decision card shows. */
const MAX_CHARS = 1_200

export type RadarSourceContent =
  | { state: "found"; text: string; obligation?: ObligationKind }
  /** Deleted or archived; for an obligation, dealt with. Nothing is kept of an external one. */
  | { state: "gone" }
  | { state: "unreadable" }

export async function readSourceContent(source: RadarSourceRef): Promise<RadarSourceContent> {
  const found = (text: string, obligation?: ObligationKind): RadarSourceContent => ({
    state: "found",
    text: text.slice(0, MAX_CHARS),
    ...(obligation ? { obligation } : {}),
  })
  try {
    switch (source.source) {
      case "memory": {
        const memory = await getMemory(source.id)
        return memory?.status === "active" ? found(memory.text) : { state: "gone" }
      }
      case "obligation": {
        const obligation = await readRadarObligation(source.id)
        return obligation ? found(obligation.detail, obligation.kind) : { state: "gone" }
      }
      case "capture": {
        const capture = await getCapturedItem(source.id)
        return capture ? found(captureText(capture)) : { state: "gone" }
      }
      case "external":
        return { state: "gone" }
    }
  } catch {
    return { state: "unreadable" }
  }
}
