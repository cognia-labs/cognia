/**
 * What a paired device may ask about this Host's Radar suggestions (ADR-0250
 * §14 `hostWriteCommands`). The reports stay here: a device is told what waits,
 * reads what one suggestion rests on when the person opens it, and sends their
 * decision, which is checked and made the same way as one made here.
 */

import { getRadarReport } from "@/lib/db/radar-reports"
import type { ModuleHostWriteCommandsModule } from "@/lib/modules/manifest-types"
import type {
  PairedDecisionOutcome,
  PairedSuggestionList,
  PairedSuggestionView,
} from "./paired-suggestions"
import { readSourceContent } from "./source-content"
import {
  decideRadarSuggestion,
  dropSettledSuggestions,
  listOpenRadarSuggestions,
  radarSuggestions,
  RadarSuggestionNeedsReviewError,
  RadarSuggestionSettledError,
  readSuggestionGrounds,
  suggestionSources,
} from "./suggestions"

/** More than a person decides in one sitting. The rest come up as these are dealt with. */
const MAX_LISTED = 100

function required(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  if (typeof value !== "string" || !value) throw new Error(`${key} is required`)
  return value
}

async function list(): Promise<PairedSuggestionList> {
  const open = await dropSettledSuggestions(await listOpenRadarSuggestions())
  return { suggestions: open.slice(0, MAX_LISTED), more: open.length > MAX_LISTED }
}

async function get(payload: Record<string, unknown>): Promise<PairedSuggestionView | null> {
  const suggestionId = required(payload, "suggestionId")
  const report = await getRadarReport(required(payload, "reportId"))
  const suggestion = report && radarSuggestions(report).find((row) => row.id === suggestionId)
  if (!suggestion) return null
  const sources = suggestionSources(report, suggestion.actionIndex)
  const [grounds, contents] = await Promise.all([
    readSuggestionGrounds(sources),
    Promise.all(sources.map(readSourceContent)),
  ])
  return { grounds, contents }
}

async function decide(payload: Record<string, unknown>): Promise<PairedDecisionOutcome> {
  const { decision, instruction } = payload
  if (decision !== "accepted" && decision !== "dismissed") {
    throw new Error("decision must be accepted or dismissed")
  }
  if (instruction !== undefined && typeof instruction !== "string") {
    throw new Error("instruction must be a string")
  }
  try {
    const { taskId } = await decideRadarSuggestion(
      required(payload, "reportId"),
      required(payload, "suggestionId"),
      decision,
      instruction === undefined ? {} : { instruction }
    )
    return { outcome: "done", ...(taskId ? { taskId } : {}) }
  } catch (error) {
    if (error instanceof RadarSuggestionSettledError) return { outcome: "settled" }
    if (error instanceof RadarSuggestionNeedsReviewError) {
      return { outcome: "needs-review", grounds: error.grounds }
    }
    throw error
  }
}

export const hostWriteCommands: ModuleHostWriteCommandsModule["hostWriteCommands"] = {
  radar_suggestion_list: list,
  radar_suggestion_get: get,
  radar_suggestion_decide: decide,
}
