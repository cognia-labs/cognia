import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

const rows = jest.fn(async (): Promise<unknown[]> => [])
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    executionRunBindings: { where: () => ({ equals: () => ({ toArray: () => rows() }) }) },
  }),
}))

import {
  cachedRunReader,
  listAllBindings,
  listLiveBindings,
  loadBoundRuns,
  matchesRunRef,
  mayActOnRun,
  runChoiceLines,
  runsOfCard,
  runsOfMessage,
  splitRunReference,
  uniqueRuns,
} from "./bound-runs"

const run = (id: string, over: Partial<ExecutionRun> = {}) =>
  ({ id, kind: "team", title: `Task ${id}`, status: "running", ...over }) as ExecutionRun
const sender = { id: "identity-1", remoteUserId: "ou-1" } as Parameters<typeof mayActOnRun>[1]

it("lists the live bindings newest first, and every one but the withdrawn for an old card", async () => {
  rows.mockResolvedValue([
    { runId: "a", status: "finished", updatedAt: 3, platformMessageId: "card-a" },
    { runId: "b", status: "active", updatedAt: 1 },
    { runId: "c", status: "degraded", updatedAt: 2, sourceMessageId: "om-c" },
    { runId: "d", status: "disabled", updatedAt: 9 },
  ])
  expect((await listLiveBindings("chat")).map((row) => row.runId)).toEqual(["c", "b"])
  expect((await listAllBindings("chat")).map((row) => row.runId)).toEqual(["a", "c", "b"])
})

it("splits a run reference off the argument", () => {
  expect(splitRunReference("run:x9 back to me")).toEqual({ runRef: "x9", rest: "back to me" })
  expect(splitRunReference("[run:a b] Title")).toEqual({ runRef: "a b", rest: "Title" })
  expect(splitRunReference("  Sam ")).toEqual({ rest: "Sam" })
  expect(matchesRunRef(run("execution:team:x9"), "x9")).toBe(true)
  expect(matchesRunRef(run("execution:team:ax9"), "x9")).toBe(false)
})

it("finds a quoted run by any of its cards, reading each run once", async () => {
  const getRun = jest.fn(async (id: string) => (id === "gone" ? undefined : run(id)))
  const entries = await loadBoundRuns(
    [
      { runId: "a", platformMessageId: "card-1" },
      { runId: "a", platformMessageId: "card-2", sourceMessageId: "om-1" },
      { runId: "b", platformMessageId: "card-3", sourceMessageId: "om-1" },
      { runId: "gone", platformMessageId: "card-4" },
    ],
    cachedRunReader(getRun)
  )
  expect(getRun).toHaveBeenCalledTimes(3)
  expect(uniqueRuns(entries.map((entry) => entry.run)).map(({ id }) => id)).toEqual(["a", "b"])
  expect(runsOfCard(entries, "card-1").map(({ id }) => id)).toEqual(["a"])
  expect(runsOfCard(entries, "om-1")).toEqual([])
  expect(runsOfMessage(entries, "om-1").map(({ id }) => id)).toEqual(["a", "b"])
})

it("lets the initiator and an operator act, and nobody else", () => {
  expect(mayActOnRun(run("a"), sender, [])).toBe(true)
  expect(mayActOnRun(run("a", { initiator: { remoteUserId: "ou-1" } }), sender, [])).toBe(true)
  expect(
    mayActOnRun(run("a", { initiator: { platformIdentityId: "identity-1" } }), sender, [])
  ).toBe(true)
  const theirs = run("a", { initiator: { remoteUserId: "ou-2" } })
  expect(mayActOnRun(theirs, sender, [])).toBe(false)
  expect(mayActOnRun(theirs, sender, ["ou-1"])).toBe(true)
  expect(mayActOnRun(theirs, sender, ["identity-1"])).toBe(true)
})

it("offers at most five choices, each with its command", () => {
  const lines = runChoiceLines(
    ["1", "2", "3", "4", "5", "6"].map((id) => run(id)),
    ({ id }) => `/x ${id}`
  )
  expect(lines.split("\n")).toHaveLength(5)
  expect(lines.split("\n")[0]).toBe("• Task 1 → /x 1")
})
