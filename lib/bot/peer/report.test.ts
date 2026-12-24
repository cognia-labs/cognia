/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { putBotRunResult } from "@/lib/db/bot-run-steps"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import { readReceiverReport } from "./report"

const bot = { id: "run", kind: "bot", sourceId: "b" } as ExecutionRun
const team = { id: "execution:team:r1", kind: "team", sourceId: "r1" } as ExecutionRun

beforeEach(async () => {
  __resetDbForTesting()
  await Promise.all([getDb().botRunSteps.clear(), getDb().workflowRuns.clear()])
})

it("reads an agent turn's own answer", async () => {
  await putBotRunResult("run", { summary: "short", output: { sessionId: "s", text: "Full" } }, 1)
  expect(await readReceiverReport(bot)).toEqual({ text: "Full" })
})

it("reads a Squad's report, run directly or by a Bot", async () => {
  await getDb().workflowRuns.put({
    id: "r1",
    output: { report: "Built" },
    error: { message: "one check failed" },
  } as never)
  const report = { text: "Built", error: "one check failed" }
  expect(await readReceiverReport(team)).toEqual(report)
  await putBotRunResult("run", { summary: "Squad finished", output: { squadRunId: "r1" } }, 1)
  expect(await readReceiverReport(bot)).toEqual(report)
})

it("reads a workflow's output, or says it finished when it left none", async () => {
  await putBotRunResult("run", { summary: "Workflow w", output: { workflowRunId: "w1" } }, 1)
  expect(await readReceiverReport(bot)).toEqual({ text: "Workflow w" })
  await getDb().workflowRuns.put({ id: "w1", output: { total: 3 } } as never)
  expect(await readReceiverReport(bot)).toEqual({ text: '{\n  "total": 3\n}' })
})

it("puts a handler's summary and result together, and nothing when it returned nothing", async () => {
  expect(await readReceiverReport(bot)).toEqual({})
  await putBotRunResult("run", { summary: "Done", output: "3 files" }, 1)
  expect(await readReceiverReport(bot)).toEqual({ text: "Done\n\n3 files" })
})
