/**
 * @jest-environment jsdom
 */

/**
 * `issue.run`: the door onto the execution bridge that the family did not
 * previously have, and the refusals it has to relay rather than throw.
 */

jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => ({ activeProjectId: "w1" }) },
}))
jest.mock("@/lib/db/sessions", () => ({ getSession: async () => undefined }))

import type { IssueRunAdapter, IssueRunVerdict } from "@/lib/issues/run/types"
import { getSharedBuiltInSkillRegistry } from "../registry"
import type { BuiltInSkillContext } from "../types"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createIssueProject, updateIssueProject } from "@/lib/db/issue-projects"
import { createIssue, getIssue } from "@/lib/db/issues"
import { listIssueRuns } from "@/lib/db/issue-runs"
import {
  cancelIssueRun,
  registerIssueRunAdapter,
  resetIssueRunRegistry,
} from "@/lib/issues/run/registry"
import "./run"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const HUMAN = { kind: "human" } as const
const CTX = { sessionId: "s1" } as BuiltInSkillContext
const skill = getSharedBuiltInSkillRegistry().get("issue.run")!
const run = (args: Record<string, unknown>) =>
  skill.execute(args as never, CTX) as Promise<Record<string, unknown>>

let containerId: string

/** A stand-in engine, so this file tests the tool rather than an adapter. */
function fakeAdapter(id: string, verdict: IssueRunVerdict): IssueRunAdapter {
  return {
    id,
    kind: "agent-task",
    canRun: async () => verdict,
    start: async () => ({ targetId: `t_${id}`, status: "running" }),
    poll: async () => null,
    cancel: async () => undefined,
  }
}

beforeEach(async () => {
  resetIssueRunRegistry()
  containerId = (await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })).id
})

afterEach(resetIssueRunRegistry)

function makeIssue(over: Record<string, unknown> = {}) {
  return createIssue({
    projectId: "w1",
    issueProjectId: containerId,
    title: "Something",
    createdBy: HUMAN,
    ...over,
  })
}

describe("issue.run", () => {
  it("tells the model a run was cancelled while its engine accepted it (D18)", async () => {
    registerIssueRunAdapter({
      ...fakeAdapter("engine-a", { ok: true }),
      start: async (_target, context) => {
        await cancelIssueRun(context.runId)
        return { targetId: "t", status: "running" }
      },
    })
    await makeIssue()
    await expect(run({ issue: "MERC-1" })).resolves.toMatchObject({ status: "cancelled" })
  })

  it("dispatches to the only engine that accepts the issue", async () => {
    registerIssueRunAdapter(fakeAdapter("engine-a", { ok: true }))
    const issue = await makeIssue()

    const out = await run({ issue: "MERC-1" })

    expect(out).toMatchObject({ status: "started", adapterId: "engine-a", identifier: "MERC-1" })
    expect(await listIssueRuns({ issueId: issue.id })).toHaveLength(1)
    // Dispatching hands the column to the runtime.
    expect(await getIssue(issue.id)).toMatchObject({ status: "in_progress" })
  })

  it("tells the engine which conversation asked, and the model which task to follow", async () => {
    const start = jest.fn<
      ReturnType<IssueRunAdapter["start"]>,
      Parameters<IssueRunAdapter["start"]>
    >(async () => ({ targetId: "task-1", status: "running" }))
    registerIssueRunAdapter({ ...fakeAdapter("engine-a", { ok: true }), start })
    const issue = await makeIssue()
    const ctx = { ...CTX, executionRunId: "run-1" }
    await expect(skill.execute({ issue: "MERC-1" } as never, ctx)).resolves.toMatchObject({
      taskId: "task-1",
    })
    expect(start.mock.calls[0][1]).toMatchObject({
      dispatchedBy: { sessionId: "s1", runId: "run-1" },
    })

    // A plugin can name any conversation, so it hands that one no work.
    const [run] = await listIssueRuns({ issueId: issue.id })
    await cancelIssueRun(run.id)
    await skill.execute({ issue: "MERC-1" } as never, {
      ...ctx,
      outboundAuthorization: { kind: "plugin", pluginId: "p" },
    })
    expect(start).toHaveBeenCalledTimes(2)
    expect(start.mock.calls[1][1]).not.toHaveProperty("dispatchedBy")
  })

  it("skips an engine that refuses and takes one that accepts", async () => {
    registerIssueRunAdapter(
      fakeAdapter("engine-no", { ok: false, reason: "assignee-kind-mismatch" })
    )
    registerIssueRunAdapter(fakeAdapter("engine-yes", { ok: true }))
    await makeIssue()

    expect(await run({ issue: "MERC-1" })).toMatchObject({ adapterId: "engine-yes" })
  })

  it("honours an explicitly named engine", async () => {
    registerIssueRunAdapter(fakeAdapter("engine-a", { ok: true }))
    registerIssueRunAdapter(fakeAdapter("engine-b", { ok: true }))
    await makeIssue()

    expect(await run({ issue: "MERC-1", adapterId: "engine-b" })).toMatchObject({
      adapterId: "engine-b",
    })
  })

  it("reports a named engine that does not exist, and what does", async () => {
    registerIssueRunAdapter(fakeAdapter("engine-a", { ok: true }))
    await makeIssue()

    expect(await run({ issue: "MERC-1", adapterId: "typo" })).toMatchObject({
      status: "refused",
      reason: "adapter-missing",
      available: ["engine-a"],
    })
  })

  it("relays a named engine's own refusal", async () => {
    registerIssueRunAdapter(
      fakeAdapter("engine-a", { ok: false, reason: "assignee-kind-mismatch" })
    )
    await makeIssue()

    expect(await run({ issue: "MERC-1", adapterId: "engine-a" })).toMatchObject({
      status: "refused",
      reason: "assignee-kind-mismatch",
    })
  })

  it("reports every verdict when nothing will take the issue", async () => {
    // A blanket refusal reads the same as a per-engine one from the outside,
    // so the model gets the list rather than a bare no.
    registerIssueRunAdapter(
      fakeAdapter("engine-a", { ok: false, reason: "assignee-kind-mismatch" })
    )
    await makeIssue()

    const out = await run({ issue: "MERC-1" })
    expect(out).toMatchObject({ status: "refused", reason: "no-engine-accepts" })
    expect(out.verdicts).toEqual([{ adapterId: "engine-a", reason: "assignee-kind-mismatch" }])
  })

  it("refuses when no engine is registered at all", async () => {
    await makeIssue()
    expect(await run({ issue: "MERC-1" })).toMatchObject({ reason: "no-engine-accepts" })
  })

  it("refuses a second run while one is already in flight", async () => {
    registerIssueRunAdapter(fakeAdapter("engine-a", { ok: true }))
    const issue = await makeIssue()
    await run({ issue: issue.id })

    expect(await run({ issue: issue.id })).toMatchObject({ status: "refused" })
    expect(await listIssueRuns({ issueId: issue.id })).toHaveLength(1)
  })

  it("refuses an issue in another workspace", async () => {
    registerIssueRunAdapter(fakeAdapter("engine-a", { ok: true }))
    const other = await createIssueProject({ projectId: "w2", name: "Venus", key: "VEN" })
    await createIssue({
      projectId: "w2",
      issueProjectId: other.id,
      title: "Not mine",
      createdBy: HUMAN,
    })

    await expect(run({ issue: "VEN-1" })).rejects.toThrow(/another workspace/)
  })
})

