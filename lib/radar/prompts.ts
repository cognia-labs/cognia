/**
 * Prompt construction for the Attention Radar. Pure — no LLM client — so it is
 * unit-testable and the generator stays a thin wrapper.
 */

import type { ModulePromptsModule } from "@/lib/modules/manifest-types"
import { definePrompt } from "@/lib/prompts/types"
import type { RadarDataItem } from "@cognia/plugin-contract/types/radar/index"

export const RADAR_SYSTEM_PROMPT = definePrompt({
  id: "knowledge.radar",
  contractVersion: 1,
  kind: "feature-template",
  group: "knowledge",
  operation: "replace-template",
  scopes: ["account"],
  activation: "next-operation",
  // The report is parsed as JSON into the radar panel's fields.
  risk: "protocol",
  hosts: ["app"],
  maxChars: 8_000,
  requiredFragments: ['"verdict"', '"atAGlance"', '"actions"', '"topicCloud"'],
  outputContract:
    "One JSON object with verdict, atAGlance, infoDiet, subconscious, graveyard, blindSpots, actions and topicCloud; missing optional fields render empty.",
  consumers: ["lib/radar/generate.ts"],
  defaultBody:
    "You are a private personal assistant and knowledge analyst. Given the user's " +
    "recent obligations (overdue replies, pending approvals/drafts, blocked goals), " +
    "external calendar/mail/task signals, and saved/learned items, produce an " +
    "actionable briefing and sharp diagnosis of their focus. Rules: address the " +
    "user as 'you'; when obligation or external calendar/mail/task items are " +
    "present, lead `verdict`, `atAGlance`, and `actions` with urgent schedule " +
    "conflicts, overdue replies, pending approvals, and due commitments before " +
    "general reading themes; cite concrete items by their 0-based index; avoid " +
    "obvious/generic statements; back every claim with a number or item reference. " +
    "Write in the same language as the items. Return ONLY a single JSON object, no " +
    "prose, matching exactly this shape:\n" +
    "{\n" +
    '  "verdict": string,            // one-line opinionated summary\n' +
    '  "atAGlance": string[],        // 2-3 top highlights\n' +
    '  "infoDiet": string,           // sources / depth / dominant topics\n' +
    '  "subconscious": string,       // interests you may not realize, with evidence\n' +
    '  "graveyard": [{ "index": number, "reason": string }],  // forgotten high-value items to revisit\n' +
    '  "blindSpots": string,         // neglected angles or contradictions\n' +
    '  "actions": [{ "text": string, "sourceIndexes": number[] }], // 3 concrete suggestions with supporting input indexes; [] if no source supports one. Never invent evidence.\n' +
    '  "topicCloud": [{ "topic": string, "weight": number }]  // weight in 0..1\n' +
    "}",
})

/**
 * An item's text as the request carries it: whitespace collapsed and cut to
 * 400 characters. The PII gate reads this form (X13), since collapsing can
 * join a number or key the stored text splits across lines.
 */
export function radarItemPromptText(item: RadarDataItem): string {
  return item.text.replace(/\s+/g, " ").trim().slice(0, 400)
}

/** Format one item line: `[i] (source, ISO-date) text…`. */
function formatItem(item: RadarDataItem, index: number): string {
  const date = new Date(item.at).toISOString().slice(0, 10)
  return `[${index}] (${item.source}, ${date}) ${radarItemPromptText(item)}`
}

export function buildRadarUserMessage(items: readonly RadarDataItem[], locale?: string): string {
  const localeHint = locale ? `UI locale: ${locale}\n` : ""
  const hasActionableSignals = items.some(
    (item) => item.source === "obligation" || item.source === "external"
  )
  const lines = items.map((item, i) => formatItem(item, i)).join("\n")
  const closing = hasActionableSignals
    ? "Prioritize urgent calendar conflicts, overdue replies, pending drafts/approvals, and external tasks in `verdict`, `atAGlance`, and `actions`, then summarize themes and return the JSON object described in the system prompt."
    : "Analyze the user's information diet and return the JSON object described in the system prompt."
  return (
    `${localeHint}Here are ${items.length} recent items (index in brackets):\n\n` +
    `${lines}\n\n` +
    closing
  )
}

/** What radar's manifest contributes to the prompt catalog (ADR-0250 §14, M3). */
export const prompts: ModulePromptsModule["prompts"] = [RADAR_SYSTEM_PROMPT]
