/**
 * Prompt construction for the Attention Radar. Pure — no LLM client — so it is
 * unit-testable and the generator stays a thin wrapper.
 */

import type { ModulePromptsModule } from "@/lib/modules/manifest-types"
import { definePrompt } from "@/lib/prompts/types"
import { formatDateKeyInTimezone } from "@/lib/scheduler/runtime-policy"
import { isCommitment, isUnreadMail } from "./item-kinds"
import type { RadarDataItem, RadarSourceCoverage } from "@cognia/plugin-contract/types/radar/index"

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
    '  "actions": [{ "text": string, "intent": "reply" | "decide" | "fix" | "finish" | "prepare" | "read" | "explore", "sourceIndexes": number[] }], // 3 concrete suggestions, what each asks the user to do, and the supporting input indexes; [] if no source supports one. Never invent evidence.\n' +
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

/** Format one item line: `[i] (source, date) text…`, the date in the user's own calendar. */
function formatItem(item: RadarDataItem, index: number, timeZone?: string): string {
  const date = formatDateKeyInTimezone(new Date(item.at), timeZone)
  return `[${index}] (${item.source}, ${date}) ${radarItemPromptText(item)}`
}

const SOURCE_NAMES: Record<RadarSourceCoverage["source"], string> = {
  obligation: "The user's own drafts, replies, goals and tasks",
  lark: "Lark",
  gmail: "Gmail",
  "google-calendar": "Google Calendar",
  outlook: "Outlook / Microsoft 365",
}

/** What the items below do not show, so the report does not take silence for "all clear". */
function coverageLines(coverage: readonly RadarSourceCoverage[]): string[] {
  return coverage.flatMap((row) => {
    const name = SOURCE_NAMES[row.source]
    if (row.status === "unavailable") {
      return [`- ${name}: could not be read. Do not say or imply that nothing is open there.`]
    }
    if (row.status === "ok") return []
    const parts = [
      ...(row.reason ? ["was read only in part"] : []),
      ...(row.omitted
        ? [`${row.omitted} more ${row.onlyMail ? "unread emails" : "open items"} are not listed`]
        : []),
    ]
    return [`- ${name}: ${parts.join("; ")}.`]
  })
}

export interface RadarUserMessageOptions {
  locale?: string
  /** When the report is written, for "today" and "overdue". */
  now?: number
  /** The user's zone: dates in the message are days of their own calendar. */
  timeZone?: string
  coverage?: readonly RadarSourceCoverage[]
}

export function buildRadarUserMessage(
  items: readonly RadarDataItem[],
  { locale, now, timeZone, coverage = [] }: RadarUserMessageOptions = {}
): string {
  const hasActionableSignals = items.some(isCommitment)
  const header = [
    ...(locale ? [`UI locale: ${locale}`] : []),
    ...(now !== undefined
      ? [
          `Today: ${formatDateKeyInTimezone(new Date(now), timeZone)}${timeZone ? ` (${timeZone})` : ""}`,
        ]
      : []),
  ]
  const gaps = coverageLines(coverage)
  const closing = hasActionableSignals
    ? "Prioritize urgent calendar conflicts, overdue replies, pending drafts/approvals, and external tasks in `verdict`, `atAGlance`, and `actions`, then summarize themes and return the JSON object described in the system prompt."
    : "Analyze the user's information diet and return the JSON object described in the system prompt."
  return [
    ...(header.length > 0 ? [header.join("\n")] : []),
    `Here are ${items.length} recent items (index in brackets):`,
    items.map((item, i) => formatItem(item, i, timeZone)).join("\n"),
    ...(gaps.length > 0 ? [`What this list does not cover:\n${gaps.join("\n")}`] : []),
    ...(items.some(isUnreadMail)
      ? [
          "An unread email is only unread. Do not call it a pending or overdue reply unless its subject asks for one.",
        ]
      : []),
    closing,
  ].join("\n\n")
}

/** What radar's manifest contributes to the prompt catalog (ADR-0250 §14, M3). */
export const prompts: ModulePromptsModule["prompts"] = [RADAR_SYSTEM_PROMPT]
