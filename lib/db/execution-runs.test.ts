/** @jest-environment jsdom */
import { createRecreatedDbTestFixture } from "./test-fixture"
import Dexie from "dexie"
import * as schema from "./schema"
import type { ExecutionRun, RunEvent } from "@cognia/plugin-contract/types/execution/run"
import { reduceRunEvents } from "@/lib/execution/run-reducer"

import { __resetDbForTesting, getDb } from "./schema"
import * as receipts from "./action-review-receipts"

// Pass-through, so a test can fail the in-transaction receipt write once.
jest.mock("./action-review-receipts", () => {
  const actual = jest.requireActual("./action-review-receipts")
  return {
    ...actual,
    recordActionReviewReceiptInsideTransaction: jest.fn(
      actual.recordActionReviewReceiptInsideTransaction
    ),
    recordActionReviewReceipt: jest.fn(actual.recordActionReviewReceipt),
  }
})
import {
  claimExecutionRunInterrupt,
  finishExecutionRunInterrupt,
  releaseExecutionRunInterruptClaim,
  appendRunEventsInsideTransaction,
  appendRunObservation,
  adoptExecutionRun,
  createExecutionRun,
  createExecutionRunBinding,
  getExecutionRun,
  getExecutionRunBinding,
  getExecutionRunEventBySource,
  getExecutionRunSnapshot,
  listExecutionRunEvents,
  listExecutionRuns,
  listExecutionRunsBySourcePrefix,
  type ExecutionRunQuery,
  listVisibleExecutionRunEvents,
  listExecutionRunBindings,
  putExecutionRunBinding,
  runEventJournal,
  sweepExecutionRunEventRetention,
  semanticRunEvent,
  jobExecutionTables,
  settleJobExecutionInsideTransaction,
  updateExecutionRunBinding,
} from "./execution-runs"

