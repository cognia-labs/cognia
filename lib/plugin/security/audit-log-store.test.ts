/** @jest-environment jsdom */

import type { PluginAuditLogRow } from "@/lib/db/plugin-audit-log"
import {
  AUDIT_CSV_HEADER,
  AUDIT_FLUSH_BATCH_SIZE,
  AUDIT_FLUSH_DELAY_MS,
  AUDIT_PRUNE_INTERVAL_MS,
  MAX_PENDING_AUDIT_ROWS,
  PluginAuditLogWriter,
  __resetPluginAuditLogStoreForTesting,
  auditRowFromEntry,
  auditRowsToCsv,
  auditRowsToJson,
  countPluginAuditLog,
  csvCell,
  deletePluginAuditLog,
  exportPluginAuditLog,
  getPluginAuditLogWriter,
  queryPluginAuditLog,
  startPluginAuditLogPersistence,
  stopPluginAuditLogPersistence,
  type AuditLogStoreDeps,
} from "./audit-log-store"
import { createPermissionGuard, getPermissionGuard, resetPermissionGuard } from "./permission-guard"
import { activatePluginRuntimeAccount, clearPluginRuntimeAccount } from "./account-runtime-gate"
import type { PermissionAuditEntry } from "./permission-guard"

jest.mock("@/lib/db/plugin-audit-log", () => ({
  ...jest.requireActual("@/lib/db/plugin-audit-log"),
  appendPluginAuditRows: jest.fn(async () => undefined),
  prunePluginAuditLog: jest.fn(async () => 0),
  queryPluginAuditRows: jest.fn(async () => []),
  countPluginAuditRows: jest.fn(async () => 0),
  deletePluginAuditRows: jest.fn(async () => 2),
}))
import {
  appendPluginAuditRows,
  countPluginAuditRows,
  deletePluginAuditRows,
  queryPluginAuditRows,
} from "@/lib/db/plugin-audit-log"

function entry(overrides: Partial<PermissionAuditEntry> = {}): PermissionAuditEntry {
  return {
    pluginId: "p",
    permission: "clipboard:read",
    action: "check",
    allowed: true,
    timestamp: 1_000,
    ...overrides,
  }
}

function makeDeps(now = { value: 10_000_000_000 }) {
  const writes: PluginAuditLogRow[][] = []
  const deps: AuditLogStoreDeps = {
    append: jest.fn(async (rows: readonly PluginAuditLogRow[]) => {
      writes.push([...rows])
    }),
    prune: jest.fn(async () => 0),
    now: () => now.value,
  }
  return { deps, writes, now }
}

beforeAll(() => activatePluginRuntimeAccount("acct-audit-log-store-test"))
afterAll(() => clearPluginRuntimeAccount())
beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
})
afterEach(() => {
  __resetPluginAuditLogStoreForTesting()
  resetPermissionGuard()
  jest.useRealTimers()
})

describe("auditRowFromEntry", () => {
  it("mints a unique id and copies the entry", () => {
    const a = auditRowFromEntry(entry({ context: "API call: read" }))
    const b = auditRowFromEntry(entry())
    expect(a.id).not.toBe(b.id)
    expect(a).toMatchObject({
      pluginId: "p",
      permission: "clipboard:read",
      action: "check",
      allowed: true,
      timestamp: 1_000,
      context: "API call: read",
    })
    expect(b).not.toHaveProperty("context")
  })
})

