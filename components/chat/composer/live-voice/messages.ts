import type { LiveVoiceCallFailure } from "@/lib/runtime/live-voice-call"
import type { LiveVoiceErrorCode } from "@/lib/voice/live/reducer"
import type { LiveVoiceUnavailableReason } from "@/lib/voice/live/session"

/** Why live voice cannot start, under `chat.composer.voice.live`. */
export const LIVE_VOICE_UNAVAILABLE_MESSAGE_KEYS = {
  disabled: "errors.disabled",
  "no-deployments": "errors.noDeployments",
  "missing-credential": "errors.missingCredential",
  "none-eligible": "errors.noneEligible",
} as const satisfies Record<LiveVoiceUnavailableReason, string>

/** Why a live voice session failed, under `chat.composer.voice.live`. */
export const LIVE_VOICE_ERROR_MESSAGE_KEYS = {
  "device-permission": "errors.codes.devicePermission",
  "device-unavailable": "errors.codes.deviceUnavailable",
  authentication: "errors.codes.authentication",
  "rate-limit": "errors.codes.rateLimit",
  "connection-timeout": "errors.codes.connectionTimeout",
  network: "errors.codes.network",
  "session-expired": "errors.codes.sessionExpired",
  "provider-error": "errors.codes.provider",
} as const satisfies Record<LiveVoiceErrorCode, string>

/** Why a call held in another window did not start or ended by itself. */
export const LIVE_VOICE_CALL_MESSAGE_KEYS = {
  ...LIVE_VOICE_UNAVAILABLE_MESSAGE_KEYS,
  ...LIVE_VOICE_ERROR_MESSAGE_KEYS,
  busy: "errors.busy",
  "conversation-changed": "errors.conversationChanged",
} as const satisfies Record<LiveVoiceCallFailure, string>
