/**
 * The welcome's notice (ADR-0270, amendment A1).
 *
 * The welcome shows at most one notice, drawn on its composer. Notices come
 * from a queue: each source reports, as data, the notice it has right now
 * under an id and a static priority, and the welcome takes the active one with
 * the highest priority and draws it itself, so every notice looks the same.
 *
 * A notice is only for a condition that stops or degrades the next send from
 * this composer. Anything else has its own surface (the runtime gate, the
 * update center, the finish-setup bar).
 */

import type { LucideIcon } from "lucide-react"

/** One way to resolve a notice, offered as a menu row or, on a first run, as a card. */
export interface WelcomeNoticeChoice {
  /** Stable within the notice; used for keys and test ids. */
  id: string
  icon: LucideIcon
  title: string
  description: string
  onSelect: () => void
}

/** What the notice's one action does. */
export type WelcomeNoticeAction =
  | { kind: "run"; label: string; onSelect: () => void }
  | {
      kind: "choices"
      label: string
      /** Heading over the choices when they open as a menu. */
      heading: string
      choices: readonly WelcomeNoticeChoice[]
    }

export interface WelcomeNotice {
  /** Leads the strip; a neutral alert glyph when omitted. */
  icon?: LucideIcon
  /** Names the problem, in a few words. */
  title: string
  /** What still works. Shown after the title on the strip. */
  description?: string
  /**
   * Hold the send while keeping the box writable. The send button stays
   * disabled with `sendHint` (or the title) as its reason.
   */
  blocksSend: boolean
  /** The disabled send button's reason; defaults to `title`. */
  sendHint?: string
  action?: WelcomeNoticeAction
  /**
   * No model can serve the send: the composer's model chip shows `chipLabel`
   * instead of naming a model it cannot reach, and opens `action`. The
   * credential badge stands down, since the chip already says it.
   */
  model?: { chipLabel: string }
  /**
   * Where the welcome draws it. `"strip"` (default) is the one-line strip on
   * the composer. `"starters"` takes the starter row instead, with a
   * `choices` action drawn as cards under the title (ADR-0270 A2: a missing
   * model on a first run, when no starter could be sent anyway).
   */
  placement?: "strip" | "starters"
}

/** A source's current report in the queue. */
export interface WelcomeNoticeEntry {
  /** The source's id: a built-in id, or `<module>:<id>` for a module's. */
  id: string
  priority: number
  notice: WelcomeNotice
}

/** A source's identity in the queue. */
export interface WelcomeNoticeSourceKey {
  id: string
  priority: number
}

/**
 * Priorities. The built-in sources rank above every module source, so a
 * module can never hide a missing model behind its own notice; module
 * manifests are held to `1..moduleMax` by the module gate.
 */
export const WELCOME_NOTICE_PRIORITY = {
  /** No model can be reached (onboarding's setup status). */
  model: 1000,
  /** The selected model's account is out of quota (ADR-0270 A1). */
  quota: 900,
  /** The highest priority a module's `welcomeNotices` entry may declare. */
  moduleMax: 899,
} as const

/**
 * The notice the welcome draws: the highest priority wins, and an id tie-break
 * keeps the pick stable when two sources share a priority. Returns the entry
 * object itself, so a selector over a store keeps its identity.
 */
export function pickWelcomeNotice(
  entries: Iterable<WelcomeNoticeEntry>
): WelcomeNoticeEntry | null {
  let best: WelcomeNoticeEntry | null = null
  for (const entry of entries) {
    if (
      best === null ||
      entry.priority > best.priority ||
      (entry.priority === best.priority && entry.id.localeCompare(best.id) < 0)
    ) {
      best = entry
    }
  }
  return best
}

/** The disabled send button's reason for a notice that holds the send. */
export function welcomeNoticeSendHint(
  notice: WelcomeNotice | null | undefined
): string | undefined {
  if (!notice?.blocksSend) return undefined
  return notice.sendHint ?? notice.title
}