describe("PluginAuditLogWriter", () => {
  it("batches entries and writes them after the delay", async () => {
    const { deps, writes } = makeDeps()
    const writer = new PluginAuditLogWriter(deps)
    writer.enqueue(entry())
    writer.enqueue(entry({ allowed: false }))
    expect(deps.append).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(AUDIT_FLUSH_DELAY_MS)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toHaveLength(2)
    expect(writer.pendingSize).toBe(0)
  })

  it("writes at once when a full batch piles up", async () => {
    const { deps, writes } = makeDeps()
    const writer = new PluginAuditLogWriter(deps)
    for (let index = 0; index < AUDIT_FLUSH_BATCH_SIZE; index += 1) writer.enqueue(entry())
    await jest.advanceTimersByTimeAsync(0)
    expect(writes[0]).toHaveLength(AUDIT_FLUSH_BATCH_SIZE)
  })

  it("keeps a failed batch for retry, bounded, oldest dropped first", async () => {
    const { deps, writes } = makeDeps()
    ;(deps.append as jest.Mock).mockRejectedValueOnce(new Error("db closed"))
    const writer = new PluginAuditLogWriter(deps)
    writer.enqueue(entry({ timestamp: 1 }))
    await writer.flush()
    expect(writer.pendingSize).toBe(1)
    await jest.advanceTimersByTimeAsync(AUDIT_FLUSH_DELAY_MS)
    expect(writes).toHaveLength(1)
    expect(writes[0][0].timestamp).toBe(1)

    ;(deps.append as jest.Mock).mockRejectedValue(new Error("db closed"))
    for (let index = 0; index < MAX_PENDING_AUDIT_ROWS + 5; index += 1) {
      writer.enqueue(entry({ timestamp: index }))
    }
    await writer.flush()
    expect(writer.pendingSize).toBe(MAX_PENDING_AUDIT_ROWS)
    writer.dispose()
  })

  it("prunes by age and row cap at most hourly after a write", async () => {
    const { deps, now } = makeDeps()
    const writer = new PluginAuditLogWriter(deps)
    writer.enqueue(entry())
    await writer.flush()
    expect(deps.prune).toHaveBeenCalledWith({
      before: now.value - 90 * 24 * 60 * 60 * 1000,
      maxRows: 50_000,
    })
    writer.enqueue(entry())
    await writer.flush()
    expect(deps.prune).toHaveBeenCalledTimes(1)
    now.value += AUDIT_PRUNE_INTERVAL_MS
    writer.enqueue(entry())
    await writer.flush()
    expect(deps.prune).toHaveBeenCalledTimes(2)
  })

  it("discards one plugin's pending rows", async () => {
    const { deps } = makeDeps()
    const writer = new PluginAuditLogWriter(deps)
    writer.enqueue(entry({ pluginId: "a" }))
    writer.enqueue(entry({ pluginId: "b" }))
    await writer.discardPlugin("a")
    expect(writer.pendingSize).toBe(1)
    writer.dispose()
  })

  it("never queues a discarded plugin's in-flight rows again when their write fails", async () => {
    const { deps, writes } = makeDeps()
    let failWrite!: (error: Error) => void
    ;(deps.append as jest.Mock).mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (failWrite = reject))
    )
    const writer = new PluginAuditLogWriter(deps)
    writer.enqueue(entry({ pluginId: "gone" }))
    writer.enqueue(entry({ pluginId: "kept" }))
    const flushed = writer.flush()
    await jest.advanceTimersByTimeAsync(0)
    const discarded = writer.discardPlugin("gone")
    failWrite(new Error("db closed"))
    await discarded
    await flushed
    expect(writer.pendingSize).toBe(1)
    await jest.advanceTimersByTimeAsync(AUDIT_FLUSH_DELAY_MS)
    expect(writes.flat().map((row) => row.pluginId)).toEqual(["kept"])
  })

  it("lets a delete wait for the write still carrying the plugin's rows", async () => {
    const { deps } = makeDeps()
    let landWrite!: () => void
    ;(deps.append as jest.Mock).mockImplementationOnce(
      () => new Promise<void>((resolve) => (landWrite = resolve))
    )
    const writer = new PluginAuditLogWriter(deps)
    writer.enqueue(entry({ pluginId: "gone" }))
    void writer.flush()
    await jest.advanceTimersByTimeAsync(0)
    let settled = false
    const discarded = writer.discardPlugin("gone").then(() => (settled = true))
    await jest.advanceTimersByTimeAsync(0)
    expect(settled).toBe(false)
    landWrite()
    await discarded
    expect(settled).toBe(true)
  })

  it("writes through one loop while a write is slow, in bounded batches", async () => {
    const { deps, writes } = makeDeps()
    let landFirst!: () => void
    ;(deps.append as jest.Mock).mockImplementationOnce(
      (rows: readonly PluginAuditLogRow[]) =>
        new Promise<void>((resolve) => {
          writes.push([...rows])
          landFirst = resolve
        })
    )
    const writer = new PluginAuditLogWriter(deps)
    const flush = jest.spyOn(writer, "flush")
    for (let index = 0; index < 10_000; index += 1) writer.enqueue(entry({ timestamp: index }))
    // Arrivals during the slow write only append: no waiter per entry.
    expect(flush).not.toHaveBeenCalled()
    expect(writer.pendingSize).toBeLessThanOrEqual(MAX_PENDING_AUDIT_ROWS)
    expect(writer.droppedRows).toBe(10_000 - AUDIT_FLUSH_BATCH_SIZE - MAX_PENDING_AUDIT_ROWS)
    landFirst()
    await writer.flush()
    expect(writer.pendingSize).toBe(0)
    expect(writes.every((batch) => batch.length <= AUDIT_FLUSH_BATCH_SIZE)).toBe(true)
    expect(writes.flat()).toHaveLength(AUDIT_FLUSH_BATCH_SIZE + MAX_PENDING_AUDIT_ROWS)
    // The newest rows survived the cap.
    expect(writes.flat().at(-1)?.timestamp).toBe(9_999)
  })
})

