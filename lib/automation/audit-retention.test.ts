/** @jest-environment jsdom */
/**
 * Tests for ADR-0020 W1 audit retention sweeper. Uses `fake-indexeddb`
 * so the Dexie store has a real in-memory IDB to talk to.
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

import {
  RETENTION_SWEEP_INTERVAL_MS,
  pruneAuditOlderThan,
  startAuditRetentionSweeper,
} from "./audit-retention"
import { recordAuditRow } from "./audit"
import { defaultAutomationSettings, desktop } from "./client"
import { AccountContentCipher, activateAccountContentCipher } from "@/lib/accounts/content-cipher"
import { isTauri } from "@/lib/tauri"
import {
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  getDb,
  type AutomationAuditLogRow,
} from "@/lib/db/schema"

jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  isTauri: jest.fn(() => false),
}))

const DAY_MS = 86_400_000

function row(overrides: Partial<AutomationAuditLogRow> = {}): AutomationAuditLogRow {
  return {
    id: crypto.randomUUID(),
    ts: Date.now(),
    surface: "workflow",
    pluginId: null,
    command: "screenshot",
    processName: null,
    windowTitle: null,
    decision: "allow",
    reason: null,
    durationMs: 1,
    error: null,
    ...overrides,
  }
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

describe("pruneAuditOlderThan", () => {
  it("deletes rows older than the cutoff and reports the count", async () => {
    const now = Date.now()
    await recordAuditRow(row({ ts: now - 40 * DAY_MS, command: "ancient" }))
    await recordAuditRow(row({ ts: now - 31 * DAY_MS, command: "just-over" }))
    await recordAuditRow(row({ ts: now - 15 * DAY_MS, command: "recent" }))
    await recordAuditRow(row({ ts: now, command: "now" }))
    const removed = await pruneAuditOlderThan(30)
    expect(removed).toBe(2)
    const remaining = await getDb().automationAuditLog.toArray()
    expect(remaining.map((r) => r.command).sort()).toEqual(["now", "recent"])
  })

  it("returns 0 for non-positive day windows without touching the table", async () => {
    await recordAuditRow(row({ ts: Date.now() - 365 * DAY_MS }))
    const removedAtZero = await pruneAuditOlderThan(0)
    const removedAtNegative = await pruneAuditOlderThan(-7)
    expect(removedAtZero).toBe(0)
    expect(removedAtNegative).toBe(0)
    const remaining = await getDb().automationAuditLog.count()
    expect(remaining).toBe(1)
  })

  it("returns 0 when nothing has aged out yet", async () => {
    await recordAuditRow(row({ ts: Date.now() }))
    const removed = await pruneAuditOlderThan(30)
    expect(removed).toBe(0)
    expect(await getDb().automationAuditLog.count()).toBe(1)
  })

  it("treats NaN / Infinity as no-op (defensive against a bad settings value)", async () => {
    await recordAuditRow(row({ ts: Date.now() - 365 * DAY_MS }))
    expect(await pruneAuditOlderThan(Number.NaN)).toBe(0)
    expect(await pruneAuditOlderThan(Number.POSITIVE_INFINITY)).toBe(0)
    expect(await getDb().automationAuditLog.count()).toBe(1)
  })
})

describe("startAuditRetentionSweeper", () => {
  const settings = (retentionDays: number) => ({
    ...defaultAutomationSettings(),
    audit: { retentionDays, exportEnabled: true },
  })
  let read: jest.SpyInstance
  let warn: jest.SpyInstance
  let timer: jest.SpyInstance
  beforeEach(() => {
    jest.mocked(isTauri).mockReturnValue(true)
    read = jest.spyOn(desktop, "settingsGet")
    warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    timer = jest.spyOn(globalThis, "setInterval")
  })
  afterEach(() => {
    jest.mocked(isTauri).mockReturnValue(false)
    read.mockRestore()
    warn.mockRestore()
    timer.mockRestore()
  })
  const nextRound = () =>
    timer.mock.calls.find(([, ms]) => ms === RETENTION_SWEEP_INTERVAL_MS)![0]() as Promise<void>

  it.each([0, 90])(
    "keeps rows while the policy cannot be read, and follows %i days once it can",
    async (days) => {
      await recordAuditRow(row({ ts: Date.now() - 40 * DAY_MS }))
      read.mockRejectedValueOnce(new Error("ipc closed"))
      const stop = await startAuditRetentionSweeper()
      try {
        expect(await getDb().automationAuditLog.count()).toBe(1)
        expect(warn).toHaveBeenCalledTimes(1)
        read.mockResolvedValue(settings(days))
        await nextRound()
        expect(await getDb().automationAuditLog.count()).toBe(1)
        expect(warn).toHaveBeenCalledTimes(1)
      } finally {
        stop()
      }
    }
  )

  it("retries a round it had to skip", async () => {
    await recordAuditRow(row({ ts: Date.now() - 40 * DAY_MS }))
    read.mockRejectedValueOnce(new Error("ipc closed")).mockResolvedValue(settings(30))
    const stop = await startAuditRetentionSweeper()
    try {
      expect(await getDb().automationAuditLog.count()).toBe(1)
      await nextRound()
      expect(await getDb().automationAuditLog.count()).toBe(0)
    } finally {
      stop()
    }
  })

  it("applies the default window to a policy that names none, and off the desktop", async () => {
    await recordAuditRow(row({ ts: Date.now() - 40 * DAY_MS }))
    read.mockResolvedValue({ ...settings(30), audit: undefined } as never)
    ;(await startAuditRetentionSweeper())()
    expect(await getDb().automationAuditLog.count()).toBe(0)

    jest.mocked(isTauri).mockReturnValue(false)
    read.mockClear()
    await recordAuditRow(row({ ts: Date.now() - 40 * DAY_MS }))
    ;(await startAuditRetentionSweeper())()
    expect(await getDb().automationAuditLog.count()).toBe(0)
    expect(read).not.toHaveBeenCalled()
  })

  it("deletes nothing when another account opens while it reads the policy", async () => {
    await recordAuditRow(row({ ts: Date.now() - 40 * DAY_MS }))
    read.mockImplementation(async () => {
      activateAccountDatabase("audit-retention-b")
      activateAccountContentCipher(
        await AccountContentCipher.createForTesting("audit-retention-b", getDb().name)
      )
      await recordAuditRow(row({ ts: Date.now() - 40 * DAY_MS }))
      return settings(30)
    })
    try {
      ;(await startAuditRetentionSweeper())()
      expect(getDb().name).toContain("audit-retention-b")
      expect(await getDb().automationAuditLog.count()).toBe(1)
    } finally {
      await getDb().delete()
      clearAccountDatabaseSelection()
    }
    expect(await getDb().automationAuditLog.count()).toBe(1)
  })
})
