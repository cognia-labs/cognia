import { runRadarReport, NoRadarModelError } from "./radar-runner"
import { getSettings } from "@/lib/db/settings"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { collectRadarItems } from "./collect"
import { generateRadarReport } from "./generate"
import { getLatestRadarReport, saveRadarReport, pruneRadarReports } from "@/lib/db/radar-reports"
import type { RadarDataItem } from "@cognia/plugin-contract/types/radar/index"

jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn() }))
jest.mock("@/lib/ai/generation/utility-client", () => ({ buildUtilityLlmClient: jest.fn() }))
jest.mock("./collect", () => ({
  ...jest.requireActual("./collect"),
  collectRadarItems: jest.fn(),
}))
jest.mock("./generate", () => ({ generateRadarReport: jest.fn() }))
jest.mock("@/lib/db/radar-reports", () => {
  class RadarAccountChangedError extends Error {
    readonly code = "radar_account_changed"
  }
  return {
    getLatestRadarReport: jest.fn(),
    saveRadarReport: jest.fn(),
    pruneRadarReports: jest.fn(),
    RadarAccountChangedError,
  }
})

const mockGetSettings = getSettings as jest.Mock
const mockBuildClient = buildUtilityLlmClient as jest.Mock
const mockCollect = collectRadarItems as jest.Mock
const mockGenerate = generateRadarReport as jest.Mock
const mockLatest = getLatestRadarReport as jest.Mock
const mockSave = saveRadarReport as jest.Mock
const mockPrune = pruneRadarReports as jest.Mock

const NOW = 100 * 86_400_000

function items(n: number): RadarDataItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `i${i}`,
    text: `t${i}`,
    source: "memory" as const,
    at: NOW,
  }))
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetSettings.mockResolvedValue({
    attentionRadar: { enabled: true, intervalDays: 3, windowDays: 14 },
  })
  mockBuildClient.mockReturnValue({ complete: jest.fn() })
  mockLatest.mockResolvedValue(undefined)
  mockGenerate.mockResolvedValue({
    verdict: "v",
    atAGlance: [],
    infoDiet: "",
    subconscious: "",
    graveyard: [],
    blindSpots: "",
    actions: [],
    topicCloud: [],
  })
})

