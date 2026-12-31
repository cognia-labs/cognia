import { sendAllClearNotice, sendBriefingNotice } from "./briefing-notice"
import { askedBefore } from "./suggestions"
import { getRadarReport, markRadarReportTold } from "@/lib/db/radar-reports"
import { captureDatabaseScope } from "@/lib/db/schema"
import { notifyWithReceipt } from "@/lib/notifications/runtime"

jest.mock("@/lib/db/radar-reports", () => ({
  getRadarReport: jest.fn(),
  markRadarReportTold: jest.fn(async () => undefined),
}))
jest.mock("@/lib/db/schema", () => ({ captureDatabaseScope: jest.fn() }))
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: jest.fn(
    async () => (key: string, values?: { count?: number }) =>
      values?.count === undefined ? key : `${key}:${values.count}`
  ),
}))
jest.mock("./suggestions", () => ({
  ...jest.requireActual("./suggestions"),
  askedBefore: jest.fn(),
}))
jest.mock("@/lib/notifications/runtime", () => ({ notifyWithReceipt: jest.fn() }))
jest.mock("@/lib/execution/personal-sink", () => ({
  explicitHostPersonalSinkContext: (kind: string) => ({ kind }),
}))

const mockReport = getRadarReport as jest.Mock
const mockNotify = notifyWithReceipt as jest.Mock

const report = {
  id: "r/1",
  verdict: "PRIVATE VERDICT",
  actions: ["PRIVATE ONE", "PRIVATE TWO", "PRIVATE THREE"],
  suggestions: [
    { id: "a", actionIndex: 0, status: "pending" },
    { id: "b", actionIndex: 1, status: "pending" },
    { id: "c", actionIndex: 2, status: "dismissed" },
  ],
}

beforeEach(() => {
  jest.clearAllMocks()
  jest
    .mocked(captureDatabaseScope)
    .mockReturnValue({ isActive: () => true, assertActive: () => undefined } as never)
  mockReport.mockResolvedValue(report)
  jest.mocked(askedBefore).mockResolvedValue(new Map())
  mockNotify.mockResolvedValue({ id: "n", channels: { center: { status: "delivered" } } })
})

it("says how many suggestions wait, opens that report, and carries none of its words (F6, N08)", async () => {
  await sendBriefingNotice("r/1", "t1")
  const [input] = mockNotify.mock.calls[0]
  expect(input).toMatchObject({
    title: "notify.briefingTitle:2",
    body: "notify.briefingBody",
    directed: true,
    href: "/inbox/needs-me?report=r%2F1",
    sourceRef: { kind: "radar-report", id: "r/1" },
    dedupeKey: "radar-report:actionable:r/1",
    groupKey: "task:t1",
  })
  expect(JSON.stringify(input)).not.toContain("PRIVATE")
})

it("retries only the selected briefing channels", async () => {
  mockNotify.mockResolvedValueOnce({ id: "n", channels: { toast: { status: "delivered" } } })
  const result = await sendBriefingNotice("r/1", "t1", ["toast"])
  expect(mockNotify.mock.calls[0][0].channels).toEqual(["center", "toast"])
  expect(result.channels).toMatchObject([{ channel: "toast", attempts: 1 }])
  await sendAllClearNotice("e1", "t1", ["desktop"])
  expect(mockNotify.mock.calls[1][0].channels).toEqual(["center", "os"])
})

it("keeps what each channel did", async () => {
  const summary = () => sendBriefingNotice("r/1", "t1")
  const row = { channel: "desktop", eventType: "complete" }

  mockNotify.mockResolvedValueOnce({ id: "n", channels: { os: { status: "delivered" } } })
  expect(await summary()).toMatchObject({
    status: "delivered",
    channels: [{ ...row, status: "delivered", attempts: 1 }],
  })
  // Nothing asked for the desktop: the person's settings keep it to the list.
  expect(await summary()).toMatchObject({
    status: "skipped",
    channels: [{ ...row, status: "skipped", reason: "preferences" }],
  })
  mockNotify.mockResolvedValueOnce({
    id: "n",
    channels: { os: { status: "skipped", reason: "quiet-hours" }, toast: { status: "delivered" } },
  })
  expect(await summary()).toMatchObject({
    status: "delivered",
    channels: [{ reason: "quiet-hours" }, { channel: "toast", status: "delivered" }],
  })
})

