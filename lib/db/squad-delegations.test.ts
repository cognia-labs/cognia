/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  clearTeamSquadDelegations,
  deleteSquadDelegation,
  findSquadDelegationByExecutionRunId,
  getSquadDelegation,
  listSquadDelegations,
  putSquadDelegation,
  type SquadDelegationRow,
} from "./squad-delegations"

setupDbTestFixture()

function row(patch: Partial<SquadDelegationRow> = {}): SquadDelegationRow {
  return {
    id: "del-1",
    sourceTeamId: "team-1",
    sourceTaskId: "task-1",
    targetType: "sub_agent",
    targetId: "codex",
    status: "completed",
    reason: "Audit parser",
    manual: true,
    result: "All parser tests pass.",
    executionRunId: "execution:job:ext-1",
    createdAt: 100,
    updatedAt: 200,
    completedAt: 200,
    ...patch,
  }
}

describe("lib/db/squad-delegations", () => {
  it("stores, queries by id/team/executionRunId, deletes and clears rows", async () => {
    const db = getDb()
    await putSquadDelegation(db, row())
    await putSquadDelegation(
      db,
      row({
        id: "del-2",
        sourceTeamId: "team-2",
        executionRunId: "execution:job:ext-2",
        status: "active",
        result: undefined,
      })
    )

    expect(await getSquadDelegation(db, "del-1")).toMatchObject({
      id: "del-1",
      result: "All parser tests pass.",
    })
    expect(await findSquadDelegationByExecutionRunId(db, "execution:job:ext-2")).toMatchObject({
      id: "del-2",
      sourceTeamId: "team-2",
    })
    expect((await listSquadDelegations(db, "team-1")).map((r) => r.id)).toEqual(["del-1"])
    expect((await listSquadDelegations(db)).map((r) => r.id).sort()).toEqual(["del-1", "del-2"])

    await deleteSquadDelegation(db, "del-1")
    expect(await getSquadDelegation(db, "del-1")).toBeUndefined()

    await clearTeamSquadDelegations(db, "team-2")
    expect(await listSquadDelegations(db)).toEqual([])
  })
})
