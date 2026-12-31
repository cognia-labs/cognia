/** @jest-environment jsdom */
import type { AgentTeamExecutionConstraints } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import type { StartSquadRunInput } from "./start-squad-run"

const mockStart = jest.fn(async (input: StartSquadRunInput) => ({
  started: true as const,
  runId: input.runId,
}))
jest.mock("./start-squad-run", () => ({
  mintSquadRunId: () => "run_team_new",
  startSquadRun: (input: StartSquadRunInput) => mockStart(input),
}))

let mockReplaced: Partial<ExecutionRun> | undefined
const mockSession = {
  id: "s-1",
  platformBinding: { adapterId: "lark-1", conversationKey: "lark:lark-1:chat-1" },
}
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    executionRuns: { get: async () => mockReplaced },
    sessions: { get: async (id: string) => (id === "s-1" ? mockSession : undefined) },
  }),
}))

import {
  registerImPlanChannel,
  startSquadReplacement,
  type ImPlanChannelInput,
} from "./replace-squad-run"

const replacesRunId = "execution:team:run_old"
const frozen = (
  over: Partial<AgentTeamExecutionConstraints> = {}
): AgentTeamExecutionConstraints => ({
  version: 1,
  origin: "im",
  triggeredFrom: { source: "im", adapterId: "lark-1", conversationKey: "lark:lark-1:chat-1" },
  permissionCeiling: { permissionMode: "plan" },
  requirePlanApprovalFloor: true,
  operatorOnlyPlanApproval: true,
  teamConfig: {},
  ...over,
})
const started = () => mockStart.mock.calls[0][0]

let dispose: (() => void) | undefined
const delegate = async () => ({ outcome: "approve" as const })
const channel = jest.fn(async (_input: ImPlanChannelInput) => delegate)

beforeEach(() => {
  mockStart.mockClear()
  channel.mockClear()
  mockReplaced = {
    id: replacesRunId,
    title: "Ship the release",
    sessionId: "s-1",
    initiator: { remoteUserId: "ou-dana" },
  }
  dispose = registerImPlanChannel(channel)
})
afterEach(() => dispose?.())

it("repeats a chat's request: its goal, its person, its approvals, back to the chat (H05)", async () => {
  await startSquadReplacement({
    teamId: "sq-1",
    replacesRunId,
    record: { objective: "Ship the release", executionConstraints: frozen() },
  })
  expect(started()).toMatchObject({
    squadId: "sq-1",
    runId: "run_team_new",
    goal: "Ship the release",
    origin: "im",
    triggeredFrom: { source: "im", conversationKey: "lark:lark-1:chat-1" },
    parentRunId: replacesRunId,
    initiator: { remoteUserId: "ou-dana" },
    session: { id: "s-1" },
    bindConnectorRun: true,
    requirePlanApprovalFloor: true,
    operatorOnlyPlanApproval: true,
    permissionCeiling: { permissionMode: "plan" },
    planApprovalDelegate: delegate,
  })
  // Judged again against the Squad as it is now, so nothing is taken as frozen.
  expect(started()).not.toHaveProperty("executionConstraints")
  expect(channel).toHaveBeenCalledWith({
    runId: "run_team_new",
    teamId: "sq-1",
    objective: "Ship the release",
    adapterId: "lark-1",
    conversationKey: "lark:lark-1:chat-1",
    session: mockSession,
    initiatorUserId: "ou-dana",
    operatorOnly: true,
  })
})

it("asks in the app when the chat cannot be asked, and keeps the approval", async () => {
  dispose?.()
  await startSquadReplacement({
    teamId: "sq-1",
    replacesRunId,
    record: { objective: "Ship", executionConstraints: frozen() },
  })
  expect(started()).toMatchObject({ origin: "interactive", requirePlanApprovalFloor: true })
  expect(started()).not.toHaveProperty("planApprovalDelegate")
})

it("lets the Squad's settings of today decide about a run a person started here", async () => {
  await startSquadReplacement({
    teamId: "sq-1",
    replacesRunId,
    record: {
      objective: "Ship",
      executionConstraints: frozen({
        origin: "interactive",
        triggeredFrom: { source: "ui" },
        operatorOnlyPlanApproval: undefined,
        taskScope: ["t-1"],
      }),
    },
  })
  expect(started()).toMatchObject({ origin: "interactive", taskScope: ["t-1"] })
  expect(started()).not.toHaveProperty("requirePlanApprovalFloor")
  expect(started()).not.toHaveProperty("permissionCeiling")
  expect(started()).not.toHaveProperty("bindConnectorRun")
})

it("keeps a frozen launch whole for a restart, and for a delivery's run", async () => {
  const constraints = frozen()
  await startSquadReplacement({
    teamId: "sq-1",
    replacesRunId,
    record: { objective: "Ship", executionConstraints: constraints },
    keepFrozen: true,
  })
  expect(started()).toMatchObject({
    executionConstraints: constraints,
    planApprovalDelegate: delegate,
  })

  mockStart.mockClear()
  const delivery = frozen({ triggeredFrom: { source: "ui" }, colocateTeammates: true })
  await startSquadReplacement({
    teamId: "sq-1",
    replacesRunId,
    record: { objective: "Ship", executionConstraints: delivery },
  })
  expect(started()).toMatchObject({ executionConstraints: delivery })
})

it("takes the goal from the run's title when its record is gone", async () => {
  mockReplaced = { id: replacesRunId, title: "Ship the release", sessionId: "s-gone" }
  await startSquadReplacement({ teamId: "sq-1", replacesRunId })
  expect(started()).toMatchObject({
    goal: "Ship the release",
    origin: "interactive",
    triggeredFrom: { source: "ui" },
    session: { id: "s-gone" },
  })
})
