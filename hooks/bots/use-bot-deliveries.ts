"use client"

/**
 * The deliveries of one installation: what came in lately, and what gave up.
 *
 * Live queries rather than a fetch, because a delivery moves through the queue
 * on its own: pending, leased, running, parked, then settled. A snapshot taken
 * once shows the state at the moment the pane opened and then quietly lies.
 *
 * Two lists, because they answer different questions and one must not push the
 * other out of sight. The recent one is a page of the newest rows. The failed
 * one is every dead letter, counted from the index and shown a page at a time:
 * each waits for a person, however much has succeeded since.
 */

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { botRetryDeliveryId } from "@/lib/bot/events/envelope"
import {
  countBotDeliveries,
  getBotDeliveries,
  listBotDeliveries,
} from "@/lib/db/bot-event-deliveries"
import type { BotEventDeliveryRow } from "@/lib/db/bot-types"

/** How many rows a list shows, and how many more each step adds. Newest first. */
export const BOT_DELIVERY_PAGE_SIZE = 40
export const BOT_FAILED_DELIVERY_PAGE_SIZE = 10

export interface BotDeliveryPage {
  rows: BotEventDeliveryRow[]
  hasMore: boolean
}

interface BotDeliveries {
  recent: BotDeliveryPage
  failed: BotDeliveryPage & { total: number }
  /** The deliveries the shown ones are linked to by a Retry, whichever way, by id. */
  linked: ReadonlyMap<string, BotEventDeliveryRow>
}

export interface UseBotDeliveriesResult extends BotDeliveries {
  /** True until the first read resolves. Distinct from "no deliveries yet". */
  loading: boolean
  showMoreRecent: () => void
  showMoreFailed: () => void
}

const EMPTY: BotDeliveries = {
  recent: { rows: [], hasMore: false },
  failed: { rows: [], hasMore: false, total: 0 },
  linked: new Map(),
}

/** Read one row past the page: whether there is more to show, without a count. */
function page(rows: BotEventDeliveryRow[], limit: number): BotDeliveryPage {
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit }
}

async function readBotDeliveries(
  installationId: string,
  recentLimit: number,
  failedLimit: number
): Promise<BotDeliveries> {
  const [recentRows, failedRows, total] = await Promise.all([
    listBotDeliveries({ installationId, exceptStatus: "deadletter", limit: recentLimit + 1 }),
    listBotDeliveries({ installationId, status: "deadletter", limit: failedLimit }),
    countBotDeliveries(installationId, "deadletter"),
  ])
  const recent = page(recentRows, recentLimit)
  // By id, not by looking through the rows at hand: a Retry's successor and
  // the delivery it retries are seldom on the same page.
  const linked = await getBotDeliveries(
    [...recent.rows, ...failedRows].flatMap((row) => [
      botRetryDeliveryId(row),
      ...(row.retryOf ? [row.retryOf] : []),
    ])
  )
  return {
    recent,
    failed: { rows: failedRows, hasMore: total > failedRows.length, total },
    linked: new Map(linked.map((row) => [row.id, row])),
  }
}

export function useBotDeliveries(installationId: string | null): UseBotDeliveriesResult {
  // Per installation, so opening another Bot starts from its first page.
  const [pages, setPages] = useState({ installationId, recent: 1, failed: 1 })
  const shown =
    pages.installationId === installationId ? pages : { installationId, recent: 1, failed: 1 }

  const read = useLiveQuery(
    async () => ({
      installationId,
      deliveries: installationId
        ? await readBotDeliveries(
            installationId,
            shown.recent * BOT_DELIVERY_PAGE_SIZE,
            shown.failed * BOT_FAILED_DELIVERY_PAGE_SIZE
          )
        : EMPTY,
    }),
    [installationId, shown.recent, shown.failed]
  )
  // A live query answers with its last value until the new one resolves. That
  // is right for a longer page and wrong for another Bot.
  const deliveries = read?.installationId === installationId ? read.deliveries : undefined

  return {
    ...(deliveries ?? EMPTY),
    loading: deliveries === undefined,
    showMoreRecent: () => setPages({ ...shown, recent: shown.recent + 1 }),
    showMoreFailed: () => setPages({ ...shown, failed: shown.failed + 1 }),
  }
}
