/** @jest-environment jsdom */
import { withPluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import { openInvocationRoot } from "@/lib/plugin/core/invocation-root"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { sandboxSessionRuntime } from "@/lib/sandbox/session-runtime"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { useProjectStore } from "@/stores/project/project-store"
import type { CreateArtifactOptions } from "@cognia/plugin-contract/types/plugin/plugin"

import { createArtifactAPI } from "./artifact-api"
import { initializePluginPermissions } from "./permission-api"

const PLUGIN = "reporter"
const fixture = createDbTestFixture({ seeded: false })
const api = createArtifactAPI(PLUGIN)

beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  initializePluginPermissions(PLUGIN, ["artifact:read", "artifact:write"])
  const row = { createdAt: 1, updatedAt: 1 }
  await getDb().sessions.bulkPut([
    { ...row, id: "a", title: "", projectId: "A", workingDir: "/worktrees/a" },
    { ...row, id: "b", title: "", projectId: "B", workingDir: "/worktrees/b" },
    {
      ...row,
      id: "remote",
      title: "",
      projectId: "A",
      workingDir: "/srv/a",
      executionContext: { workspaceBinding: { kind: "ssh" } },
    },
  ] as never)
  useProjectStore.setState({ activeProjectId: "on-screen" })
  useArtifactStore.setState({ artifacts: {} })
})
afterAll(fixture.dispose)

const create = async (options: Partial<CreateArtifactOptions> = {}) => {
  const id = await api.createArtifact({
    title: "Report",
    content: "{}",
    type: "document",
    language: "json",
    ...options,
  })
  const { sessionId, projectId, metadata } = api.getArtifact(id)!
  return { sessionId, projectId, root: metadata?.plugin?.workspaceRoot }
}
/** Run `body` while a call into the plugin is open. */
async function duringCall(
  call: { root?: string; sessionId?: string; executionRunId?: string },
  body: (invocationId: string) => Promise<void>
) {
  const close = openInvocationRoot("call", async () => call.root, call)
  try {
    await body("call")
  } finally {
    close()
  }
}

it("belongs to the conversation, project and worktree of the call that makes it", async () => {
  await duringCall({ root: "/worktrees/a", sessionId: "a" }, async (invocationId) => {
    const ofCall = { sessionId: "a", projectId: "A", root: "/worktrees/a" }
    expect(await create({ invocationId })).toEqual(ofCall)
    // While it is the only call that runs, the plugin need not name it.
    const context = { executionRunId: "r", invocationId }
    expect(await withPluginExecutionContext(PLUGIN, context, () => create())).toEqual(ofCall)
  })
})

it("remembers where it was made when another conversation keeps it", async () => {
  await duringCall({ root: "/worktrees/a", sessionId: "a" }, async (invocationId) => {
    expect(await create({ invocationId, sessionId: "b" })).toEqual({
      sessionId: "b",
      projectId: "B",
      root: "/worktrees/a",
    })
  })
})

it("takes the directory of its conversation when no call makes it", async () => {
  expect(await create({ sessionId: "b" })).toEqual({
    sessionId: "b",
    projectId: "B",
    root: "/worktrees/b",
  })
})

it("names no directory that is not on this machine", async () => {
  expect(await create({ sessionId: "remote" })).toEqual({ sessionId: "remote", projectId: "A" })
  await duringCall({ root: "/srv/a", sessionId: "remote" }, async (invocationId) => {
    expect((await create({ invocationId })).root).toBeUndefined()
  })
})

it("is made all the same when its directory cannot be found", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
  const broken = jest.spyOn(sandboxSessionRuntime, "activeRefForSession").mockImplementation(() => {
    throw new Error("no runtime")
  })
  try {
    expect(await create({ sessionId: "b" })).toEqual({ sessionId: "b", projectId: "B" })
  } finally {
    broken.mockRestore()
    warn.mockRestore()
  }
})

it("belongs to the project alone without a conversation, or for a delegated child", async () => {
  expect(await create()).toEqual({ sessionId: "", projectId: "on-screen" })
  await duringCall(
    { root: "/worktrees/a", sessionId: "child-without-row" },
    async (invocationId) => {
      expect((await create({ invocationId })).sessionId).toBe("")
    }
  )
})

it("belongs to the project of its run when no conversation can keep it", async () => {
  await getDb().executionRuns.bulkPut([
    { id: "execution:workflow:nightly", projectId: "A" },
    { id: "delegated", parentRunId: "execution:workflow:nightly" },
  ] as never)
  const inRun = (executionRunId: string, sessionId?: string) =>
    new Promise((resolve) =>
      duringCall({ root: "/worktrees/a", sessionId, executionRunId }, async (invocationId) =>
        resolve(await create({ invocationId }))
      )
    )
  await expect(inRun("execution:workflow:nightly")).resolves.toEqual({
    sessionId: "",
    projectId: "A",
    root: "/worktrees/a",
  })
  await expect(inRun("delegated", "child-without-row")).resolves.toMatchObject({ projectId: "A" })
  await expect(inRun("execution:workflow:nightly", "b")).resolves.toMatchObject({
    sessionId: "b",
    projectId: "B",
  })
})

it("does not let the plugin say where it was made", async () => {
  const plugin = {
    kind: `${PLUGIN}/report`,
    schemaVersion: 1,
    ownerPluginId: PLUGIN,
    workspaceRoot: "/somewhere/else",
  }
  expect((await create({ sessionId: "b", metadata: { plugin } })).root).toBe("/worktrees/b")
  const id = await api.createArtifact({
    title: "Report",
    content: "{}",
    language: "json",
    sessionId: "b",
  })
  api.updateArtifact(id, { expectedVersion: 1, metadata: { plugin } })
  expect(api.getArtifact(id)?.metadata?.plugin?.workspaceRoot).toBe("/worktrees/b")
})

it("makes nothing for a conversation that is gone", async () => {
  await expect(create({ sessionId: "deleted" })).rejects.toThrow("no longer exists")
  expect(api.listArtifacts()).toEqual([])
})

it("makes nothing once the signal has aborted, also while it looks things up", async () => {
  const controller = new AbortController()
  const pending = create({ sessionId: "a", signal: controller.signal })
  controller.abort(new Error("stopped by the user"))
  await expect(pending).rejects.toThrow("stopped by the user")
  await expect(create({ sessionId: "a", signal: controller.signal })).rejects.toThrow("stopped")
  expect(api.listArtifacts()).toEqual([])
})
