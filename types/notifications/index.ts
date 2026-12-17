/**
 * Moved to `@cognia/plugin-contract`, which owns the plugin contract types.
 * This re-export keeps host imports of `@/types/notifications` working while
 * extending host-side `NotificationInput` with transport/bridge channel fences
 * and host-side `NotificationPreferences` with granular sound policy fields.
 */
export * from "@cognia/plugin-contract/types/notifications/index"
import {
  DEFAULT_NOTIFICATION_PREFERENCES as CONTRACT_DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationChannel,
  type NotificationInput as ContractNotificationInput,
  type NotificationPreferences as ContractNotificationPreferences,
} from "@cognia/plugin-contract/types/notifications/index"

export type NotificationInput = ContractNotificationInput & {
  /** Bridge fence (N01/N03): channels forbidden regardless of level or critical override. */
  disallowChannels?: readonly NotificationChannel[]
}

/**
 * Granular notification sound policy:
 * - `"off"` — silent for all notifications.
 * - `"directed"` — play sound only for items needing human attention
 *   (`directed: true`) or severe failures (`error` / `critical`). Ambient
 *   info/success/warning notices stay quiet.
 * - `"all"` — play sound for every notification routed to an audible channel.
 */
export type NotificationSoundMode = "off" | "directed" | "all"

export const NOTIFICATION_SOUND_MODES: readonly NotificationSoundMode[] = [
  "off",
  "directed",
  "all",
] as const

/** Synthesized WebAudio chime profile for in-app notification toasts. */
export type NotificationSoundTone = "soft-dual" | "subtle-ping" | "semantic"

export const NOTIFICATION_SOUND_TONES: readonly NotificationSoundTone[] = [
  "soft-dual",
  "subtle-ping",
  "semantic",
] as const

export interface NotificationPreferences extends ContractNotificationPreferences {
  /**
   * Granular sound policy. Kept alongside legacy `sound: boolean` so older
   * persisted records and synced devices stay backward-compatible:
   * `sound: false` without `soundMode` resolves to `"off"`; `sound: true`
   * without `soundMode` resolves to `"directed"`.
   */
  soundMode?: NotificationSoundMode
  /** In-app WebAudio chime profile. Defaults to `"soft-dual"`. */
  soundTone?: NotificationSoundTone
  /** Remembered non-off mode so Notification Center quick-mute restores cleanly. */
  lastSoundMode?: Exclude<NotificationSoundMode, "off">
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  ...CONTRACT_DEFAULT_NOTIFICATION_PREFERENCES,
  sound: true,
  soundMode: "directed",
  soundTone: "soft-dual",
}
