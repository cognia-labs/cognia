/**
 * @jest-environment jsdom
 *
 * A move on a real database: what commits together, and that a plugin's
 * `updateSession` takes the same path (W06, W07).
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    dispatchProjectSwitch: jest.fn(),
    dispatchSessionLinked: jest.fn(),
    dispatchSessionUnlinked: jest.fn(),
  }),
}))
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: jest.fn(async () => null),
}))

import { putProject } from "@/lib/db/projects"
import { getDb } from "@/lib/db/schema"
import { useSessionStore } from "@/stores/chat/session-store"
import { useProjectStore } from "@/stores/project/project-store"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { moveSessionWorkspaceRouted } from "./session-workspace-move-writes"

const project = (id: string, sessionIds: string[] = []) =>
  ({
    id,
    name: id,
    roots: [{ id: `r-${id}`, path: `/repos/${id}`, isPrimary: true }],
    knowledgeBase: [],
    sessionIds,
    createdAt: new Date(1),
    updatedAt: new Date(1),
    lastAccessedAt: new Date(1),
  }) as unknown as Project

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
  await putProject(project("a", ["s1"]))
  await putProject(project("b"))
  const db = getDb()
  await db.sessionFolders.put({ id: "f", projectId: "a", name: "F", order: 0 } as never)
  await db.sessions.put({
    id: "s1",
    title: "S",
    kind: "direct",
    projectId: "a",
    folderId: "f",
    createdAt: 1,
    updatedAt: 1,
  } as never)
  await db.messages.put({ id: "m1", sessionId: "s1", projectId: "a", createdAt: 1 } as never)
  await db.artifacts.put({ id: "art", sessionId: "s1", projectId: "a", updatedAt: 1 } as never)
  useSessionStore.setState({
    loaded: true,
    sessions: [(await db.sessions.get("s1")) as never],
    activeSessionId: null,
  })
})

const owners = async () => {
  const db = getDb()
  return [
    (await db.sessions.get("s1"))?.projectId,
    (await db.messages.get("m1"))?.projectId,
    (await db.artifacts.get("art"))?.projectId,
  ]
}
const rosters = () =>
  Object.fromEntries(useProjectStore.getState().projects.map((p) => [p.id, p.sessionIds]))

it("moves nothing when one of the conversation's rows cannot be written (W06)", async () => {
  const fail = () => {
    throw new Error("artifact write failed")
  }
  getDb().artifacts.hook("updating", fail)
  try {
    await expect(moveSessionWorkspaceRouted("s1", "b")).rejects.toThrow("artifact write failed")
  } finally {
    getDb().artifacts.hook("updating").unsubscribe(fail)
  }
  expect(await owners()).toEqual(["a", "a", "a"])
  expect(rosters()).toMatchObject({ a: ["s1"], b: [] })

  // Nothing half-moved, so the retry is not refused as already there.
  await expect(moveSessionWorkspaceRouted("s1", "b")).resolves.toEqual({ status: "moved" })
  expect(await owners()).toEqual(["b", "b", "b"])
  expect(rosters()).toMatchObject({ a: [], b: ["s1"] })
})

it("moves everything a plugin's updateSession names, and drops the old folder (W07)", async () => {
  await useSessionStore.getState().updateSession("s1", { projectId: "b", title: "Moved" })
  expect(await owners()).toEqual(["b", "b", "b"])
  const row = await getDb().sessions.get("s1")
  expect(row?.title).toBe("Moved")
  expect(row?.folderId).toBeUndefined()
  expect(row?.executionContext?.projectId).toBe("b")
})

it("refuses a plugin's move of an archived conversation, as every surface does (W07)", async () => {
  await getDb().sessions.update("s1", { archivedAt: 5 })
  await expect(useSessionStore.getState().updateSession("s1", { projectId: "b" })).rejects.toThrow(
    "session-archived"
  )
  expect(await owners()).toEqual(["a", "a", "a"])
})
