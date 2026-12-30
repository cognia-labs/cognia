import { makeScheduledTask, makeTaskExecution } from "@/lib/storybook/fixtures/scheduler"
import {
  belongsToRetryChain,
  initialTaskRevisions,
  matchesTaskPrecondition,
  matchesRunRevision,
  matchesTaskVersion,
  reviewedTaskVersion,
  readRetryAttempts,
  retryChainRevision,
  sameActionTarget,
  taskActionTarget,
  taskOccurrenceTarget,
} from "./task-revision"

it("T130 compares row identity across refreshes even on rows without a definition revision", () => {
  const task = makeScheduledTask()
  const target = taskActionTarget(task)
  expect(sameActionTarget(target, taskActionTarget({ ...task }))).toBe(true)
  expect(sameActionTarget(undefined, undefined)).toBe(true)
  expect(sameActionTarget(undefined, target)).toBe(false)
  expect(matchesTaskPrecondition(task, target)).toBe(true)
  for (const replacement of [
    { ...task, createdAt: new Date(task.createdAt.getTime() + 1) },
    { ...task, definitionRevision: "v2" },
    { ...task, updatedAt: new Date(task.updatedAt.getTime() + 1) },
  ]) {
    expect(matchesTaskPrecondition(replacement, target)).toBe(false)
    expect(sameActionTarget(target, taskActionTarget(replacement))).toBe(false)
  }
})

it("T079 distinguishes occurrences even when the definition and update time are unchanged", () => {
  const task = makeScheduledTask({ nextRunAt: new Date("2030-01-01T00:00:00.000Z") })
  const target = taskOccurrenceTarget(task)
  expect(matchesTaskPrecondition(task, target)).toBe(true)
  expect(matchesTaskPrecondition({ ...task, nextRunAt: undefined }, target)).toBe(false)
  expect(
    matchesTaskPrecondition({ ...task, nextRunAt: new Date("2030-01-02T00:00:00.000Z") }, target)
  ).toBe(false)
  expect(
    matchesTaskPrecondition(task, taskOccurrenceTarget({ ...task, nextRunAt: undefined }))
  ).toBe(false)
})

it("binds retries to the physical first attempt and keeps legacy chains unversioned", () => {
  expect(retryChainRevision({ retryAttempt: 0, runRevision: "first" })).toBe("first")
  expect(
    retryChainRevision({ retryAttempt: 2, originRunRevision: "first", runRevision: "third" })
  ).toBe("first")
  expect(retryChainRevision({ retryAttempt: 1, runRevision: "second" })).toBeUndefined()
  expect(retryChainRevision({ retryAttempt: 0 })).toBeUndefined()
})

it("matches only prior runs belonging to the same task, root and physical revision", () => {
  const root = makeTaskExecution({ id: "original", runRevision: "first" })
  const retry = makeTaskExecution({
    id: "retry",
    retryAttempt: 1,
    runRevision: "second",
    originExecutionId: root.id,
    originRunRevision: root.runRevision,
  })
  const next = { ...retry, id: "next", retryAttempt: 2, runRevision: "third" }
  expect(belongsToRetryChain(root, next)).toBe(true)
  expect(belongsToRetryChain(retry, next)).toBe(true)
  expect(belongsToRetryChain(next, next)).toBe(false)
  expect(belongsToRetryChain({ ...root, taskId: "other" }, next)).toBe(false)
  expect(belongsToRetryChain({ ...root, id: "other" }, next)).toBe(false)
  expect(belongsToRetryChain({ ...retry, originRunRevision: "stale" }, next)).toBe(false)
  const legacy = { ...next, originRunRevision: undefined }
  expect(belongsToRetryChain({ ...root, runRevision: undefined }, legacy)).toBe(true)
  expect(belongsToRetryChain(root, legacy)).toBe(false)
  expect(belongsToRetryChain({ ...root, runRevision: undefined }, next)).toBe(false)
})

it("skips history on the first run and reads a single root by key on its first retry", async () => {
  const root = makeTaskExecution({ id: "root", runRevision: "first" })
  const history = {
    getExecution: jest.fn(async () => root),
    getTaskExecutions: jest.fn(async () => []),
  }
  const signal = new AbortController().signal
  expect(await readRetryAttempts(history, root, signal)).toEqual({ attempts: [], complete: true })
  expect(history.getExecution).not.toHaveBeenCalled()
  const retry = makeTaskExecution({
    retryAttempt: 1,
    originExecutionId: root.id,
    originRunRevision: root.runRevision,
  })
  expect(await readRetryAttempts(history, retry, signal)).toEqual({
    attempts: [root],
    complete: true,
  })
  expect(history.getExecution).toHaveBeenCalledWith(root.id, { expectedTaskId: root.taskId })
  expect(history.getTaskExecutions).not.toHaveBeenCalled()
})

it("follows the time and id cursor only until all earlier attempts have been found", async () => {
  const root = makeTaskExecution({ id: "root" })
  const retry = makeTaskExecution({
    id: "z-retry",
    originExecutionId: root.id,
    retryAttempt: 1,
    startedAt: root.startedAt,
  })
  const run = makeTaskExecution({ id: "current", originExecutionId: root.id, retryAttempt: 2 })
  const others = (prefix: string) =>
    Array.from({ length: 49 }, (_, i) =>
      makeTaskExecution({ id: prefix + (99 - i), startedAt: root.startedAt })
    )
  const page = [retry, ...others("side-")]
  const tail = page.at(-1)!
  const history = {
    getExecution: jest.fn(),
    getTaskExecutions: jest
      .fn(async () => [root, ...others("another-")])
      .mockResolvedValueOnce(page),
  }
  const signal = new AbortController().signal
  expect(await readRetryAttempts(history, run, signal)).toEqual({
    attempts: [retry, root],
    complete: true,
  })
  expect(history.getTaskExecutions).toHaveBeenCalledTimes(2)
  expect(history.getTaskExecutions).toHaveBeenLastCalledWith(
    run.taskId,
    50,
    tail.startedAt.toISOString(),
    tail.id
  )
})

it("T108 distinguishes an unbound request from an explicitly unversioned run", () => {
  expect(matchesRunRevision("new", undefined)).toBe(true)
  expect(matchesRunRevision("new", null)).toBe(false)
  expect(matchesRunRevision(undefined, null)).toBe(true)
  expect(matchesRunRevision("new", "old")).toBe(false)
  expect(matchesRunRevision("new", "new")).toBe(true)
})

it("T001 T033 compares the creation time of reviewed tasks even if update times coincide", () => {
  const task = makeScheduledTask()
  const current = reviewedTaskVersion(task)
  expect(matchesTaskVersion(current, current)).toBe(true)
  expect(matchesTaskVersion(current, { ...current, createdAt: undefined })).toBe(true)
  expect(
    matchesTaskVersion(current, {
      ...current,
      createdAt: new Date(task.createdAt.getTime() - 1).toISOString(),
    })
  ).toBe(false)
})

it("T033 associates only process-owning tasks with their birth revision", () => {
  expect(initialTaskRevisions("monitor", "a")).toMatchObject({
    definitionRevision: "a",
    processRevision: "a",
  })
  expect(initialTaskRevisions("background-command", "b").processRevision).toBe("b")
  expect(initialTaskRevisions("backup", "c").processRevision).toBeUndefined()
})
