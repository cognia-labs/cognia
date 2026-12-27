/**
 * The accepted work a settings change would drop.
 *
 * A change that takes an account away from a Bot also takes away the work that
 * came in on it, or that is using it. The write counts that work in its own
 * transaction and refuses until the person who asked has been told how much it
 * is, so nothing that started in between is lost unannounced.
 */

import { getDb } from "@/lib/db/schema"
import { UNDELIVERED_BOT_STATUSES } from "@/lib/db/bot-event-deliveries"
import type { BotEventDeliveryRow } from "@/lib/db/bot-types"

export interface AffectedBotWork {
  /** Accepted, not started. */
  queued: number
  /** Running now. */
  running: number
  /** Started, and waiting for a reply or an approval. */
  waiting: number
}

const MARKER = /\[bot_work_affected:(\d+):(\d+):(\d+)\]/

export class BotWorkAffectedError extends Error {
  readonly code = "bot_work_affected"
  constructor(readonly work: AffectedBotWork) {
    // The desktop/companion bridge preserves only Error.message, so the counts
    // travel in it. See `affectedBotWorkOf`.
    super(
      `[bot_work_affected:${work.queued}:${work.running}:${work.waiting}] This change drops accepted Bot work`
    )
  }
}

/** The counts a refused change carries, whether it was refused here or on the Host. */
export function affectedBotWorkOf(error: unknown): AffectedBotWork | undefined {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  const match = MARKER.exec(message)
  return match
    ? { queued: Number(match[1]), running: Number(match[2]), waiting: Number(match[3]) }
    : undefined
}

/** Has this delivery started a run that has not ended? */
export function hasStartedBotWork(row: Pick<BotEventDeliveryRow, "status">): boolean {
  return row.status === "leased" || row.status === "running" || row.status === "parked"
}

/**
 * The undelivered work a change makes invalid, by delivery id. Throws instead
 * when there is some and the person has not agreed to lose it. For a caller's
 * transaction over `botEventDeliveries`, so the set is exactly what was
 * accepted before the change.
 */
export async function collectAffectedBotWork(
  installationId: string,
  isInvalid: (row: BotEventDeliveryRow) => boolean,
  agreed: boolean
): Promise<string[]> {
  const rows = await getDb()
    .botEventDeliveries.where("[installationId+status]")
    .anyOf(UNDELIVERED_BOT_STATUSES.map((status) => [installationId, status]))
    .filter((row) => !row.syncedFromHost && isInvalid(row))
    .toArray()
  if (rows.length > 0 && !agreed) {
    const waiting = rows.filter((row) => row.status === "parked").length
    const running = rows.filter(hasStartedBotWork).length - waiting
    throw new BotWorkAffectedError({ queued: rows.length - running - waiting, running, waiting })
  }
  return rows.map((row) => row.id)
}
