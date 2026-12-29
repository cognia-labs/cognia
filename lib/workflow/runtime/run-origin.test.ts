import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { saveSettings } from "@/lib/db/settings"
import type { WorkflowTriggeredFrom } from "@cognia/plugin-contract/types/workflow/visual"

const mockHere = jest.fn(async (_id: string) => true)
jest.mock("@/lib/plugin/persistent-processes/place", () => ({
  conversationDirectory: async (id: string) =>
    (await mockHere(id))
      ? jest
          .requireActual<typeof import("@/lib/plugin/core/invocation-root")>(
            "@/lib/plugin/core/invocation-root"
          )
          .resolveSessionRoot(id)
      : undefined,
}))

import { isAttendedStart, originOfCaller, resolveRunOrigin } from "./run-origin"

const dbFixture = createDbTestFixture()
beforeAll(() => dbFixture.initialize())
beforeEach(async () => {
  await dbFixture.restore()
  mockHere.mockReset().mockResolvedValue(true)
  const row = { createdAt: 1, updatedAt: 1 }
  const project = (id: string, path?: string) => ({
    ...row,
    id,
    name: id,
    roots: path ? [{ id, path, isPrimary: true }] : [],
  })
  await getDb().projects.bulkPut([
    project("A", "/a"),
    project("B", "/b"),
    project("empty"),
  ] as never)
  await getDb().sessions.bulkPut([
    { ...row, id: "worktree", title: "", projectId: "A", workingDir: "/worktrees/a-1" },
    { ...row, id: "bare", title: "" },
  ] as never)
  await saveSettings({ activeProjectId: "B" })
})
afterAll(() => dbFixture.dispose())

describe("isAttendedStart", () => {
  it.each([
    ["schedule", false],
    ["trigger", false],
    ["bot", false],
    ["api", false],
    ["im", false],
    ["ui", true],
    ["chat", true],
    ["desktop", true],
  ] as Array<[WorkflowTriggeredFrom["source"], boolean]>)("%s: %s", (source, attended) => {
    expect(isAttendedStart({ source }, "desktop")).toBe(attended)
  })

  it("goes by the entrypoint when the start names nobody", () => {
    expect(isAttendedStart(undefined, undefined)).toBe(true)
    expect(isAttendedStart(undefined, "agent-tool")).toBe(true)
    for (const entrypoint of ["schedule", "trigger", "http", "bot"] as const)
      expect(isAttendedStart(undefined, entrypoint)).toBe(false)
  })
})

describe("resolveRunOrigin", () => {
  it("works in the conversation's own directory and project", async () => {
    await expect(
      resolveRunOrigin({ origin: { sessionId: "worktree" }, payload: {} })
    ).resolves.toEqual({
      origin: { sessionId: "worktree", workspaceRoot: "/worktrees/a-1", attended: true },
      projectId: "A",
    })
  })

  it("takes the conversation of an IM start from its trigger", async () => {
    const { origin } = await resolveRunOrigin({
      triggeredBy: { source: "im", sessionId: "worktree" },
      payload: null,
    })
    expect(origin).toEqual({
      sessionId: "worktree",
      workspaceRoot: "/worktrees/a-1",
      attended: false,
    })
  })

  it("prefers the project of the run it belongs to, then the one the payload names", async () => {
    const at = (input: object) =>
      resolveRunOrigin({ origin: { sessionId: "worktree" }, payload: {}, ...input })
    await expect(at({ payload: { projectId: " B " } })).resolves.toEqual({
      origin: { sessionId: "worktree", workspaceRoot: "/b", attended: true },
      projectId: "B",
    })
    await expect(at({ projectId: "empty", payload: { projectId: "B" } })).resolves.toEqual({
      origin: { sessionId: "worktree", attended: true },
      projectId: "empty",
    })
  })

  it("falls back to the open project, and forgets a conversation that is gone", async () => {
    await expect(
      resolveRunOrigin({ origin: { sessionId: "deleted" }, payload: "text" })
    ).resolves.toEqual({ origin: { workspaceRoot: "/b", attended: true }, projectId: "B" })
  })

  it("names no directory for a conversation that works elsewhere", async () => {
    mockHere.mockResolvedValue(false)
    const { origin, projectId } = await resolveRunOrigin({
      origin: { sessionId: "worktree" },
      payload: {},
    })
    expect(origin).toEqual({ sessionId: "worktree", attended: true })
    expect(projectId).toBe("A")
  })

  it("admits the run when the conversation's place cannot be read", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    mockHere.mockRejectedValue(new Error("no runtime"))
    await expect(
      resolveRunOrigin({ origin: { sessionId: "worktree" }, payload: {} })
    ).resolves.toMatchObject({ projectId: "A", origin: { sessionId: "worktree" } })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("directory"), expect.any(Error))
    warn.mockRestore()
  })

  it("lets a child inherit where its parent works and who is there, but not its version", async () => {
    const parent = { sessionId: "worktree", workspaceRoot: "/x", versionId: "v1", attended: false }
    const child = { origin: parent, projectId: "A", payload: {} }
    await expect(resolveRunOrigin({ ...child, versionId: "v2" })).resolves.toEqual({
      origin: { ...parent, versionId: "v2" },
      projectId: "A",
    })
    // A failure handler runs the same version without a deployment of its own.
    await expect(resolveRunOrigin(child)).resolves.toMatchObject({ origin: { versionId: "v1" } })
  })
})

describe("originOfCaller", () => {
  const origin = {
    sessionId: "worktree",
    workspaceRoot: "/worktrees/a-1",
    versionId: "v1",
    attended: false,
  }
  const { versionId: _version, ...inherited } = origin

  beforeEach(async () => {
    await getDb().workflowRuns.bulkPut([
      { id: "nightly", workflowId: "wf", projectId: "A", origin },
      { id: "older", workflowId: "wf", triggeredBy: { source: "schedule" } },
    ] as never)
    await getDb().executionRuns.bulkPut([
      { id: "agent-step", parentRunId: "execution:workflow:nightly" },
      { id: "its-tool", parentRunId: "agent-step" },
      { id: "cron-task", actingIdentity: { trigger: "schedule" } },
      { id: "its-child", parentRunId: "cron-task", actingIdentity: { trigger: "child" } },
      { id: "chat", actingIdentity: { trigger: "local" } },
      { id: "loop-a", parentRunId: "loop-b" },
      { id: "loop-b", parentRunId: "loop-a" },
    ] as never)
  })

  it.each(["execution:workflow:nightly", "agent-step", "its-tool"])(
    "takes over the place and the presence of the workflow run behind %s",
    async (id) => {
      await expect(originOfCaller(id)).resolves.toEqual({ origin: inherited, projectId: "A" })
    }
  )

  it("knows that nobody watches a run that a schedule stands behind", async () => {
    for (const id of ["cron-task", "its-child", "execution:workflow:older"])
      await expect(originOfCaller(id)).resolves.toEqual({ origin: { attended: false } })
  })

  it.each([undefined, "", "chat", "loop-a", "unknown", "execution:workflow:deleted"])(
    "has nothing to say about %s",
    async (id) => {
      await expect(originOfCaller(id)).resolves.toBeUndefined()
    }
  )
})
