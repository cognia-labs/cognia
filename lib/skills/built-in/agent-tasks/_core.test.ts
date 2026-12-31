/** @jest-environment jsdom */

/**
 * Who may do what to which board task, through the real dispatcher and against
 * real rows: which calls ask a person is the point of these tools.
 */

const mockApproval = jest.fn()
jest.mock("../desktop-hitl", () => ({
  requestDesktopSkillApproval: (...args: unknown[]) => mockApproval(...args),
}))
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  assertPersonalSink: jest.fn(async () => {}),
}))
jest.mock("@/lib/db/connector-audit", () => ({ append: jest.fn(async () => {}) }))
let mockCopy = false
jest.mock("@/lib/execution/dispatch-transport", () => ({
  ...jest.requireActual("@/lib/execution/dispatch-transport"),
  isHostCopy: () => mockCopy,
}))
const mockStartNow = jest.fn()
const mockWithdraw = jest.fn()
const mockOutstanding = jest.fn(async () => false)
jest.mock("@/lib/agent-tasks/runtime", () => {
  const actual = jest.requireActual("@/lib/agent-tasks/runtime")
  const { prepareNextAgentTaskAttempt } = jest.requireActual("@/lib/db/agent-tasks")
  return {
    ...actual,
    hasOutstandingStart: (...args: unknown[]) => mockOutstanding(...(args as [])),
    withdrawAgentTaskStart: (...args: unknown[]) => mockWithdraw(...args),
    startAgentTaskNow: (...args: unknown[]) => mockStartNow(...args),
    // Everything up to the Scheduler, which has tests of its own.
    continueAgentTask: async (input: never) => {
      const next = await prepareNextAgentTaskAttempt(input)
      return next.ok ? { ok: true, start: "running" } : next
    },
  }
})

import {
  beginAgentTaskAttempt,
  createAgentTask,
  getAgentTask,
  listAgentTaskAttempts,
  settleAgentTaskAttempt,
  type CreateAgentTaskInput,
} from "@/lib/db/agent-tasks"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { runBuiltInSkill } from "../dispatcher"
import type { BuiltInSkillContext } from "../types"
import { openRequests } from "./_core"
import "./index"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const chat: BuiltInSkillContext = { sessionId: "chat-1", projectId: "w1", characterId: "helper" }

beforeEach(() => {
  mockCopy = false
  mockApproval.mockReset().mockResolvedValue({ approved: true, reason: "user" })
  mockOutstanding.mockReset().mockResolvedValue(false)
  mockStartNow.mockReset().mockResolvedValue({ status: "running" })
  mockWithdraw.mockReset().mockResolvedValue(undefined)
})

const mine = { dispatchedBy: { sessionId: "chat-1" } }
const seed = (over: Partial<CreateAgentTaskInput> = {}) =>
  createAgentTask({
    id: "t1",
    agentId: "worker",
    projectId: "w1",
    title: "Write the report",
    description: "",
    approvalPolicy: "manual",
    ...over,
  })
async function finish(id: string, result = id) {
  await beginAgentTaskAttempt("t1", { id })
  await settleAgentTaskAttempt(id, { status: "completed", result })
}
const rework = (attemptId: string, ctx: BuiltInSkillContext = chat) =>
  runBuiltInSkill("agent_task.rework", { taskId: "t1", attemptId, reason: `Not ${attemptId}` }, ctx)

it("sends its own work back without asking, twice, and then asks", async () => {
  await seed(mine)
  for (const id of ["one", "two"]) {
    await finish(id)
    await expect(rework(id)).resolves.toMatchObject({
      status: "ok",
      data: { status: "done", start: "running" },
    })
  }
  expect(mockApproval).not.toHaveBeenCalled()
  const [first] = await listAgentTaskAttempts("t1")
  expect(first.verdict).toMatchObject({ outcome: "rework", by: { kind: "agent", id: "helper" } })

  await finish("three")
  mockApproval.mockResolvedValueOnce({ approved: false, reason: "user" })
  await expect(rework("three")).resolves.toMatchObject({ status: "denied" })
  expect(mockApproval).toHaveBeenCalledWith(expect.objectContaining({ eachTime: true }))
  expect(await getAgentTask("t1")).toMatchObject({ status: "review" })

  await expect(rework("three")).resolves.toMatchObject({ data: { status: "done" } })
  expect((await listAgentTaskAttempts("t1")).at(-1)?.verdict).toMatchObject({ confirmed: true })
  // The person looked at it, so the next one is the assistant's again.
  await finish("four")
  mockApproval.mockClear()
  await expect(rework("four")).resolves.toMatchObject({ data: { status: "done" } })
  expect(mockApproval).not.toHaveBeenCalled()
})

