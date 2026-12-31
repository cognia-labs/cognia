/**
 * Gather + PII-gate + pre-filter the items the Attention Radar analyzes.
 *
 * Primary source: the autonomous long-term memory store (`lib/db/memories.ts`)
 * — already deduped, importance-weighted, and PII-redacted at write time, so it
 * is the cleanest "what the user has been engaging with" signal. Captured items
 * come next. What the person still owes (`lib/db/obligations.ts`) and
 * their calendars, mail and tasks are seated before both.
 *
 * We intentionally do NOT scrape raw chat messages / clipboard buffer / OCR
 * cache here: those are high-noise and (clipboard/OCR) not a chronological
 * consumption log — memories already distill them. Every item still passes
 * through `hasNoLeakingPii` as a belt-and-suspenders gate before it can reach
 * the model.
 */

import { listMemories } from "@/lib/db/memories"
import { listCapturedItemsSince } from "@/lib/db/captured-items"
import type { ConnectorDraftRow } from "@/lib/db/connector-types"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import type { DBScheduledTask } from "@/lib/db/scheduled-task-types"
import {
  awaitsApproval,
  listFailedTasks,
  listOpenDrafts,
  listOverdueConversations,
  listStalledGoals,
  obligationRef,
  readOpenObligation,
  taskUpdatedAt,
  type ObligationKind,
} from "@/lib/db/obligations"
import { applyStableKeyPrecedence, isMemoryEligibleForRetrieval } from "@cognia/memory/retrieve"
import { hasNoLeakingPii, normalizeForRedaction, redactText } from "@cognia/redact"
import {
  collectExternalRadarSignals,
  type ExternalRadarSignals,
} from "@/lib/integrations/personal-sources/radar-signals"
import { formatDateKeyInTimezone } from "@/lib/scheduler/runtime-policy"
import { isUnreadMail } from "./item-kinds"
import { captureText, contentRev, obligationRev } from "./live-sources"
import { sourceRefKey } from "./news"
import { bySalience, computeImportance, selectKnowledge } from "./prefilter"
import { radarItemPromptText } from "./prompts"
import type { Goal } from "@cognia/plugin-contract/types/goal"
import type {
  RadarDataItem,
  RadarExternalSourcesSettings,
  RadarHeatCell,
  RadarSourceCoverage,
} from "@cognia/plugin-contract/types/radar/index"

const DAY_MS = 86_400_000
/** How much of a report's budget is kept for commitments; they also get what knowledge leaves. */
const COMMITMENT_SHARE = 2 / 3
/**
 * How much of a saved text is looked at. The model reads its first 400
 * characters, so a long capture costs no more than a long paragraph.
 */
const MAX_ITEM_CHARS = 2_000

export interface CollectRadarOptions {
  /** Activity window in days. Default 14. */
  windowDays?: number
  /** Cap on items sent to the analyzer. Default 60. */
  maxItems?: number
  /** Injected clock for deterministic tests. */
  now?: number
  /** The person's zone, for the times an item names. */
  timeZone?: string
  /** What did not fit the last report (`RadarReport.unlisted`), and goes before its equals now. */
  passedOver?: readonly string[]
  /** Optional seam for obligation loading in unit tests. */
  loadObligations?: (cutoff: number, now: number) => Promise<ObligationItems>
  /** Per-source opt-in switches for read-only external signals (Lark, Gmail, Calendar, Outlook, F6). */
  externalSources?: RadarExternalSourcesSettings
  /** On whose behalf the external sources are read. */
  credentialContext?: PersonalCredentialContext
  /** Optional seam for external signal loading in unit tests. */
  loadExternalSignals?: (
    enabledSources: RadarExternalSourcesSettings,
    now: number,
    signal?: AbortSignal
  ) => Promise<ExternalRadarSignals>
  /** Optional cancellation signal checked across async reads. */
  signal?: AbortSignal
}

export interface RadarCollection {
  items: RadarDataItem[]
  /** What waits as well, and did not fit. */
  unlisted: RadarDataItem[]
  /** What the obligations and each enabled external source gave. */
  coverage: RadarSourceCoverage[]
  /** When each thing the person saved or learned in the window was, chosen for the report or not. */
  activity: number[]
}

export interface ObligationItems {
  items: RadarDataItem[]
  coverage: RadarSourceCoverage
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  const err = new Error(
    typeof signal.reason === "string" && signal.reason ? signal.reason : "Radar collection aborted"
  )
  err.name = "AbortError"
  throw err
}

/** Redacted text, or `null` when it still names something private. */
function admitText(text: string): string | null {
  if (!text.trim() || !hasNoLeakingPii(text)) return null
  const scrubbed = redactText(normalizeForRedaction(text)).redacted.trim()
  return scrubbed && hasNoLeakingPii(scrubbed) ? scrubbed : null
}

/** The gate every item passes, on the stored text and on the form the request carries (X13). */
function admit(item: RadarDataItem): RadarDataItem | null {
  if (!hasNoLeakingPii(radarItemPromptText(item))) return null
  const text = admitText(item.text)
  if (!text) return null
  const admitted = text === item.text ? item : { ...item, text }
  return hasNoLeakingPii(radarItemPromptText(admitted)) ? admitted : null
}

