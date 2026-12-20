/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import {
  __resetDbForTesting,
  activateAccountDatabase,
  activeDatabaseName,
  getDb,
  whenSeeded,
} from "@/lib/db/schema"
import {
  __resetAccountContentCipherForTesting,
  AccountContentCipher,
  activateAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import { __resetLibraryStatsCacheForTesting, getLibraryStats } from "@/lib/db/workflow-stats"
import type { VisualWorkflow, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

jest.setTimeout(30_000)

const SNAPSHOT: VisualWorkflow = {
  id: "wf_stats",
  schemaVersion: 2,
  name: "Stats flow",
  createdAt: 0,
  updatedAt: 0,
  nodes: [],
  edges: [],
  settings: {
    errorPolicy: "stop",
    timeoutMs: 60_000,
    concurrency: 1,
    retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
  },
}

function makeRun(id: string, overrides: Partial<WorkflowRunRow> = {}): WorkflowRunRow {
  return {
    id,
    workflowId: "wf_stats",
    status: "succeeded",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: 1_000,
    workflowSnapshot: SNAPSHOT,
    ...overrides,
  }
}

beforeEach(async () => {
  __resetLibraryStatsCacheForTesting()
  __resetAccountContentCipherForTesting()
  __resetDbForTesting()
  getDb()
  await whenSeeded()
  await getDb().workflowRuns.clear()
  await getDb().workflows.clear()
})

afterAll(() => {
  __resetLibraryStatsCacheForTesting()
  __resetAccountContentCipherForTesting()
  __resetDbForTesting()
})

async function unlockActiveHostDb(accountId: string, hostId: string): Promise<void> {
  activateAccountDatabase(accountId, hostId)
  const cipher = await AccountContentCipher.fromRawKey(
    accountId,
    activeDatabaseName(),
    new Uint8Array(32).fill(7)
  )
  activateAccountContentCipher(cipher)
  getDb()
  await getDb().workflowRuns.clear()
  await getDb().workflows.clear()
}

describe("getLibraryStats", () => {
  it("isolates cached stats across database/Host switches (WTA-09)", async () => {
    const now = new Date(2026, 11, 10, 12, 0, 0).getTime()
    await unlockActiveHostDb("acc_stats", "host_a")
    await getDb().workflowRuns.put(makeRun("run_a", { startedAt: now - 1_000, completedAt: now }))

    const hostAStats = await getLibraryStats(now)
    expect(hostAStats.runs7d).toBe(1)

    // Switch to Host B 1 second later (well within the 30s cache TTL).
    await unlockActiveHostDb("acc_stats", "host_b")

    const hostBStats = await getLibraryStats(now + 1_000)
    expect(hostBStats.runs7d).toBe(0)
    expect(hostBStats.successRate).toBeNull()
  })

  it("excludes waiting, running, and cancelled runs from successRate and counts failures completed today (WT-04)", async () => {
    const now = new Date(2026, 11, 10, 12, 0, 0).getTime()
    const yesterday = now - 24 * 60 * 60 * 1000
    await getDb().workflowRuns.bulkPut([
      makeRun("r_ok", { status: "succeeded", startedAt: now - 5_000, completedAt: now - 4_000 }),
      makeRun("r_wait", { status: "waiting", startedAt: now - 3_000 }),
      makeRun("r_cancel", {
        status: "cancelled",
        startedAt: now - 2_000,
        completedAt: now - 1_000,
      }),
    ])

    const onlySuccessAndWaiting = await getLibraryStats(now)
    expect(onlySuccessAndWaiting.runs7d).toBe(3)
    expect(onlySuccessAndWaiting.successRate).toBe(1)
    expect(onlySuccessAndWaiting.failedToday).toBe(0)

    // A run started yesterday that failed today counts in both failedToday and successRate denominator.
    await getDb().workflowRuns.put(
      makeRun("r_fail_today", {
        status: "failed",
        startedAt: yesterday,
        completedAt: now - 500,
      })
    )
    const afterFailure = await getLibraryStats(now, { bypassCache: true })
    expect(afterFailure.runs7d).toBe(4)
    expect(afterFailure.successRate).toBe(0.5)
    expect(afterFailure.failedToday).toBe(1)

    // A run that started >7 days ago (e.g. long waiting approval) and failed today also counts in failedToday.
    await getDb().workflowRuns.put(
      makeRun("r_old_fail_today", {
        status: "failed",
        startedAt: now - 8 * 24 * 60 * 60 * 1000,
        completedAt: now - 100,
      })
    )
    const afterLongWaitFailure = await getLibraryStats(now, { bypassCache: true })
    expect(afterLongWaitFailure.runs7d).toBe(4)
    expect(afterLongWaitFailure.failedToday).toBe(2)
  })
})