it.each([
  ["a person's", {}, chat],
  ["another conversation's", { dispatchedBy: { sessionId: "chat-2" } }, chat],
  [
    "its own, when a plugin calls in its name",
    mine,
    { ...chat, outboundAuthorization: { kind: "plugin" as const, pluginId: "p" } },
  ],
])("asks about %s task, and changes nothing when refused", async (_name, over, ctx) => {
  await seed(over)
  await finish("one")
  const before = await getAgentTask("t1")
  mockApproval.mockResolvedValueOnce({ approved: false, reason: "user" })
  await expect(rework("one", ctx)).resolves.toMatchObject({ status: "denied" })
  expect(mockApproval).toHaveBeenCalledTimes(1)
  expect(await getAgentTask("t1")).toEqual(before)
  expect((await listAgentTaskAttempts("t1"))[0].verdict).toBeUndefined()

  await expect(rework("one", ctx)).resolves.toMatchObject({ data: { status: "done" } })
})

it("does not carry an agreement over to another attempt", async () => {
  await seed()
  await beginAgentTaskAttempt("t1", { id: "one" })
  await settleAgentTaskAttempt("one", { status: "failed", errorCode: "agent_execution_failed" })
  mockApproval.mockImplementationOnce(async () => {
    // Meanwhile the person tries it again on the board, and that fails too.
    const { prepareNextAgentTaskAttempt } = jest.requireActual("@/lib/db/agent-tasks")
    await prepareNextAgentTaskAttempt({
      taskId: "t1",
      attemptId: "one",
      kind: "continue",
      by: { kind: "human" },
    })
    await beginAgentTaskAttempt("t1", { id: "two" })
    await settleAgentTaskAttempt("two", { status: "failed", errorCode: "agent_execution_failed" })
    return { approved: true, reason: "user" }
  })
  const giveUp = () => runBuiltInSkill("agent_task.stop", { taskId: "t1", giveUp: true }, chat)
  await expect(giveUp()).resolves.toMatchObject({
    status: "error",
    message: expect.stringContaining("another attempt meanwhile"),
  })
  expect(await getAgentTask("t1")).toMatchObject({ status: "failed" })
  // Nobody is asked about an attempt that was replaced.
  mockApproval.mockClear()
  await expect(
    runBuiltInSkill("agent_task.retry", { taskId: "t1", attemptId: "one" }, chat)
  ).resolves.toMatchObject({ message: expect.stringContaining("not the latest") })
  expect(mockApproval).not.toHaveBeenCalled()
})

it("refuses what cannot be done before anybody is asked", async () => {
  await seed()
  const answer = (skill: string, args: object, ctx = chat) =>
    runBuiltInSkill(`agent_task.${skill}`, { taskId: "t1", attemptId: "x", ...args }, ctx)
  await expect(answer("rework", { reason: "x" })).resolves.toMatchObject({ status: "error" })
  await expect(answer("retry", {})).resolves.toMatchObject({ status: "error" })
  await expect(answer("steer", { message: "x" })).resolves.toMatchObject({ status: "error" })
  await expect(answer("stop", {}, { ...chat, projectId: "w2" })).resolves.toMatchObject({
    message: expect.stringContaining("another workspace"),
  })
  await expect(answer("stop", { taskId: "gone" })).resolves.toMatchObject({
    message: expect.stringContaining("agent_task_list"),
  })
  mockCopy = true
  await expect(answer("stop", { giveUp: true })).resolves.toMatchObject({
    message: expect.stringContaining("another computer"),
  })
  expect(mockApproval).not.toHaveBeenCalled()
})

it("offers for each state only what an assistant may do", async () => {
  const task = await seed()
  const attempt = { id: "a", taskId: "t1", attemptNo: 1, status: "review" } as never
  const open = (over: object, attempts: never[] = [attempt], queued = false) =>
    openRequests({ task: { ...task, ...over }, attempts, queued })
  expect(open({ status: "in_progress" })).toEqual(["steer", "stop"])
  expect(open({ status: "in_progress", pauseRequestedAt: 1 })).toEqual([])
  expect(open({ status: "paused" })).toEqual(["retry"])
  expect(open({ status: "failed" })).toEqual(["retry"])
  // The first start is a person's.
  expect(open({ status: "pending" })).toEqual([])
  expect(open({ status: "pending" }, [], true)).toEqual(["stop"])
  expect(open({ status: "pending", nextAttempt: { attemptId: "a" } })).toEqual(["retry"])
  expect(open({ status: "review" })).toEqual(["rework"])
  expect(open({ status: "review", parentRunId: "delivery" })).toEqual([])
  const decided = { ...(attempt as object), verdict: { outcome: "accepted" } } as never
  expect(open({ status: "completed" }, [decided])).toEqual([])
  expect(open({ status: "cancelled" })).toEqual([])
})