describe("runRadarReport", () => {
  it("blocks automatic runs with a stale schedule while retaining explicit manual runs", async () => {
    mockGetSettings.mockResolvedValue({ attentionRadar: { enabled: false } })
    expect(await runRadarReport()).toBeNull()
    expect(mockCollect).not.toHaveBeenCalled()
    mockCollect.mockResolvedValue(items(6))
    const report = await runRadarReport({ force: true })
    expect(report?.sources).toHaveLength(6)
    expect(report?.sources?.[0]).not.toHaveProperty("text")
  })
  it("generates + persists a report on the happy path", async () => {
    mockCollect.mockResolvedValue(items(6))
    const report = await runRadarReport({ now: NOW })
    expect(report).not.toBeNull()
    expect(report?.itemCount).toBe(6)
    expect(report?.heatmap).toHaveLength(14)
    expect(mockSave).toHaveBeenCalled()
    expect(mockPrune).toHaveBeenCalled()
  })

  it("skips when the last report is within the interval", async () => {
    mockLatest.mockResolvedValue({ generatedAt: NOW - 86_400_000 }) // 1 day ago < 3
    const report = await runRadarReport({ now: NOW })
    expect(report).toBeNull()
    expect(mockCollect).not.toHaveBeenCalled()
  })

  it("forces past the interval guard", async () => {
    mockLatest.mockResolvedValue({ generatedAt: NOW - 86_400_000 })
    mockCollect.mockResolvedValue(items(6))
    expect(await runRadarReport({ now: NOW, force: true })).not.toBeNull()
  })

  it("skips when there are too few pure memory/capture items", async () => {
    mockCollect.mockResolvedValue(items(2))
    expect(await runRadarReport({ now: NOW })).toBeNull()
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it("does not skip scheduled daily briefings under default intervalDays=3 or when urgent obligations exist (< RADAR_MIN_ITEMS) (F26)", async () => {
    // Day 2 scheduled run with prior report 24h ago must NOT skip under intervalDays=3.
    mockLatest.mockResolvedValue({ generatedAt: NOW - 86_400_000 })
    mockCollect.mockResolvedValue([
      { id: "sla:lark:b1:c1", text: "Overdue SLA", source: "obligation", at: NOW },
      { id: "ext:lark:calendar:e1", text: "Calendar conflict", source: "external", at: NOW },
    ])
    const report = await runRadarReport({ now: NOW, scheduled: true })
    expect(report).not.toBeNull()
    expect(report?.itemCount).toBe(2)
    expect(mockGenerate).toHaveBeenCalledTimes(1)

    // Duplicate scheduled fire within 5 minutes still deduplicates cleanly.
    mockLatest.mockResolvedValue({ generatedAt: NOW - 60_000 })
    expect(await runRadarReport({ now: NOW, scheduled: true })).toBeNull()

    // Degenerate all-empty LLM response must not overwrite the latest report (C2).
    mockLatest.mockResolvedValue(undefined)
    mockGenerate.mockResolvedValueOnce({
      verdict: "   ",
      atAGlance: [],
      infoDiet: "",
      subconscious: "",
      graveyard: [],
      blindSpots: "",
      actions: [],
      topicCloud: [],
    })
    expect(await runRadarReport({ now: NOW, scheduled: true })).toBeNull()
    expect(mockSave).toHaveBeenCalledTimes(1)
  })

  it("throws NoRadarModelError when no client resolves", async () => {
    mockCollect.mockResolvedValue(items(6))
    mockBuildClient.mockReturnValue(null)
    await expect(runRadarReport({ now: NOW })).rejects.toBeInstanceOf(NoRadarModelError)
  })

  it("aborts and refuses to persist into account B when active database switches mid-generation (F11)", async () => {
    const { activateAccountDatabase, clearAccountDatabaseSelection } =
      await import("@/lib/db/schema")
    mockCollect.mockResolvedValue(items(6))
    mockGenerate.mockImplementationOnce(async (_client, args) => {
      activateAccountDatabase("acct_radar_switch_target_b")
      expect(args.signal?.aborted).toBe(true)
      return {
        verdict: "from-a",
        atAGlance: [],
        infoDiet: "",
        subconscious: "",
        graveyard: [],
        blindSpots: "",
        actions: [],
        topicCloud: [],
      }
    })
    try {
      await expect(runRadarReport({ now: NOW, force: true })).rejects.toThrow()
      expect(mockSave).not.toHaveBeenCalled()
      expect(mockPrune).not.toHaveBeenCalled()
    } finally {
      clearAccountDatabaseSelection()
    }
  })

  it("cancels generation and skips persistence when AbortSignal aborts (F22)", async () => {
    mockCollect.mockResolvedValue(items(6))
    const controller = new AbortController()
    mockGenerate.mockImplementationOnce(async (_client, args) => {
      controller.abort("user-cancelled")
      expect(args.signal?.aborted).toBe(true)
      throw Object.assign(new Error("user-cancelled"), { name: "AbortError" })
    })
    await expect(
      runRadarReport({ now: NOW, force: true, signal: controller.signal })
    ).rejects.toThrow("user-cancelled")
    expect(mockSave).not.toHaveBeenCalled()
    expect(mockPrune).not.toHaveBeenCalled()
  })

  it("coalesces overlapping cron and manual runs into a single flight, while fresh: true supersedes it (B3)", async () => {
    mockCollect.mockResolvedValue(items(6))
    let releaseFirst!: (value: unknown) => void
    let firstSignal: AbortSignal | undefined
    mockGenerate.mockImplementationOnce(
      (_client, args) =>
        new Promise((resolve) => {
          firstSignal = args.signal
          releaseFirst = resolve
        })
    )

    const cronPromise = runRadarReport({ now: NOW })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const joinManualPromise = runRadarReport({ now: NOW, force: true })

    releaseFirst({
      verdict: "shared-flight",
      atAGlance: [],
      infoDiet: "",
      subconscious: "",
      graveyard: [],
      blindSpots: "",
      actions: [],
      topicCloud: [],
    })

    const [cronRes, manualRes] = await Promise.all([cronPromise, joinManualPromise])
    expect(mockGenerate).toHaveBeenCalledTimes(1)
    expect(cronRes?.id).toBe(manualRes?.id)
    expect(firstSignal?.aborted).toBe(false)

    // Now start an in-flight run and supersede it with `fresh: true`.
    let supersededSignal: AbortSignal | undefined
    mockGenerate
      .mockImplementationOnce(
        (_client, args) =>
          new Promise((_resolve, reject) => {
            supersededSignal = args.signal
            args.signal?.addEventListener(
              "abort",
              () => reject(Object.assign(new Error("superseded"), { name: "AbortError" })),
              { once: true }
            )
          })
      )
      .mockResolvedValueOnce({
        verdict: "fresh-report",
        atAGlance: [],
        infoDiet: "",
        subconscious: "",
        graveyard: [],
        blindSpots: "",
        actions: [],
        topicCloud: [],
      })

    const staleFlight = runRadarReport({ now: NOW, force: true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const freshFlight = runRadarReport({ now: NOW, force: true, fresh: true })
    await expect(staleFlight).rejects.toThrow()
    expect(supersededSignal?.aborted).toBe(true)
    const freshRes = await freshFlight
    expect(freshRes?.verdict).toBe("fresh-report")
  })

  it("discards the report without pruning when verifyLiveSources rejects deleted sources at commit (B1)", async () => {
    mockCollect.mockResolvedValue(items(6))
    mockSave.mockResolvedValueOnce(null)
    const res = await runRadarReport({ now: NOW, force: true })
    expect(res).toBeNull()
    expect(mockPrune).not.toHaveBeenCalled()
  })

  it("regenerates cleanly from surviving sources when partial source deletion invalidates commit (B1)", async () => {
    mockCollect.mockResolvedValueOnce(items(6)).mockResolvedValueOnce(items(5))
    mockGenerate
      .mockResolvedValueOnce({
        verdict: "Derived detail from deleted source",
        atAGlance: [],
        infoDiet: "",
        subconscious: "",
        graveyard: [],
        blindSpots: "",
        actions: ["Follow up deleted item"],
        actionEvidence: [[5]],
        topicCloud: [],
      })
      .mockResolvedValueOnce({
        verdict: "Clean report from surviving sources",
        atAGlance: [],
        infoDiet: "",
        subconscious: "",
        graveyard: [],
        blindSpots: "",
        actions: ["Act on surviving item"],
        actionEvidence: [[0]],
        topicCloud: [],
      })
    mockSave.mockResolvedValueOnce(null).mockImplementationOnce(async (r) => r)

    const res = await runRadarReport({ now: NOW, force: true })
    expect(mockGenerate).toHaveBeenCalledTimes(2)
    expect(res?.verdict).toBe("Clean report from surviving sources")
    expect(res?.sources).toHaveLength(5)
    expect(mockPrune).toHaveBeenCalledTimes(1)
  })

  it("forwards per-source external Radar toggles from settings into collectRadarItems (F6)", async () => {
    mockGetSettings.mockResolvedValue({
      attentionRadar: {
        enabled: true,
        intervalDays: 3,
        windowDays: 14,
        externalSources: { lark: true, gmail: true, outlook: false },
      },
    })
    mockCollect.mockResolvedValue(items(6))
    mockSave.mockImplementationOnce(async (r) => r)

    await runRadarReport({ now: NOW, force: true })
    expect(mockCollect).toHaveBeenCalledWith(
      expect.objectContaining({
        windowDays: 14,
        now: NOW,
        externalSources: { lark: true, gmail: true, outlook: false },
      })
    )
  })
})