describe("persistence through the guard", () => {
  it("writes every guard entry through once started (dual write) and stops cleanly", async () => {
    const guard = createPermissionGuard()
    startPluginAuditLogPersistence(guard)
    guard.registerPlugin("p", ["clipboard:read"])
    guard.check("p", "clipboard:read", "API call: read")
    expect(guard.getAuditLog()).toHaveLength(1)
    expect(getPluginAuditLogWriter().pendingSize).toBe(1)

    window.dispatchEvent(new Event("pagehide"))
    await jest.advanceTimersByTimeAsync(0)
    expect(appendPluginAuditRows).toHaveBeenCalledWith([
      expect.objectContaining({ pluginId: "p", context: "API call: read", allowed: true }),
    ])

    guard.check("p", "clipboard:read")
    await stopPluginAuditLogPersistence()
    expect(appendPluginAuditRows).toHaveBeenCalledTimes(2)
    guard.check("p", "clipboard:read")
    expect(getPluginAuditLogWriter().pendingSize).toBe(0)
    expect(guard.getAuditLog()).toHaveLength(3)
  })
})

describe("queries", () => {
  it("reads pages and counts from the database", async () => {
    const row = auditRowFromEntry(entry())
    jest.mocked(queryPluginAuditRows).mockResolvedValueOnce([row])
    jest.mocked(countPluginAuditRows).mockResolvedValueOnce(9)
    await expect(
      queryPluginAuditLog({ pluginId: "p", allowed: true, limit: 10, offset: 5 })
    ).resolves.toEqual({ entries: [row], source: "database" })
    expect(queryPluginAuditRows).toHaveBeenCalledWith(
      { pluginId: "p", allowed: true },
      { limit: 10, offset: 5 }
    )
    await expect(countPluginAuditLog({ pluginId: "p" })).resolves.toEqual({
      total: 9,
      source: "database",
    })
  })

  it("answers from the guard's ring when the database cannot be read", async () => {
    const guard = getPermissionGuard()
    guard.registerPlugin("p", ["clipboard:read"])
    guard.check("p", "clipboard:read")
    guard.check("q", "clipboard:read")
    guard.check("p", "clipboard:read", "second")
    jest.mocked(queryPluginAuditRows).mockRejectedValueOnce(new Error("locked"))
    jest.mocked(countPluginAuditRows).mockRejectedValueOnce(new Error("locked"))

    const page = await queryPluginAuditLog({ pluginId: "p", limit: 1 })
    expect(page.source).toBe("memory")
    expect(page.entries).toEqual([
      expect.objectContaining({ pluginId: "p", context: "second", allowed: true }),
    ])
    await expect(countPluginAuditLog({ pluginId: "p" })).resolves.toEqual({
      total: 2,
      source: "memory",
    })
  })
})

