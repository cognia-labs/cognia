/** @jest-environment jsdom */
// Who may read what a Squad's own tools and workflow steps answer, against the
// real visibility rules and run records. The other suites replace those rules.
import type { PrincipalRefV1 } from "@cognia/plugin-contract/types/execution/acting-identity"

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN, startToolExecutionRun } from "@/lib/execution/acting-authority"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import type { SquadPlanDesk } from "./autonomy/desk"
import { runTeamTool, type TeamToolCaller, type TeamToolDeps } from "./collaboration-tools"
import { publishEntry } from "./memory/shared-memory-orchestrator"
import { runTeamStatus } from "./workflow-nodes/team-ops"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const RUN = "run-1"
const colleague: PrincipalRefV1 = {
  kind: "platform",
  platform: "lark",
  adapterId: "a",
  remoteUserId: "colleague",
}

/** A Squad's run and one member's turn in it, for the person of this device. */
async function startRuns(session = "member") {
  await startToolExecutionRun(session, {
    runId: `execution:team:${RUN}`,
    localAuthorization: LOCAL_PERSON_RUN,
  })
  const turn = await startToolExecutionRun(session, {
    runId: "execution:turn",
    parentRunId: `execution:team:${RUN}`,
  })
  const caller: TeamToolCaller = {
    teamId: "team-1",
    teammateId: "ada",
    teammateName: "Ada",
    runId: RUN,
    executionRunId: turn.id,
    toolCall: { kind: "tool-call", sessionId: session, toolUseId: "call-1" },
  }
  return caller
}

/** The same runs, started by a colleague who writes from a chat platform. */
async function readAsColleague() {
  for (const id of [`execution:team:${RUN}`, "execution:turn"]) {
    const run = (await getDb().executionRuns.get(id))!
    await getDb().executionRuns.put({
      ...run,
      actingIdentity: { ...run.actingIdentity!, requesters: [colleague] },
    })
  }
}

const desk = {
  budget: () => ({ used: 10, limit: 100 }),
  members: () => [{ id: "ada", name: "Ada" }],
  planVersion: () => 1,
  tasks: () => [{ id: "t1", title: "Count the errors", status: "pending", dependencies: [] }],
  unmetDependencies: () => [],
} as unknown as SquadPlanDesk

const deps = {
  planDesk: async () => desk,
  getTask: () => ({ id: "t1", title: "Count the errors", status: "pending" }),
  publishEntry: (input: Parameters<typeof publishEntry>[0]) => publishEntry(input),
  listMemory: (teamId: string) =>
    Object.values(useAgentTeamStore.getState().sharedMemory[teamId] ?? {}),
} as unknown as TeamToolDeps

const call = (name: string, args: Record<string, unknown>, caller: TeamToolCaller) =>
  runTeamTool(name, args, caller, deps).then((answer) => JSON.stringify(answer))

it("shows a member the plan of its own run", async () => {
  const caller = await startRuns()
  expect(await call("task_list", {}, caller)).toContain("Count the errors")
  // The run's own plan is nobody else's personal content.
  await readAsColleague()
  expect(await call("task_list", {}, caller)).toContain("Count the errors")
})

it("shows a board row to its owner's run and to nobody else's", async () => {
  const caller = await startRuns()
  expect(await call("task_get", { taskId: "t1" }, caller)).toContain("Count the errors")
  await readAsColleague()
  expect(await call("task_get", { taskId: "t1" }, caller)).toContain("[Withheld")
})

it("lets a member read the note another member's turn published", async () => {
  const caller = await startRuns()
  await call("team_publish_memory", { key: "finding", value: "retry is off" }, caller)
  expect(await call("team_read_memory", { keys: ["finding"] }, caller)).toContain("retry is off")
})

it("hands a workflow the status of its owner's Squad", async () => {
  await startToolExecutionRun("workflow", {
    runId: "execution:workflow:wf-1",
    localAuthorization: LOCAL_PERSON_RUN,
  })
  const team = useAgentTeamStore.getState().createTeam({ name: "Readers", task: "Count" })
  const { output } = await runTeamStatus({
    runId: "wf-1",
    stepId: "status",
    params: { teamId: team.id },
  } as unknown as Parameters<typeof runTeamStatus>[0])
  expect(output).toMatchObject({ name: "Readers", task: "Count" })
})
