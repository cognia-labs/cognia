// Notification sound policy & WebAudio chime synthesis (ADR-0042).
//
// Policy (`shouldPlayNotificationSound`) is pure and unit-tested independently
// of WebAudio. The WebAudio edge reuses a single AudioContext, applies smooth
// attack/release envelopes (eliminating hard-cut clicks), and throttles bursts
// with a short cooldown so concurrent notifications never stack overlapping tones.

import { isLiveVoiceFocusActive } from "@/lib/runtime/audio-focus"
import type {
  NotificationLevel,
  NotificationPreferences,
  NotificationRecord,
  NotificationSoundTone,
} from "@/types/notifications"
import { resolveSoundMode, resolveSoundTone } from "./preferences"

/** Minimum gap between audible in-app chimes so bursts coalesce cleanly. */
export const CHIME_COOLDOWN_MS = 1_500

export type SoundGateReason =
  "allowed" | "presentation" | "live-voice" | "muted" | "not-directed" | "cooldown"

export interface SoundGateDecision {
  play: boolean
  reason: SoundGateReason
}

export interface SoundGateRuntimeContext {
  /** Override live-voice focus check (tests). Defaults to `isLiveVoiceFocusActive()`. */
  liveVoiceActive?: boolean
  /** Current timestamp (ms) for cooldown checks. Omit to skip cooldown (e.g. OS silent flag). */
  now?: number
  /** Last chime timestamp (ms), or `null` / `undefined` if no chime has played yet. */
  lastPlayedAt?: number | null
  /** Cooldown window override (ms). Defaults to `CHIME_COOLDOWN_MS`. */
  cooldownMs?: number
}

export type SoundRecordInput = Pick<NotificationRecord, "level" | "directed" | "presentation">

/**
 * Pure policy gate deciding whether a notification should emit sound.
 *
 * Notice channel routing (`resolveChannels`) already strips interruptive
 * channels during quiet hours and for muted sources/workspaces (except
 * `critical`). This gate owns the sound-specific contract: presentation
 * silence, live-voice focus, 3-tier `soundMode`, and burst cooldown.
 */
export function shouldPlayNotificationSound(
  record: SoundRecordInput,
  prefs: Partial<NotificationPreferences> | null | undefined,
  ctx: SoundGateRuntimeContext = {}
): SoundGateDecision {
  if (record.presentation === "silent" || record.presentation === "badge") {
    return { play: false, reason: "presentation" }
  }
  const liveVoice = ctx.liveVoiceActive ?? isLiveVoiceFocusActive()
  if (liveVoice) {
    return { play: false, reason: "live-voice" }
  }
  const mode = resolveSoundMode(prefs)
  if (mode === "off") {
    return { play: false, reason: "muted" }
  }
  if (mode === "directed") {
    const actionable =
      record.directed === true || record.level === "error" || record.level === "critical"
    if (!actionable) {
      return { play: false, reason: "not-directed" }
    }
  }
  if (ctx.now !== undefined && ctx.lastPlayedAt !== undefined && ctx.lastPlayedAt !== null) {
    const cooldown = ctx.cooldownMs ?? CHIME_COOLDOWN_MS
    const elapsed = ctx.now - ctx.lastPlayedAt
    // Negative elapsed time indicates a backward wall-clock jump (NTP / VM resume):
    // never permanently wedge chimes because of clock skew.
    if (elapsed >= 0 && elapsed < cooldown) {
      return { play: false, reason: "cooldown" }
    }
  }
  return { play: true, reason: "allowed" }
}

export interface SoundCueNote {
  freq: number
  type: OscillatorType
  startSec: number
  durationSec: number
  attackSec: number
  peakGain: number
}

/** Synthesized note schedule for one chime profile + notification level. */
export function resolveSoundCueNotes(
  tone: NotificationSoundTone,
  level: NotificationLevel = "warning"
): readonly SoundCueNote[] {
  if (tone === "subtle-ping") {
    return [
      {
        freq: 659.25, // E5
        type: "sine",
        startSec: 0,
        durationSec: 0.13,
        attackSec: 0.012,
        peakGain: 0.024,
      },
    ]
  }
  if (tone === "semantic") {
    if (level === "error" || level === "critical") {
      return [
        {
          freq: 440, // A4
          type: "triangle",
          startSec: 0,
          durationSec: 0.11,
          attackSec: 0.012,
          peakGain: 0.034,
        },
        {
          freq: 329.63, // E4
          type: "triangle",
          startSec: 0.09,
          durationSec: 0.18,
          attackSec: 0.012,
          peakGain: 0.032,
        },
      ]
    }
    if (level === "info" || level === "success") {
      return [
        {
          freq: 659.25, // E5
          type: "sine",
          startSec: 0,
          durationSec: 0.11,
          attackSec: 0.012,
          peakGain: 0.022,
        },
      ]
    }
    // warning / approvals fall through to the warm dual-tone below.
  }
  // Default: "soft-dual" (warm D5 → G5 fourth interval, smooth envelope)
  return [
    {
      freq: 587.33, // D5
      type: "sine",
      startSec: 0,
      durationSec: 0.11,
      attackSec: 0.014,
      peakGain: 0.032,
    },
    {
      freq: 783.99, // G5
      type: "sine",
      startSec: 0.075,
      durationSec: 0.16,
      attackSec: 0.014,
      peakGain: 0.028,
    },
  ]
}

