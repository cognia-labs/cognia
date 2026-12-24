import { createMemoryTeamRunStore } from "@cognia/agent-orchestration/memory-store"
import { contractRun } from "@cognia/agent-orchestration/store-contract"

const store = createMemoryTeamRunStore()
jest.mock("../durable/durable-runtime", () => ({
  getDurableTeamCoordinator: () => ({ store }),
}))
const reportTeamRunUsage = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/execution/agent-team-bridge", () => ({
  agentTeamExecutionRunId: (runId: string) => `execution:team:${runId}`,
  reportTeamRunUsage: (...args: unknown[]) => reportTeamRunUsage(...args),
}))
const recordTeamUsage = jest.fn(async (_row: unknown) => null)
jest.mock("@/lib/db/session-usage", () => ({
  recordTeamUsage: (row: unknown) => recordTeamUsage(row),
  swallowUsageWrite: (write: Promise<unknown>) => void write.catch(() => undefined),
}))
const putRunModelCall = jest.fn(async (row: { id: string }) => row.id)
jest.mock("@/lib/db/run-model-calls", () => ({
  ...jest.requireActual("@/lib/db/run-model-calls"),
  putRunModelCall: (row: { id: string }) => putRunModelCall(row),
}))

import { accountLeadTurn, type LeadTurn } from "./lead-turn-account"

const usage = {
  inputTokens: 100,
  outputTokens: 20,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
}
const call = {
  id: "call-1",
  providerId: "p",
  model: "m",
  startedAt: 1,
  endedAt: 2,
  outcome: "ok" as const,
  usage,
}

function turn(over: Partial<LeadTurn> = {}): LeadTurn {
  return {
    runId: "run-1",
    team: { projectId: "proj" },
    lead: { id: "lead", name: "Lead" },
    phase: "review",
    taskId: "t1",
    ...over,
  }
}

beforeEach(async () => {
  jest.clearAllMocks()
  if (!(await store.getRun("run-1"))) await store.createRun(contractRun())
  await store.updateRun("run-1", { leadUsage: undefined })
})

it("puts the turn on the run's total, its budget, its records and the ledger", async () => {
  const drawn: number[] = []
  const answer = await accountLeadTurn(
    turn({
      budget: {
        add: ({ totalTokens }: { totalTokens: number }) => void drawn.push(totalTokens),
      } as never,
    }),
    async (accounting) => {
      expect(accounting.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
      accounting.onModelCall(call)
      // The budget knows before the turn is over.
      expect(drawn).toEqual([120])
      return {
        text: "approved",
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
        servedBy: { providerId: "p", modelId: "m" },
      }
    }
  )
  expect(answer.text).toBe("approved")
  expect(drawn).toEqual([120])
  expect(putRunModelCall).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "call-1",
      runId: "execution:team:run-1",
      phase: "review",
      taskId: "t1",
      memberId: "lead",
    })
  )
  expect((await store.getRun("run-1"))?.leadUsage).toMatchObject({ totalTokens: 120 })
  expect(reportTeamRunUsage).toHaveBeenCalledWith(
    "run-1",
    expect.objectContaining({ totalTokens: 120 }),
    expect.any(Number)
  )
  expect(recordTeamUsage).toHaveBeenCalledWith(
    expect.objectContaining({
      runId: "run-1",
      teammateId: "lead",
      taskId: "lead:review",
      usage: expect.objectContaining({ inputTokens: 100, outputTokens: 20, projectId: "proj" }),
    })
  )
})

it("adds up over the lead's turns", async () => {
  const run = async () => ({ usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6 } })
  await accountLeadTurn(turn(), run)
  await accountLeadTurn(turn({ phase: "plan", taskId: undefined }), run)
  expect((await store.getRun("run-1"))?.leadUsage).toMatchObject({ totalTokens: 12 })
})

it("accounts for the calls of a turn that failed, and lets the failure through", async () => {
  await expect(
    accountLeadTurn(turn(), async (accounting) => {
      accounting.onModelCall(call)
      throw new Error("no answer")
    })
  ).rejects.toThrow("no answer")
  expect((await store.getRun("run-1"))?.leadUsage).toMatchObject({ totalTokens: 120 })
  expect(recordTeamUsage).toHaveBeenCalledTimes(1)
})

it("books nothing for a turn that never reached a model", async () => {
  await expect(
    accountLeadTurn(turn(), async () => {
      throw new Error("no provider")
    })
  ).rejects.toThrow("no provider")
  expect((await store.getRun("run-1"))?.leadUsage).toBeUndefined()
  expect(recordTeamUsage).not.toHaveBeenCalled()
})

const silent = async (): Promise<{ text: string; usage?: unknown }> => ({ text: "ok" })

it("says so when a turn reported no usage", async () => {
  await accountLeadTurn(turn(), silent)
  expect((await store.getRun("run-1"))?.leadUsage).toMatchObject({
    totalTokens: 0,
    unmeteredTurns: 1,
  })
})

it("a failing account never fails the turn", async () => {
  const failing = jest.spyOn(store, "atomically").mockRejectedValue(new Error("db closed"))
  await expect(accountLeadTurn(turn(), silent)).resolves.toEqual({
    text: "ok",
  })
  failing.mockRestore()
})
