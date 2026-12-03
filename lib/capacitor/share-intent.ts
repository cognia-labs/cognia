"use client"

/**
 * Delivery ledger for system share-sheet launches.
 *
 * Android rewrites an `ACTION_SEND` intent into `cognia://share?…&shareId=<id>`
 * (`MainActivity.rewriteShareIntent`) and stamps a fresh id on each share. The
 * Activity keeps that rewritten intent across recreation (configuration
 * change, process death with restored state), and Capacitor replays it as the
 * launch URL of every new web lifecycle. The boot provider's per-launch dedupe
 * lives only as long as one JS lifecycle, so a share the person already sent
 * or saved would open the share screen again — and confirming it again would
 * queue a second copy.
 *
 * The id is recorded once the person finishes with that share (sent, saved as
 * a draft, or dismissed). A replay of a finished share is skipped; a share
 * that was never finished still reopens, which is what a recreated Activity
 * should do. A second share of identical text gets a new id, so it is never
 * mistaken for a replay.
 *
 * Only ids and timestamps are stored. localStorage is per-device, survives
 * restarts, and the shell guarantees nothing here is load-bearing beyond
 * replay suppression, so an unreadable store degrades to "not finished".
 */

const KEY = "cognia.share-intent.finished"
const MAX_ENTRIES = 50
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const SHARE_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/

interface FinishedShare {
  id: string
  at: number
}

/** A share id as minted by the native shell; anything else is ignored. */
export function parseShareId(value: string | null | undefined): string | undefined {
  return value && SHARE_ID_PATTERN.test(value) ? value : undefined
}

function read(now: number): FinishedShare[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]")
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (entry): entry is FinishedShare =>
        typeof entry?.id === "string" &&
        typeof entry.at === "number" &&
        now - entry.at < MAX_AGE_MS &&
        entry.at <= now
    )
  } catch {
    return []
  }
}

/** True once the person finished with this share on this device. */
export function isShareFinished(shareId: string | undefined, now = Date.now()): boolean {
  if (!shareId) return false
  return read(now).some((entry) => entry.id === shareId)
}

/** Record that the person finished with this share (sent, saved or dismissed). */
export function markShareFinished(shareId: string | undefined, now = Date.now()): void {
  if (!shareId) return
  const kept = read(now).filter((entry) => entry.id !== shareId)
  kept.push({ id: shareId, at: now })
  try {
    localStorage.setItem(KEY, JSON.stringify(kept.slice(-MAX_ENTRIES)))
  } catch {
    // Storage unavailable: a later replay reopens the share screen, which the
    // queue's per-share idempotency still keeps from sending twice.
  }
}
