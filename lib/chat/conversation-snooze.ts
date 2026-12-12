/**
 * When a snoozed conversation comes back to the live band (ADR-0270 §4): in an
 * hour, tonight, or tomorrow morning, on the device's own clock.
 *
 * Clock times rather than durations, unlike the Inbox's 1h / 8h / 24h
 * (`lib/inbox/snooze-presets.ts`): "tonight" is when the person sits down
 * again, not eight hours from whenever they clicked. Local wall-clock dates
 * are built with `new Date(y, m, d, h)`, which lands on the right hour across
 * a daylight-saving change.
 */

export type ConversationSnoozePreset = "hour" | "tonight" | "tomorrow"

export interface ConversationSnoozeOption {
  preset: ConversationSnoozePreset
  /** Epoch ms the snooze ends. */
  until: number
}

const HOUR_MS = 60 * 60 * 1000
/** "Tonight" — the start of the evening. */
export const SNOOZE_EVENING_HOUR = 20
/** "Tomorrow" — the start of the next working morning. */
export const SNOOZE_MORNING_HOUR = 9

/** The evening of `now`'s local day. */
function eveningOf(now: number): number {
  const today = new Date(now)
  return new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate(),
    SNOOZE_EVENING_HOUR
  ).getTime()
}

/** The morning after `now`'s local day. */
function nextMorningOf(now: number): number {
  const today = new Date(now)
  return new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() + 1,
    SNOOZE_MORNING_HOUR
  ).getTime()
}

/**
 * When a snooze picked at `now` ends. Read when the choice is made, not when
 * the menu was drawn, so a menu left open still snoozes for a full hour.
 */
export function conversationSnoozeUntil(preset: ConversationSnoozePreset, now: number): number {
  switch (preset) {
    case "hour":
      return now + HOUR_MS
    case "tonight":
      return eveningOf(now)
    case "tomorrow":
      return nextMorningOf(now)
  }
}

/**
 * The snooze choices offered at `now`, in menu order. "Tonight" is left out
 * once the evening is less than an hour away: it would be the same as, or
 * sooner than, "In 1 hour".
 */
export function conversationSnoozeOptions(now: number): ConversationSnoozeOption[] {
  const presets: ConversationSnoozePreset[] = ["hour"]
  if (eveningOf(now) - now > HOUR_MS) presets.push("tonight")
  presets.push("tomorrow")
  return presets.map((preset) => ({ preset, until: conversationSnoozeUntil(preset, now) }))
}
