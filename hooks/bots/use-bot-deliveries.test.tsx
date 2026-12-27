/** @jest-environment jsdom */

import "fake-indexeddb/auto"

import { act, renderHook, waitFor } from "@testing-library/react"

import { botRetryDeliveryId, buildBotEventEnvelope } from "@/lib/bot/events/envelope"
import type { BotEventDeliveryRow } from "@/lib/db/bot-types"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"

import {
  BOT_DELIVERY_PAGE_SIZE,
  BOT_FAILED_DELIVERY_PAGE_SIZE,
  useBotDeliveries,
} from "./use-bot-deliveries"

const NOW = 1_700_000_000_000

function delivery(id: string, over: Partial<BotEventDeliveryRow> = {}): BotEventDeliveryRow {
  const installationId = over.installationId ?? "boti_1"
  return {
    id,
    eventId: id,
    installationId,
    triggerId: "push",
    source: "integration",
    type: "push",
    dedupKey: id,
    status: "succeeded",
    attempts: 1,
    nextAttemptAt: 0,
    envelope: buildBotEventEnvelope({
      source: "integration",
      sourceRecordId: id,
      type: "push",
      installationId,
      triggerId: "push",
      occurredAt: NOW,
      payload: {},
    }),
    receivedAt: NOW,
    updatedAt: NOW,
    ...over,
  }
}

const many = (count: number, prefix: string, over: Partial<BotEventDeliveryRow> = {}) =>
  Array.from({ length: count }, (_, index) =>
    delivery(`${prefix}-${index}`, { receivedAt: NOW + 1 + index, ...over })
  )

beforeEach(async () => {
  __resetDbForTesting()
  await getDb().botEventDeliveries.clear()
}, 15_000)

it("keeps an old failure in sight behind newer successes and another Bot's failures", async () => {
  await getDb().botEventDeliveries.bulkAdd([
    delivery("old-failure", { status: "deadletter" }),
    ...many(BOT_DELIVERY_PAGE_SIZE + 1, "ok"),
    ...many(501, "other", { installationId: "boti_2", status: "deadletter" }),
  ])
  const { result } = renderHook(() => useBotDeliveries("boti_1"))
  await waitFor(() => expect(result.current.loading).toBe(false))

  expect(result.current.failed).toMatchObject({ total: 1, hasMore: false })
  expect(result.current.failed.rows.map((row) => row.id)).toEqual(["old-failure"])
  expect(result.current.recent.rows).toHaveLength(BOT_DELIVERY_PAGE_SIZE)
  expect(result.current.recent.rows.map((row) => row.id)).not.toContain("old-failure")

  expect(result.current.recent.hasMore).toBe(true)
  act(() => result.current.showMoreRecent())
  await waitFor(() => expect(result.current.recent.hasMore).toBe(false))
  expect(result.current.recent.rows).toHaveLength(BOT_DELIVERY_PAGE_SIZE + 1)
})

it("pages through every failure, with the exact count from the start", async () => {
  const total = BOT_FAILED_DELIVERY_PAGE_SIZE * 2 + 1
  await getDb().botEventDeliveries.bulkAdd(many(total, "failed", { status: "deadletter" }))
  const { result } = renderHook(() => useBotDeliveries("boti_1"))
  await waitFor(() => expect(result.current.loading).toBe(false))

  for (const shown of [BOT_FAILED_DELIVERY_PAGE_SIZE, BOT_FAILED_DELIVERY_PAGE_SIZE * 2]) {
    expect(result.current.failed.rows).toHaveLength(shown)
    expect(result.current.failed).toMatchObject({ total, hasMore: true })
    act(() => result.current.showMoreFailed())
    await waitFor(() => expect(result.current.failed.rows.length).toBeGreaterThan(shown))
  }

  expect(result.current.failed.rows).toHaveLength(total)
  expect(result.current.failed.hasMore).toBe(false)
})

it("finds what a Retry links, however far apart the two are", async () => {
  const failure = delivery("old-failure", { status: "deadletter", runId: "run-1" })
  const successor = delivery(botRetryDeliveryId(failure), { retryOf: failure.id, receivedAt: NOW })
  await getDb().botEventDeliveries.bulkAdd([
    failure,
    successor,
    ...many(BOT_DELIVERY_PAGE_SIZE + 1, "ok"),
  ])
  const { result } = renderHook(() => useBotDeliveries("boti_1"))
  await waitFor(() => expect(result.current.loading).toBe(false))

  expect(result.current.recent.rows.map((row) => row.id)).not.toContain(successor.id)
  expect(result.current.linked.get(botRetryDeliveryId(failure))?.retryOf).toBe(failure.id)

  act(() => result.current.showMoreRecent())
  await waitFor(() =>
    expect(result.current.recent.rows.map((row) => row.id)).toContain(successor.id)
  )
  expect(result.current.linked.get(failure.id)?.runId).toBe("run-1")
})

it("never shows one Bot's deliveries for another, and starts each from its first page", async () => {
  await getDb().botEventDeliveries.bulkAdd([
    ...many(BOT_DELIVERY_PAGE_SIZE + 1, "ok"),
    ...many(BOT_DELIVERY_PAGE_SIZE + 1, "other", { installationId: "boti_2" }),
  ])
  const { result, rerender } = renderHook(({ id }) => useBotDeliveries(id), {
    initialProps: { id: "boti_1" as string | null },
  })
  await waitFor(() => expect(result.current.recent.hasMore).toBe(true))
  act(() => result.current.showMoreRecent())
  await waitFor(() => expect(result.current.recent.hasMore).toBe(false))

  rerender({ id: "boti_2" })
  expect(result.current).toMatchObject({ loading: true, recent: { rows: [] } })
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(result.current.recent.rows).toHaveLength(BOT_DELIVERY_PAGE_SIZE)

  rerender({ id: null })
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(result.current.recent.rows).toEqual([])
})
