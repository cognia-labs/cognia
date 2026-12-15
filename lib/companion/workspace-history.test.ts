/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Ajv from "ajv"
import responseSchemas from "@/protocol/companion-response-schemas.json"
import requestSchemas from "@/protocol/companion-request-schemas.json"
import { readGrantedHistory } from "@/lib/devices/workspace-grants"
import { transport } from "@/lib/tauri"
import { getDb } from "@/lib/db/schema"
import {
  setActiveRuntimeTargetContext,
  clearActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { readWorkspaceHistory } from "./workspace-history"

const request = {
  callerAccountId: "local-default",
  registeredPath: "/host/project",
  workspaceId: "root-id",
  headless: false,
  sessionId: null,
  limit: 1,
  offset: 0,
}
const project = {
  id: "p",
  roots: [
    { id: "root-id", path: "/host/project/", isPrimary: true },
    { id: "secondary", path: "/host/secondary" },
  ],
}
const session = {
  id: "s",
  title: "Conversation",
  projectId: "p",
  createdAt: 1,
  updatedAt: 2,
  scratchpad: "notes",
}
const message = {
  id: "user1",
  sessionId: "s",
  role: "user",
  createdAt: 1,
  projectId: "p",
  parts: [
    { type: "text", text: "Question", providerMetadata: { internal: "note" } },
    { type: "file", url: "file:private" },
  ],
}

beforeEach(async () => {
  setActiveRuntimeTargetContext("local-default", "local-host")
  const db = getDb()
  await Promise.all([db.projects.clear(), db.sessions.clear(), db.messages.clear()])
  await db.projects.put(project as never)
  await db.sessions.bulkPut([
    session,
    { ...session, id: "older", updatedAt: 1 },
    { ...session, id: "moved", projectId: "other" },
    { ...session, id: "bound", workingDir: "/host/secondary" },
    { ...session, id: "shared", collaboration: { workspaceId: "another" } },
    { ...session, id: "hidden", visibility: "embedded" },
    { ...session, id: "archived", archivedAt: 12 },
    {
      ...session,
      id: "fixed",
      executionContext: {
        location: "local",
        projectId: "p",
        rootId: "secondary",
        projectRoot: "/host/secondary",
      },
    },
  ] as never)
})
afterEach(clearActiveRuntimeTargetContext)

it("uses current root ownership before paging and limits the title projection", async () => {
  expect(await readWorkspaceHistory(request)).toEqual({
    rows: [{ id: "s", title: "", createdAt: 1, updatedAt: 2 }],
    next_offset: 1,
  })
  expect(await readWorkspaceHistory({ ...request, offset: 1 })).toMatchObject({
    rows: [{ id: "older" }],
  })
  expect(await readWorkspaceHistory({ ...request, before: 2 })).toMatchObject({
    rows: [{ id: "older" }],
  })
  expect(
    await readWorkspaceHistory({
      ...request,
      workspaceId: "secondary",
      registeredPath: "/host/secondary",
    })
  ).toMatchObject({ rows: [{ id: "fixed" }] })
  expect(await readWorkspaceHistory({ ...request, registeredPath: "/host/moved" })).toEqual({
    rows: [],
  })
  expect(await readWorkspaceHistory({ ...request, workspaceId: "different" })).toEqual({ rows: [] })
})

it("resolves a headless directory by the Host path and rejects ambiguous matches", async () => {
  const req = { ...request, workspaceId: "project", headless: true }
  expect(await readWorkspaceHistory(req)).toMatchObject({ rows: [{ id: "s" }] })
  await getDb().projects.put({ ...project, id: "duplicate" } as never)
  expect(await readWorkspaceHistory(req)).toEqual({ rows: [] })
  await expect(readWorkspaceHistory({ ...req, sessionId: "s" })).rejects.toThrow(
    "SESSION_NOT_FOUND"
  )
})

it.each(["moved", "bound", "shared", "hidden", "archived", "fixed", "missing"])(
  "rechecks the session owner for %s",
  async (id) => {
    await expect(readWorkspaceHistory({ ...request, sessionId: id })).rejects.toThrow(
      "SESSION_NOT_FOUND"
    )
  }
)

it("returns text only and stops the next page when the session moves", async () => {
  const db = getDb()
  await db.messages.bulkPut([
    message,
    { ...message, id: "state", role: "system", createdAt: 2 },
    { ...message, id: "tool", role: "assistant", parts: [{ type: "tool-call" }], createdAt: 3 },
    { ...message, id: "foreign", projectId: "other", createdAt: 4 },
    {
      ...message,
      id: "answer",
      role: "assistant",
      createdAt: 5,
      parts: [{ type: "text", text: "Answer" }],
    },
  ] as never)
  const read = { ...request, sessionId: "s" }
  expect(await readWorkspaceHistory(read)).toEqual({
    rows: [
      {
        id: "user1",
        sessionId: "s",
        role: "user",
        createdAt: 1,
        parts: [{ type: "text", text: "Question" }],
      },
    ],
    next_offset: 1,
  })
  expect(await readWorkspaceHistory({ ...read, offset: 1 })).toMatchObject({
    rows: [{ id: "answer" }],
  })
  await db.sessions.update("s", { projectId: "other" })
  await expect(readWorkspaceHistory({ ...read, offset: 1 })).rejects.toThrow("SESSION_NOT_FOUND")
})

it("keeps member visibility for personal material and rejects a switched account", async () => {
  await getDb().messages.put({
    ...message,
    metadata: {
      personalMarks: [{ person: { kind: "local-person" }, source: "twin-history", markedAt: 1 }],
    },
  } as never)
  const result = await readWorkspaceHistory({ ...request, sessionId: "s", pairedReader: "owner" })
  expect(JSON.stringify(result)).not.toContain("Question")
  setActiveRuntimeTargetContext("other-account", "local-host")
  await expect(readWorkspaceHistory(request)).rejects.toThrow("SESSION_NOT_FOUND")
})

it("round-trips the client request and Host projection through the published page schemas", async () => {
  const ajv = new Ajv({ strict: false })
  await getDb().messages.put(message as never)
  for (const command of ["session_list", "message_get_by_session"] as const) {
    const sessionId = command === "session_list" ? null : "s"
    const result = await readWorkspaceHistory({ ...request, sessionId })
    const page = { items: result.rows }
    const validateOutput = ajv.compile({
      ...responseSchemas.commands[command],
      $defs: responseSchemas.$defs,
    })
    expect(validateOutput(page)).toBe(true)
    const call = jest.spyOn(transport, "call").mockResolvedValueOnce(page)
    try {
      const rows = await readGrantedHistory("root-id", sessionId)
      expect(rows.items[0].id).toBe(sessionId ? "user1" : "s")
      const [name, args] = call.mock.calls[0]
      expect(name).toBe(command)
      expect(args).toMatchObject({ workspaceId: "root-id" })
      const validateInput = ajv.compile(requestSchemas.commands[command])
      expect(validateInput(args)).toBe(true)
    } finally {
      call.mockRestore()
    }
  }
})
