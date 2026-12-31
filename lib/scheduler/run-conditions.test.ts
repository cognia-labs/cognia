/** @jest-environment node */

jest.mock("./archived-workspace-gate", () => ({ taskWorkspaceIds: jest.fn(async () => ["ws"]) }))

import type { ScheduledTask, TaskRunCondition } from "@/types/scheduler"

import {
  checkRunConditions,
  isConditionSkip,
  isUndecided,
  omitUndecided,
  type RunConditionReaders,
} from "./run-conditions"

const HEAD = "aaaaaaaabbbbbbbb"
const COMMITS: TaskRunCondition = { kind: "new-commits" }
const ISSUES: TaskRunCondition = { kind: "matching-issues", viewId: "assigned" }

function task(conditions?: TaskRunCondition[], seenCommit?: string): ScheduledTask {
  return {
    id: "t",
    name: "Nightly",
    config: { conditions },
    ...(seenCommit ? { conditionState: { seenCommit } } : {}),
  } as unknown as ScheduledTask
}

function readers(patch: Partial<RunConditionReaders> = {}): RunConditionReaders {
  return {
    workspaceOf: async () => "ws",
    newCommits: jest.fn(async () => ({ head: HEAD, fresh: true })),
    matchingIssues: jest.fn(async () => true),
    ...patch,
  }
}

const never = () => new Promise<never>(() => undefined)

describe("checkRunConditions", () => {
  it("reads nothing for a task without conditions", async () => {
    const all = readers()
    await expect(checkRunConditions(task(), { readers: all })).resolves.toEqual({})
    await expect(checkRunConditions(task([]), { readers: all })).resolves.toEqual({})
    expect(all.newCommits).not.toHaveBeenCalled()
  })

  it("lets the run go when every condition holds, and says which commit it saw", async () => {
    const all = readers()
    await expect(
      checkRunConditions(task([COMMITS, ISSUES], "old"), { readers: all })
    ).resolves.toEqual({ observedCommit: HEAD })
    expect(all.newCommits).toHaveBeenCalledWith("ws", "old")
    expect(all.matchingIssues).toHaveBeenCalledWith("ws", ISSUES)
  })

  it("names what did not change", async () => {
    await expect(
      checkRunConditions(task([COMMITS], HEAD), {
        readers: readers({ newCommits: async () => ({ head: HEAD, fresh: false }) }),
      })
    ).resolves.toEqual({
      observedCommit: HEAD,
      skip: { reason: "no-new-commits", message: expect.stringContaining("aaaaaaa") },
    })
    await expect(
      checkRunConditions(task([ISSUES]), {
        readers: readers({ matchingIssues: async () => false }),
      })
    ).resolves.toMatchObject({ skip: { reason: "no-matching-issues" } })
  })

  it("does not call an unreadable repository an unchanged one", async () => {
    const { skip } = await checkRunConditions(task([COMMITS]), {
      readers: readers({ newCommits: () => Promise.reject(new Error("not a repository")) }),
    })
    expect(skip).toEqual({
      reason: "condition-unknown",
      message: "Skipped: could not tell whether the workspace has new commits (not a repository)",
    })
    expect(isUndecided(skip?.reason)).toBe(true)
  })

  it("says so when reading took too long", async () => {
    const { skip } = await checkRunConditions(task([ISSUES]), {
      readers: readers({ matchingIssues: never }),
      timeoutMs: 5,
    })
    expect(skip).toMatchObject({ reason: "condition-timeout" })
    expect(isUndecided(skip?.reason)).toBe(true)
  })

  it("cannot tell for a task that names no workspace", async () => {
    await expect(
      checkRunConditions(task([ISSUES]), {
        readers: readers({ workspaceOf: async () => undefined }),
      })
    ).resolves.toMatchObject({
      skip: { reason: "condition-unknown", message: expect.stringContaining("no workspace") },
    })
  })

  it("takes a clear no over a condition nobody could read, in either order", async () => {
    const mixed = readers({
      newCommits: () => Promise.reject(new Error("locked")),
      matchingIssues: async () => false,
    })
    for (const conditions of [
      [COMMITS, ISSUES],
      [ISSUES, COMMITS],
    ])
      await expect(checkRunConditions(task(conditions), { readers: mixed })).resolves.toEqual({
        skip: { reason: "no-matching-issues", message: expect.any(String) },
      })
  })

  it("still notes the commit for a start that goes ahead regardless, and asks nothing else", async () => {
    const all = readers({ newCommits: async () => ({ head: HEAD, fresh: false }) })
    await expect(
      checkRunConditions(task([COMMITS, ISSUES], HEAD), { asked: false, readers: all })
    ).resolves.toEqual({ observedCommit: HEAD })
    expect(all.matchingIssues).not.toHaveBeenCalled()
    await expect(
      checkRunConditions(task([COMMITS]), {
        asked: false,
        readers: readers({ newCommits: () => Promise.reject(new Error("gone")) }),
      })
    ).resolves.toEqual({})
  })
})

it("knows its own reasons and no others", () => {
  expect(isConditionSkip("no-new-commits")).toBe(true)
  expect(isConditionSkip("overlap-skipped")).toBe(false)
  expect(isConditionSkip(undefined)).toBe(false)
  expect(isUndecided("no-new-commits")).toBe(false)
})

it("starts the count again without forgetting the commit", () => {
  expect(omitUndecided({ seenCommit: HEAD, undecided: 2 })).toEqual({ seenCommit: HEAD })
  expect(omitUndecided({ undecided: 2 })).toBeUndefined()
  const settled = { seenCommit: HEAD }
  expect(omitUndecided(settled)).toBe(settled)
})
