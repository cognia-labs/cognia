/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import type { RadarReport, RadarSourceCoverage } from "@cognia/plugin-contract/types/radar/index"
import { lastSourceReads } from "./source-reads"

const report = (id: string, generatedAt: number, coverage?: RadarSourceCoverage[]) =>
  ({ id, scope: "self", generatedAt, actions: [], coverage }) as unknown as RadarReport

beforeEach(async () => {
  await getDb().radarReports.clear()
}, 30_000)
afterEach(() => jest.restoreAllMocks())

// R08: "ready" says the tools were found, not that a read ever worked.
it("tells the last read of everything from a later one that failed or got a part", async () => {
  await getDb().radarReports.bulkPut([
    report("a", 100, [
      { source: "gmail", status: "ok" },
      { source: "lark", status: "partial", reason: "failed" },
      { source: "outlook", status: "unavailable", reason: "not-connected" },
    ]),
    report("b", 200, [
      { source: "gmail", status: "ok" },
      // Cut from the list, but read.
      { source: "outlook", status: "partial", omitted: 3 },
      { source: "obligation", status: "ok" },
    ]),
    report("old-format", 50),
  ])
  // A run that found nothing readable leaves no report, only its own record.
  jest.spyOn(schedulerDb, "getTaskExecutions").mockResolvedValue([
    {
      startedAt: new Date(290),
      completedAt: new Date(300),
      output: {
        skipped: true,
        coverage: [{ source: "gmail", status: "unavailable", reason: "timeout" }],
      },
    },
  ] as never)
  expect(await lastSourceReads()).toEqual({
    gmail: { readAt: 200, gap: { at: 300, reason: "timeout", partial: false } },
    lark: { gap: { at: 100, reason: "failed", partial: true } },
    outlook: { readAt: 200 },
  })
})
