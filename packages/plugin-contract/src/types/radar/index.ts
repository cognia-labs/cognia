/**
 * Attention Radar — a periodic AI "info-diet" analysis over the user's recent
 * activity (long-term memories + captured items). Produces a 7-dimension
 * `RadarReport` shown in Settings → Attention Radar.
 *
 * Inspired by OpenWiki's Radar Report, adapted to cognia's data (memories are
 * already PII-redacted; the report is regenerated on a schedule).
 */

/** Where an analyzed item came from. */
export type RadarDataSource = "memory" | "capture" | "obligation" | "external"

/** External personal data sources that can opt into Attention Radar summaries (F6/F7). */
export type RadarExternalSourceId = "lark" | "gmail" | "google-calendar" | "outlook"

/** Per-source opt-in toggles for read-only external Radar collection. */
export type RadarExternalSourcesSettings = Partial<Record<RadarExternalSourceId, boolean>>

/** One normalized item fed to the analyzer. */
export interface RadarDataItem {
  id: string
  /** Redacted/plain text of the item. */
  text: string
  source: RadarDataSource
  /** Epoch ms the item was created / last touched. */
  at: number
  /** 1..10 salience when known (memory importance); undefined otherwise. */
  importance?: number
  /** Sub-kind, e.g. the memory type or capture kind. */
  kind?: string
  /**
   * The state it is in, for telling whether it changed since an earlier report:
   * a due date moved, a meeting now overlaps another. A fixed word or a hash,
   * never content. Without one, `at` says it.
   */
  rev?: string
}

/** Why a source gave less than it holds, or nothing. */
export type RadarCoverageReason =
  /** The source is not set up, or is switched off. */
  | "not-connected"
  /** It was asked and gave no usable answer. */
  | "failed"
  /** Its sign-in is missing or has expired. */
  | "sign-in"
  /** A rule keeps this reader out: a tool that is denied, a login the run may not use. */
  | "not-allowed"
  | "timeout"
  /** It holds more than one read returns. */
  | "truncated"

/**
 * What a report read of one source. A source that answered "nothing" is `ok`;
 * one that did not answer is not, so a report never claims a calendar it could
 * not open is clear.
 */
export interface RadarSourceCoverage {
  source: "obligation" | RadarExternalSourceId
  status: "ok" | "partial" | "unavailable"
  reason?: RadarCoverageReason
  /** Items that were read but did not fit the report. */
  omitted?: number
  /** All it left out is unread mail, so nothing to do or attend is missing. */
  onlyMail?: true
}

/** A "forgotten but valuable" item worth revisiting. */
export interface RadarGraveyardItem {
  /** 0-based index into the analyzed item list — lets the UI link back. */
  index: number
  /** Why it is worth re-reading. */
  reason: string
}

export interface RadarTopic {
  topic: string
  /** Relative weight 0..1. */
  weight: number
}

/** What a suggested action asks of the person, in one word that a reworded text keeps. */
export type RadarActionIntent =
  "reply" | "decide" | "fix" | "finish" | "prepare" | "read" | "explore"

/** One day's capture-activity count (locally computed, not from the LLM). */
export interface RadarHeatCell {
  /** ISO date (YYYY-MM-DD). */
  day: string
  count: number
}

/**
 * The LLM-authored portion of a report. The model returns exactly this shape
 * (validated via `extractJson`); the runner wraps it with local metadata +
 * heatmap into a {@link RadarReport}.
 */
export interface RadarLlmOutput {
  /** Validated input indexes supporting each action; absent on legacy reports. */
  actionEvidence?: number[][]
  /** What each action asks for, `null` where the model named nothing known. */
  actionIntents?: (RadarActionIntent | null)[]
  /** One-line opinionated summary. */
  verdict: string
  /** 2–3 high-level highlights. */
  atAGlance: string[]
  /** Quantitative breakdown of sources / depth / dominant topics. */
  infoDiet: string
  /** Interests the user may not consciously realize (with evidence). */
  subconscious: string
  /** High-value forgotten items worth re-reading. */
  graveyard: RadarGraveyardItem[]
  /** Neglected angles / contradictions. */
  blindSpots: string
  /** Concrete next actions. */
  actions: string[]
  /** Topic distribution. */
  topicCloud: RadarTopic[]
}

/** A persisted radar report (one row in the `radarReports` table). */
export interface RadarReport extends RadarLlmOutput {
  /** References only: deleted source text is never retained here as a second copy. */
  sources?: Array<Pick<RadarDataItem, "id" | "source" | "at" | "rev">>
  /** What each source gave this report. */
  coverage?: RadarSourceCoverage[]
  /**
   * What waited too but did not fit, as `sources` with their state would name
   * it. The next report lists these first, and they are not new to it.
   */
  unlisted?: string[]
  suggestions?: RadarSuggestion[]
  /** When the person learned of its suggestions: a notice reached them, or they asked for the report. */
  toldAt?: number
  /** Suggestions dismissed in reports that are gone, so that they stay dismissed. */
  dismissals?: RadarDismissal[]
  id: string
  /** Analysis scope — currently always "self". */
  scope: string
  generatedAt: number
  /** Days of activity analyzed. */
  windowDays: number
  /** Number of items analyzed. */
  itemCount: number
  /** Capture-activity distribution over the window (computed locally). */
  heatmap: RadarHeatCell[]
}

export interface RadarDismissal {
  /** {@link RadarSuggestion.key} of what was dismissed. */
  key: string
  at: number
}

export interface RadarSuggestion {
  id: string
  actionIndex: number
  /**
   * What it rests on, as that stood, and what it asks for. Kept with a decision,
   * which holds for the same suggestion in any report.
   */
  key?: string
  status: "pending" | "accepted" | "dismissed"
  decidedAt?: number
  taskId?: string
  dispatchError?: string
}

export type RadarScheduleMode = "off" | "daily" | "weekly" | "custom"

export interface RadarScheduleSettings {
  mode: RadarScheduleMode
  /** Required when `mode === "custom"`. 5-field cron. */
  customCron?: string
  /** Optional IANA timezone. */
  timezone?: string
}

export interface RadarSettings {
  /** Whether the schedule may make reports. Asking for one by hand always works. */
  enabled: boolean
  /** Activity window (days) to analyze. */
  windowDays: number
  /** Cron schedule for background generation. */
  schedule?: RadarScheduleSettings
  /** Per-source opt-in switches for external calendar, mail, and task summaries (F6). */
  externalSources?: RadarExternalSourcesSettings
  /**
   * The schedule makes a report only when something is new since the last one.
   * On unless it is `false`.
   */
  onlyWhenNew?: boolean
  /** The schedule stops by itself once every source answered and nothing is left to do. */
  stopWhenClear?: boolean
}

export const DEFAULT_RADAR_SETTINGS: RadarSettings = {
  enabled: false,
  windowDays: 14,
}

/** Minimum items required before a report is worth generating. */
export const RADAR_MIN_ITEMS = 5

/**
 * Id of the single scheduler row that generates the radar in the background.
 * Lives with the types rather than in `lib/radar/radar-cron-bridge.ts` so a
 * reader that only needs to recognise the task (the pet's scheduler source)
 * does not import the scheduler database to get a string.
 */
export const RADAR_REPORT_TASK_ID = "radar-report::singleton"