describe("export", () => {
  const rows: PluginAuditLogRow[] = [
    {
      id: "1",
      pluginId: "p",
      timestamp: Date.UTC(2026, 0, 2, 3, 4, 5),
      permission: "clipboard:read",
      action: "check",
      allowed: true,
      context: 'said "hi", then\nleft',
    },
    {
      id: "2",
      pluginId: "p",
      timestamp: Date.UTC(2026, 0, 2, 3, 4, 6),
      permission: "network:fetch",
      action: "deny",
      allowed: false,
    },
  ]

  it.each([
    ["plain", "plain"],
    ["a,b", '"a,b"'],
    ['say "x"', '"say ""x"""'],
    ["line\nbreak", '"line\nbreak"'],
    ["cr\rhere", '"cr\rhere"'],
    [" padded ", '" padded "'],
    ["=SUM(A1)", "'=SUM(A1)"],
    ["+1", "'+1"],
    ["-2", "'-2"],
    ["@cmd", "'@cmd"],
    ["", ""],
  ])("escapes the CSV cell %p as %p", (value, expected) => {
    expect(csvCell(value)).toBe(expected)
  })

  it("writes the Governance CSV columns with escaped cells", () => {
    expect(auditRowsToCsv(rows)).toBe(
      [
        AUDIT_CSV_HEADER,
        '2026-01-02T03:04:05.000Z,p,clipboard:read,check,true,"said ""hi"", then\nleft"',
        "2026-01-02T03:04:06.000Z,p,network:fetch,deny,false,",
      ].join("\r\n")
    )
  })

  it("writes JSON with the same fields", () => {
    expect(JSON.parse(auditRowsToJson(rows))).toEqual([
      {
        timestamp: "2026-01-02T03:04:05.000Z",
        pluginId: "p",
        permission: "clipboard:read",
        action: "check",
        allowed: true,
        context: 'said "hi", then\nleft',
      },
      {
        timestamp: "2026-01-02T03:04:06.000Z",
        pluginId: "p",
        permission: "network:fetch",
        action: "deny",
        allowed: false,
        context: null,
      },
    ])
  })

  it("flushes pending entries, then exports every match in one read", async () => {
    const guard = createPermissionGuard()
    startPluginAuditLogPersistence(guard)
    guard.registerPlugin("p", ["clipboard:read"])
    guard.check("p", "clipboard:read")
    jest.mocked(queryPluginAuditRows).mockResolvedValueOnce(rows)

    const csv = await exportPluginAuditLog({ pluginId: "p" }, "csv")

    expect(appendPluginAuditRows).toHaveBeenCalledTimes(1)
    expect(queryPluginAuditRows).toHaveBeenCalledWith({ pluginId: "p" }, { limit: Infinity })
    expect(csv.split("\r\n")[0]).toBe(AUDIT_CSV_HEADER)
    jest.mocked(queryPluginAuditRows).mockResolvedValueOnce(rows)
    expect(JSON.parse(await exportPluginAuditLog({}, "json"))).toHaveLength(2)
  })

  it("deletes a plugin's rows and its unwritten entries", async () => {
    const guard = createPermissionGuard()
    startPluginAuditLogPersistence(guard)
    guard.registerPlugin("gone", ["clipboard:read"])
    guard.check("gone", "clipboard:read")
    await expect(deletePluginAuditLog("gone")).resolves.toBe(2)
    expect(deletePluginAuditRows).toHaveBeenCalledWith("gone")
    expect(getPluginAuditLogWriter().pendingSize).toBe(0)
  })
})
