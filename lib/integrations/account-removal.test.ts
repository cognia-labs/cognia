/** @jest-environment jsdom */

import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { readIntegrationAccountRemovalImpact } from "./account-removal"

const page = jest.fn()
jest.mock("./ingress-client", () => ({
  listIntegrationIngressDeadletterPage: (...args: unknown[]) => page(...args),
}))

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  page.mockReset().mockResolvedValue({ items: [], total: 0, waiting: 0 })
})

async function account(id: string, routeId?: string): Promise<IntegrationAccountRow> {
  const row = {
    id,
    pluginId: "example-delivery",
    integrationId: "example",
    label: id,
    enabled: true,
    ...(routeId ? { ingressEndpoint: { id: routeId, accountId: id, routeId, enabled: true } } : {}),
  } as unknown as IntegrationAccountRow
  await getDb().integrationAccounts.put(row)
  return row
}

async function job(id: string, accountId: string, status: string, remoteOutcome?: string) {
  await getDb().integrationActionJobs.put({
    id,
    accountId,
    pluginId: "example-delivery",
    status,
    remoteOutcome,
    createdAt: "2026-12-27T00:00:00.000Z",
  } as never)
}

it("counts what waits, what runs and what nobody knows the outcome of", async () => {
  const mine = await account("mine", "route-1")
  await account("other", "route-2")
  await job("running", "mine", "running")
  await job("queued", "mine", "queued")
  await job("held", "mine", "awaiting_approval")
  await job("done", "mine", "succeeded")
  await job("unknown", "mine", "failed", "unknown")
  await job("elsewhere", "other", "running", "unknown")
  page.mockResolvedValue({ items: [], total: 3, waiting: 12 })

  expect(await readIntegrationAccountRemovalImpact([mine])).toEqual({
    events: { waiting: 12, deadLetters: 3 },
    sharedAddress: false,
    webhook: true,
    runningActions: 1,
    unstartedActions: 2,
    unknownWrites: 1,
  })
  expect(page).toHaveBeenCalledWith("example-delivery", "mine", { pageSize: 1 })
})

it("says when another account receives at the same address", async () => {
  const mine = await account("mine", "route-1")
  await account("other", "route-1")
  expect((await readIntegrationAccountRemovalImpact([mine])).sharedAddress).toBe(true)
})

it("does not report an unreadable queue as an empty one", async () => {
  page.mockRejectedValue(new Error("the queue is locked"))
  const impact = await readIntegrationAccountRemovalImpact([await account("mine", "route-1")])
  expect(impact.events).toBeUndefined()
})

it("mentions no webhook for an account that never received events", async () => {
  expect(await readIntegrationAccountRemovalImpact([await account("mine")])).toMatchObject({
    webhook: false,
    sharedAddress: false,
  })
})

it("adds up the accounts a person sees as one, and counts a shared address once", async () => {
  const rows = [
    await account("first", "route-1"),
    await account("second", "route-1"),
    await account("third", "route-2"),
  ]
  await job("queued", "first", "queued")
  await job("running", "third", "running")
  page.mockResolvedValue({ items: [], total: 1, waiting: 2 })
  expect(await readIntegrationAccountRemovalImpact(rows)).toEqual({
    events: { waiting: 4, deadLetters: 2 },
    sharedAddress: false,
    webhook: true,
    runningActions: 1,
    unstartedActions: 1,
    unknownWrites: 0,
  })
})
