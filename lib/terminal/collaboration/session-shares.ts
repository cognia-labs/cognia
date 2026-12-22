/**
 * One hosted terminal shared with one paired device (ADR-0274).
 *
 * The device-wide grant (`roster.ts`, ADR-0133) opens every terminal on this
 * host. A share opens one, only for watching unless the owner says otherwise,
 * and always ends by itself. The Host's terminal adapters enforce it; this is
 * the desktop's own IPC to make, read and end one.
 */

import { transport } from "@/lib/tauri"

export type TerminalShareMode = "view" | "control"

export interface TerminalSessionShare {
  deviceId: string
  sessionId: string
  mode: TerminalShareMode
  /** Unix seconds. */
  createdAt: number
  /** Unix seconds. */
  expiresAt: number
}

/** How long a share can last. The Host refuses more than seven days. */
export const TERMINAL_SHARE_DURATIONS = ["15m", "1h", "8h", "1d", "7d"] as const
export type TerminalShareDuration = (typeof TERMINAL_SHARE_DURATIONS)[number]
export const DEFAULT_TERMINAL_SHARE_DURATION: TerminalShareDuration = "1h"

const DURATION_SECONDS: Record<TerminalShareDuration, number> = {
  "15m": 15 * 60,
  "1h": 60 * 60,
  "8h": 8 * 60 * 60,
  "1d": 24 * 60 * 60,
  "7d": 7 * 24 * 60 * 60,
}

export function shareExpiresAt(duration: TerminalShareDuration, nowMs: number): number {
  return Math.floor(nowMs / 1000) + DURATION_SECONDS[duration]
}

export function listTerminalShares(sessionId: string): Promise<TerminalSessionShare[]> {
  return transport.call<TerminalSessionShare[]>("companion_terminal_share_list", { sessionId })
}

/** Share, or replace the mode and the end of a share already made. */
export function setTerminalShare(input: {
  deviceId: string
  sessionId: string
  mode: TerminalShareMode
  expiresAt: number
}): Promise<TerminalSessionShare> {
  return transport.call<TerminalSessionShare>("companion_terminal_share_set", input)
}

export function revokeTerminalShare(input: {
  deviceId: string
  sessionId: string
}): Promise<boolean> {
  return transport.call<boolean>("companion_terminal_share_revoke", input)
}
