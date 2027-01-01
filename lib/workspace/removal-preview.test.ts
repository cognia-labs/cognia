/** @jest-environment jsdom */

import "fake-indexeddb/auto"

import { installBot, updateBotInstallation } from "@/lib/db/bot-installations"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { previewWorkspaceRemoval } from "./removal-preview"

const mockTasks = jest.fn(async () => [] as unknown[])
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: { getAllTasks: () => mockTasks(), getTask: jest.fn() },
}))
jest.mock("@/lib/scheduler/task-scheduler", () => ({ getTaskScheduler: jest.fn() }))

beforeEach(async () => {
  await __resetDbForTesting()
  const db = getDb()
  await db.sessions.bulkPut([
    { id: "s1", projectId: "A", updatedAt: 1 },
    {
      id: "s2",
      projectId: "A",
      updatedAt: 2,
      platformBinding: { adapterId: "lark", conversationKey: "k" },
    },
    { id: "s3", projectId: "B", updatedAt: 3 },
  ] as never)
  // A conversation's canvas is the conversation's, whatever its own label says.
  await db.canvasDocuments.bulkPut([
    { id: "c1", sessionId: "s1", projectId: "B" },
    { id: "c2", sessionId: "s3", projectId: "A" },
  ] as never)
  await db.projects.put({
    id: "A",
    name: "A",
    knowledgeBase: [{ id: "f", name: "notes.md" }],
  } as never)
  await db.issues.put({ id: "i1", projectId: "A" } as never)
  mockTasks.mockResolvedValue([
    { id: "t", name: "Nightly", status: "active", projectId: "A", payload: { sessionId: "s1" } },
    { id: "u", name: "Other", status: "active", projectId: "B" },
  ])
})

it("counts what the workspace holds and plans its schedules for both choices", async () => {
  await expect(previewWorkspaceRemoval({ id: "A" })).resolves.toEqual({
    projectId: "A",
    sessionIds: expect.arrayContaining(["s1", "s2"]),
    contents: { conversations: 2, artifacts: 0, canvases: 1, knowledgeFiles: 1, issues: 1 },
    schedules: {
      detach: [{ taskId: "t", name: "Nightly", action: "move", remote: false }],
      "delete-data": [{ taskId: "t", name: "Nightly", action: "pause", remote: false }],
    },
    bots: 0,
    held: { bots: 0, conversations: 0 },
  })
})

it("names what only the archive keeps stopped (W04)", async () => {
  const bot = (definitionId: string) =>
    installBot({
      definitionId,
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "workspace", workspaceId: "A" },
    })
  await bot("acme:running")
  await updateBotInstallation((await bot("acme:paused")).id, { paused: true })
  await expect(previewWorkspaceRemoval({ id: "A" })).resolves.toMatchObject({
    bots: 2,
    held: { bots: 0, conversations: 0 },
  })
  const preview = await previewWorkspaceRemoval({ id: "A", isArchived: true })
  expect(preview).toMatchObject({ bots: 2, held: { bots: 1, conversations: 1 } })
  expect(preview.schedules.detach).toEqual([
    { taskId: "t", name: "Nightly", action: "move", remote: false, hold: true, sessionId: "s1" },
  ])
})

it("rejects when the schedules cannot be read, so nothing is confirmed blind (W07)", async () => {
  mockTasks.mockRejectedValue(new Error("scheduler db closed"))
  await expect(previewWorkspaceRemoval({ id: "A" })).rejects.toThrow("scheduler db closed")
})
