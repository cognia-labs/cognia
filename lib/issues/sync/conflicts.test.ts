/**
 * @jest-environment jsdom
 */

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createIssueProject } from "@/lib/db/issue-projects"
import { createIssue, getIssue, updateIssue } from "@/lib/db/issues"
import { appendIssueEvent, listIssueEvents } from "@/lib/db/issue-events"
import { syncActorFor, type IssueActor } from "@cognia/plugin-contract/types/issues/index"
import { listWorkspaceSyncConflicts, resolveSyncConflict } from "./conflicts"

/** One issue's open conflicts, through the workspace read the panel uses. */
async function listOpenSyncConflicts(issueId: string) {
  return (await listWorkspaceSyncConflicts("w1")).filter((conflict) => conflict.issueId === issueId)
}

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const HUMAN: IssueActor = { kind: "human" }

async function issueWithConflict(title = "Local") {
  const container = await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })
  const issue = await createIssue({
    projectId: "w1",
    issueProjectId: container.id,
    title,
    createdBy: HUMAN,
  })
  const event = await appendIssueEvent({
    issueId: issue.id,
    payload: {
      kind: "sync_conflict",
      provider: "github",
      field: "title",
      winner: "local",
      localValue: title,
      remoteValue: "Remote",
      by: syncActorFor("github"),
    },
  })
  return { issue, event }
}

describe("listWorkspaceSyncConflicts", () => {
  it("lists a conflict until a resolution names it", async () => {
    const { issue, event } = await issueWithConflict()
    expect(await listOpenSyncConflicts(issue.id)).toEqual([
      {
        eventId: event.id,
        issueId: issue.id,
        ts: event.ts,
        provider: "github",
        field: "title",
        winner: "local",
        localValue: "Local",
        remoteValue: "Remote",
      },
    ])
    expect(await listWorkspaceSyncConflicts("w1")).toHaveLength(1)
    expect(await listWorkspaceSyncConflicts("w9")).toHaveLength(0)

    await appendIssueEvent({
      issueId: issue.id,
      payload: {
        kind: "sync_conflict_resolved",
        conflictEventId: event.id,
        kept: "local",
        by: HUMAN,
      },
    })
    expect(await listOpenSyncConflicts(issue.id)).toEqual([])
    expect(await listWorkspaceSyncConflicts("w1")).toEqual([])
  })
})

describe("resolveSyncConflict", () => {
  it("keeping the winner only closes the conflict", async () => {
    const { issue } = await issueWithConflict()
    const [conflict] = await listOpenSyncConflicts(issue.id)
    expect(await resolveSyncConflict(conflict, "local", HUMAN)).toEqual({ status: "resolved" })
    expect((await getIssue(issue.id))!.title).toBe("Local")
    expect(await listOpenSyncConflicts(issue.id)).toEqual([])
    const kinds = (await listIssueEvents({ issueId: issue.id })).map((e) => e.kind)
    expect(kinds.filter((k) => k === "title_changed")).toHaveLength(0)
  })

  it("keeping the loser writes its value as the person's own edit, so the next sync pushes it", async () => {
    const { issue } = await issueWithConflict()
    const [conflict] = await listOpenSyncConflicts(issue.id)
    expect(await resolveSyncConflict(conflict, "remote", HUMAN)).toEqual({ status: "resolved" })
    expect((await getIssue(issue.id))!.title).toBe("Remote")
    const events = await listIssueEvents({ issueId: issue.id })
    const rename = events.find((e) => e.kind === "title_changed")!
    expect(rename.payload).toMatchObject({ to: "Remote", by: HUMAN })
    expect(events.some((e) => e.kind === "synced_in")).toBe(false)
    expect(await listOpenSyncConflicts(issue.id)).toEqual([])
  })

  it("keeps the conflict open and says why when the board refuses the kept value", async () => {
    const { claimIssueRun } = await import("@/lib/db/issue-runs")
    const container = await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })
    const issue = await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: "Busy",
      status: "in_progress",
      createdBy: HUMAN,
    })
    await claimIssueRun({
      issueId: issue.id,
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      by: HUMAN,
      status: "running",
      targetId: "engine",
    })
    const event = await appendIssueEvent({
      issueId: issue.id,
      payload: {
        kind: "sync_conflict",
        provider: "github",
        field: "status",
        winner: "local",
        localValue: "in_progress",
        remoteValue: "done",
        by: syncActorFor("github"),
      },
    })
    const [conflict] = await listOpenSyncConflicts(issue.id)
    expect(await resolveSyncConflict(conflict!, "remote", HUMAN)).toEqual({
      status: "refused",
      reason: "runtime-owned",
    })
    expect((await getIssue(issue.id))?.status).toBe("in_progress")
    expect((await listOpenSyncConflicts(issue.id)).map((open) => open.eventId)).toEqual([event.id])
    expect((await listIssueEvents({ issueId: issue.id })).map((e) => e.kind)).not.toContain(
      "sync_conflict_resolved"
    )
  })

  it("keeps the conflict open for a value the field cannot hold", async () => {
    const container = await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })
    const issue = await createIssue({
      projectId: "w1",
      issueProjectId: container.id,
      title: "Local",
      createdBy: HUMAN,
    })
    await appendIssueEvent({
      issueId: issue.id,
      payload: {
        kind: "sync_conflict",
        provider: "github",
        field: "title",
        winner: "local",
        localValue: "Local",
        remoteValue: "  ",
        by: syncActorFor("github"),
      },
    })
    const [conflict] = await listOpenSyncConflicts(issue.id)
    expect(await resolveSyncConflict(conflict!, "remote", HUMAN)).toEqual({
      status: "refused",
      reason: "invalid-value",
    })
    expect((await getIssue(issue.id))?.title).toBe("Local")
    expect(await listOpenSyncConflicts(issue.id)).toHaveLength(1)
  })
})

