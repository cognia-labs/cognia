/** What follows a shared conversation to the workspace its server named (W08). */
import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { setupDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    dispatchProjectSwitch: jest.fn(),
    dispatchSessionLinked: jest.fn(),
    dispatchSessionUnlinked: jest.fn(),
  }),
}))

import { putProject } from "@/lib/db/projects"
import { getDb } from "@/lib/db/schema"
import { getExecutionBroker } from "@/lib/execution/broker"
import { createManagedWorkspaceContext } from "@/lib/task-workspace/managed-workspace"
import { useProjectStore } from "@/stores/project/project-store"
import { relocateSharedProjection } from "./shared-chat-relocation"

const ID = "shared:room"

const project = (id: string, sessionIds: string[]) =>
  ({
    id,
    name: id,
    roots: [{ id: `root-${id}`, path: `/repos/${id}`, isPrimary: true }],
    knowledgeBase: [],
    sessionIds,
    createdAt: new Date(1),
    updatedAt: new Date(1),
    lastAccessedAt: new Date(1),
  }) as unknown as Project

async function putSession(patch: Partial<ChatSession> = {}) {
  await getDb().sessions.put({
    id: ID,
    title: "Shared",
    kind: "direct",
    projectId: "old",
    executionContext: createManagedWorkspaceContext(ID, 1, undefined, "old"),
    createdAt: 1,
    updatedAt: 5,
    collaboration: {
      orgId: "org",
      workspaceId: "old",
      sessionId: "room",
      policyRevision: 1,
      syncCursor: 0,
    },
    ...patch,
  })
}
const row = async () => (await getDb().sessions.get(ID))!

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  jest.spyOn(getExecutionBroker(), "hasActiveSession").mockReturnValue(false)
  useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
  await putProject(project("old", [ID]))
  await putProject(project("new", []))
  await getDb().messages.put({
    id: "m1",
    sessionId: ID,
    projectId: "old",
    role: "user",
    parts: [],
    createdAt: 1,
  })
})
afterEach(() => jest.restoreAllMocks())

it("moves the row, its context, folder, own rows and both rosters together", async () => {
  await getDb().sessionFolders.put({ id: "f", projectId: "old", name: "F", order: 0 } as never)
  await putSession({ folderId: "f" })

  await expect(relocateSharedProjection(ID, "new")).resolves.toBe("moved")

  const moved = await row()
  expect(moved).toMatchObject({ projectId: "new", executionContext: { projectId: "new" } })
  expect(JSON.stringify(moved.executionContext)).toContain("/repos/new")
  expect(moved.folderId).toBeUndefined()
  // The row reaches paired devices without jumping to the top of the list.
  expect(moved.updatedAt).toBeGreaterThan(5)
  expect(moved.lastMessageAt).toBe(5)
  expect((await getDb().messages.get("m1"))?.projectId).toBe("new")
  const rosters = useProjectStore.getState().projects.map((p) => [p.id, p.sessionIds])
  expect(Object.fromEntries(rosters)).toMatchObject({ old: [], new: [ID] })
})

it("drops a context this device has no workspace to rebuild", async () => {
  await putSession()
  await expect(relocateSharedProjection(ID, "elsewhere")).resolves.toBe("moved")
  expect(await row()).toMatchObject({ projectId: "elsewhere" })
  expect((await row()).executionContext).toBeUndefined()
})

it("keeps the folder on another machine an SSH conversation works in", async () => {
  const executionContext = {
    ...createManagedWorkspaceContext(ID, 1, undefined, "old"),
    workspaceBinding: { kind: "ssh", hostId: "box", remotePath: "/srv" },
  } as unknown as ChatSession["executionContext"]
  await putSession({ executionContext })
  await relocateSharedProjection(ID, "elsewhere")
  expect((await row()).executionContext).toEqual({ ...executionContext, projectId: "elsewhere" })
})

it("repairs a row whose project was changed without its context", async () => {
  await putSession({ projectId: "new" })
  await expect(relocateSharedProjection(ID, "new")).resolves.toBe("moved")
  expect((await row()).executionContext?.projectId).toBe("new")
  expect((await getDb().messages.get("m1"))?.projectId).toBe("new")
})

it("writes nothing for a room that stayed, or one that is not here", async () => {
  await putSession()
  const before = await row()
  await expect(relocateSharedProjection(ID, "old")).resolves.toBe("in-place")
  expect(await row()).toEqual(before)
  await expect(relocateSharedProjection("unknown", "new")).resolves.toBe("in-place")
})

it("waits for a running turn", async () => {
  await putSession()
  jest.spyOn(getExecutionBroker(), "hasActiveSession").mockReturnValue(true)
  await expect(relocateSharedProjection(ID, "new")).resolves.toBe("postponed")
  expect((await row()).projectId).toBe("old")
  expect((await getDb().messages.get("m1"))?.projectId).toBe("old")
})
