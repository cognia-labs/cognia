/**
 * When each external source was last really read, taken from what reports and
 * scheduled runs already recorded. A source whose tools are found can still
 * refuse the first real request, so this is told apart from "ready".
 */

import { getDb } from "@/lib/db/schema"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import {
  RADAR_REPORT_TASK_ID,
  type RadarCoverageReason,
  type RadarExternalSourceId,
  type RadarSourceCoverage,
} from "@cognia/plugin-contract/types/radar/index"

/** How far back to look; a source nobody read in this many reports counts as never read. */
const RECENT = 20

export interface RadarSourceRead {
  /** The last time all it holds was read. */
  readAt?: number
  /** The latest attempt, when that one gave nothing or only a part. */
  gap?: { at: number; reason: RadarCoverageReason; partial: boolean }
}

export async function lastSourceReads(): Promise<
  Partial<Record<RadarExternalSourceId, RadarSourceRead>>
> {
  const [reports, runs] = await Promise.all([
    getDb().radarReports.orderBy("generatedAt").reverse().limit(RECENT).toArray(),
    schedulerDb.getTaskExecutions(RADAR_REPORT_TASK_ID, RECENT),
  ])
  const attempts = [
    ...reports.map((report) => ({ at: report.generatedAt, coverage: report.coverage })),
    ...runs.map((run) => ({
      at: (run.completedAt ?? run.startedAt).getTime(),
      coverage: run.output?.coverage as RadarSourceCoverage[] | undefined,
    })),
  ].sort((a, b) => b.at - a.at)

  const reads: Partial<Record<RadarExternalSourceId, RadarSourceRead>> = {}
  for (const { at, coverage } of attempts) {
    for (const row of coverage ?? []) {
      if (row.source === "obligation") continue
      const read = (reads[row.source] ??= {})
      if (read.readAt !== undefined) continue
      // Items cut from the list were read all the same; only a reason says otherwise.
      if (row.status !== "unavailable" && !row.reason) read.readAt = at
      else {
        read.gap ??= {
          at,
          reason: row.reason ?? "failed",
          partial: row.status !== "unavailable",
        }
      }
    }
  }
  return reads
}
