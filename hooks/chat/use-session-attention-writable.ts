"use client"

/**
 * Whether this device can store a snooze or a "Mark handled" (ADR-0270 §4).
 *
 * A standalone device or the Host writes its own `sessionState`. A paired
 * client relays `session_set_attention` to its Host, which must say it knows
 * the command: an older Host would refuse it, and the queued write would sit
 * there failing. The live band's row actions are offered only where this holds.
 */

import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { sessionAttentionWritableIn } from "@/lib/db/session-state"

export function useSessionAttentionWritable(): boolean {
  return sessionAttentionWritableIn(useRuntimeSnapshot())
}