describe("who asked for the run", () => {
  const as = (over: Partial<BuiltInSkillContext>) =>
    skill.execute({ issue: "MERC-1" } as never, { ...CTX, ...over })

  it.each([
    ["a paused project", "project-paused"],
    ["an issue in triage", "issue-in-triage"],
  ])("starts on %s only when a person confirmed this call", async (what, reason) => {
    const starts: unknown[] = []
    registerIssueRunAdapter({
      ...fakeAdapter("engine-a", { ok: true }),
      start: async (_target, context) => {
        starts.push(context.origin)
        return { targetId: "t", status: "running" }
      },
    })
    await makeIssue(what === "an issue in triage" ? { triage: "pending" } : {})
    if (what === "a paused project") await updateIssueProject(containerId, { status: "paused" })

    // A remembered session grant, an unattended turn and an IM card.
    for (const over of [{}, { humanConfirmed: false }]) {
      await expect(as(over)).resolves.toMatchObject({
        reason: "no-engine-accepts",
        verdicts: [{ adapterId: "engine-a", reason }],
      })
    }
    await expect(
      as({ humanConfirmed: true, imBinding: { adapterId: "lark", conversationKey: "k" } as never })
    ).resolves.toMatchObject({ verdicts: [{ reason }] })
    expect(starts).toEqual([])

    await expect(as({ humanConfirmed: true })).resolves.toMatchObject({ status: "started" })
    expect(starts).toEqual(["interactive"])
  })
})

it("carries the exact skill run through availability and engine dispatch", async () => {
  const adapter = fakeAdapter("engine-identity", { ok: true })
  const canRun = jest.fn(async (target) =>
    target.credentialContext?.executionRunId === "exact-skill-run"
      ? ({ ok: true } as const)
      : ({ ok: false, reason: "no-github-account" } as const)
  )
  registerIssueRunAdapter({ ...adapter, canRun })
  const issue = await makeIssue()
  expect(
    await skill.execute({ issue: issue.id } as never, { ...CTX, executionRunId: "exact-skill-run" })
  ).toMatchObject({ status: "started" })
  expect(canRun).toHaveBeenLastCalledWith(
    expect.objectContaining({
      credentialContext: { sessionId: "s1", executionRunId: "exact-skill-run" },
    })
  )
})