describe("execution run journal", () => {
  const dbFixture = createRecreatedDbTestFixture({ seeded: false })
  beforeAll(dbFixture.initialize)
  afterAll(dbFixture.dispose)
  beforeEach(dbFixture.restore)

  it("claims a pending decision atomically and resolves only the owning token", async () => {
    await createExecutionRun({
      id: "claim",
      kind: "bot",
      sourceId: "bot",
      title: "Bot",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await getDb().executionRunInterrupts.add({
      id: "claim-int",
      runId: "claim",
      type: "bot_approval",
      status: "pending",
      title: "Approve",
      createdAt: 1,
      expiresAt: 100,
    })
    const [one, two] = await Promise.all(
      ["one", "two"].map((token) =>
        claimExecutionRunInterrupt("claim", "claim-int", { token, action: "approve", at: 2 })
      )
    )
    const winner = "interrupt" in one ? one : two
    expect("interrupt" in winner).toBe(true)
    expect([one, two].filter((result) => "interrupt" in result)).toHaveLength(1)
    const row = (await getDb().executionRunInterrupts.get("claim-int"))!
    expect(row.status).toBe("pending")
    expect(await finishExecutionRunInterrupt("claim", row.id, "deny", 3, { token: "wrong" })).toBe(
      false
    )
    await releaseExecutionRunInterruptClaim(row.id, "wrong")
    expect((await getDb().executionRunInterrupts.get(row.id))?.decidingClaim).toEqual(
      row.decidingClaim
    )
    expect(
      await finishExecutionRunInterrupt("claim", row.id, "approve", 3, {
        token: row.decidingClaim!.token,
      })
    ).toBe(true)
    expect(
      await finishExecutionRunInterrupt("claim", row.id, "deny", 4, { sourceWinner: true })
    ).toBe(false)
    expect((await listExecutionRunEvents("claim")).map((event) => event.type)).toEqual([
      "interrupt.resolved",
    ])
  })

  it("resolves a claimed decision whose effect ran even when its receipt write fails", async () => {
    await createExecutionRun({
      id: "receipt",
      kind: "team",
      sourceId: "team",
      title: "Team",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await getDb().executionRunInterrupts.add({
      id: "receipt-int",
      runId: "receipt",
      type: "team_recovery",
      status: "pending",
      title: "Recover",
      createdAt: 1,
      expiresAt: 100,
    })
    const claimed = await claimExecutionRunInterrupt("receipt", "receipt-int", {
      token: "owner",
      action: "approve",
      at: 2,
    })
    expect("interrupt" in claimed).toBe(true)
    const receipt = { id: "receipt-row" } as never
    jest
      .mocked(receipts.recordActionReviewReceiptInsideTransaction)
      .mockRejectedValueOnce(new Error("receipt store failed"))
    jest.mocked(receipts.recordActionReviewReceipt).mockResolvedValueOnce(undefined)
    await expect(
      finishExecutionRunInterrupt("receipt", "receipt-int", "approve", 3, {
        token: "owner",
        receipt,
      })
    ).resolves.toBe(true)
    const row = (await getDb().executionRunInterrupts.get("receipt-int"))!
    expect(row.status).toBe("approved")
    expect(row.decidingClaim).toBeUndefined()
    // The receipt is retried on its own, after the resolution committed.
    expect(receipts.recordActionReviewReceipt).toHaveBeenCalledWith(receipt)
  })

  it("records personal marks as private observations without changing terminal projections", async () => {
    const { startToolExecutionRun, finishToolExecutionRun } =
      await import("@/lib/execution/acting-authority")
    const run = await startToolExecutionRun("personal-audit")
    await finishToolExecutionRun(run.id)
    const before = await getExecutionRun(run.id)
    const event = await runEventJournal.append(
      run.id,
      semanticRunEvent("personal.marked", {
        mark: { person: { kind: "local-person" }, source: "google-docs", markedAt: 10 },
      })
    )
    expect(event).toMatchObject({ type: "personal.marked", visibility: "private", seq: 0 })
    expect(await getExecutionRun(run.id)).toEqual(before)
    expect(await listVisibleExecutionRunEvents(run.id)).not.toContainEqual(event)
  })

  it("lists one kind's runs by source prefix, newest first", async () => {
    const run = (id: string, kind: ExecutionRun["kind"], sourceId: string, updatedAt: number) =>
      createExecutionRun({
        id,
        kind,
        sourceId,
        title: id,
        status: "running",
        currentRevision: 0,
        startedAt: 1,
        updatedAt,
      })
    await run("d1", "delegation", "room-handoff:tu-1", 5)
    await run("d2", "delegation", "room-handoff:tu-2", 9)
    await run("d3", "delegation", "inbound:msg-1", 7)
    await run("t1", "team", "room-handoff:tu-3", 8)
    const listed = await listExecutionRunsBySourcePrefix("delegation", "room-handoff:")
    expect(listed.map((row) => row.id)).toEqual(["d2", "d1"])
  })

  it("finds the event a source left on a run, on that run only", async () => {
    const run = (id: string) =>
      createExecutionRun({
        id,
        kind: "agent-turn",
        sourceId: id,
        title: id,
        status: "running",
        currentRevision: 0,
        startedAt: 1,
        updatedAt: 1,
      })
    await run("one")
    await run("two")
    const written = await runEventJournal.append(
      "one",
      semanticRunEvent("control.accepted", { action: "stop" }, { sourceEventId: "control:press" })
    )
    // The rows written until now carry this key. Another one would lose them.
    expect(written.id).toBe("execution-event:one:control:press")
    expect(await getExecutionRunEventBySource("one", "control:press")).toEqual(written)
    expect(await getExecutionRunEventBySource("two", "control:press")).toBeUndefined()
    expect(await getExecutionRunEventBySource("one", "control:other")).toBeUndefined()
  })

  it("settles a job once and rolls its journal back with the owner's transaction", async () => {
    const { startJobExecutionRun } = await import("@/lib/execution/acting-authority")
    await startJobExecutionRun("outbound:test")
    const db = getDb()
    await expect(
      db.transaction("rw", jobExecutionTables(db), async () => {
        await settleJobExecutionInsideTransaction(db, "outbound:test", "completed")
        throw new Error("owner write failed")
      })
    ).rejects.toThrow("owner write failed")
    expect(await getExecutionRun("execution:job:outbound:test")).toMatchObject({
      status: "running",
    })
    await db.transaction("rw", jobExecutionTables(db), async () => {
      await settleJobExecutionInsideTransaction(db, "outbound:test", "cancelled")
      await settleJobExecutionInsideTransaction(db, "outbound:test", "completed")
    })
    expect(await getExecutionRun("execution:job:outbound:test")).toMatchObject({
      status: "cancelled",
    })
    expect(
      (await listExecutionRunEvents("execution:job:outbound:test")).filter(
        (event) => event.type === "run.cancelled"
      )
    ).toHaveLength(1)
  })

  it("does not reconcile a remote job summary without the local creation journal", async () => {
    const { startJobExecutionRun } = await import("@/lib/execution/acting-authority")
    const local = await startJobExecutionRun("outbound:local")
    const id = "execution:job:outbound:remote"
    await createExecutionRun({ ...local, id, sourceId: "outbound:remote" })
    const db = getDb()
    await db.transaction("rw", jobExecutionTables(db), () =>
      settleJobExecutionInsideTransaction(db, "outbound:remote", "cancelled")
    )
    expect(await getExecutionRun(id)).toMatchObject({ status: "running" })
    expect(await listExecutionRunEvents(id)).toEqual([])
  })

  it("inherits recorded parent identity and meets child authority without changing legacy creation", async () => {
    const parent: ExecutionRun = {
      id: "parent",
      kind: "job",
      sourceId: "parent",
      title: "Parent",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
      actingIdentity: {
        schemaVersion: 1,
        rootRunId: "parent",
        lane: "legacy",
        trigger: "local",
        requesters: [{ kind: "local-person" }],
        authorityRevision: 2,
      },
      authority: {
        schemaVersion: 1,
        permissionMode: "default",
        maxTurns: 4,
      },
    }
    await createExecutionRun(parent)
    const child = await createExecutionRun({
      ...parent,
      id: "child",
      parentRunId: "parent",
      actingIdentity: {
        schemaVersion: 1,
        lane: "legacy",
        trigger: "child",
        requesters: [],
        authorityRevision: 0,
      },
      authority: { schemaVersion: 1, permissionMode: "plan", maxTurns: 8 },
    })
    expect(child.actingIdentity).toEqual(parent.actingIdentity)
    expect(child.authority).toEqual({
      ...parent.authority,
      caps: "explicit-v1",
      permissionMode: "plan",
    })
    expect(await getExecutionRun("parent")).toEqual({
      ...parent,
      authority: { ...parent.authority, caps: "explicit-v1" },
    })
  })

  it("does not replace an established fixed identity or lower revision when adopting a run", async () => {
    const base: ExecutionRun = {
      id: "adopt-parent",
      kind: "delegation",
      sourceId: "parent",
      title: "Parent",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
      actingIdentity: {
        schemaVersion: 1,
        lane: "legacy",
        trigger: "requester",
        requesters: [],
        authorityRevision: 0,
      },
      authority: { schemaVersion: 1, permissionMode: "plan" },
    }
    await createExecutionRun(base)
    const identity = {
      ...base.actingIdentity!,
      trigger: "local" as const,
      requesters: [{ kind: "local-person" as const }],
      authorityRevision: 3,
    }
    await createExecutionRun({
      ...base,
      id: "adopt-child",
      actingIdentity: identity,
      authority: { schemaVersion: 1, permissionMode: "default" },
    })
    await expect(adoptExecutionRun("adopt-child", base.id)).rejects.toMatchObject({
      reason: "unsupported_authority",
    })
    expect((await getExecutionRun("adopt-child"))?.parentRunId).toBeUndefined()
    await getDb().executionRuns.update("adopt-child", { status: "queued" })
    expect(await adoptExecutionRun("adopt-child", base.id)).toBe(true)
    expect((await getExecutionRun("adopt-child"))?.actingIdentity).toEqual(identity)
    expect((await getExecutionRun("adopt-child"))?.authority?.permissionMode).toBe("plan")
  })

  const listingCases: { query: ExecutionRunQuery; ids: string[] }[] = [
    { query: { sessionId: "selected" }, ids: ["b", "a", "zero", "negative"] },
    { query: { sessionId: "selected", limit: 1 }, ids: ["b"] },
    { query: { sessionId: "selected", limit: 0 }, ids: ["b"] },
    { query: { sessionId: "selected", limit: -1 }, ids: ["b"] },
    { query: { sessionId: "selected", limit: Infinity }, ids: ["b", "a", "zero", "negative"] },
    { query: { sessionId: "selected", statuses: ["running"], limit: 1 }, ids: ["a"] },
    { query: { sessionId: "selected", kinds: ["goal"] }, ids: ["zero"] },
    { query: { sessionId: "selected", projectId: "p2" }, ids: ["negative"] },
    { query: { sessionId: "selected", kinds: ["goal"], statuses: ["completed"] }, ids: [] },
    { query: { sessionId: "selected", kinds: [] }, ids: [] },
    { query: { sessionId: "selected", statuses: [] }, ids: [] },
    { query: { sessionId: "missing" }, ids: [] },
    { query: { sessionId: "", limit: 2 }, ids: ["other", "unscoped"] },
    { query: { limit: 2 }, ids: ["other", "unscoped"] },
  ]

  it.each(listingCases)(
    "preserves execution listing semantics for $query",
    async ({ query, ids }) => {
      const base: ExecutionRun = {
        id: "a",
        kind: "agent-turn",
        sourceId: "source",
        title: "Complete payload",
        sessionId: "selected",
        projectId: "p1",
        status: "running",
        currentRevision: 0,
        startedAt: 1,
        updatedAt: 20,
      }
      await getDb().executionRuns.bulkPut([
        base,
        { ...base, id: "b", status: "completed" },
        { ...base, id: "zero", kind: "goal", updatedAt: 0 },
        { ...base, id: "negative", projectId: "p2", updatedAt: -1 },
        { ...base, id: "other", sessionId: "other", updatedAt: 50 },
        { ...base, id: "unscoped", sessionId: undefined, updatedAt: 40 },
        { ...base, id: "missing-time", updatedAt: undefined } as unknown as ExecutionRun,
      ])
      const result = await listExecutionRuns(query)
      expect(result.map((row) => row.id)).toEqual(ids)
      expect(result.every((row) => row.title === "Complete payload")).toBe(true)
    }
  )

  it.each(["create", "binding", "append", "appendBatch"] as const)(
    "does not retry %s into another account or target database",
    async (operation) => {
      const initial = getDb()
      let replacement: schema.CogniaDB | undefined
      const abortFirstAttempt = () => {
        schema.activateAccountDatabase("acct_journal_retry_test", "other-target")
        replacement = getDb()
        return Promise.reject(new Dexie.DatabaseClosedError("schema closed"))
      }
      const run: ExecutionRun = {
        id: "scope-run",
        kind: "goal",
        sourceId: "goal-1",
        title: "Private title",
        status: "queued",
        currentRevision: 0,
        startedAt: 1,
        updatedAt: 1,
      }
      const event = {
        type: "run.started" as const,
        ts: 1,
        visibility: "summary" as const,
        payload: {},
      }
      let firstAttempt: jest.SpyInstance
      let result: Promise<unknown>
      if (operation === "create") {
        firstAttempt = jest
          .spyOn(initial.executionRuns, "add")
          .mockImplementationOnce(abortFirstAttempt as never)
        result = createExecutionRun(run)
      } else if (operation === "binding") {
        firstAttempt = jest
          .spyOn(initial.executionRunBindings, "put")
          .mockImplementationOnce(abortFirstAttempt as never)
        result = putExecutionRunBinding({ id: "binding", runId: run.id } as Parameters<
          typeof putExecutionRunBinding
        >[0])
      } else {
        firstAttempt = jest
          .spyOn(initial, "transaction")
          .mockImplementationOnce(abortFirstAttempt as never)
        result =
          operation === "append"
            ? runEventJournal.append(run.id, event)
            : runEventJournal.appendBatch(run.id, [event])
      }
      try {
        await expect(result).rejects.toThrow("Execution journal database changed")
        expect(firstAttempt).toHaveBeenCalledTimes(1)
        expect(await replacement!.executionRuns.count()).toBe(0)
        expect(await replacement!.executionRunBindings.count()).toBe(0)
        expect(await replacement!.executionRunEvents.count()).toBe(0)
      } finally {
        firstAttempt.mockRestore()
        await replacement?.delete()
        schema.clearAccountDatabaseSelection()
      }
    }
  )

  it("retries a schema reopen in the same database namespace", async () => {
    const initial = getDb()
    let replacement: schema.CogniaDB | undefined
    const firstAttempt = jest.spyOn(initial.executionRuns, "add").mockImplementationOnce(() => {
      __resetDbForTesting()
      replacement = getDb()
      return Promise.reject(new Dexie.DatabaseClosedError("schema closed")) as never
    })
    const run: ExecutionRun = {
      id: "reopened-run",
      kind: "goal",
      sourceId: "goal-1",
      title: "Goal",
      status: "queued",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    }
    try {
      await expect(createExecutionRun(run)).resolves.toEqual(run)
      expect(await replacement!.executionRuns.get(run.id)).toEqual(run)
    } finally {
      firstAttempt.mockRestore()
      replacement?.close()
    }
  })

  it("never overwrites an existing immutable run during duplicate creation", async () => {
    const completed: ExecutionRun = {
      id: "duplicate-run",
      kind: "agent-turn",
      sourceId: "message-1",
      title: "Completed",
      status: "completed",
      currentRevision: 1,
      startedAt: 1,
      updatedAt: 2,
      endedAt: 2,
    }
    await createExecutionRun(completed)

    await expect(
      createExecutionRun({
        ...completed,
        title: "Reopened",
        status: "queued",
        currentRevision: 0,
        endedAt: undefined,
      })
    ).rejects.toBeDefined()
    expect(await getExecutionRun(completed.id)).toEqual(completed)
  })

  it("atomically assigns monotonic sequences and persists a replayable snapshot", async () => {
    await createExecutionRun({
      id: "run-journal",
      kind: "agent-turn",
      sourceId: "session-1:turn-1",
      sessionId: "session-1",
      title: "Research APIs",
      status: "running",
      startedAt: 1_000,
      updatedAt: 1_000,
      currentRevision: 0,
    })

    const first = await runEventJournal.append("run-journal", {
      type: "step.added",
      ts: 1_001,
      visibility: "summary",
      payload: { stepId: "search", title: "Search official docs" },
    })
    const second = await runEventJournal.append("run-journal", {
      type: "step.started",
      ts: 1_002,
      visibility: "summary",
      payload: { stepId: "search", title: "Search official docs" },
    })

    expect([first.seq, second.seq]).toEqual([1, 2])
    await expect(listExecutionRunEvents("run-journal")).resolves.toEqual([
      expect.objectContaining({ seq: 1, type: "step.added" }),
      expect.objectContaining({ seq: 2, type: "step.started" }),
    ])
    await expect(getExecutionRunSnapshot("run-journal")).resolves.toEqual(
      expect.objectContaining({
        revision: 2,
        activeSteps: [expect.objectContaining({ id: "search" })],
      })
    )
  })

  it("touches the notification projection work row in the same commit", async () => {
    // Commit-first: every journal append must raise the durable
    // `notificationProjectionWork` dirty-marker atomically — the projector
    // never learns of an event that isn't committed, and never misses one
    // that is.
    await createExecutionRun({
      id: "run-notify",
      kind: "agent-turn",
      sourceId: "session-1:turn-1",
      title: "Notify",
      status: "running",
      startedAt: 1_000,
      updatedAt: 1_000,
      currentRevision: 0,
    })

    await runEventJournal.append("run-notify", {
      type: "step.added",
      ts: 1_001,
      visibility: "summary",
      payload: { stepId: "s1" },
    })
    let work = await getDb()
      .notificationProjectionWork.where("subjectKey")
      .equals("run:run-notify")
      .first()
    expect(work?.desiredRunSeq).toBe(1)
    expect(work?.state).toBe("pending")

    // A second append raises the desired seq — a single touch per commit,
    // not one row per event.
    await runEventJournal.append("run-notify", {
      type: "step.started",
      ts: 1_002,
      visibility: "summary",
      payload: { stepId: "s1" },
    })
    work = await getDb()
      .notificationProjectionWork.where("subjectKey")
      .equals("run:run-notify")
      .first()
    expect(work?.desiredRunSeq).toBe(2)
    expect(await getDb().notificationProjectionWork.count()).toBe(1)
  })

  it("deduplicates a source event without consuming another sequence", async () => {
    await createExecutionRun({
      id: "run-dedupe",
      kind: "workflow",
      sourceId: "wf-run-1",
      title: "Workflow",
      status: "running",
      startedAt: 1_000,
      updatedAt: 1_000,
      currentRevision: 0,
    })
    const input = {
      type: "run.started" as const,
      ts: 1_001,
      visibility: "summary" as const,
      payload: {},
      sourceEventId: "wf-event-1",
    }

    const first = await runEventJournal.append("run-dedupe", input)
    const duplicate = await runEventJournal.append("run-dedupe", input)

    expect(duplicate.id).toBe(first.id)
    expect(await listExecutionRunEvents("run-dedupe")).toHaveLength(1)
    expect((await getDb().executionRuns.get("run-dedupe"))?.currentRevision).toBe(1)
  })

  it("rejects events for a run that does not exist", async () => {
    await expect(
      runEventJournal.append("missing-run", {
        type: "run.started",
        ts: 1,
        visibility: "summary",
        payload: {},
      })
    ).rejects.toThrow("Execution run not found: missing-run")
  })

  it("rolls a transaction-scoped batch back with its parent transaction", async () => {
    const run: ExecutionRun = {
      id: "parent-transaction-run",
      kind: "plan",
      sourceId: "plan-1",
      title: "Plan",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    }
    await createExecutionRun(run)
    const db = getDb()

    await expect(
      db.transaction(
        "rw",
        db.executionRuns,
        db.executionRunEvents,
        db.notificationProjectionWork,
        async () => {
          await appendRunEventsInsideTransaction(db, run.id, [
            semanticRunEvent("step.added", { stepId: "step-1" }, { ts: 2 }),
            semanticRunEvent("run.completed", {}, { ts: 3 }),
          ])
          throw new Error("Abort parent transaction")
        }
      )
    ).rejects.toThrow("Abort parent transaction")

    expect(await getExecutionRun(run.id)).toEqual(run)
    expect(await listExecutionRunEvents(run.id)).toEqual([])
    expect(await db.notificationProjectionWork.filter((row) => row.runId === run.id).count()).toBe(
      0
    )
  })

  it("keeps terminal runs immutable while preserving duplicate delivery idempotency", async () => {
    await createExecutionRun({
      id: "run-terminal",
      kind: "agent-turn",
      sourceId: "turn-terminal",
      title: "Terminal",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    const completed = semanticRunEvent("run.completed", {}, { sourceEventId: "completed" })
    const first = await runEventJournal.append("run-terminal", completed)
    await expect(runEventJournal.append("run-terminal", completed)).resolves.toEqual(first)
    await expect(
      runEventJournal.append("run-terminal", semanticRunEvent("step.added", { stepId: "late" }))
    ).rejects.toThrow("Execution run is terminal: run-terminal")
  })

  it("queries the canonical run table and hides private events by default", async () => {
    await createExecutionRun({
      id: "run-query",
      kind: "goal",
      sourceId: "goal-query",
      projectId: "project-a",
      title: "Query",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await runEventJournal.appendBatch("run-query", [
      semanticRunEvent("run.started", {}, { visibility: "summary", sourceEventId: "public" }),
      semanticRunEvent(
        "step.progress",
        { detail: "private" },
        { visibility: "private", sourceEventId: "private" }
      ),
    ])

    await expect(
      listExecutionRuns({ kinds: ["goal"], projectId: "project-a", limit: 10 })
    ).resolves.toEqual([expect.objectContaining({ id: "run-query" })])
    await expect(listVisibleExecutionRunEvents("run-query")).resolves.toHaveLength(1)
    await expect(listVisibleExecutionRunEvents("run-query", true)).resolves.toHaveLength(2)
  })

  it("appends a batch sequentially and keeps explicit ids idempotent", async () => {
    await createExecutionRun({
      id: "run-batch",
      kind: "workflow",
      sourceId: "workflow-batch",
      projectId: "project-a",
      title: "Batch",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    const inputs = [
      semanticRunEvent("run.started", {}, { ts: 2 }),
      {
        id: "explicit-step",
        type: "step.added" as const,
        ts: 3,
        visibility: "detail" as const,
        payload: { stepId: "step-a", title: "Step A" },
      },
    ]

    const first = await runEventJournal.appendBatch("run-batch", inputs)
    const duplicate = await runEventJournal.appendBatch("run-batch", [inputs[1]])

    expect(first.map((event) => event.seq)).toEqual([1, 2])
    expect(first.every((event) => event.projectId === "project-a")).toBe(true)
    expect(duplicate[0]).toEqual(first[1])
    expect(await runEventJournal.replay("run-batch")).toHaveLength(2)
  })

  it("loads batch history once while preserving mixed duplicate deliveries", async () => {
    const db = getDb()
    await createExecutionRun({
      id: "batch-history",
      kind: "workflow",
      sourceId: "workflow-history",
      title: "History",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    const oldInput = semanticRunEvent("run.started", {}, { ts: 2, sourceEventId: "old" })
    const oldEvent = await runEventJournal.append("batch-history", oldInput)
    const explicit = {
      ...semanticRunEvent("step.added", { stepId: "a" }, { ts: 3 }),
      id: "explicit-new",
    }
    const sourced = semanticRunEvent(
      "step.started",
      { stepId: "a" },
      { ts: 4, sourceEventId: "new" }
    )
    const historyReads = jest.spyOn(db.executionRunEvents, "where")
    let appended: RunEvent[]
    try {
      appended = await runEventJournal.appendBatch("batch-history", [
        oldInput,
        explicit,
        explicit,
        sourced,
        sourced,
      ])
      expect(historyReads).toHaveBeenCalledTimes(1)
    } finally {
      historyReads.mockRestore()
    }
    expect(appended!.map((event) => event.seq)).toEqual([1, 2, 2, 3, 3])
    expect(appended![0]).toEqual(oldEvent)
    expect(appended![1]).toEqual(appended![2])
    expect(appended![3]).toEqual(appended![4])
    const run = (await getExecutionRun("batch-history"))!
    const replay = await runEventJournal.replay(run.id)
    expect(run.latestSnapshot).toEqual(reduceRunEvents({ ...run, currentRevision: 0 }, replay))
    expect(
      (await db.notificationProjectionWork.where("subjectKey").equals(`run:${run.id}`).first())
        ?.desiredRunSeq
    ).toBe(3)
  })

  it("rolls back a terminal mid-batch and discards its cached history", async () => {
    const db = getDb()
    await createExecutionRun({
      id: "batch-rollback",
      kind: "workflow",
      sourceId: "workflow-rollback",
      title: "Rollback",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await runEventJournal.append("batch-rollback", semanticRunEvent("run.started", {}, { ts: 2 }))
    const beforeRun = await getExecutionRun("batch-rollback")
    const beforeEvents = await runEventJournal.replay("batch-rollback")
    const beforeWork = await db.notificationProjectionWork.toArray()
    await expect(
      runEventJournal.appendBatch("batch-rollback", [
        semanticRunEvent("step.added", { stepId: "a" }, { ts: 3 }),
        semanticRunEvent("run.completed", { summary: "Done" }, { ts: 4 }),
        semanticRunEvent("step.started", { stepId: "a" }, { ts: 5 }),
      ])
    ).rejects.toThrow("Execution run is terminal")
    expect(await getExecutionRun("batch-rollback")).toEqual(beforeRun)
    expect(await runEventJournal.replay("batch-rollback")).toEqual(beforeEvents)
    expect(await db.notificationProjectionWork.toArray()).toEqual(beforeWork)
    const completed = semanticRunEvent("run.completed", {}, { ts: 7, sourceEventId: "completed" })
    const retry = await runEventJournal.appendBatch("batch-rollback", [
      semanticRunEvent("step.added", { stepId: "b" }, { ts: 6 }),
      completed,
      completed,
    ])
    expect(retry.map((event) => event.seq)).toEqual([2, 3, 3])
    expect((await getExecutionRun("batch-rollback"))?.latestSnapshot?.revision).toBe(3)
  })

  it("keeps canonical primary-key order when legacy history has a sequence gap and conflict", async () => {
    const db = getDb()
    await createExecutionRun({
      id: "batch-legacy",
      kind: "workflow",
      sourceId: "workflow-legacy",
      title: "Legacy",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    await db.executionRunEvents.bulkPut([
      {
        id: "y-legacy",
        runId: "batch-legacy",
        seq: 3,
        ts: 9,
        type: "run.waiting",
        visibility: "summary",
        payload: {},
      },
      {
        id: "z-legacy",
        runId: "batch-legacy",
        seq: 3,
        ts: 10,
        type: "run.paused",
        visibility: "summary",
        payload: {},
      },
    ])
    const events = await runEventJournal.appendBatch("batch-legacy", [
      { ...semanticRunEvent("run.started", {}, { ts: 2 }), id: "new-first" },
      { ...semanticRunEvent("step.added", { stepId: "a" }, { ts: 3 }), id: "new-second" },
      { ...semanticRunEvent("step.started", { stepId: "a" }, { ts: 4 }), id: "a-new-third" },
    ])
    const run = (await getExecutionRun("batch-legacy"))!
    const replay = await runEventJournal.replay(run.id)
    expect(events.map((event) => event.seq)).toEqual([1, 2, 4])
    expect(run.latestSnapshot).toEqual(reduceRunEvents({ ...run, currentRevision: 0 }, replay))
    expect(run.status).toBe("waiting")
  })

  it("rebuilds batch history after a retried transaction abort", async () => {
    const db = getDb()
    await createExecutionRun({
      id: "batch-reopen",
      kind: "workflow",
      sourceId: "workflow-reopen",
      title: "Reopen",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
    const originalUpdate = db.executionRuns.update.bind(db.executionRuns)
    let attempts = 0
    const update = jest.spyOn(db.executionRuns, "update").mockImplementation((...args) => {
      if (++attempts === 2)
        return Promise.reject(new Dexie.DatabaseClosedError("schema closed")) as never
      return originalUpdate(...args)
    })
    try {
      const inputs = [
        { ...semanticRunEvent("run.started", {}, { ts: 2 }), id: "retry-start" },
        { ...semanticRunEvent("step.added", { stepId: "a" }, { ts: 3 }), id: "retry-step" },
      ]
      const appended = await runEventJournal.appendBatch("batch-reopen", inputs)
      expect(appended.map((event) => event.seq)).toEqual([1, 2])
      const replay = await runEventJournal.replay("batch-reopen")
      expect(replay.map((event) => event.id)).toEqual(["retry-start", "retry-step"])
      const run = (await getExecutionRun("batch-reopen"))!
      expect(run.latestSnapshot).toEqual(reduceRunEvents({ ...run, currentRevision: 0 }, replay))
      expect(attempts).toBe(4)
    } finally {
      update.mockRestore()
    }
  })

  it("redacts sensitive strings before they enter the durable journal", async () => {
    await createExecutionRun({
      id: "run-redaction",
      kind: "agent-turn",
      sourceId: "turn-redaction",
      title: "Agent",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })

    await runEventJournal.append("run-redaction", {
      type: "tool.completed",
      ts: 2,
      visibility: "summary",
      payload: { summary: "Contact alice@example.com", nested: { value: "13800138000" } },
    })

    const persisted = JSON.stringify(await listExecutionRunEvents("run-redaction"))
    expect(persisted).not.toContain("alice@example.com")
    expect(persisted).not.toContain("13800138000")
  })

  it("persists presentation cursor state independently from the run journal", async () => {
    await createExecutionRunBinding({
      id: "binding-1",
      runId: "run-1",
      adapterId: "lark-1",
      conversationKey: "lark:lark-1:chat-1",
      status: "active",
      deliveryMode: "native",
      lastProjectedRevision: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    await updateExecutionRunBinding("binding-1", {
      platformMessageId: "message-1",
      presentationState: { cardId: "card-1", sequence: 2 },
      lastProjectedRevision: 3,
      updatedAt: 4,
    })

    expect(await getExecutionRunBinding("binding-1")).toMatchObject({
      platformMessageId: "message-1",
      presentationState: { cardId: "card-1", sequence: 2 },
      lastProjectedRevision: 3,
    })
  })

  it("stamps updatedAt on a binding patch that omits it, so the sync cursor moves", async () => {
    await createExecutionRunBinding({
      id: "binding-stamp",
      runId: "run-1",
      adapterId: "lark-1",
      conversationKey: "lark:lark-1:chat-1",
      status: "active",
      deliveryMode: "native",
      lastProjectedRevision: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(4_242)
    try {
      await updateExecutionRunBinding("binding-stamp", { status: "finished" })
    } finally {
      nowSpy.mockRestore()
    }
    expect(await getExecutionRunBinding("binding-stamp")).toMatchObject({
      status: "finished",
      updatedAt: 4_242,
    })
    // An explicit stamp is kept as given.
    await updateExecutionRunBinding("binding-stamp", { status: "disabled", updatedAt: 9 })
    expect((await getExecutionRunBinding("binding-stamp"))?.updatedAt).toBe(9)
  })

  it("puts and lists bindings without duplicating their durable identity", async () => {
    const binding = {
      id: "binding-put",
      runId: "run-put",
      adapterId: "lark-1",
      conversationKey: "lark:lark-1:chat-1",
      status: "active" as const,
      deliveryMode: "native" as const,
      lastProjectedRevision: 0,
      createdAt: 1,
      updatedAt: 1,
    }

    await putExecutionRunBinding(binding)
    await putExecutionRunBinding({ ...binding, lastProjectedRevision: 2, updatedAt: 2 })

    expect(await listExecutionRunBindings(binding.runId)).toEqual([
      expect.objectContaining({ id: binding.id, lastProjectedRevision: 2 }),
    ])
  })

  it("returns the persisted run and applies semantic event defaults and overrides", async () => {
    const run = {
      id: "run-get",
      kind: "agent-turn" as const,
      sourceId: "turn-get",
      title: "Get",
      status: "running" as const,
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    }
    await createExecutionRun(run)

    expect(await getExecutionRun(run.id)).toEqual(run)
    expect(semanticRunEvent("run.started", {}).visibility).toBe("summary")
    expect(
      semanticRunEvent(
        "run.started",
        {},
        {
          ts: 42,
          visibility: "private",
          sourceEventId: "source-42",
        }
      )
    ).toMatchObject({ ts: 42, visibility: "private", sourceEventId: "source-42" })
  })

  it("T005 retains the events of a live replacement queued during terminal retention", async () => {
    const db = getDb()
    const old: ExecutionRun = {
      id: "old",
      kind: "agent-turn",
      sourceId: "turn",
      title: "Before",
      status: "completed",
      currentRevision: 1,
      startedAt: 1,
      endedAt: 2,
      updatedAt: 2,
    }
    await db.executionRuns.add(old)
    let replacement: Promise<unknown> | undefined
    const replaceOnRead = (run: ExecutionRun) => {
      if (!replacement && run.id === old.id) {
        replacement = Dexie.ignoreTransaction(() =>
          db.transaction("rw", db.executionRuns, db.executionRunEvents, async () => {
            await db.executionRuns.put({ ...run, status: "running", endedAt: undefined })
            await db.executionRunEvents.add({
              id: "fresh-event",
              runId: old.id,
              seq: 1,
              type: "run.started",
              ts: Date.now(),
              visibility: "summary",
              payload: {},
            })
          })
        )
      }
      return run
    }
    db.executionRuns.hook("reading", replaceOnRead)
    try {
      const deleted = await sweepExecutionRunEventRetention()
      expect(replacement).toBeDefined()
      await replacement
      expect(deleted).toBe(0)
      expect(await db.executionRunEvents.get("fresh-event")).toBeDefined()
    } finally {
      db.executionRuns.hook("reading").unsubscribe(replaceOnRead)
    }
  })

  it("removes semantic events 30 days after terminal state while preserving the run snapshot", async () => {
    const old = Date.now() - 31 * 24 * 60 * 60 * 1_000
    await createExecutionRun({
      id: "old-run",
      kind: "agent-turn",
      sourceId: "old-turn",
      title: "Old run",
      status: "running",
      currentRevision: 0,
      startedAt: old - 1,
      updatedAt: old - 1,
    })
    await runEventJournal.append("old-run", {
      type: "run.completed",
      ts: old,
      visibility: "summary",
      payload: { summary: "done" },
    })

    expect(await sweepExecutionRunEventRetention()).toBe(1)
    expect(await listExecutionRunEvents("old-run")).toHaveLength(0)
    expect(await getExecutionRunSnapshot("old-run")).toMatchObject({ status: "completed" })
  })
})

describe("tenant service-data observation throttle", () => {
  const dbFixture = createRecreatedDbTestFixture({ seeded: false })
  beforeAll(dbFixture.initialize)
  afterAll(dbFixture.dispose)
  beforeEach(dbFixture.restore)

  it("serializes duplicates per run/path over a rolling minute without changing run control", async () => {
    const run: ExecutionRun = {
      id: "tenant-run",
      kind: "agent-turn",
      sourceId: "turn",
      sessionId: "session",
      title: "Test",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    }
    await createExecutionRun(run)
    await createExecutionRun({ ...run, id: "another-run" })
    const clock = jest.spyOn(Date, "now").mockReturnValue(100_000)
    const payload = {
      mode: "observe",
      operation: "tenant-service-data",
      adapterId: "adapter",
      path: "/contact/v3/users?email=alice@example.com",
    }
    const options = { throttleMs: 60_000 }
    try {
      const events = await Promise.all(
        Array.from({ length: 8 }, () => appendRunObservation(run.id, payload, options))
      )
      expect(events.filter(Boolean)).toHaveLength(1)
      clock.mockReturnValue(159_999)
      expect(
        await appendRunObservation(run.id, { ...payload, adapterId: "other" }, options)
      ).toBeUndefined()
      expect(
        await appendRunObservation(run.id, { ...payload, path: "/im/v1/chats" }, options)
      ).toBeDefined()
      expect(await appendRunObservation("another-run", payload, options)).toBeDefined()
      clock.mockReturnValue(160_000)
      expect(await appendRunObservation(run.id, payload, options)).toBeDefined()
      expect(await getExecutionRun(run.id)).toEqual(run)
      expect(await listVisibleExecutionRunEvents(run.id)).toEqual([])
      expect(await getDb().notificationProjectionWork.count()).toBe(0)
      expect(await listExecutionRunEvents(run.id)).toHaveLength(3)
    } finally {
      clock.mockRestore()
    }
  })
})

it("refuses prospective adoption into a run's own descendant without mutating either row", async () => {
  const root = {
    id: "cycle-root",
    kind: "agent-turn" as const,
    sourceId: "root",
    title: "root",
    status: "queued" as const,
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
  }
  await createExecutionRun(root)
  await createExecutionRun({ ...root, id: "cycle-child", parentRunId: root.id })
  await expect(adoptExecutionRun(root.id, "cycle-child")).rejects.toMatchObject({
    reason: "authority_unavailable",
    message: expect.stringContaining("prospective adoption cycle"),
  })
  expect((await getExecutionRun(root.id))?.parentRunId).toBeUndefined()
  expect((await getExecutionRun("cycle-child"))?.parentRunId).toBe(root.id)
})

it("does not promote an adopted pre-upgrade row's observed surface into explicit caps", async () => {
  const base: ExecutionRun = {
    id: "legacy-adoption-parent",
    kind: "agent-turn",
    sourceId: "parent",
    title: "parent",
    status: "queued",
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
  }
  await createExecutionRun(base)
  await getDb().executionRuns.put({
    ...base,
    id: "legacy-adoption-child",
    sourceId: "child",
    authority: {
      schemaVersion: 1,
      permissionMode: "plan",
      maxTurns: 1,
      mcpServers: { only: ["old-name"] },
    },
  })
  await adoptExecutionRun("legacy-adoption-child", base.id)
  expect(await listExecutionRunEvents("legacy-adoption-child")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        payload: expect.objectContaining({ operation: "legacy_authority_observed" }),
      }),
    ])
  )
  const { resolveRunAuthority } = await import("@/lib/execution/run-authority")
  expect(
    (await resolveRunAuthority({ parentRunId: "legacy-adoption-child" })).authority
  ).toBeUndefined()
})

test("isCurrentProcessInterruptClaim distinguishes live claims from a previous process's (B04)", async () => {
  const { claimExecutionRunInterrupt, isCurrentProcessInterruptClaim } =
    await import("./execution-runs")
  await getDb().executionRunInterrupts.put({
    id: "int-owner-check",
    runId: "run-owner-check",
    type: "tool_approval",
    status: "pending",
    title: "Run tool",
    createdAt: 100,
    expiresAt: 10_000,
  } as never)
  const claimed = await claimExecutionRunInterrupt("run-owner-check", "int-owner-check", {
    token: "tok-1",
    action: "approve",
    at: 200,
  })
  expect("interrupt" in claimed).toBe(true)
  if ("interrupt" in claimed) {
    expect(isCurrentProcessInterruptClaim(claimed.interrupt.decidingClaim)).toBe(true)
  }
  expect(
    isCurrentProcessInterruptClaim({
      token: "tok-old",
      ownerId: "dead-process-id",
      action: "approve",
      at: 200,
    })
  ).toBe(false)
  expect(isCurrentProcessInterruptClaim(undefined)).toBe(false)
})
