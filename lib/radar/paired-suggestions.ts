/**
 * The paired Host's Radar suggestions, read and decided from this device. The
 * Host answers in `host-writes.ts`; nothing of a report is kept here.
 */

import { transport } from "@/lib/tauri/transport-instance"
import type { RadarSourceContent } from "./source-content"
import {
  RadarSuggestionNeedsReviewError,
  RadarSuggestionSettledError,
  type DecideRadarSuggestionOptions,
  type OpenRadarSuggestion,
  type SuggestionGrounds,
} from "./suggestions"

export interface PairedSuggestionList {
  suggestions: OpenRadarSuggestion[]
  /** There are more than these. */
  more: boolean
}

/** One suggestion as it stands: what it rests on, and what each source of it says now. */
export interface PairedSuggestionView {
  grounds: SuggestionGrounds
  contents: RadarSourceContent[]
}

export type PairedDecisionOutcome =
  | { outcome: "done"; taskId?: string }
  /** What it was made for is dealt with. */
  | { outcome: "settled" }
  /** Its instruction has to be sent along, as the person reviewed it. */
  | { outcome: "needs-review"; grounds: SuggestionGrounds }

export function listPairedSuggestions(): Promise<PairedSuggestionList> {
  return transport.call<PairedSuggestionList>("radar_suggestion_list", {})
}

/** `null` when its report is gone. */
export function readPairedSuggestion(
  reportId: string,
  suggestionId: string
): Promise<PairedSuggestionView | null> {
  return transport.call<PairedSuggestionView | null>("radar_suggestion_get", {
    reportId,
    suggestionId,
  })
}

/** `decideRadarSuggestion` on the paired Host, which refuses in the same terms. */
export async function decidePairedSuggestion(
  reportId: string,
  suggestionId: string,
  decision: "accepted" | "dismissed",
  options: DecideRadarSuggestionOptions = {}
): Promise<void> {
  const answer = await transport.call<PairedDecisionOutcome>("radar_suggestion_decide", {
    reportId,
    suggestionId,
    decision,
    ...options,
  })
  if (answer.outcome === "settled") throw new RadarSuggestionSettledError()
  if (answer.outcome === "needs-review") throw new RadarSuggestionNeedsReviewError(answer.grounds)
}
