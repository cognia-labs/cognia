/** @jest-environment jsdom */
import type { BrowserSubmissionRow } from "@/lib/db/browser-submissions-types"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { hostStateRunId } from "@/lib/work-submission/host-adapter"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import {
  liveSubmissionIds,
  readSubmissionRuns,
  submissionActionId,
  submissionReplyWindow,
  submissionTurnOf,
} from "./submission-turns"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const runId = (submissionId: string) => hostStateRunId(submissionActionId(submissionId))

function run(id: string, overrides: Partial<ExecutionRun> = {}): ExecutionRun {
  return {
    id,
    kind: "agent-turn",
    sourceId: `work:${id}`,
    sessionId: "s1",
    title: "Chat run",
    status: "running",
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function row(overrides: Partial<BrowserSubmissionRow>): BrowserSubmissionRow {
  return {
    submissionId: "a",
    deviceId: "browser-a",
    title: "T",
    sourceHost: "example.com",
    captureMode: "metadata",
    contentBytes: 0,
    truncated: false,
    status: "queued",
    submittedAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe("readSubmissionRuns", () => {
  it("finds each submission's own run, whichever ran or moved last", async () => {
    await getDb().executionRuns.bulkPut([
      run(runId("a"), { status: "completed", endedAt: 10, updatedAt: 99 }),
      run(runId("b"), { startedAt: 20, updatedAt: 21 }),
      run("typed-on-the-desktop", { startedAt: 30, updatedAt: 100, status: "failed" }),
    ])
    const runs = await readSubmissionRuns(["a", "b", "never-enqueued"])
    expect([...runs].map(([id, found]) => [id, submissionTurnOf(found)])).toEqual([
      ["a", { status: "completed", endedAt: 10 }],
      ["b", { status: "running" }],
    ])
  })

  it("follows a run retried in Cognia to its replacement", async () => {
    await getDb().executionRuns.bulkPut([
      run(runId("a"), {
        status: "failed",
        endedAt: 10,
        retry: { idempotencyKey: "k", runId: "again", at: 11 },
      }),
      run("again", { startedAt: 11 }),
    ])
    expect((await readSubmissionRuns(["a"])).get("a")?.id).toBe("again")
  })
})

describe("submissionReplyWindow", () => {
  it("starts where the turn before it ended and stops where it ended itself", async () => {
    await getDb().executionRuns.bulkPut([
      run(runId("a"), { startedAt: 1, status: "completed", endedAt: 40, updatedAt: 40 }),
      // Sent while the first was still answering, so it waited for it.
      run(runId("b"), { startedAt: 20, status: "completed", endedAt: 70, updatedAt: 70 }),
      run(runId("c"), { startedAt: 30, updatedAt: 71 }),
      run("subagent", {
        parentRunId: runId("b"),
        startedAt: 45,
        status: "completed",
        endedAt: 60,
        updatedAt: 60,
      }),
    ])
    await expect(submissionReplyWindow("a", "s1")).resolves.toEqual({ after: 1, until: 40 })
    await expect(submissionReplyWindow("b", "s1")).resolves.toEqual({ after: 40, until: 70 })
    await expect(submissionReplyWindow("c", "s1")).resolves.toEqual({
      after: 70,
      until: Number.MAX_SAFE_INTEGER,
    })
  })

  it("has none while the turn is waiting, or was never enqueued", async () => {
    await getDb().executionRuns.put(run(runId("a"), { status: "queued" }))
    await expect(submissionReplyWindow("a", "s1")).resolves.toBeNull()
    await expect(submissionReplyWindow("nope", "s1")).resolves.toBeNull()
  })
})

describe("liveSubmissionIds", () => {
  it("names the submissions whose turn or task is still going", async () => {
    await getDb().executionRuns.bulkPut([
      run(runId("running")),
      run(runId("asking"), { status: "waiting" }),
      run(runId("done"), { status: "completed" }),
      run(runId("lost"), { status: "recovery_required" }),
    ])
    await getDb().agentTasks.bulkPut([
      { id: "task-running", status: "in_progress" },
      { id: "task-waiting", status: "pending" },
    ] as never)
    const session = (submissionId: string) => row({ submissionId, sessionId: "s1" })
    const task = (submissionId: string, workId: string) =>
      row({ submissionId, workKind: "agent-task", workId })
    const live = await liveSubmissionIds([
      ...["running", "asking", "done", "lost", "no-run"].map(session),
      task("t1", "task-running"),
      task("t2", "task-waiting"),
      row({ submissionId: "issue", workKind: "issue", workId: "i1" }),
    ])
    expect([...live].sort()).toEqual(["asking", "running", "t1"])
  })
})