/**
 * What an obligation is about, or only that it exists: one whose words may not
 * be sent is still something the person has to do.
 */
function describe(label: string, detail: string): string {
  const full = detail.trim() ? `${label}: ${detail.trim()}` : label
  return admitText(full) ?? label
}

function draftDetail(draft: ConnectorDraftRow): string {
  return draft.segments
    .flatMap((segment) => {
      const text = (segment as { text?: unknown } | null)?.text
      return typeof text === "string" && text.trim() ? [text.trim()] : []
    })
    .join(" ")
    .slice(0, 200)
}

function goalDetail(goal: Goal): string {
  return (goal.safeObjective ?? goal.rawObjective ?? "").slice(0, 200)
}

function taskDetail(task: DBScheduledTask): string {
  return awaitsApproval(task) || !task.lastError
    ? task.name
    : `${task.name} — ${task.lastError}`.slice(0, 240)
}

/**
 * What the person still owes. A table that cannot be read does not hide the
 * others, and the coverage says the list is not complete.
 */
export async function collectLocalObligations(
  cutoff: number,
  now: number
): Promise<ObligationItems> {
  if (typeof indexedDB === "undefined") {
    // Nothing could be looked up, which is not the same as nothing being open.
    return {
      items: [],
      coverage: { source: "obligation", status: "unavailable", reason: "failed" },
    }
  }
  const reads = await Promise.allSettled([
    listOverdueConversations(now).then((rows) =>
      rows.map((row) => ({
        id: obligationRef("sla", row.id),
        text: `Conversation response SLA overdue by ${Math.max(1, Math.round((now - row.nextResponseDueAt!) / 60_000))} minutes`,
        at: row.nextResponseDueAt!,
        importance: 9,
        kind: "overdue-sla",
      }))
    ),
    listOpenDrafts(now).then((rows) =>
      rows.map((draft) => ({
        id: obligationRef("draft", draft.id),
        text: describe("Pending outbound draft awaiting approval", draftDetail(draft)),
        at: draft.updatedAt ?? draft.createdAt,
        importance: 8,
        kind: "pending-draft",
        rev: obligationRev({ kind: "draft", row: draft }),
      }))
    ),
    listStalledGoals().then((rows) =>
      rows.map((goal) => ({
        id: obligationRef("goal", goal.id),
        text: describe(
          goal.awaitingAcceptance
            ? "Finished goal waiting for the user to accept its result"
            : goal.awaitingInstruction && goal.status === "active"
              ? "Resumed goal waiting for the user's next message"
              : `Goal requires attention (${goal.status})`,
          goalDetail(goal)
        ),
        at: goal.updatedAt ?? goal.createdAt,
        importance: 8,
        kind: `goal-${goal.status}`,
        rev: obligationRev({ kind: "goal", row: goal }),
      }))
    ),
    listFailedTasks().then((rows) =>
      rows.map((task) => ({
        id: obligationRef("task", task.id),
        text: describe(
          awaitsApproval(task) ? "Scheduled task stopped for an approval" : "Scheduled task failed",
          taskDetail(task)
        ),
        at: taskUpdatedAt(task) || now,
        importance: 8,
        kind: awaitsApproval(task) ? "task-needs-approval" : "failed-task",
        rev: obligationRev({ kind: "task", row: task }),
      }))
    ),
  ])
  const open = reads.flatMap((read) =>
    read.status === "fulfilled"
      ? (read.value as Omit<RadarDataItem, "source">[]).map((item): RadarDataItem => ({
          ...item,
          source: "obligation",
        }))
      : []
  )
  const items = open.filter((item) => item.at >= cutoff)
  const failed = reads.filter((read) => read.status === "rejected").length
  const omitted = open.length - items.length
  return {
    items,
    coverage: {
      source: "obligation",
      status: failed === reads.length ? "unavailable" : failed || omitted ? "partial" : "ok",
      ...(failed ? { reason: "failed" as const } : {}),
      ...(omitted ? { omitted } : {}),
    },
  }
}

/** What an obligation cited by a report is now, or `null` once it is settled. */
export async function readRadarObligation(
  ref: string
): Promise<{ kind: ObligationKind; detail: string } | null> {
  const open = await readOpenObligation(ref, Date.now())
  if (!open) return null
  switch (open.kind) {
    case "draft":
      return { kind: open.kind, detail: draftDetail(open.row) }
    case "sla":
      return { kind: open.kind, detail: "" }
    case "goal":
      return { kind: open.kind, detail: goalDetail(open.row) }
    case "task":
      return { kind: open.kind, detail: taskDetail(open.row) }
  }
}

