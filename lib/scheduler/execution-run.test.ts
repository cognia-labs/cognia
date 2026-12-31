/** @jest-environment jsdom */
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  finishToolExecutionRun,
  LOCAL_PERSON_RUN,
  startToolExecutionRun,
} from "@/lib/execution/acting-authority"
import { assertPersonalSink } from "@/lib/execution/personal-sink"
import { makeScheduledTask, makeTaskExecution } from "@/lib/storybook/fixtures/scheduler"
import {
  endInterruptedScheduledRuns,
  noticePersonalContext,
  runAsScheduledRun,
} from "./execution-run"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const task = makeScheduledTask({ id: "task-1", name: "Digest" })
const execution = makeTaskExecution({ id: "exec-1", taskId: "task-1" })
const live = () => new AbortController().signal
const GROUP = { kind: "group" } as const
/** Whether text checked against `context` may go to a group. */
const reachesGroup = (context: Parameters<typeof assertPersonalSink>[0]) =>
  assertPersonalSink(context, GROUP, "text", "lark:bot:oc_group").then(
    () => true,
    () => false
  )
const mark = (runId: string) =>
  getDb().executionRuns.update(runId, {
    personalMarks: [{ person: { kind: "local-person" }, source: "calendar", markedAt: 1 }],
  })

describe("runAsScheduledRun", () => {
  it("lets an execution's plain text out while it runs, and its personal text never", async () => {
    const seen: unknown[] = []
    await runAsScheduledRun(task, execution, live(), async (runId) => {
      const run = await getDb().executionRuns.get(runId)
      seen.push(run?.kind, run?.sourceId, run?.title, run?.status)
      seen.push(await reachesGroup({ executionRunId: runId }))
      await mark(runId)
      seen.push(await reachesGroup({ executionRunId: runId }))
      return { success: true }
    })
    expect(seen).toEqual(["scheduled", "exec-1", "Digest", "running", true, false])
  })

  it.each([
    ["succeeds", "completed", async () => ({ success: true })],
    ["reports a failure", "failed", async () => ({ success: false, error: "no" })],
    [
      "throws",
      "failed",
      async () => {
        throw new Error("broken")
      },
    ],
  ])("ends the run when the work %s", async (_name, status, work) => {
    await runAsScheduledRun(task, execution, live(), work).catch(() => undefined)
    expect(await getDb().executionRuns.get("exec-1")).toMatchObject({ status })
  })

  it("ends the run as cancelled when the execution was cancelled", async () => {
    const controller = new AbortController()
    await runAsScheduledRun(task, execution, controller.signal, async () => {
      controller.abort()
      return { success: false }
    })
    expect(await getDb().executionRuns.get("exec-1")).toMatchObject({ status: "cancelled" })
  })

  it("gives another attempt of the same execution a run of its own", async () => {
    const ids: string[] = []
    for (let attempt = 0; attempt < 2; attempt++)
      await runAsScheduledRun(task, execution, live(), async (runId) => {
        ids.push(runId)
        return { success: attempt === 1 }
      })
    expect(new Set(ids).size).toBe(2)
    expect(
      (await getDb().executionRuns.where("sourceId").equals("exec-1").toArray())
        .map((run) => run.status)
        .sort()
    ).toEqual(["completed", "failed"])
  })
})

it("ends only the scheduled runs of executions cut short", async () => {
  const start = (runId: string, kind?: "scheduled") =>
    startToolExecutionRun(undefined, { runId, automation: "schedule", ...(kind ? { kind } : {}) })
  await start("cut-short", "scheduled")
  await start("agent-turn")
  await start("still-going", "scheduled")
  await endInterruptedScheduledRuns(new Set(["cut-short", "agent-turn", "never-opened"]))
  expect(
    (await getDb().executionRuns.bulkGet(["cut-short", "agent-turn", "still-going"])).map(
      (run) => run?.status
    )
  ).toEqual(["failed", "running", "running"])
})

describe("noticePersonalContext", () => {
  const notice = (over: { error?: string; output?: Record<string, unknown> }) =>
    noticePersonalContext({ id: "exec-1", ...over })

  it("lets a notice that quotes nothing out", async () => {
    expect(await reachesGroup(await notice({ output: { runId: "wf-1" } }))).toBe(true)
  })

  it("keeps an error nobody can vouch for on this Host", async () => {
    expect(await reachesGroup(await notice({ error: "detail" }))).toBe(false)
    // Somebody else's session id is no conversation here.
    expect(
      await reachesGroup(await notice({ error: "detail", output: { sessionId: "foreign" } }))
    ).toBe(false)
  })

  it.each([
    ["the execution's own run", "exec-1", {}],
    ["a workflow", "execution:workflow:wf-1", { runId: "wf-1" }],
    ["a goal", "execution:goal:g-1", { goalId: "g-1" }],
    ["the run it names", "execution:job:7", { executionRunId: "execution:job:7" }],
  ])("asks %s what the error may hold", async (_name, runId, output) => {
    await startToolExecutionRun(undefined, { runId, localAuthorization: LOCAL_PERSON_RUN })
    expect(await reachesGroup(await notice({ error: "detail", output }))).toBe(true)
    await mark(runId)
    expect(await reachesGroup(await notice({ error: "detail", output }))).toBe(false)
  })

  it("asks every attempt, not only the last", async () => {
    let first = ""
    await runAsScheduledRun(task, execution, live(), async (runId) => {
      first = runId
      return { success: false }
    })
    await runAsScheduledRun(task, execution, live(), async () => ({ success: false }))
    expect(await reachesGroup(await notice({ error: "detail" }))).toBe(true)
    await mark(first)
    expect(await reachesGroup(await notice({ error: "detail" }))).toBe(false)
  })

  it("asks the conversation the execution worked in", async () => {
    await getDb().sessions.put({ id: "chat", title: "c", createdAt: 1, updatedAt: 1 } as never)
    const context = () => notice({ error: "detail", output: { sessionId: "chat" } })
    expect(await reachesGroup(await context())).toBe(true)
    const run = await startToolExecutionRun("chat", { localAuthorization: LOCAL_PERSON_RUN })
    await getDb().messages.put({
      id: "m",
      sessionId: "chat",
      role: "assistant",
      parts: [],
      createdAt: 1,
      metadata: {
        personalMarks: [{ person: { kind: "local-person" }, source: "mail", markedAt: 1 }],
      },
    } as never)
    await finishToolExecutionRun(run.id)
    expect(await reachesGroup(await context())).toBe(false)
  })
})
