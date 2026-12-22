/** @jest-environment jsdom */

import {
  AccountContentCipher,
  activateAccountContentCipher,
  __resetAccountContentCipherForTesting,
} from "@/lib/accounts/content-cipher"
import * as auditDb from "@/lib/db/plugin-audit-log"
import { ENCRYPTED_CONTENT_FIELD } from "@/lib/db/encrypted-content-middleware"
import { activateAccountDatabase, getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  AUDIT_FLUSH_BATCH_SIZE,
  MAX_PENDING_AUDIT_ROWS,
  __resetPluginAuditLogStoreForTesting,
  auditRowFromEntry,
  deletePluginAuditLog,
  exportPluginAuditLog,
  getPluginAuditLogWriter,
  type PluginAuditExport,
} from "./audit-log-store"
import type { PermissionAuditEntry } from "./permission-guard"

// The real table, with two calls a test can put itself in front of.
let mockFailWrites = false
let mockBeforeLoad: (() => Promise<void>) | null = null
jest.mock("@/lib/db/plugin-audit-log", () => {
  const actual = jest.requireActual<typeof auditDb>("@/lib/db/plugin-audit-log")
  return {
    ...actual,
    appendPluginAuditRows: async (...args: Parameters<typeof actual.appendPluginAuditRows>) => {
      if (mockFailWrites) throw new Error("quota exceeded")
      await actual.appendPluginAuditRows(...args)
    },
    loadPluginAuditRows: async (...args: Parameters<typeof actual.loadPluginAuditRows>) => {
      await mockBeforeLoad?.()
      return actual.loadPluginAuditRows(...args)
    },
  }
})

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterEach(() => {
  mockFailWrites = false
  mockBeforeLoad = null
  __resetPluginAuditLogStoreForTesting()
  __resetAccountContentCipherForTesting()
})
afterAll(dbFixture.dispose)

// Recent: the writer deletes entries past their retention.
const START = Date.now() - 60 * 60 * 1000

function entry(index: number, overrides: Partial<PermissionAuditEntry> = {}): PermissionAuditEntry {
  return {
    pluginId: "p",
    permission: "clipboard:read",
    action: "check",
    allowed: true,
    timestamp: START + index,
    context: `call ${index}`,
    ...overrides,
  }
}

async function read({ file, summary }: PluginAuditExport) {
  const text = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(file)
  })
  const parsed = JSON.parse(text) as { export: unknown; entries: Array<{ context: string }> }
  expect(parsed.export).toEqual(summary)
  return { summary, calls: parsed.entries.map((row) => Number(row.context.split(" ")[1])) }
}

const descending = (from: number, to: number) =>
  Array.from({ length: from - to + 1 }, (_, index) => from - index)

describe("exporting after losses", () => {
  it("states an overflow and a failed write, then only the overflow once writes recover", async () => {
    mockFailWrites = true
    const writer = getPluginAuditLogWriter()
    const total = MAX_PENDING_AUDIT_ROWS + 300
    for (let index = 0; index < total; index += 1) writer.enqueue(entry(index))

    const failed = await read(await exportPluginAuditLog({}, "json"))
    expect(failed.calls).toEqual([])
    expect(failed.summary).toMatchObject({
      entries: 0,
      complete: false,
      range: { from: null },
      missing: { dropped: 300, pending: MAX_PENDING_AUDIT_ROWS, removed: 0 },
    })

    writer.enqueue(entry(total))
    await expect(writer.flush()).resolves.toMatchObject({ dropped: 301, error: "quota exceeded" })
    mockFailWrites = false
    const recovered = await read(await exportPluginAuditLog({}, "json"))
    expect(recovered.calls).toEqual(descending(total, 301))
    expect(recovered.summary).toMatchObject({
      complete: false,
      range: { from: new Date(START + 301).toISOString() },
      missing: { dropped: 301, pending: 0, removed: 0 },
    })

    // The losses were "p"'s: another plugin's export does not claim them.
    writer.enqueue(entry(total + 1, { pluginId: "q" }))
    const other = await read(await exportPluginAuditLog({ pluginId: "q" }, "json"))
    expect(other.calls).toEqual([total + 1])
    expect(other.summary).toMatchObject({ complete: true, missing: { dropped: 0, pending: 0 } })

    // Uninstalling "p" with its data removes its rows and its losses.
    await deletePluginAuditLog("p")
    const after = await read(await exportPluginAuditLog({}, "json"))
    expect(after.calls).toEqual([total + 1])
    expect(after.summary.complete).toBe(true)
  })

  it("lists each entry once while others are recorded and written between chunks", async () => {
    const stored = 1_300
    await auditDb.appendPluginAuditRows(
      Array.from({ length: stored }, (_, index) =>
        // Ten entries share each timestamp, across the chunk boundaries.
        auditRowFromEntry(entry(index, { timestamp: START + Math.floor(index / 10) }))
      )
    )
    const writer = getPluginAuditLogWriter()
    let chunks = 0
    mockBeforeLoad = async () => {
      chunks += 1
      for (let index = 0; index < AUDIT_FLUSH_BATCH_SIZE; index += 1) {
        writer.enqueue(entry(5_000 * chunks + index, { timestamp: START + index }))
      }
      await writer.flush()
    }
    const { calls, summary } = await read(await exportPluginAuditLog({}, "json"))
    expect(chunks).toBe(3)
    expect([...calls].sort((a, b) => b - a)).toEqual(descending(stored - 1, 0))
    expect(summary).toMatchObject({ entries: stored, complete: true })
  })
})

describe("an encrypted account's log", () => {
  it("filters, caps and exports rows whose action and context are encrypted", async () => {
    activateAccountDatabase("audit-log-acct")
    activateAccountContentCipher(
      await AccountContentCipher.createForTesting("audit-log-acct", getDb().name)
    )
    const rows = Array.from({ length: 30 }, (_, index) =>
      auditRowFromEntry(entry(index, index % 3 ? {} : { action: "deny", allowed: false }))
    )
    await auditDb.appendPluginAuditRows(rows.slice(0, 20), 25)
    await auditDb.appendPluginAuditRows(rows.slice(20), 25)

    const raw = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
      const request = getDb()
        .backendDB()
        .transaction("pluginAuditLog")
        .objectStore("pluginAuditLog")
        .getAll()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    expect(raw).toHaveLength(25)
    expect(raw[0]).toHaveProperty(ENCRYPTED_CONTENT_FIELD)
    expect(raw[0]).not.toHaveProperty("action")

    const filter = { action: "deny", permission: "clipboard:read" } as const
    await expect(auditDb.countPluginAuditRows(filter)).resolves.toBe(8)
    const { calls, summary } = await read(await exportPluginAuditLog(filter, "json"))
    expect(calls).toEqual([27, 24, 21, 18, 15, 12, 9, 6])
    expect(summary).toMatchObject({ complete: true, filter })
  })
})