// R13: the report is stored by now; a notice that failed must not look sent.
it("answers with the failure instead of throwing it away", async () => {
  mockNotify.mockRejectedValueOnce(new Error("center is full"))
  expect(await sendBriefingNotice("r/1", "t1")).toMatchObject({
    status: "failed",
    channels: [{ channel: "desktop", status: "failed", attempts: 1, error: "center is full" }],
  })
})

it("sends nothing when no suggestion waits, or the report is gone", async () => {
  mockReport.mockResolvedValueOnce({ ...report, suggestions: [] }).mockResolvedValueOnce(undefined)
  for (let i = 0; i < 2; i += 1) {
    expect(await sendBriefingNotice("r/1", "t1")).toMatchObject({
      status: "skipped",
      channels: [{ reason: "nothing-to-decide" }],
    })
  }
  expect(mockNotify).not.toHaveBeenCalled()
})

// G03: the same reminder once, however many reports make the suggestion again.
it("does not announce what already waits from an earlier report", async () => {
  mockReport.mockResolvedValue({
    ...report,
    generatedAt: 9,
    actionEvidence: [[0], [1], [2]],
    sources: ["a", "b", "c"].map((id) => ({ id, source: "obligation", at: 1 })),
  })
  // The notice of `b` never got through (C08).
  jest.mocked(askedBefore).mockResolvedValue(
    new Map([
      ["obligation|a|1", "told"],
      ["obligation|b|1", "untold"],
    ])
  )
  await sendBriefingNotice("r/1", "t1")
  expect(mockNotify.mock.calls[0][0].title).toBe("notify.briefingTitle:1")
  expect(askedBefore).toHaveBeenCalledWith(9)

  mockNotify.mockClear()
  jest.mocked(askedBefore).mockResolvedValue(
    new Map([
      ["obligation|a|1", "told"],
      ["obligation|b|1", "told"],
    ])
  )
  expect(await sendBriefingNotice("r/1", "t1")).toMatchObject({
    status: "skipped",
    channels: [{ reason: "already-told" }],
  })
  expect(mockNotify).not.toHaveBeenCalled()
})

// C08: a suggestion counts as told once the notice got to where the person wants it.
it.each([
  ["the desktop showed it", true, { os: { status: "delivered" } }],
  ["they keep such notices to the list", true, { center: { status: "delivered" } }],
  [
    "quiet hours hold it back",
    false,
    { center: { status: "delivered" }, os: { status: "skipped", reason: "quiet-hours" } },
  ],
  ["it failed", false, { center: { status: "delivered" }, os: { status: "failed" } }],
])("notes whether the person knows when %s", async (_, told, channels) => {
  mockNotify.mockResolvedValueOnce({ id: "n", channels })
  await sendBriefingNotice("r/1", "t1")
  expect(jest.mocked(markRadarReportTold).mock.calls).toEqual(told ? [["r/1"]] : [])
})

it("says that the schedule stopped, where it is turned on again", async () => {
  await sendAllClearNotice("e1", "t1")
  expect(mockNotify.mock.calls[0][0]).toMatchObject({
    title: "notify.allClearTitle",
    body: "notify.allClearBody",
    directed: true,
    href: "/settings?section=radar",
    dedupeKey: "radar-report:all-clear:e1",
  })
})

it("sends nothing from an account that is no longer open", async () => {
  jest.mocked(captureDatabaseScope).mockReturnValue({
    isActive: () => false,
    assertActive: () => {
      throw new Error("database changed")
    },
  } as never)
  expect(await sendBriefingNotice("r/1", "t1")).toMatchObject({ status: "failed" })
  expect(mockNotify).not.toHaveBeenCalled()
})
