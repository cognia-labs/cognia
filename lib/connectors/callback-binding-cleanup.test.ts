/**
 * @jest-environment jsdom
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { append as appendAudit } from "@/lib/db/connector-audit"

jest.mock("@/lib/db/connector-audit", () => ({
  ...jest.requireActual("@/lib/db/connector-audit"),
  append: jest.fn(jest.requireActual("@/lib/db/connector-audit").append),
}))
import { LEGACY_GRACE_MS, cleanupExpiredCallbackBindings } from "./callback-binding-cleanup"
import type { ConnectorCallbackBindingRow } from "@cognia/plugin-contract/types/connectors/interaction"

const NOW = 1_750_000_000_000

async function seed(rows: ConnectorCallbackBindingRow[]): Promise<void> {
  await getDb().connectorCallbackBindings.bulkPut(rows)
}

function makeRow(
  id: string,
  overrides: Partial<ConnectorCallbackBindingRow> = {}
): ConnectorCallbackBindingRow {
  return {
    id,
    adapterId: "tg-1",
    actionId: id,
    kind: "callback_query",
    surfaceId: "s1",
    componentId: "btn1",
    conversationKey: "tg:c1",
    createdAt: NOW - 1000,
    expiresAt: undefined,
    ...overrides,
  }
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

describe("cleanupExpiredCallbackBindings", () => {
  it("T005 stops auditing the original account's callbacks on a change of activation", async () => {
    await seed(["old-a", "old-b"].map((id) => makeRow(id, { expiresAt: NOW - 1 })))
    const audit = jest.mocked(appendAudit)
    audit.mockClear()
    audit.mockImplementationOnce(async () => {
      activateAccountDatabase("different-audit-owner")
      clearAccountDatabaseSelection()
      throw new Error("account changed")
    })
    expect((await cleanupExpiredCallbackBindings({ now: NOW })).total).toBe(2)
    expect(audit).toHaveBeenCalledTimes(1)
    expect(await getDb().connectorAudit.count()).toBe(0)
  })

  it("retains accepted pending/started work after card expiry, and reaps settled receipts", async () => {
    await seed(
      ["pending", "started", "settled"].map((status) =>
        makeRow(status, {
          kind: "wf_approve",
          consumedAt: NOW - 100,
          expiresAt: NOW - 1,
          workflowDispatch: {
            status: status as "pending" | "started" | "settled",
            decision: "approve",
            acceptedAt: NOW - 100,
          },
        })
      )
    )
    expect((await cleanupExpiredCallbackBindings({ now: NOW })).total).toBe(1)
    expect((await getDb().connectorCallbackBindings.toArray()).map((row) => row.id).sort()).toEqual(
      ["pending", "started"]
    )
  })
  it("deletes rows whose expiresAt has passed", async () => {
    await seed([
      makeRow("a", { expiresAt: NOW - 1 }),
      makeRow("b", { expiresAt: NOW + 1000 }),
      makeRow("c", { expiresAt: NOW - 5_000 }),
    ])

    const result = await cleanupExpiredCallbackBindings({ now: NOW })

    expect(result.expiredCount).toBe(2)
    expect(result.legacyCount).toBe(0)
    expect(result.total).toBe(2)
    const remaining = await getDb().connectorCallbackBindings.toArray()
    expect(remaining.map((r) => r.id).sort()).toEqual(["b"])
  })

  it("keeps rows with expiresAt strictly in the future", async () => {
    await seed([makeRow("future", { expiresAt: NOW + 60_000 })])
    const result = await cleanupExpiredCallbackBindings({ now: NOW })
    expect(result.total).toBe(0)
    expect(await getDb().connectorCallbackBindings.count()).toBe(1)
  })

  it("reaps legacy rows older than the grace window", async () => {
    const legacyOld = makeRow("legacy-old", {
      expiresAt: undefined,
      createdAt: NOW - LEGACY_GRACE_MS - 1,
    })
    const legacyYoung = makeRow("legacy-young", {
      expiresAt: undefined,
      createdAt: NOW - 1000,
    })
    await seed([legacyOld, legacyYoung])

    const result = await cleanupExpiredCallbackBindings({ now: NOW })

    expect(result.expiredCount).toBe(0)
    expect(result.legacyCount).toBe(1)
    expect(result.total).toBe(1)
    const remaining = await getDb().connectorCallbackBindings.toArray()
    expect(remaining.map((r) => r.id)).toEqual(["legacy-young"])
  })

  it("honours a custom legacyGraceMs override", async () => {
    await seed([makeRow("legacy", { expiresAt: undefined, createdAt: NOW - 5000 })])

    const tightResult = await cleanupExpiredCallbackBindings({ now: NOW, legacyGraceMs: 1000 })
    expect(tightResult.legacyCount).toBe(1)
    expect(await getDb().connectorCallbackBindings.count()).toBe(0)
  })

  it("returns zero counts when the table is empty", async () => {
    const result = await cleanupExpiredCallbackBindings({ now: NOW })
    expect(result).toEqual({ expiredCount: 0, legacyCount: 0, total: 0 })
  })

  it("returns zero counts when nothing has expired", async () => {
    await seed([
      makeRow("a", { expiresAt: NOW + 60_000 }),
      makeRow("b", { expiresAt: NOW + 90_000 }),
    ])
    const result = await cleanupExpiredCallbackBindings({ now: NOW })
    expect(result).toEqual({ expiredCount: 0, legacyCount: 0, total: 0 })
    expect(await getDb().connectorCallbackBindings.count()).toBe(2)
  })

  it("L07: preserves an expired binding with an unsettled workflowDispatch atomically", async () => {
    await seed([
      makeRow("accepted-wf", {
        kind: "wf_approve",
        expiresAt: NOW - 1_000,
        workflowDispatch: { status: "pending", decision: "approve", acceptedAt: NOW - 2_000 },
      }),
      makeRow("unanswered-expired", {
        kind: "wf_approve",
        expiresAt: NOW - 1_000,
      }),
    ])
    const result = await cleanupExpiredCallbackBindings({ now: NOW })
    expect(result).toEqual({ expiredCount: 1, legacyCount: 0, total: 1 })
    expect(await getDb().connectorCallbackBindings.get("accepted-wf")).toBeDefined()
    expect(await getDb().connectorCallbackBindings.get("unanswered-expired")).toBeUndefined()
  })
})