describe("answering from a stale page", () => {
  it("answers once: a second answer writes nothing and says so", async () => {
    const { issue } = await issueWithConflict()
    const [conflict] = await listOpenSyncConflicts(issue.id)
    await resolveSyncConflict(conflict, "remote", HUMAN)
    await updateIssue(issue.id, { title: "Newer" }, HUMAN)
    expect(await resolveSyncConflict(conflict, "local", HUMAN)).toEqual({
      status: "already-resolved",
    })
    expect((await getIssue(issue.id))!.title).toBe("Newer")
    const answers = (await listIssueEvents({ issueId: issue.id })).filter(
      (event) => event.kind === "sync_conflict_resolved"
    )
    expect(answers).toHaveLength(1)
  })

  it.each(["local", "remote"] as const)(
    "does not overwrite a field edited since (%s), until the person has seen it",
    async (answer) => {
      const { issue } = await issueWithConflict()
      const [conflict] = await listOpenSyncConflicts(issue.id)
      await updateIssue(issue.id, { title: "Newer" }, HUMAN)
      expect(await resolveSyncConflict(conflict, answer, HUMAN)).toEqual({
        status: "changed",
        currentValue: "Newer",
      })
      expect((await getIssue(issue.id))!.title).toBe("Newer")
      expect(await listOpenSyncConflicts(issue.id)).toHaveLength(1)
      expect(await resolveSyncConflict(conflict, answer, HUMAN, { currentValue: "Newer" })).toEqual(
        { status: "resolved" }
      )
      expect((await getIssue(issue.id))!.title).toBe(answer === "local" ? "Local" : "Remote")
    }
  )

  it("can keep what the field holds now", async () => {
    const { issue } = await issueWithConflict()
    const [conflict] = await listOpenSyncConflicts(issue.id)
    await updateIssue(issue.id, { title: "Newer" }, HUMAN)
    expect(
      await resolveSyncConflict(conflict, "current", HUMAN, { currentValue: "Newer" })
    ).toEqual({ status: "resolved" })
    expect((await getIssue(issue.id))!.title).toBe("Newer")
    expect(await listOpenSyncConflicts(issue.id)).toEqual([])
  })

  it("refuses a cycle that is gone rather than clearing it", async () => {
    const { issue } = await issueWithConflict()
    await appendIssueEvent({
      issueId: issue.id,
      payload: {
        kind: "sync_conflict",
        provider: "github",
        field: "cycle",
        winner: "remote",
        localValue: { cycleId: "gone", name: "M1" },
        remoteValue: null,
        by: syncActorFor("github"),
      },
    })
    const conflict = (await listOpenSyncConflicts(issue.id)).find((row) => row.field === "cycle")!
    expect(await resolveSyncConflict(conflict, "local", HUMAN)).toEqual({
      status: "refused",
      reason: "cycle-not-found",
    })
    expect(await listOpenSyncConflicts(issue.id)).toHaveLength(2)
  })
})
