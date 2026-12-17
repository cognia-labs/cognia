// Notification preferences resolution (ADR-0042). Pure functions: merge the
// user's stored partial onto `DEFAULT_NOTIFICATION_PREFERENCES`, and resolve
// the effective per-source override. Preferences live on the AppSettings
// singleton (`notificationPreferences`) — same JSON pattern as `goalConsoleView`.

import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
  type NotificationSoundMode,
  type NotificationSoundTone,
  type NotificationSource,
  type NotificationSourcePref,
} from "@/types/notifications"

function isSoundMode(value: unknown): value is NotificationSoundMode {
  return value === "off" || value === "directed" || value === "all"
}

function isSoundTone(value: unknown): value is NotificationSoundTone {
  return value === "soft-dual" || value === "subtle-ping" || value === "semantic"
}

function isAudibleSoundMode(value: unknown): value is Exclude<NotificationSoundMode, "off"> {
  return value === "directed" || value === "all"
}

/**
 * Resolve the effective sound mode, migrating legacy boolean-only settings cleanly:
 * - explicit valid `soundMode` wins;
 * - legacy `{ sound: false }` maps to `"off"`;
 * - legacy `{ sound: true }` or absent settings map to `"directed"`.
 */
export function resolveSoundMode(
  stored?: Partial<NotificationPreferences> | null
): NotificationSoundMode {
  if (!stored) return DEFAULT_NOTIFICATION_PREFERENCES.soundMode ?? "directed"
  if (isSoundMode(stored.soundMode)) return stored.soundMode
  if (stored.sound === false) return "off"
  return DEFAULT_NOTIFICATION_PREFERENCES.soundMode ?? "directed"
}

/** Resolve the active in-app WebAudio chime tone, falling back to `"soft-dual"`. */
export function resolveSoundTone(
  stored?: Partial<NotificationPreferences> | null
): NotificationSoundTone {
  if (stored && isSoundTone(stored.soundTone)) return stored.soundTone
  return DEFAULT_NOTIFICATION_PREFERENCES.soundTone ?? "soft-dual"
}

/** Merge a stored partial over the defaults (deep for nested objects). */
export function resolvePreferences(
  stored?: Partial<NotificationPreferences> | null
): NotificationPreferences {
  if (!stored) return DEFAULT_NOTIFICATION_PREFERENCES
  const soundMode = resolveSoundMode(stored)
  const soundTone = resolveSoundTone(stored)
  const lastSoundMode = isAudibleSoundMode(stored.lastSoundMode) ? stored.lastSoundMode : undefined
  const resolved: NotificationPreferences = {
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    ...stored,
    sound: soundMode !== "off",
    soundMode,
    soundTone,
    quietHours: {
      ...DEFAULT_NOTIFICATION_PREFERENCES.quietHours,
      ...(stored.quietHours ?? {}),
    },
    perSource: { ...(stored.perSource ?? {}) },
    perProject: { ...(stored.perProject ?? {}) },
    globalDefaultChannels:
      stored.globalDefaultChannels ?? DEFAULT_NOTIFICATION_PREFERENCES.globalDefaultChannels,
  }
  if (lastSoundMode) resolved.lastSoundMode = lastSoundMode
  else delete resolved.lastSoundMode
  return resolved
}

/** Produce updated preferences for a new sound mode, keeping `sound` and `lastSoundMode` in sync. */
export function withSoundMode(
  prefs: NotificationPreferences,
  mode: NotificationSoundMode
): NotificationPreferences {
  const current = resolveSoundMode(prefs)
  const remembered =
    mode !== "off"
      ? mode
      : isAudibleSoundMode(current)
        ? current
        : isAudibleSoundMode(prefs.lastSoundMode)
          ? prefs.lastSoundMode
          : undefined
  return {
    ...prefs,
    sound: mode !== "off",
    soundMode: mode,
    ...(remembered ? { lastSoundMode: remembered } : {}),
  }
}

/** Toggle between muted (`"off"`) and the user's previous audible mode (defaults to `"directed"`). */
export function toggleQuickMuteSound(prefs: NotificationPreferences): NotificationPreferences {
  const current = resolveSoundMode(prefs)
  if (current === "off") {
    const restore = isAudibleSoundMode(prefs.lastSoundMode) ? prefs.lastSoundMode : "directed"
    return withSoundMode(prefs, restore)
  }
  return withSoundMode(prefs, "off")
}

/** Effective override for a source — defaults to enabled with no overrides. */
export function resolveSourcePref(
  prefs: NotificationPreferences,
  source: NotificationSource
): NotificationSourcePref {
  return prefs.perSource[source] ?? { enabled: true }
}

/** A workspace's override, when one exists (ADR-0204). */
export function resolveProjectPref(
  prefs: NotificationPreferences,
  projectId: string | undefined
): NotificationSourcePref | undefined {
  return projectId ? prefs.perProject?.[projectId] : undefined
}

/** Whether any workspace carries an override — lets callers skip resolving one. */
export function hasProjectPrefs(prefs: NotificationPreferences): boolean {
  return Object.keys(prefs.perProject ?? {}).length > 0
}