let sharedAudioCtx: AudioContext | null = null
let lastChimePlayedAt: number | null = null

function getSharedAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null
  const Ctor: typeof AudioContext | undefined =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
    try {
      sharedAudioCtx = new Ctor()
    } catch {
      return null
    }
  }
  return sharedAudioCtx
}

function renderCueNotesOn(ctx: AudioContext, notes: readonly SoundCueNote[]): boolean {
  try {
    const baseTime = typeof ctx.currentTime === "number" ? ctx.currentTime : 0
    for (const note of notes) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = note.type
      const startAt = baseTime + note.startSec
      const endAt = startAt + note.durationSec
      if (typeof osc.frequency?.setValueAtTime === "function") {
        osc.frequency.setValueAtTime(note.freq, startAt)
      } else {
        osc.frequency.value = note.freq
      }
      if (
        typeof gain.gain?.setValueAtTime === "function" &&
        typeof gain.gain?.exponentialRampToValueAtTime === "function"
      ) {
        gain.gain.setValueAtTime(0.0001, startAt)
        gain.gain.exponentialRampToValueAtTime(
          Math.max(0.0002, note.peakGain),
          startAt + note.attackSec
        )
        gain.gain.exponentialRampToValueAtTime(0.0001, endAt)
      } else {
        gain.gain.value = note.peakGain
      }
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.onended = () => {
        try {
          osc.disconnect?.()
          gain.disconnect?.()
        } catch {
          // Best-effort node cleanup.
        }
      }
      osc.start(startAt)
      osc.stop(endAt + 0.02)
    }
    return true
  } catch {
    // WebAudio blocked or unavailable — non-fatal.
    return false
  }
}

/**
 * Play the in-app notification chime when the sound policy and cooldown permit.
 * Returns `true` if WebAudio synthesis was scheduled, `false` otherwise.
 *
 * When the shared AudioContext is still `"suspended"` (e.g. before the first
 * user gesture under autoplay policy), we attempt `resume()` for future alerts
 * and skip scheduling instead of queuing oscillators at `t = 0` that would
 * otherwise blast simultaneously on the next click.
 */
export function playNotificationChime(
  record: SoundRecordInput,
  prefs: Partial<NotificationPreferences> | null | undefined,
  opts: { now?: number; cooldownMs?: number } = {}
): boolean {
  const now = opts.now ?? Date.now()
  const decision = shouldPlayNotificationSound(record, prefs, {
    now,
    lastPlayedAt: lastChimePlayedAt,
    cooldownMs: opts.cooldownMs,
  })
  if (!decision.play) return false
  const ctx = getSharedAudioContext()
  if (!ctx) return false
  if (ctx.state === "suspended") {
    try {
      if (typeof ctx.resume === "function") {
        void Promise.resolve(ctx.resume()).catch(() => undefined)
      }
    } catch {
      // Non-fatal: autoplay policy may keep context suspended until a gesture.
    }
    return false
  }
  if (ctx.state && ctx.state !== "running") return false
  const tone = resolveSoundTone(prefs)
  const played = renderCueNotesOn(ctx, resolveSoundCueNotes(tone, record.level))
  if (played) lastChimePlayedAt = now
  return played
}

/**
 * Audition a notification chime from Settings regardless of current mute state
 * or burst cooldown (still respects live-voice focus so previews never talk over a call).
 *
 * When `level` is omitted and `tone === "semantic"`, previews the distinct
 * severity alert cue (`"error"`) so it sounds audibly different from `"soft-dual"`.
 */
export function previewNotificationSound(
  tone: NotificationSoundTone,
  level?: NotificationLevel
): boolean {
  if (isLiveVoiceFocusActive()) return false
  const ctx = getSharedAudioContext()
  if (!ctx) return false
  const effectiveLevel: NotificationLevel = level ?? (tone === "semantic" ? "error" : "warning")
  const notes = resolveSoundCueNotes(tone, effectiveLevel)
  if (ctx.state === "suspended") {
    if (typeof ctx.resume !== "function") return false
    try {
      void Promise.resolve(ctx.resume())
        .then(() => {
          if (!isLiveVoiceFocusActive() && ctx.state === "running") {
            renderCueNotesOn(ctx, notes)
          }
        })
        .catch(() => undefined)
      return true
    } catch {
      return false
    }
  }
  if (ctx.state && ctx.state !== "running") return false
  return renderCueNotesOn(ctx, notes)
}

/** Test-only reset for shared AudioContext and burst cooldown state. */
export function __resetNotificationSoundForTesting(): void {
  sharedAudioCtx = null
  lastChimePlayedAt = null
}