export async function collectRadarItems(opts: CollectRadarOptions = {}): Promise<RadarCollection> {
  throwIfAborted(opts.signal)
  const windowDays = opts.windowDays ?? 14
  const maxItems = opts.maxItems ?? 60
  const now = opts.now ?? Date.now()
  const cutoff = now - windowDays * DAY_MS
  const externalSources = opts.externalSources ?? {}
  const readsExternal = Object.values(externalSources).some((enabled) => enabled === true)

  const [memories, captures, obligations, external] = await Promise.all([
    listMemories({ status: "active" }),
    listCapturedItemsSince(cutoff),
    (opts.loadObligations ?? collectLocalObligations)(cutoff, now),
    readsExternal
      ? opts.loadExternalSignals
        ? opts.loadExternalSignals(externalSources, now, opts.signal)
        : collectExternalRadarSignals({
            enabledSources: externalSources,
            now,
            ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
            ...(opts.credentialContext ? { credentialContext: opts.credentialContext } : {}),
            signal: opts.signal,
          })
      : { items: [], sources: [] },
  ])
  throwIfAborted(opts.signal)

  // Align Radar memory intake with standard recall governance (B2): exclude
  // expired, quarantined, conflict, and unverified procedural rows, then apply
  // stable-key precedence before slicing by the time window. Precedence looks
  // at every active row, so the window cannot be put into the query.
  const knowledge: RadarDataItem[] = [
    ...applyStableKeyPrecedence(memories.filter((m) => isMemoryEligibleForRetrieval(m, now)))
      .filter((m) => m.updatedAt >= cutoff)
      .map((m) => ({
        id: m.id,
        text: m.text.slice(0, MAX_ITEM_CHARS),
        source: "memory" as const,
        at: m.updatedAt,
        importance: m.importance,
        kind: m.type,
      })),
    // The enrichment markdown/title carries the most signal; fall back to the
    // raw text/URL.
    ...captures.map((c) => ({
      id: c.id,
      text: captureText(c).slice(0, MAX_ITEM_CHARS),
      source: "capture" as const,
      at: c.capturedAt,
      kind: c.kind,
    })),
  ]

  // What is owed and what the other services hold, unread mail last. Among
  // equals, what the last report had no room for comes first, so that nothing
  // is passed over each time.
  const waiting = [...obligations.items, ...external.items]
  const passedOver = new Set(opts.passedOver)
  const turn = (item: RadarDataItem) => (passedOver.has(sourceRefKey(item)) ? 0 : 1)
  const admitted = waiting
    .flatMap((item) => admit(item) ?? [])
    .sort(
      (a, b) => computeImportance(b) - computeImportance(a) || turn(a) - turn(b) || bySalience(a, b)
    )
  const kept = Math.min(admitted.length, Math.floor(maxItems * COMMITMENT_SHARE))
  const fullText = new Map<string, string>([
    ...memories.map((m) => [`memory:${m.id}`, m.text] as const),
    ...captures.map((c) => [`capture:${c.id}`, captureText(c)] as const),
  ])
  const saved = selectKnowledge(knowledge, maxItems - kept, admit).map((item) => ({
    ...item,
    rev: contentRev(fullText.get(`${item.source}:${item.id}`)),
  }))
  const seated = admitted.slice(0, maxItems - saved.length)
  const seatedIds = new Set(seated.map((item) => item.id))
  const cut = new Map<RadarSourceCoverage["source"], RadarDataItem[]>()
  for (const item of waiting) {
    if (seatedIds.has(item.id)) continue
    const source =
      item.source === "obligation"
        ? "obligation"
        : (item.id.split(":")[1] as RadarSourceCoverage["source"])
    cut.set(source, [...(cut.get(source) ?? []), item])
  }

  return {
    items: [...seated, ...saved],
    unlisted: admitted.slice(seated.length),
    activity: knowledge.map((item) => item.at),
    coverage: [obligations.coverage, ...external.sources].map((row): RadarSourceCoverage => {
      const left = cut.get(row.source)
      if (!left) return row
      const { onlyMail, ...rest } = row
      return {
        ...rest,
        omitted: (row.omitted ?? 0) + left.length,
        status: row.status === "ok" ? "partial" : row.status,
        ...((row.status === "ok" || onlyMail) && left.every(isUnreadMail)
          ? { onlyMail: true as const }
          : {}),
      }
    }),
  }
}

/** The last `windowDays` calendar days in `timeZone`, oldest first, as `YYYY-MM-DD`. */
function daysOfWindow(windowDays: number, now: number, timeZone?: string): string[] {
  const [year, month, day] = formatDateKeyInTimezone(new Date(now), timeZone).split("-").map(Number)
  return Array.from({ length: windowDays }, (_, index) =>
    new Date(Date.UTC(year, month - 1, day - (windowDays - 1 - index))).toISOString().slice(0, 10)
  )
}

/**
 * Local activity heatmap — how much the person saved or learned on each day of
 * their own calendar. Computed here (not by the LLM) so it is always accurate.
 */
export function computeHeatmap(
  activity: readonly number[],
  windowDays: number,
  now: number,
  timeZone?: string
): RadarHeatCell[] {
  const cells = new Map(daysOfWindow(windowDays, now, timeZone).map((day) => [day, 0]))
  for (const at of activity) {
    const day = formatDateKeyInTimezone(new Date(at), timeZone)
    if (cells.has(day)) cells.set(day, cells.get(day)! + 1)
  }
  return Array.from(cells, ([day, count]) => ({ day, count }))
}
