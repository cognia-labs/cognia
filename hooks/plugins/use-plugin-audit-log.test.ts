/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"

let failDatabaseReads = false
jest.mock("@/lib/db/plugin-audit-log", () => {
  const actual = jest.requireActual("@/lib/db/plugin-audit-log")
  return {
    ...actual,
    queryPluginAuditRows: (...args: Parameters<typeof actual.queryPluginAuditRows>) =>
      failDatabaseReads
        ? Promise.reject(new Error("locked"))
        : actual.queryPluginAuditRows(...args),
    countPluginAuditRows: (...args: Parameters<typeof actual.countPluginAuditRows>) =>
      failDatabaseReads
        ? Promise.reject(new Error("locked"))
        : actual.countPluginAuditRows(...args),
  }
})

import { act, renderHook, waitFor } from "@testing-library/react"

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { appendPluginAuditRows, type PluginAuditLogRow } from "@/lib/db/plugin-audit-log"
import { getPermissionGuard, resetPermissionGuard } from "@/lib/plugin/security/permission-guard"
import {
  activatePluginRuntimeAccount,
  clearPluginRuntimeAccount,
} from "@/lib/plugin/security/account-runtime-gate"

import { usePluginAuditLog } from "./use-plugin-audit-log"

const dbFixture = createDbTestFixture()
beforeAll(async () => {
  activatePluginRuntimeAccount("acct-use-plugin-audit-log")
  await dbFixture.initialize()
})
beforeEach(async () => {
  failDatabaseReads = false
  resetPermissionGuard()
  await dbFixture.restore()
})
afterAll(async () => {
  clearPluginRuntimeAccount()
  await dbFixture.dispose()
})

function row(id: string, timestamp: number, overrides: Partial<PluginAuditLogRow> = {}) {
  return {
    id,
    pluginId: "p",
    timestamp,
    permission: "clipboard:read",
    action: "check" as const,
    allowed: true,
    ...overrides,
  }
}

describe("usePluginAuditLog", () => {
  it("pages the persisted log newest first with a total, and follows new writes", async () => {
    await appendPluginAuditRows([row("a", 1), row("b", 2), row("c", 3, { pluginId: "q" })])
    const { result } = renderHook(() => usePluginAuditLog({ pluginId: "p", limit: 1 }))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.entries.map((entry) => entry.id)).toEqual(["b"])
    expect(result.current.total).toBe(2)
    expect(result.current.source).toBe("database")

    await act(() => appendPluginAuditRows([row("d", 4)]))
    await waitFor(() => expect(result.current.entries.map((entry) => entry.id)).toEqual(["d"]))
    expect(result.current.total).toBe(3)

    const csv = await result.current.exportAs("csv")
    expect(csv.split("\r\n")).toHaveLength(4)
  })

  it("falls back to the guard's ring and follows its entries while the database is unreadable", async () => {
    failDatabaseReads = true
    const guard = getPermissionGuard()
    guard.registerPlugin("p", ["clipboard:read"])
    guard.check("p", "clipboard:read")
    const { result } = renderHook(() => usePluginAuditLog({ pluginId: "p", limit: 10 }))
    await waitFor(() => expect(result.current.source).toBe("memory"))
    expect(result.current.total).toBe(1)

    act(() => {
      guard.check("p", "clipboard:read", "again")
    })
    await waitFor(() => expect(result.current.total).toBe(2))
    expect(result.current.entries[0]).toMatchObject({ context: "again" })
  })
})
