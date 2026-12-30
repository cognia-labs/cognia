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
  snapshotPluginAuditRows: jest.fn(async () => ({ ids: [], oldestStored: null })),
  loadPluginAuditRows: jest.fn(async () => ({ rows: [], removed: 0 })),
  prunePluginAuditLog: jest.fn(async () => 0),
  queryPluginAuditRows: jest.fn(async () => []),
  countPluginAuditRows: jest.fn(async () => 0),
  deletePluginAuditRows: jest.fn(async () => 2),
}))
import {
  appendPluginAuditRows,
  countPluginAuditRows,
  deletePluginAuditRows,
  loadPluginAuditRows,
  queryPluginAuditRows,
  snapshotPluginAuditRows,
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

  it("prunes by age at most hourly after a write", async () => {
    const { deps, now } = makeDeps()
    const writer = new PluginAuditLogWriter(deps)
    writer.enqueue(entry())
    await writer.flush()
    expect(deps.prune).toHaveBeenCalledWith({ before: now.value - 90 * 24 * 60 * 60 * 1000 })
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

  it("reports from flush what was written, what waits and why", async () => {
    const { deps } = makeDeps()
    const writer = new PluginAuditLogWriter(deps)
    await expect(writer.flush()).resolves.toEqual({
      written: 0,
      pending: 0,
      dropped: 0,
      error: null,
    })
    writer.enqueue(entry())
    writer.enqueue(entry())
    ;(deps.append as jest.Mock).mockRejectedValueOnce(new Error("quota exceeded"))
    await expect(writer.flush()).resolves.toEqual({
      written: 0,
      pending: 2,
      dropped: 0,
      error: "quota exceeded",
    })
    await expect(writer.flush()).resolves.toEqual({
      written: 2,
      pending: 0,
      dropped: 0,
      error: null,
    })
  })

  it("tells which filters miss dropped, waiting and in-flight entries", async () => {
    const { deps } = makeDeps()
    let land!: () => void
    ;(deps.append as jest.Mock).mockImplementationOnce(
      () => new Promise<void>((resolve) => (land = resolve))
    )
    const writer = new PluginAuditLogWriter(deps)
    writer.enqueue(entry({ pluginId: "in-flight", timestamp: 1 }))
    const flushed = writer.flush()
    writer.enqueue(entry({ pluginId: "a", timestamp: 10, allowed: false }))
    writer.enqueue(entry({ pluginId: "a", timestamp: 20 }))
    writer.enqueue(entry({ pluginId: "b", timestamp: 30 }))
    for (let index = 0; index < MAX_PENDING_AUDIT_ROWS; index += 1) {
      writer.enqueue(entry({ pluginId: "c", timestamp: 40 + index }))
    }
    expect(writer.droppedRows).toBe(3)
    expect(writer.unstored({ pluginId: "a" })).toEqual({ rows: [], dropped: 2 })
    expect(writer.unstored({ pluginId: "a", allowed: false }).dropped).toBe(1)
    expect(writer.unstored({ pluginId: "a", since: 15 }).dropped).toBe(1)
    expect(writer.unstored({ until: 30 }).dropped).toBe(2)
    expect(writer.unstored({ permission: "network:fetch" })).toEqual({ rows: [], dropped: 0 })
    expect(writer.unstored({ pluginId: "in-flight" }).rows).toHaveLength(1)
    expect(writer.unstored({ pluginId: "c", until: 42 }).rows).toHaveLength(2)

    // Uninstalling a plugin forgets its losses with its rows.
    const discarded = writer.discardPlugin("a")
    land()
    await Promise.all([flushed, discarded])
    expect(writer.unstored({})).toEqual({ rows: [], dropped: 1 })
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

  it("persists pending audit rows in the pre-lock write phase, before cipher revocation", async () => {
    const { flushPendingAccountWrites } = await import("@/lib/accounts/pending-write-flush")
    const guard = createPermissionGuard()
    startPluginAuditLogPersistence(guard)
    guard.registerPlugin("before-lock", ["clipboard:read"])
    guard.check("before-lock", "clipboard:read")
    await flushPendingAccountWrites()
    expect(appendPluginAuditRows).toHaveBeenCalledWith([
      expect.objectContaining({ pluginId: "before-lock", allowed: true }),
    ])
    await stopPluginAuditLogPersistence()
    expect(flushPendingAccountWrites()).toBeUndefined()
  })

  it("never retries a stopped runtime's entries into the log of the next one", async () => {
    const guard = createPermissionGuard()
    startPluginAuditLogPersistence(guard)
    guard.registerPlugin("p", ["clipboard:read"])
    guard.check("p", "clipboard:read")
    jest.mocked(appendPluginAuditRows).mockRejectedValueOnce(new Error("db closed"))
    await stopPluginAuditLogPersistence()

    startPluginAuditLogPersistence(guard)
    await jest.advanceTimersByTimeAsync(AUDIT_FLUSH_DELAY_MS * 5)
    expect(appendPluginAuditRows).toHaveBeenCalledTimes(1)
    expect(getPluginAuditLogWriter().droppedRows).toBe(0)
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

  const text = (file: Blob) =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsText(file)
    })

  /** Let the export run while the timers are faked: FileReader and Blob need real ones. */
  const storedLog = (stored: PluginAuditLogRow[]) => {
    jest.useRealTimers()
    jest.mocked(snapshotPluginAuditRows).mockResolvedValueOnce({
      ids: stored.map((row) => row.id),
      oldestStored: Math.min(...stored.map((row) => row.timestamp)),
    })
    jest.mocked(loadPluginAuditRows).mockImplementation(async (ids) => {
      const found = stored.filter((row) => ids.includes(row.id))
      return { rows: found, removed: ids.length - found.length }
    })
  }

  it("writes the Governance CSV columns with escaped cells, after a row about the export", async () => {
    storedLog(rows)
    const { file, summary } = await exportPluginAuditLog({}, "csv")
    expect(file.type).toBe("text/csv;charset=utf-8")
    expect(await text(file)).toBe(
      [
        AUDIT_CSV_HEADER,
        `${summary.exportedAt},,,export,,${csvCell(JSON.stringify(summary))}`,
        '2026-01-02T03:04:05.000Z,p,clipboard:read,check,true,"said ""hi"", then\nleft"',
        "2026-01-02T03:04:06.000Z,p,network:fetch,deny,false,",
      ].join("\r\n")
    )
  })

  it("writes JSON with the same fields, beside the summary", async () => {
    storedLog(rows)
    const { file, summary } = await exportPluginAuditLog({}, "json")
    expect(file.type).toBe("application/json")
    expect(JSON.parse(await text(file))).toEqual({
      export: summary,
      entries: [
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
      ],
    })
  })

  it("flushes pending entries, then exports every match with its range", async () => {
    const guard = createPermissionGuard()
    startPluginAuditLogPersistence(guard)
    guard.registerPlugin("p", ["clipboard:read"])
    guard.check("p", "clipboard:read")
    storedLog(rows)

    const { summary } = await exportPluginAuditLog({ pluginId: "p" }, "csv")

    expect(appendPluginAuditRows).toHaveBeenCalledTimes(1)
    const exportedAt = Date.parse(summary.exportedAt)
    expect(snapshotPluginAuditRows).toHaveBeenCalledWith({ pluginId: "p", until: exportedAt + 1 })
    expect(summary).toEqual({
      exportedAt: summary.exportedAt,
      source: "database",
      filter: { pluginId: "p" },
      range: { from: "2026-01-02T03:04:05.000Z", to: summary.exportedAt },
      entries: 2,
      complete: true,
      missing: { dropped: 0, pending: 0, removed: 0 },
      lossesKnownSince: new Date(getPluginAuditLogWriter().startedAt).toISOString(),
    })
  })

  it("starts the range at the filter's start when the stored log reaches further back", async () => {
    storedLog(rows)
    const since = Date.UTC(2026, 0, 2, 3, 4, 6)
    const { summary } = await exportPluginAuditLog({ since }, "json")
    expect(summary.range.from).toBe("2026-01-02T03:04:06.000Z")
  })

  it("loads a long log in chunks and counts rows deleted meanwhile", async () => {
    const many = Array.from({ length: 1_234 }, (_, index) => ({ ...rows[1], id: `r${index}` }))
    storedLog(many)
    jest
      .mocked(loadPluginAuditRows)
      .mockImplementationOnce(async (ids) => ({ rows: many.slice(0, ids.length - 3), removed: 3 }))
    const { file, summary } = await exportPluginAuditLog({}, "json")
    const sizes = jest.mocked(loadPluginAuditRows).mock.calls.map(([ids]) => ids.length)
    expect(sizes).toEqual([500, 500, 234])
    expect(summary).toMatchObject({
      entries: 1_231,
      complete: false,
      missing: { dropped: 0, pending: 0, removed: 3 },
    })
    expect(JSON.parse(await text(file)).entries).toHaveLength(1_231)
  })

  it("exports the guard's ring, marked incomplete, when the stored log cannot be read", async () => {
    const guard = getPermissionGuard()
    guard.registerPlugin("p", ["clipboard:read"])
    guard.check("p", "clipboard:read", "kept in memory")
    jest.useRealTimers()
    jest.mocked(snapshotPluginAuditRows).mockRejectedValueOnce(new Error("locked"))
    const { file, summary } = await exportPluginAuditLog({}, "json")
    expect(summary).toMatchObject({ source: "memory", entries: 1, complete: false, missing: null })
    expect(JSON.parse(await text(file)).entries).toEqual([
      expect.objectContaining({ context: "kept in memory" }),
    ])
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
