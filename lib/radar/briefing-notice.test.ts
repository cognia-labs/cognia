import { sendBriefingNotice } from "./briefing-notice"
import { getRadarReport } from "@/lib/db/radar-reports"
import { captureDatabaseScope } from "@/lib/db/schema"
import { notifyWithReceipt } from "@/lib/notifications/runtime"

jest.mock("@/lib/db/radar-reports", () => ({ getRadarReport: jest.fn() }))
jest.mock("@/lib/db/schema", () => ({ captureDatabaseScope: jest.fn() }))
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: jest.fn(
    async () => (key: string, values?: { count?: number }) =>
      values?.count === undefined ? key : `${key}:${values.count}`
  ),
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
