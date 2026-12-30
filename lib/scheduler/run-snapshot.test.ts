import type { TaskExecution } from "@/types/scheduler"
import { RunSnapshotPages, applyRunDelta, selectRunWindow, requestRunReceipt } from "./run-snapshot"

function run(id: string, ms: number): TaskExecution {
  return {
    id,
    taskId: "task",
    taskName: "name",
    taskType: "test",
    startedAt: new Date(ms),
    logs: [],
    retryAttempt: 0,
    status: "running",
  }
}

it("serves stable pages through a concurrent write and a minimal subsequent delta", () => {
  const pages = new RunSnapshotPages()
  const rows = Array.from({ length: 401 }, (_, n) => run("r" + n, 1000 - n))
  const initial = pages.begin(rows)
  expect(initial.rows).toEqual(rows.slice(0, 200))
  const updated = [run("new", 1001), ...rows.slice(0, 399)]
  const change = pages.begin(updated, initial.revision)
  const next = pages.continue(initial.revision, initial.nextOffset!)
  const last = pages.continue(initial.revision, next.nextOffset!)
  expect([...initial.rows, ...next.rows, ...last.rows]).toEqual(rows)
  expect(last.nextOffset).toBeUndefined()
  expect(change.rows).toEqual([updated[0]])
  expect(change.removedIds).toEqual(["r399", "r400"])
  expect(applyRunDelta(rows, change.rows, change.removedIds)).toEqual(updated)
  const stable = pages.begin(updated, change.revision)
  expect(stable).toMatchObject({
    revision: change.revision,
    baseRevision: change.revision,
    rows: [],
  })
  expect(applyRunDelta(updated, stable.rows, stable.removedIds)).toBe(updated)
})

it("never merges independent client history with an unknown cursor", () => {
  const pages = new RunSnapshotPages()
  const rows = [run("a", 10)]
  const batch = pages.begin(rows, "unknown")
  expect(batch.baseRevision).toBeUndefined()
  expect(batch.rows).toEqual(rows)
  expect(() => pages.continue("unknown", 200)).toThrow()
})

it("keeps the current per-source tail and a wider time window", () => {
  const rows = [
    run("b", 10),
    run("a", 10),
    run("past", 8),
    { ...run("p", 5), taskType: "plugin" as const },
  ]
  expect(selectRunWindow(rows, 1, 10)).toEqual([rows[0], rows[1], rows[3]])
  expect(selectRunWindow(rows, 1, 11)).toEqual([rows[0], rows[3]])
})

it("keeps the accepted receipt stable when the executor settles later", async () => {
  const row = run("run", 1)
  const receipt = await requestRunReceipt(async (accept) => {
    accept(row)
    row.status = "failed"
    row.logs.push({ timestamp: new Date(2), level: "error", message: "late failure", id: "log" })
    return row
  })
  expect(receipt).toMatchObject({ id: "run", status: "running", logs: [] })
  await expect(requestRunReceipt(async () => null)).resolves.toBeNull()
  await expect(
    requestRunReceipt(async () => {
      throw new Error("not admitted")
    })
  ).rejects.toThrow("not admitted")
})

it("T062 distinguishes refusal from failure after a plugin received its receipt", async () => {
  const afterAcceptance = jest.fn()
  const failure = new Error("handler failed")
  await expect(
    requestRunReceipt(async () => {
      throw failure
    }, afterAcceptance)
  ).rejects.toBe(failure)
  expect(afterAcceptance).not.toHaveBeenCalled()
  const receipt = await requestRunReceipt(async (accept) => {
    accept(run("accepted", 1))
    throw failure
  }, afterAcceptance)
  expect(receipt?.id).toBe("accepted")
  expect(afterAcceptance).toHaveBeenCalledTimes(1)
  expect(afterAcceptance).toHaveBeenCalledWith(failure)
})
