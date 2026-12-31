import {
  previewRadarReport,
  runRadarReport,
  NoRadarModelError,
  type RadarRunOutcome,
} from "./radar-runner"
import { askedBefore } from "./suggestions"
import { readOpenObligation } from "@/lib/db/obligations"
import { getSettings } from "@/lib/db/settings"
import { buildUtilityLlmClient, utilityCallRefusal } from "@/lib/ai/generation/utility-client"
import { collectRadarItems } from "./collect"
import { generateRadarReport } from "./generate"
import { reportSourcesHold } from "./live-sources"
import { getLatestRadarReport, saveRadarReport, pruneRadarReports } from "@/lib/db/radar-reports"
import type {
  RadarDataItem,
  RadarLlmOutput,
  RadarSourceCoverage,
} from "@cognia/plugin-contract/types/radar/index"

jest.mock("@/lib/db/obligations", () => ({
  ...jest.requireActual("@/lib/db/obligations"),
  readOpenObligation: jest.fn(),
}))

jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn() }))
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: jest.fn(),
  utilityCallRefusal: jest.fn(),
}))
jest.mock("./live-sources", () => ({
  ...jest.requireActual("./live-sources"),
  reportSourceTables: () => [],
  reportSourcesHold: jest.fn(),
}))
const mockGrants = jest.fn()
jest.mock("@/lib/integrations/personal-sources/grants", () => ({
  personalSourceGrantTables: () => [],
  readPersonalSourceGrants: () => mockGrants(),
  holdsPersonalSourceGrants: async (_db: unknown, before: unknown) =>
    JSON.stringify(before) === JSON.stringify(await mockGrants()),
}))
jest.mock("@/lib/db/schema", () => ({
  ...jest.requireActual("@/lib/db/schema"),
  getDb: () => ({}),
}))
jest.mock("./collect", () => ({
  ...jest.requireActual("./collect"),
  collectRadarItems: jest.fn(),
}))
jest.mock("./suggestions", () => ({
  ...jest.requireActual("./suggestions"),
  askedBefore: jest.fn(),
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

const collection = (
  rows: RadarDataItem[],
  coverage: RadarSourceCoverage[] = [],
  unlisted: RadarDataItem[] = []
) => ({
  items: rows,
  unlisted,
  coverage,
  activity: rows.map((row) => row.at),
})
const output = (over: Partial<RadarLlmOutput> = {}): RadarLlmOutput => ({
  verdict: "v",
  atAGlance: [],
  infoDiet: "",
  subconscious: "",
  graveyard: [],
  blindSpots: "",
  actions: [],
  topicCloud: [],
  ...over,
})
const saved = (outcome: RadarRunOutcome) => {
  if (outcome.status !== "saved") throw new Error(`skipped: ${outcome.reason}`)
  return outcome.report
}
const DAILY = { enabled: true, windowDays: 14, schedule: { mode: "daily" } }

beforeEach(() => {
  jest.resetAllMocks()
  mockGetSettings.mockResolvedValue({ attentionRadar: DAILY })
  mockBuildClient.mockReturnValue({ complete: jest.fn() })
  mockLatest.mockResolvedValue(undefined)
  mockGenerate.mockResolvedValue(output())
  jest.mocked(askedBefore).mockResolvedValue(new Map())
  mockSave.mockImplementation(async (report) => report)
  jest.mocked(reportSourcesHold).mockResolvedValue(true)
  mockCollect.mockResolvedValue(collection(items(6)))
  mockGrants.mockResolvedValue({ sources: {}, connections: {} })
})

describe("runRadarReport", () => {
  it("generates + persists a report on the happy path", async () => {
    const coverage: RadarSourceCoverage[] = [{ source: "obligation", status: "ok" }]
    mockCollect.mockResolvedValue(collection(items(6), coverage))
    const report = saved(await runRadarReport({ trigger: "manual", now: NOW }))
    expect(report.itemCount).toBe(6)
    expect(report.heatmap).toHaveLength(14)
    expect(report.coverage).toEqual(coverage)
    expect(report.sources?.[0]).not.toHaveProperty("text")
    expect(mockSave).toHaveBeenCalled()
    expect(mockPrune).toHaveBeenCalled()
  })

  // R11: a task the settings no longer want can still be in the clock.
  it.each([
    ["disabled", { ...DAILY, enabled: false }],
    ["schedule-off", { ...DAILY, schedule: { mode: "off" } }],
    ["schedule-off", { enabled: true, windowDays: 14 }],
  ])("makes no scheduled report once the settings say %s", async (reason, attentionRadar) => {
    mockGetSettings.mockResolvedValue({ attentionRadar })
    expect(await runRadarReport({ trigger: "schedule", now: NOW })).toEqual({
      status: "skipped",
      reason,
    })
    expect(mockCollect).not.toHaveBeenCalled()
    // The person asking is another matter.
    expect((await runRadarReport({ trigger: "manual", now: NOW })).status).toBe("saved")
  })

  // R12: how often is the schedule's business; only a repeat is refused.
  it("follows the schedule however recent the last report is, short of a repeat", async () => {
    mockLatest.mockResolvedValue({ generatedAt: NOW - 6 * 60_000 })
    expect((await runRadarReport({ trigger: "schedule", now: NOW })).status).toBe("saved")
    mockLatest.mockResolvedValue({ generatedAt: NOW - 60_000 })
    expect(await runRadarReport({ trigger: "schedule", now: NOW })).toEqual({
      status: "skipped",
      reason: "recent-report",
    })
    expect((await runRadarReport({ trigger: "manual", now: NOW })).status).toBe("saved")
  })

  describe("when little is new (G03)", () => {
    const draft: RadarDataItem = {
      id: "draft:1",
      text: "Draft",
      source: "obligation",
      kind: "pending-draft",
      at: NOW,
      rev: "open",
    }
    const last = { generatedAt: NOW - 86_400_000, sources: [{ ...draft, at: 1 }] }
    const ok: RadarSourceCoverage[] = [{ source: "obligation", status: "ok" }]
    const scheduled = () => runRadarReport({ trigger: "schedule", now: NOW })
    const radar = (over: object) =>
      mockGetSettings.mockResolvedValue({ attentionRadar: { ...DAILY, ...over } })

    beforeEach(() => {
      mockLatest.mockResolvedValue(last)
      mockCollect.mockResolvedValue(collection([draft], ok))
    })

    it("makes no scheduled report of what the last one listed, and asks no model", async () => {
      expect(await scheduled()).toEqual({ status: "skipped", reason: "unchanged", coverage: ok })
      expect(mockGenerate).not.toHaveBeenCalled()
      expect((await runRadarReport({ trigger: "manual", now: NOW })).status).toBe("saved")
    })

    it("still makes the one a person asked for while the schedule was looking", async () => {
      let found!: (value: unknown) => void
      mockCollect.mockReturnValueOnce(new Promise((resolve) => (found = resolve)))
      const cron = scheduled()
      await new Promise((resolve) => setTimeout(resolve, 0))
      const asked = runRadarReport({ trigger: "manual", now: NOW })
      found(collection([draft], ok))
      expect(await cron).toMatchObject({ reason: "unchanged" })
      expect((await asked).status).toBe("saved")
      expect(mockCollect).toHaveBeenCalledTimes(2)
    })

    it("makes one when something changed, or when the person wants one each time", async () => {
      mockCollect.mockResolvedValue(collection([{ ...draft, id: "draft:2" }], ok))
      expect(saved(await scheduled()).sources).toEqual([
        { id: "draft:2", source: "obligation", at: NOW, rev: "open" },
      ])
      mockCollect.mockResolvedValue(collection([draft], ok))
      radar({ onlyWhenNew: false })
      expect((await scheduled()).status).toBe("saved")
    })

    it("stops when asked to once nothing is left, and never for want of an answer", async () => {
      mockCollect.mockResolvedValue(collection(items(6), ok))
      expect((await scheduled()).status).toBe("saved")
      radar({ stopWhenClear: true })
      expect(await scheduled()).toMatchObject({ status: "skipped", reason: "all-clear" })
      expect((await runRadarReport({ trigger: "manual", now: NOW })).status).toBe("saved")
      mockCollect.mockResolvedValue(
        collection([], [{ source: "gmail", status: "unavailable", reason: "failed" }])
      )
      expect(await scheduled()).toMatchObject({ reason: "sources-unavailable" })
    })

    it("shows what a scheduled run would find, without a model or a report", async () => {
      const mail = {
        ...draft,
        id: "ext:gmail:email:1",
        source: "external" as const,
        kind: "external-email",
        at: NOW,
      }
      mockCollect.mockResolvedValue(collection([draft, mail, ...items(4)], ok))
      expect(await previewRadarReport(DAILY as never)).toEqual({
        reason: null,
        news: [
          { source: "gmail", count: 1 },
          { source: "saved", count: 4 },
        ],
        coverage: ok,
      })
      mockCollect.mockResolvedValue(collection([draft], ok))
      expect(await previewRadarReport(DAILY as never)).toEqual({
        reason: "unchanged",
        news: [],
        coverage: ok,
      })
      expect(mockBuildClient).not.toHaveBeenCalled()
      expect(mockSave).not.toHaveBeenCalled()
    })

    it("does not offer again what was decided while its grounds stand", async () => {
      mockCollect.mockResolvedValue(collection([draft, { ...draft, id: "draft:2" }], ok))
      jest.mocked(readOpenObligation).mockResolvedValue({ kind: "draft", row: {} } as never)
      jest.mocked(askedBefore).mockResolvedValue(
        new Map([
          ["obligation|draft:1|open", "decided"],
          ["obligation|draft:2|open", "told"],
        ])
      )
      mockGenerate.mockResolvedValue(
        output({ actions: ["one", "two", "both"], actionEvidence: [[0], [1], [0, 1]] })
      )
      const report = saved(await scheduled())
      expect(report.suggestions?.map((row) => report.actions[row.actionIndex])).toEqual([
        "two",
        "both",
      ])
    })
  })

  it("makes a report of a single thing that is owed", async () => {
    mockCollect.mockResolvedValue(
      collection([{ id: "sla:c1", text: "Overdue SLA", source: "obligation", at: NOW }])
    )
    expect(saved(await runRadarReport({ trigger: "schedule", now: NOW })).itemCount).toBe(1)
  })

  it.each([
    ["nothing-to-report", 0, []],
    ["too-few-items", 2, []],
    ["sources-unavailable", 0, [{ source: "gmail", status: "unavailable", reason: "failed" }]],
    ["sources-unavailable", 2, [{ source: "outlook", status: "partial", reason: "failed" }]],
    ["nothing-to-report", 0, [{ source: "gmail", status: "ok" }]],
  ] as [string, number, RadarSourceCoverage[]][])(
    "says %s when there is nothing to write from",
    async (reason, count, coverage) => {
      mockCollect.mockResolvedValue(collection(items(count), coverage))
      expect(await runRadarReport({ trigger: "manual", now: NOW })).toEqual({
        status: "skipped",
        reason,
        coverage,
      })
      expect(mockGenerate).not.toHaveBeenCalled()
    }
  )

  it("does not store an answer without content over the last report (C2)", async () => {
    mockGenerate.mockResolvedValue(output({ verdict: "   " }))
    expect(await runRadarReport({ trigger: "manual", now: NOW })).toMatchObject({
      status: "skipped",
      reason: "empty-result",
    })
    expect(mockSave).not.toHaveBeenCalled()
  })

  it("writes in the person's own calendar, and tells the model what was not read", async () => {
    const coverage: RadarSourceCoverage[] = [
      { source: "gmail", status: "unavailable", reason: "timeout" },
    ]
    mockGetSettings.mockResolvedValue({
      attentionRadar: DAILY,
      profile: { timezone: "Asia/Tokyo" },
    })
    mockCollect.mockResolvedValue(collection(items(6), coverage))
    await runRadarReport({ trigger: "manual", now: NOW })
    expect(mockCollect).toHaveBeenCalledWith(expect.objectContaining({ timeZone: "Asia/Tokyo" }))
    expect(mockGenerate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ timeZone: "Asia/Tokyo", now: NOW, coverage })
    )
  })

  // R09: the model takes a while, and the person does not stop meanwhile.
  it("offers no action whose reasons were all settled while the model wrote", async () => {
    const owed = (id: string): RadarDataItem => ({ id, text: id, source: "obligation", at: NOW })
    mockCollect.mockResolvedValue(
      collection([owed("draft:done"), owed("draft:open"), owed("draft:broken"), ...items(1)])
    )
    mockGenerate.mockResolvedValue(
      output({
        actions: ["done", "half done", "with a memory", "unreadable", "no evidence"],
        actionEvidence: [[0], [0, 1], [0, 3], [2], []],
      })
    )
    jest.mocked(readOpenObligation).mockImplementation(async (ref) => {
      if (ref === "draft:broken") throw new Error("cannot read")
      return ref === "draft:open" ? ({ kind: "draft", row: {} } as never) : null
    })
    const report = saved(await runRadarReport({ trigger: "manual", now: NOW }))
    expect(report.suggestions?.map((row) => report.actions[row.actionIndex])).toEqual([
      "half done",
      "with a memory",
      "unreadable",
      "no evidence",
    ])
  })

  it.each([
    ["not-configured", null, /Add a provider/],
    ["not-configured", "not-configured", /Add a provider/],
    // C12: a policy that bars them all is not a missing key.
    ["data-policy", "data-policy", /data policy allows none/],
  ] as const)("says why no model can write it: %s", async (refusal, answered, message) => {
    mockBuildClient.mockReturnValue(null)
    jest.mocked(utilityCallRefusal).mockReturnValue(answered)
    const failure = await runRadarReport({ trigger: "schedule", now: NOW }).catch((e) => e)
    expect(failure).toBeInstanceOf(NoRadarModelError)
    expect(failure).toMatchObject({ refusal, message: expect.stringMatching(message) })
  })

  it("aborts and refuses to persist into account B when active database switches mid-generation (F11)", async () => {
    const { activateAccountDatabase, clearAccountDatabaseSelection } =
      await import("@/lib/db/schema")
    mockCollect.mockResolvedValue(collection(items(6)))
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
      await expect(runRadarReport({ trigger: "manual", now: NOW })).rejects.toThrow()
      expect(mockSave).not.toHaveBeenCalled()
      expect(mockPrune).not.toHaveBeenCalled()
    } finally {
      clearAccountDatabaseSelection()
    }
  })

  it("cancels generation and skips persistence when AbortSignal aborts (F22)", async () => {
    mockCollect.mockResolvedValue(collection(items(6)))
    const controller = new AbortController()
    mockGenerate.mockImplementationOnce(async (_client, args) => {
      controller.abort("user-cancelled")
      expect(args.signal?.aborted).toBe(true)
      throw Object.assign(new Error("user-cancelled"), { name: "AbortError" })
    })
    await expect(
      runRadarReport({ trigger: "manual", now: NOW, signal: controller.signal })
    ).rejects.toThrow("user-cancelled")
    expect(mockSave).not.toHaveBeenCalled()
    expect(mockPrune).not.toHaveBeenCalled()
  })

  it("coalesces overlapping cron and manual runs into a single flight, while fresh: true supersedes it (B3)", async () => {
    mockCollect.mockResolvedValue(collection(items(6)))
    let releaseFirst!: (value: unknown) => void
    let firstSignal: AbortSignal | undefined
    mockGenerate.mockImplementationOnce(
      (_client, args) =>
        new Promise((resolve) => {
          firstSignal = args.signal
          releaseFirst = resolve
        })
    )

    const cronPromise = runRadarReport({ trigger: "schedule", now: NOW })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const joinManualPromise = runRadarReport({ trigger: "manual", now: NOW })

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
    expect(saved(cronRes).id).toBe(saved(manualRes).id)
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

    const staleFlight = runRadarReport({ trigger: "manual", now: NOW })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const freshFlight = runRadarReport({ trigger: "manual", now: NOW, fresh: true })
    await expect(staleFlight).rejects.toThrow()
    expect(supersededSignal?.aborted).toBe(true)
    expect(saved(await freshFlight).verdict).toBe("fresh-report")
  })

  it("discards the report without pruning when its sources are gone at commit (B1)", async () => {
    mockCollect.mockResolvedValue(collection(items(6)))
    mockSave.mockResolvedValueOnce(null)
    const res = await runRadarReport({ trigger: "manual", now: NOW })
    expect(res).toMatchObject({ status: "skipped", reason: "sources-changed" })
    expect(mockPrune).not.toHaveBeenCalled()
  })

  it("regenerates cleanly from surviving sources when partial source deletion invalidates commit (B1)", async () => {
    mockCollect
      .mockResolvedValueOnce(collection(items(6)))
      .mockResolvedValueOnce(collection(items(5)))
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

    const res = saved(await runRadarReport({ trigger: "manual", now: NOW }))
    expect(mockGenerate).toHaveBeenCalledTimes(2)
    expect(res.verdict).toBe("Clean report from surviving sources")
    expect(res.sources).toHaveLength(5)
    expect(mockPrune).toHaveBeenCalledTimes(1)
  })

  const gmailOn = { sources: { gmail: true, lark: true }, connections: { gmail: "g@1" } }
  const gmailOff = { sources: { lark: true }, connections: {} }

  it("reads the sources that are on now, for whoever asked (F6, B04)", async () => {
    mockGrants.mockResolvedValue(gmailOn)
    const credentialContext = { executionRunId: "run" }
    await runRadarReport({ trigger: "manual", now: NOW, credentialContext })
    expect(mockCollect).toHaveBeenCalledWith(
      expect.objectContaining({
        windowDays: 14,
        now: NOW,
        externalSources: { gmail: true, lark: true },
        credentialContext,
      })
    )
  })

  // B02: a source switched off while it was read still reached the model and the store.
  describe("when a source is switched off meanwhile", () => {
    it("does not send what was read of it, and reads again without it", async () => {
      mockGrants.mockResolvedValueOnce(gmailOn).mockResolvedValue(gmailOff)
      const report = saved(await runRadarReport({ trigger: "manual", now: NOW }))
      expect(mockCollect.mock.calls.map(([call]) => call.externalSources)).toEqual([
        { gmail: true, lark: true },
        { lark: true },
      ])
      expect(mockGenerate).toHaveBeenCalledTimes(1)
      expect(report.itemCount).toBe(6)
    })

    it("makes no report when they keep changing", async () => {
      let turn = 0
      mockGrants.mockImplementation(async () => ({
        sources: {},
        connections: { gmail: `${++turn}` },
      }))
      expect(await runRadarReport({ trigger: "manual", now: NOW })).toEqual({
        status: "skipped",
        reason: "sources-changed",
      })
      expect(mockGenerate).not.toHaveBeenCalled()
      expect(mockSave).not.toHaveBeenCalled()
    })

    it("has the store check once more, after the model wrote", async () => {
      mockGrants.mockResolvedValue(gmailOn)
      mockSave.mockImplementationOnce(async (report, guard) => {
        expect(await guard.stillHolds.check()).toBe(true)
        mockGrants.mockResolvedValue(gmailOff)
        return (await guard.stillHolds.check()) ? report : null
      })
      saved(await runRadarReport({ trigger: "manual", now: NOW }))
      expect(mockGenerate).toHaveBeenCalledTimes(2)
      expect(mockCollect.mock.calls[1][0].externalSources).toEqual({ lark: true })
    })
  })

  // C05
  it("does not store a report whose sources say something else by now", async () => {
    mockSave.mockImplementation(async (report, guard) =>
      (await guard.stillHolds.check()) ? report : null
    )
    jest.mocked(reportSourcesHold).mockResolvedValueOnce(false)
    mockCollect
      .mockResolvedValueOnce(collection(items(6)))
      .mockResolvedValueOnce(collection(items(5)))
    expect(saved(await runRadarReport({ trigger: "manual", now: NOW })).itemCount).toBe(5)
    expect(mockGenerate).toHaveBeenCalledTimes(2)
  })

  // C10
  it("remembers what did not fit, and lets it go first the next time", async () => {
    const left: RadarDataItem = { id: "draft:9", text: "x", source: "obligation", at: 5 }
    mockCollect.mockResolvedValue(collection(items(6), [], [left]))
    const report = saved(await runRadarReport({ trigger: "manual", now: NOW }))
    expect(report.unlisted).toEqual(["obligation|draft:9|5"])
    mockLatest.mockResolvedValue({ ...report, generatedAt: NOW - 86_400_000 })
    await runRadarReport({ trigger: "manual", now: NOW })
    expect(mockCollect).toHaveBeenLastCalledWith(
      expect.objectContaining({ passedOver: ["obligation|draft:9|5"] })
    )
  })

  // C04: a report the person asked for used to answer for the schedule too.
  describe("a scheduled run that meets one the person asked for", () => {
    const personsRun = async () => {
      let finish!: (value: unknown) => void
      mockGenerate.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
      const asked = runRadarReport({ trigger: "manual", now: NOW })
      await new Promise((resolve) => setTimeout(resolve, 0))
      return { asked, finish: () => finish(output()) }
    }

    it("still answers to the settings", async () => {
      const { asked, finish } = await personsRun()
      mockGetSettings.mockResolvedValue({ attentionRadar: { ...DAILY, enabled: false } })
      expect(await runRadarReport({ trigger: "schedule", now: NOW })).toMatchObject({
        reason: "disabled",
      })
      finish()
      expect((await asked).status).toBe("saved")
    })

    it("waits for it, and does not repeat it", async () => {
      const { asked, finish } = await personsRun()
      const cron = runRadarReport({ trigger: "schedule", now: NOW })
      await new Promise((resolve) => setTimeout(resolve, 0))
      mockLatest.mockResolvedValue({ generatedAt: NOW })
      finish()
      expect((await asked).status).toBe("saved")
      expect(await cron).toMatchObject({ reason: "recent-report" })
      expect(mockGenerate).toHaveBeenCalledTimes(1)
    })

    it("makes its own when that one failed, and can be cancelled while it waits", async () => {
      let fail!: (error: Error) => void
      mockGenerate.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
      const asked = runRadarReport({ trigger: "manual", now: NOW })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const cron = runRadarReport({ trigger: "schedule", now: NOW })
      const cancel = new AbortController()
      const cancelled = runRadarReport({ trigger: "schedule", now: NOW, signal: cancel.signal })
      await new Promise((resolve) => setTimeout(resolve, 0))
      cancel.abort("stopped")
      await expect(cancelled).rejects.toThrow("stopped")
      fail(new Error("no answer"))
      await expect(asked).rejects.toThrow("no answer")
      expect((await cron).status).toBe("saved")
    })
  })

  // C11: the preview promised a report the schedule was not going to make.
  it.each([
    ["disabled", { ...DAILY, enabled: false }, undefined],
    ["schedule-off", { ...DAILY, schedule: { mode: "off" } }, undefined],
    ["recent-report", DAILY, { generatedAt: Date.now() }],
  ])("previews that the schedule rests: %s", async (reason, radar, last) => {
    mockLatest.mockResolvedValue(last)
    expect((await previewRadarReport(radar as never)).reason).toBe(reason)
  })

  // B09
  it("does not say that nothing is there of a source that was read only in part", async () => {
    const skip = async (coverage: RadarSourceCoverage[], n = 0) => {
      mockCollect.mockResolvedValue(collection(items(n), coverage))
      const outcome = await runRadarReport({ trigger: "schedule", now: NOW })
      return outcome.status === "skipped" ? outcome.reason : outcome.status
    }
    const gmail = { source: "gmail", status: "partial" } as const
    expect(await skip([{ ...gmail, reason: "timeout" }])).toBe("sources-unavailable")
    expect(await skip([{ ...gmail, reason: "truncated" }], 2)).toBe("sources-unavailable")
    expect(await skip([{ ...gmail, reason: "truncated", onlyMail: true }], 2)).toBe("too-few-items")
    expect(await skip([{ source: "gmail", status: "ok" }])).toBe("nothing-to-report")
  })
})
