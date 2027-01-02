// The cascade asks the project-knowledge module to drop the workspace's
// remote vector collection, best-effort. Mock it so tests control whether the
// (fake) store accepts the drop.
const mockDropCollection = jest.fn(async (_projectId: string): Promise<void> => undefined)
jest.mock("@/lib/project-knowledge/ingest/persist", () => ({
  ...jest.requireActual("@/lib/project-knowledge/ingest/persist"),
  dropProjectVectorCollection: (projectId: string) => mockDropCollection(projectId),
}))

const mockDeleteExternalSession = jest.fn().mockResolvedValue(undefined)
const mockAgentInvoke = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/ai/agent/external/manager", () => ({
  getExternalAgentManager: () => ({
    deleteSession: (...args: unknown[]) => mockDeleteExternalSession(...args),
  }),
}))
jest.mock("@/lib/ai/agent/external/agent-transport", () => ({
  agentInvoke: (...args: unknown[]) => mockAgentInvoke(...args),
}))

import Dexie from "dexie"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { libraryPinOwner } from "./files-library-items"
import { LIBRARY_REF_SESSION_ID } from "./message-media-refs"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "./schema"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import { createDbTestFixture } from "./test-fixture"
import { getSettings, saveSettings } from "./settings"
import { loggers } from "@cognia/logging"
import { commitTranscriptIndexPage } from "./chat-transcript-index"
import { enqueueOutbound } from "./outbound-jobs"
import { deleteProjectRow } from "./projects"
import { metadataWithRemovalMarker } from "@/lib/workspace/workspace-removal"

import {
  assertWorkspaceAppsConfirmed,
  WorkspaceAppsUnconfirmedError,
  deleteProjectCascade,
  detachProjectContents,
  ensureDefaultProject,
  resolveScopeProjectId,
  resolveSessionProjectId,
  restampSessionOwnedRows,
  retryProjectCleanup,
  scopedWhere,
  DEFAULT_PROJECT_ID,
} from "./project-scope"

describe("project-scope helper", () => {
  const dbFixture = createDbTestFixture()

  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    mockDeleteExternalSession.mockReset().mockResolvedValue(undefined)
    mockAgentInvoke.mockReset().mockResolvedValue(undefined)
    await dbFixture.restore()
    // Let the background built-in seed settle before exercising heavy
    // multi-table cascades, so seeding transactions don't race the test.
  })
  afterAll(dbFixture.dispose)

  describe("resolveScopeProjectId", () => {
    it("returns an explicit id verbatim without touching settings", async () => {
      expect(await resolveScopeProjectId("proj-explicit")).toBe("proj-explicit")
      // No Default was auto-created.
      expect(await getDb().projects.get(DEFAULT_PROJECT_ID)).toBeUndefined()
    })

    it("returns the persisted active project id when set", async () => {
      await saveSettings({ activeProjectId: "proj-active" })
      expect(await resolveScopeProjectId()).toBe("proj-active")
    })

    it("resolves a supplied settings snapshot without overriding explicit or expired scope", async () => {
      await saveSettings({ activeProjectId: "later" })
      const snapshot = { activeProjectId: "earlier" }
      expect(await resolveScopeProjectId(undefined, undefined, snapshot)).toBe("earlier")
      expect(await resolveScopeProjectId("chosen", undefined, snapshot)).toBe("chosen")
      const expired = {
        db: getDb(),
        assertActive: () => {
          throw new Error("Scope changed")
        },
      }
      await expect(resolveScopeProjectId(null, expired, snapshot)).rejects.toThrow("Scope changed")
    })

    it.each(["settings read", "project insert"] as const)(
      "leaves another account's active project intact after switching during the %s",
      async (step) => {
        const source = getDb()
        const changeAccount = async () => {
          const account = "during-default-project"
          activateAccountDatabase(account, "web-standalone")
          activateAccountContentCipher(
            await AccountContentCipher.createForTesting(account, getDb().name)
          )
          await saveSettings({ activeProjectId: "other-project" })
        }
        const read = source.settings.get.bind(source.settings)
        const write = source.projects.put.bind(source.projects)
        const operation =
          step === "settings read"
            ? jest.spyOn(source.settings, "get").mockImplementationOnce(() =>
                read("singleton").then(async (row) => {
                  await changeAccount()
                  return row
                })
              )
            : jest.spyOn(source.projects, "put").mockImplementationOnce((project) =>
                write(project).then(async (id) => {
                  await changeAccount()
                  return id
                })
              )
        try {
          const result = await Promise.allSettled([resolveScopeProjectId()])
          expect(getDb().name).not.toBe(source.name)
          expect((await getSettings()).activeProjectId).toBe("other-project")
          expect(await getDb().projects.get(DEFAULT_PROJECT_ID)).toBeUndefined()
          expect(result).toMatchObject([
            { status: "rejected", reason: { name: "DatabaseScopeChangedError" } },
          ])
        } finally {
          operation.mockRestore()
          if (getDb().name !== source.name) await getDb().delete()
          lockAccountContentCipher()
          clearAccountDatabaseSelection()
        }
      }
    )

    it("auto-creates + activates a Default workspace when none is active", async () => {
      const id = await resolveScopeProjectId()
      expect(id).toBe(DEFAULT_PROJECT_ID)
      expect(await getDb().projects.get(DEFAULT_PROJECT_ID)).toBeDefined()
      expect((await getSettings()).activeProjectId).toBe(DEFAULT_PROJECT_ID)
    })
  })

  describe("ensureDefaultProject", () => {
    it("does not create or activate a default workspace after its scope expires", async () => {
      const db = getDb()
      let active = true
      const read = jest.spyOn(db.projects, "get").mockImplementationOnce(() => {
        active = false
        return Dexie.Promise.resolve(undefined)
      })
      const projectWrite = jest.spyOn(db.projects, "put")
      const settingsWrite = jest.spyOn(db.settings, "put")
      try {
        await expect(
          ensureDefaultProject({
            db,
            assertActive: () => {
              if (!active) throw new Error("Scope changed")
            },
          })
        ).rejects.toThrow("Scope changed")
        expect(projectWrite).not.toHaveBeenCalled()
        expect(settingsWrite).not.toHaveBeenCalled()
      } finally {
        read.mockRestore()
        projectWrite.mockRestore()
        settingsWrite.mockRestore()
      }
    })

    it("is idempotent — a second call returns the same row, no duplicate", async () => {
      const a = await ensureDefaultProject()
      const b = await ensureDefaultProject()
      expect(a.id).toBe(b.id)
      expect(await getDb().projects.count()).toBe(1)
    })

    it("re-activates the Default when it exists but the active pointer was cleared", async () => {
      await ensureDefaultProject()
      await saveSettings({ activeProjectId: null })
      const again = await ensureDefaultProject()
      expect(again.id).toBe(DEFAULT_PROJECT_ID)
      expect((await getSettings()).activeProjectId).toBe(DEFAULT_PROJECT_ID)
    })
  })

  describe("resolveSessionProjectId", () => {
    it("returns the session's own projectId", async () => {
      await getDb().sessions.put({
        id: "s1",
        projectId: "proj-A",
        title: "a",
        updatedAt: 1,
        createdAt: 1,
      } as never)
      expect(await resolveSessionProjectId("s1")).toBe("proj-A")
    })

    it("prefers an explicit override over the session lookup", async () => {
      expect(await resolveSessionProjectId("s1", "proj-forced")).toBe("proj-forced")
    })

    it("falls back to the active project for an unknown session", async () => {
      await saveSettings({ activeProjectId: "proj-active" })
      expect(await resolveSessionProjectId("ghost")).toBe("proj-active")
    })
  })

  describe("scopedWhere", () => {
    it("filters a table to one workspace", async () => {
      const db = getDb()
      await db.sessions.bulkPut([
        { id: "s1", projectId: "A", title: "a", updatedAt: 1, createdAt: 1 },
        { id: "s2", projectId: "B", title: "b", updatedAt: 2, createdAt: 2 },
      ] as never)
      const rows = await scopedWhere(db.sessions, "A").toArray()
      expect(rows.map((r) => r.id)).toEqual(["s1"])
    })
  })

  describe("deleteProjectCascade", () => {
    it("keeps the source until its installed app has been explicitly uninstalled", async () => {
      const db = getDb()
      await db.artifacts.put({ id: "art", sessionId: "missing", projectId: "A" } as never)
      await db.artifactAppInstalls.put({
        installId: "inst",
        artifactId: "art",
        sessionId: "missing",
        projectId: "A",
      } as never)
      // The admission check names the same apps the cascade would refuse for (W05).
      await expect(assertWorkspaceAppsConfirmed("A", [], [])).rejects.toMatchObject({
        code: "workspace_apps_unconfirmed",
        installIds: ["inst"],
      })
      await expect(assertWorkspaceAppsConfirmed("A", [], ["inst"])).resolves.toBeUndefined()
      await expect(deleteProjectCascade("A")).rejects.toBeInstanceOf(WorkspaceAppsUnconfirmedError)
      expect(await db.artifacts.get("art")).toBeDefined()
      expect(await db.artifactAppInstalls.get("inst")).toBeDefined()
      await expect(deleteProjectCascade("A", ["inst"])).rejects.toThrow(/cannot be uninstalled/)
      expect(await db.artifactAppInstalls.get("inst")).toBeDefined()
      const mockRemoveApps = jest.fn()
      mockRemoveApps.mockRejectedValueOnce(new Error("native unavailable"))
      await expect(deleteProjectCascade("A", ["inst"], mockRemoveApps)).rejects.toThrow(
        "native unavailable"
      )
      expect(await db.artifacts.get("art")).toBeDefined()
      mockRemoveApps.mockImplementationOnce(async () => db.artifactAppInstalls.delete("inst"))
      await deleteProjectCascade("A", ["inst"], mockRemoveApps)
      // One call for each app, so the removal can record each as it goes (W05).
      expect(mockRemoveApps).toHaveBeenLastCalledWith(
        expect.objectContaining({ installId: "inst" })
      )
      expect(await db.artifacts.get("art")).toBeUndefined()
    })
    it("settles the deleted workspace's outbound executions without touching another workspace", async () => {
      const db = getDb()
      const create = async (projectId: string) => {
        await saveSettings({ activeProjectId: projectId })
        return enqueueOutbound({
          adapterId: "workspace-adapter",
          conversationKey: `telegram:workspace-adapter:${projectId}`,
          source: "manual",
          request: {
            conversationRef: { platform: "telegram", adapterId: "workspace-adapter" },
            segments: [{ type: "text", text: "queued" }],
            metadata: { idempotencyKey: crypto.randomUUID() },
          },
        })
      }
      const removed = await create("A")
      const keep = await create("B")
      await deleteProjectCascade("A")
      expect(await db.outboundQueue.get(removed.id)).toBeUndefined()
      expect(await db.executionRuns.get(`execution:job:outbound:${removed.id}`)).toMatchObject({
        status: "cancelled",
      })
      expect(await db.outboundQueue.get(keep.id)).toBeDefined()
      expect(await db.executionRuns.get(`execution:job:outbound:${keep.id}`)).toMatchObject({
        status: "running",
      })
      expect(await db.syncTombstones.get(["outboundQueue", removed.id])).toBeDefined()
    })

    it("leaves only content-free tombstones of the workspace's operation completions", async () => {
      const db = getDb()
      await db.sessions.put({
        id: "bot-chat",
        projectId: "A",
        title: "Bot",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await db.sessions.put({
        id: "other-chat",
        projectId: "B",
        title: "Other",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      const completion = (sessionId: string) => ({
        version: 1 as const,
        operationId: `op-${sessionId}`,
        requestFingerprint: "digest",
        sessionId,
        result: { sessionId, text: "the deleted reply", status: "completed" as const },
      })
      await db.sharedRunJournals.bulkPut([
        { id: "op-bot", agentTurnOperation: completion("bot-chat") },
        { id: "op-other", agentTurnOperation: completion("other-chat") },
      ] as never)
      await deleteProjectCascade("A")
      expect((await db.sharedRunJournals.get("op-bot"))?.agentTurnOperation).toEqual({
        version: 1,
        operationId: "op-bot-chat",
        requestFingerprint: "digest",
        sessionId: "bot-chat",
        deleted: true,
      })
      expect(JSON.stringify(await db.sharedRunJournals.get("op-bot"))).not.toContain(
        "deleted reply"
      )
      expect((await db.sharedRunJournals.get("op-other"))?.agentTurnOperation?.result?.text).toBe(
        "the deleted reply"
      )
    })

    it("cleans the gateway tasks a conversation retained across model switches", async () => {
      const db = getDb()
      mockDeleteExternalSession.mockClear()
      await db.sessions.put({
        id: "switched-chat",
        projectId: "A",
        title: "Switched",
        createdAt: 1,
        updatedAt: 1,
        engineSession: {
          engine: "external",
          agentId: "agent",
          nativeId: "cognia-gateway:task-b:native",
          retained: [
            { agentId: "agent", nativeId: "cognia-gateway:task-a:native" },
            { agentId: "agent", nativeId: "cognia-gateway:task-b:native" },
          ],
        },
      } as never)
      await deleteProjectCascade("A")
      expect(mockDeleteExternalSession).toHaveBeenCalledWith(
        "agent",
        "cognia-gateway:task-a:native"
      )
      expect(mockDeleteExternalSession).toHaveBeenCalledWith(
        "agent",
        "cognia-gateway:task-b:native"
      )
      expect(await db.sessions.get("switched-chat")).toBeUndefined()
    })

    it("cleans chat and Squad gateway histories first and retains workspace data on failure", async () => {
      const db = getDb()
      await db.sessions.put({
        id: "managed-chat",
        projectId: "A",
        title: "Managed",
        createdAt: 1,
        updatedAt: 1,
        engineSession: {
          engine: "external",
          agentId: "agent",
          nativeId: "cognia-gateway:chat-task:native",
        },
      } as never)
      await db.agentTeamRuns.put({
        id: "managed-run",
        teamId: "team",
        projectId: "A",
        objective: "Work",
        decisionVersion: 0,
        priority: 1,
        status: "completed",
        createdAt: 1,
        updatedAt: 1,
      })
      await db.agentTeamChildRuns.put({
        id: "managed-child",
        runId: "managed-run",
        teamId: "team",
        teammateId: "mate",
        taskId: "task",
        repositoryId: "primary",
        attempt: 1,
        status: "completed",
        sessionId: "cognia-gateway:team-task:native",
        createdAt: 1,
        updatedAt: 1,
        resourceUsage: {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          wallTimeMs: 0,
          toolTimeMs: 0,
          attempts: 1,
          failures: 0,
        },
      })
      mockAgentInvoke.mockRejectedValueOnce(new Error("task active"))
      await expect(deleteProjectCascade("A")).rejects.toThrow("task active")
      expect(await db.sessions.get("managed-chat")).toBeDefined()
      expect(await db.agentTeamChildRuns.get("managed-child")).toBeDefined()
      await deleteProjectCascade("A")
      expect(mockDeleteExternalSession).toHaveBeenCalledWith(
        "agent",
        "cognia-gateway:chat-task:native"
      )
      expect(mockAgentInvoke).toHaveBeenCalledWith("external_agent_delete_gateway_task", {
        taskId: "team-task",
      })
      expect(await db.sessions.get("managed-chat")).toBeUndefined()
      expect(await db.agentTeamChildRuns.get("managed-child")).toBeUndefined()
    })

    it("records deletion markers for project sessions, messages and unread state atomically", async () => {
      await seedProjectMedia()
      const db = getDb()
      // A row stamped while the clock was ahead: a marker behind it never crosses.
      const ahead = Date.now() + 86_400_000
      await db.sessions.update("session-A", { updatedAt: ahead })
      await deleteProjectCascade("A")
      for (const [table, id] of [
        ["sessions", "session-A"],
        ["messages", "message-A"],
        ["sessionState", "session-A"],
      ]) {
        expect(await db.syncTombstones.get([table, id])).toMatchObject({ table, id })
      }
      expect((await db.syncTombstones.get(["sessions", "session-A"]))!.deletedAt).toBeGreaterThan(
        ahead
      )
      expect(await db.syncTombstones.get(["sessions", "session-B"])).toBeUndefined()
    })

    it("deletes the workspace's Files items, including ones kept from its conversations", async () => {
      await seedProjectMedia()
      const db = getDb()
      await db.libraryItems.bulkPut([
        {
          key: "artifact:a",
          kind: "artifact",
          sourceId: "a",
          projectId: "A",
          favoritedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          key: "canvas:c",
          kind: "canvas",
          sourceId: "c",
          originSessionId: "session-A",
          favoritedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          key: "artifact:b",
          kind: "artifact",
          sourceId: "b",
          projectId: "B",
          favoritedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      await deleteProjectCascade("A")
      expect(await db.libraryItems.toCollection().primaryKeys()).toEqual(["artifact:b"])
    })

    it("rolls back the project cascade when deletion evidence cannot be written", async () => {
      await seedProjectMedia()
      const db = getDb()
      const fail = jest
        .spyOn(db.syncTombstones, "bulkPut")
        .mockRejectedValueOnce(new Error("marker write failed"))
      try {
        await expect(deleteProjectCascade("A")).rejects.toThrow("marker write failed")
        expect(await db.sessions.get("session-A")).toBeDefined()
        expect(await db.messages.get("message-A")).toBeDefined()
        expect(await db.messageMediaRefs.where("sessionId").equals("session-A").count()).toBe(3)
        expect(await db.syncTombstones.get(["sessions", "session-A"])).toBeUndefined()
      } finally {
        fail.mockRestore()
      }
    })

    it("uses transaction-time membership for both deletion and markers", async () => {
      await seedProjectMedia()
      const db = getDb()
      const transaction = db.transaction.bind(db)
      const intercept = jest.spyOn(db, "transaction").mockImplementationOnce((...args: unknown[]) =>
        Dexie.Promise.resolve(
          Dexie.ignoreTransaction(async () => {
            await db.sessions.update("session-A", { projectId: "B" })
            await db.messages.update("message-A", { projectId: "B" })
            await db.sessions.put({
              id: "arrived",
              projectId: "A",
              createdAt: 1,
              updatedAt: 1,
              title: "new",
            } as never)
            await db.sessionState.put({ sessionId: "arrived", lastReadAt: 1, unreadCount: 0 })
            return Reflect.apply(transaction, db, args)
          })
        )
      )
      try {
        await deleteProjectCascade("A")
        expect(await db.sessions.get("session-A")).toMatchObject({ projectId: "B" })
        expect(await db.messageMediaRefs.where("sessionId").equals("session-A").count()).toBe(3)
        expect(await db.syncTombstones.get(["sessions", "session-A"])).toBeUndefined()
        expect(await db.sessions.get("arrived")).toBeUndefined()
        expect(await db.sessionState.get("arrived")).toBeUndefined()
        expect(await db.syncTombstones.get(["sessions", "arrived"])).toBeDefined()
      } finally {
        intercept.mockRestore()
      }
    })

    it("retains newly attached gateway sessions until a retry cleans their history", async () => {
      const db = getDb()
      const transaction = db.transaction.bind(db)
      const intercept = jest.spyOn(db, "transaction").mockImplementationOnce((...args: unknown[]) =>
        Dexie.Promise.resolve(
          Dexie.ignoreTransaction(async () => {
            await db.sessions.put({
              id: "late-managed",
              projectId: "A",
              title: "Late",
              createdAt: 1,
              updatedAt: 1,
              engineSession: {
                engine: "external",
                agentId: "agent",
                nativeId: "cognia-gateway:late-task:native",
              },
            } as never)
            return Reflect.apply(transaction, db, args)
          })
        )
      )
      try {
        await expect(deleteProjectCascade("A")).rejects.toThrow("sessions changed")
        expect(await db.sessions.get("late-managed")).toBeDefined()
        expect(mockDeleteExternalSession).not.toHaveBeenCalled()
      } finally {
        intercept.mockRestore()
      }
      await deleteProjectCascade("A")
      expect(mockDeleteExternalSession).toHaveBeenCalledWith(
        "agent",
        "cognia-gateway:late-task:native"
      )
      expect(await db.sessions.get("late-managed")).toBeUndefined()
    })

    async function seedProjectMedia() {
      const db = getDb()
      for (const projectId of ["A", "B"]) {
        const sessionId = `session-${projectId}`
        await db.sessions.put({
          id: sessionId,
          projectId,
          title: projectId,
          kind: "direct",
          createdAt: 1,
          updatedAt: 1,
        })
        await db.messages.put({
          id: `message-${projectId}`,
          sessionId,
          projectId,
          role: "user",
          parts: [],
          createdAt: 1,
        } as never)
        await db.messageMediaRefs.bulkPut(
          (projectId === "A" ? ["exclusive", "shared", "recent"] : ["shared"]).map((hash) => ({
            sessionId,
            messageId: `message-${projectId}`,
            hash,
          }))
        )
        await commitTranscriptIndexPage({
          sessionId,
          revision: 1,
          complete: true,
          items: [
            {
              kind: "completed-turn",
              itemKey: "turn",
              turnKey: "turn",
              revision: 1,
              detailRevision: 1,
              status: "completed",
              userMessages: [],
              startedAt: 1,
              collapsed: { exists: false, messageCount: 1, trailingCount: 0, mediaCount: 0 },
            },
          ],
        })
      }
      for (const hash of ["exclusive", "shared", "recent", "unrelated-orphan"]) {
        await db.messageMedia.put({
          hash,
          mediaType: "image/png",
          width: 1,
          height: 1,
          blob: new Blob(["image"]),
          byteSize: 5,
          createdAt: hash === "recent" ? Date.now() : 1,
          lastUsedAt: 1,
        })
      }
    }

    it.each([
      ["delete", "A"],
      ["detach", "A"],
      ["delete", "B"],
      ["detach", "B"],
    ] as const)(
      "retains the file and pin of a moved artifact on %s with artifact label %s",
      async (mode, label) => {
        const db = getDb()
        await db.sessions.put({
          id: "moved",
          projectId: "B",
          title: "B",
          createdAt: 1,
          updatedAt: 1,
        } as never)
        for (const sessionId of ["moved", "gone"]) {
          const id = "artifact-" + sessionId
          const key = "artifact:" + id
          await db.artifacts.put({
            id,
            sessionId,
            projectId: sessionId === "moved" ? label : "A",
            type: "code",
            updatedAt: 1,
          } as never)
          await db.artifactVersions.put({
            id,
            artifactId: id,
            version: 1,
            content: "body",
            projectId: "A",
            createdAt: 1,
          })
          await db.libraryItems.put({
            key,
            kind: "artifact",
            sourceId: id,
            projectId: "A",
            favoritedAt: 1,
            mediaHash: id,
            createdAt: 1,
            updatedAt: 1,
          })
          await db.messageMediaRefs.put({
            messageId: libraryPinOwner(key),
            sessionId: LIBRARY_REF_SESSION_ID,
            hash: id,
          })
        }
        let landing: string | undefined
        if (mode === "delete") await deleteProjectCascade("A")
        else landing = (await detachProjectContents("A")).id
        expect(await db.libraryItems.get("artifact:artifact-moved")).toMatchObject({
          originSessionId: "moved",
          projectId: "B",
          favoritedAt: 1,
        })
        expect((await db.artifacts.get("artifact-moved"))?.projectId).toBe("B")
        expect((await db.artifactVersions.get("artifact-moved"))?.projectId).toBe("B")
        expect(await db.messageMediaRefs.where("hash").equals("artifact-moved").count()).toBe(1)
        const orphan = await db.libraryItems.get("artifact:artifact-gone")
        if (landing) expect(orphan?.projectId).toBe(landing)
        else expect(orphan).toBeUndefined()
        expect(await db.messageMediaRefs.where("hash").equals("artifact-gone").count()).toBe(
          landing ? 1 : 0
        )
      }
    )

    it.each(["delete", "detach"])(
      "rolls back %s when the Host changes while recording the removal",
      async (mode) => {
        const db = getDb()
        await db.sessions.put({
          id: "late",
          projectId: "A",
          title: "A",
          createdAt: 1,
          updatedAt: 1,
        } as never)
        await db.artifacts.put({
          id: "late-file",
          sessionId: "late",
          projectId: "A",
          type: "code",
          updatedAt: 1,
        } as never)
        const switchTarget = async () => setActiveRuntimeTargetContext("acct_local", "host-after")
        try {
          const removal =
            mode === "delete"
              ? deleteProjectCascade("A", [], undefined, switchTarget)
              : detachProjectContents("A", switchTarget)
          await expect(removal).rejects.toMatchObject({ code: "workspace_changed_during_removal" })
          expect((await db.sessions.get("late"))?.projectId).toBe("A")
          expect((await db.artifacts.get("late-file"))?.projectId).toBe("A")
        } finally {
          clearActiveRuntimeTargetContext()
        }
      }
    )

    it("leaves cleanup to the original workspace when the account changes at commit", async () => {
      await seedProjectMedia()
      try {
        const result = await deleteProjectCascade("A", [], undefined, async () => {
          Dexie.currentTransaction!.on("complete", () => activateAccountDatabase("changed-project"))
        })
        expect(result.residue).toEqual(["media", "runtime-objects", "vectors"])
        expect(mockDropCollection).not.toHaveBeenCalled()
      } finally {
        clearAccountDatabaseSelection()
      }
    })

    it("removes derived session indexes and only unreferenced candidate media", async () => {
      await seedProjectMedia()
      await deleteProjectCascade("A")

      const db = getDb()
      expect(await db.messageMediaRefs.toArray()).toEqual([
        { sessionId: "session-B", messageId: "message-B", hash: "shared" },
      ])
      expect((await db.chatTurnSummaries.toArray()).map((row) => row.sessionId)).toEqual([
        "session-B",
      ])
      expect((await db.chatTranscriptIndexState.toArray()).map((row) => row.sessionId)).toEqual([
        "session-B",
      ])
      expect((await db.messageMedia.toArray()).map((row) => row.hash).sort()).toEqual([
        "recent",
        "shared",
        "unrelated-orphan",
      ])
      expect(await db.messages.get("message-B")).toBeDefined()
    })

    it("rolls back project and derived rows when the cascade fails", async () => {
      await seedProjectMedia()
      const db = getDb()
      const failDelete = () => {
        throw new Error("derived delete failed")
      }
      db.chatTranscriptIndexState.hook("deleting", failDelete)
      try {
        await expect(deleteProjectCascade("A")).rejects.toThrow("derived delete failed")
      } finally {
        db.chatTranscriptIndexState.hook("deleting").unsubscribe(failDelete)
      }
      expect(await db.sessions.get("session-A")).toBeDefined()
      expect(await db.messages.get("message-A")).toBeDefined()
      expect(await db.messageMediaRefs.count()).toBe(4)
      expect(await db.chatTurnSummaries.count()).toBe(2)
      expect(await db.chatTranscriptIndexState.count()).toBe(2)
      expect(await db.messageMedia.count()).toBe(4)
    })

    it("reports media GC failure as residue instead of failing a committed cascade", async () => {
      await seedProjectMedia()
      const db = getDb()
      const failDelete = () => {
        throw new Error("media unavailable")
      }
      db.messageMedia.hook("deleting", failDelete)
      const warn = jest.spyOn(loggers.store, "warn").mockImplementation(() => {})
      try {
        await expect(deleteProjectCascade("A")).resolves.toEqual({ residue: ["media"] })
        expect(warn).toHaveBeenCalledWith("project media cleanup failed", {
          projectId: "A",
          error: "Error: media unavailable",
        })
      } finally {
        db.messageMedia.hook("deleting").unsubscribe(failDelete)
        warn.mockRestore()
      }
      expect(await db.sessions.get("session-A")).toBeUndefined()
      expect(await db.messageMediaRefs.where("sessionId").equals("session-A").count()).toBe(0)
      expect(await db.messageMedia.get("exclusive")).toBeDefined()
    })

    it("removes every scoped row + session-child row for the project, leaving others intact", async () => {
      const db = getDb()
      // Project A data.
      await db.sessions.bulkPut([
        {
          id: "sA",
          projectId: "A",
          title: "a",
          updatedAt: 1,
          createdAt: 1,
          platformBinding: { conversationKey: "telegram:a:chat-a", platform: "telegram" },
        },
        { id: "sB", projectId: "B", title: "b", updatedAt: 1, createdAt: 1 },
      ] as never)
      await db.connectorInboundJobs.bulkPut([
        {
          id: "inA",
          adapterId: "a",
          platformMessageId: "m-in-a",
          sourceMessageId: "m-in-a",
          conversationKey: "telegram:a:chat-a",
          event: {},
          dispatchMode: "fifo",
          status: "completed",
          attempts: 1,
          receivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "inB",
          adapterId: "b",
          platformMessageId: "m-in-b",
          sourceMessageId: "m-in-b",
          conversationKey: "telegram:b:chat-b",
          event: {},
          dispatchMode: "fifo",
          status: "completed",
          attempts: 1,
          receivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ] as never)
      await db.messages.bulkPut([
        { id: "mA", sessionId: "sA", projectId: "A", role: "user", parts: [], createdAt: 1 },
        { id: "mB", sessionId: "sB", projectId: "B", role: "user", parts: [], createdAt: 1 },
      ] as never)
      await db.chatGoals.bulkPut([
        { id: "gA", sessionId: "sA", projectId: "A", status: "active", createdAt: 1, updatedAt: 1 },
        { id: "gB", sessionId: "sB", projectId: "B", status: "active", createdAt: 1, updatedAt: 1 },
      ] as never)
      // Goal events — NO projectId column (dropped by parent goalId).
      await db.chatGoalEvents.bulkPut([
        { id: "geA", goalId: "gA", kind: "created", ts: 1 },
        { id: "geB", goalId: "gB", kind: "created", ts: 1 },
      ] as never)
      // Canvas doc + version — version dropped by parent documentId.
      await db.canvasDocuments.bulkPut([
        {
          id: "dA",
          projectId: "A",
          title: "a",
          content: "",
          language: "ts",
          type: "code",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "dB",
          projectId: "B",
          title: "b",
          content: "",
          language: "ts",
          type: "code",
          createdAt: 1,
          updatedAt: 1,
        },
      ] as never)
      await db.canvasVersions.bulkPut([
        { id: "vA", documentId: "dA", content: "", title: "a", createdAt: 1 },
        { id: "vB", documentId: "dB", content: "", title: "b", createdAt: 1 },
      ] as never)
      // Session-child row (no projectId column) — must be dropped via sessionId.
      await db.sessionUsage.bulkPut([
        { messageId: "mA", sessionId: "sA", at: 1 },
        { messageId: "mB", sessionId: "sB", at: 1 },
      ] as never)
      // Project-scoped RAG chunks (v100) — dropped by projectId.
      await db.projectChunks.bulkPut([
        {
          id: "pcA",
          projectId: "A",
          fileId: "f",
          vectorDocId: "A__f__0",
          content: "",
          contentRedacted: "",
          charStart: 0,
          charEnd: 0,
          vectorBackend: "native",
          vectorCollection: "cognia_project_A",
          strategy: "paragraph",
          tokenCount: 1,
          metadata: {},
          contentHash: "h",
          createdAt: 1,
        },
        {
          id: "pcB",
          projectId: "B",
          fileId: "f",
          vectorDocId: "B__f__0",
          content: "",
          contentRedacted: "",
          charStart: 0,
          charEnd: 0,
          vectorBackend: "native",
          vectorCollection: "cognia_project_B",
          strategy: "paragraph",
          tokenCount: 1,
          metadata: {},
          contentHash: "h",
          createdAt: 1,
        },
      ] as never)

      await deleteProjectCascade("A")

      expect(await db.projectChunks.get("pcA")).toBeUndefined()
      expect(await db.projectChunks.get("pcB")).toBeDefined()
      expect(await db.sessions.get("sA")).toBeUndefined()
      expect(await db.messages.get("mA")).toBeUndefined()
      expect(await db.chatGoals.get("gA")).toBeUndefined()
      expect(await db.chatGoalEvents.get("geA")).toBeUndefined()
      expect(await db.canvasDocuments.get("dA")).toBeUndefined()
      expect(await db.canvasVersions.get("vA")).toBeUndefined()
      expect(await db.sessionUsage.get("mA")).toBeUndefined()
      expect(await db.connectorInboundJobs.get("inA")).toBeUndefined()
      // Project B is untouched.
      expect(await db.sessions.get("sB")).toBeDefined()
      expect(await db.messages.get("mB")).toBeDefined()
      expect(await db.chatGoals.get("gB")).toBeDefined()
      expect(await db.chatGoalEvents.get("geB")).toBeDefined()
      expect(await db.canvasDocuments.get("dB")).toBeDefined()
      expect(await db.canvasVersions.get("vB")).toBeDefined()
      expect(await db.sessionUsage.get("mB")).toBeDefined()
      expect(await db.connectorInboundJobs.get("inB")).toBeDefined()
    }, 30000)

    it("tombstones the workspace's synced goals, plans and workflow runs for a paired phone", async () => {
      const db = getDb()
      await db.chatGoals.bulkPut([
        { id: "gA", sessionId: "sA", projectId: "A", status: "active", createdAt: 1, updatedAt: 1 },
        { id: "gB", sessionId: "sB", projectId: "B", status: "active", createdAt: 1, updatedAt: 1 },
      ] as never)
      await db.agentPlans.bulkPut([
        { id: "plA", projectId: "A", createdAt: 1, updatedAt: 1 },
        { id: "plB", projectId: "B", createdAt: 1, updatedAt: 1 },
      ] as never)
      await db.workflowRuns.bulkPut([
        { id: "runA", projectId: "A", workflowId: "w", status: "completed", startedAt: 1 },
        { id: "runB", projectId: "B", workflowId: "w", status: "completed", startedAt: 1 },
      ] as never)

      await deleteProjectCascade("A")

      for (const [table, id] of [
        ["goals", "gA"],
        ["plans", "plA"],
        ["workflowRuns", "runA"],
      ]) {
        expect(await db.syncTombstones.get([table, id])).toMatchObject({ table, id })
      }
      for (const [table, id] of [
        ["goals", "gB"],
        ["plans", "plB"],
        ["workflowRuns", "runB"],
      ]) {
        expect(await db.syncTombstones.get([table, id])).toBeUndefined()
      }
      expect(await db.agentPlans.get("plB")).toBeDefined()
      expect(await db.workflowRuns.get("runB")).toBeDefined()
    }, 30000)

    it("deletes knowledge files, their chunks and their index together", async () => {
      const db = getDb()
      await db.projects.put({
        id: "A",
        name: "Alpha",
        updatedAt: 1,
        knowledgeBase: [{ id: "f", name: "a.md", content: "a", type: "markdown" }],
      } as never)
      await db.projectChunks.put({ id: "pc", projectId: "A", fileId: "f" } as never)
      const corpusId = "project:A:file:f"
      await db.retrievalGenerations.put({ id: "gen", corpusId } as never)
      await db.retrievalActivePointers.put({ corpusId, generationId: "gen" } as never)
      await deleteProjectCascade("A")
      expect((await db.projects.get("A"))?.knowledgeBase).toEqual([])
      expect(await db.projectChunks.count()).toBe(0)
      expect(await db.retrievalGenerations.count()).toBe(0)
      expect(await db.retrievalActivePointers.count()).toBe(0)
    }, 30000)

    it("is a no-op for a project with no data", async () => {
      await expect(deleteProjectCascade("empty")).resolves.toEqual({ residue: [] })
    }, 30000)

    it("purges durable AgentTeam runs, environments, children, and orphaned content", async () => {
      const db = getDb()
      await db.agentTeamRuns.bulkPut([
        {
          id: "runA",
          teamId: "teamA",
          projectId: "A",
          objective: "a",
          status: "completed",
          priority: 1,
          decisionVersion: 0,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "runB",
          teamId: "teamB",
          projectId: "B",
          objective: "b",
          status: "completed",
          priority: 1,
          decisionVersion: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ] as never)
      await db.agentTeamTrajectory.bulkPut([
        {
          id: "runA:1",
          runId: "runA",
          sequence: 1,
          kind: "model_turn_completed",
          correlationId: "a",
          contentHash: "hashA",
          createdAt: 1,
        },
        {
          id: "runB:1",
          runId: "runB",
          sequence: 1,
          kind: "model_turn_completed",
          correlationId: "b",
          contentHash: "hashB",
          createdAt: 1,
        },
      ] as never)
      await db.agentTeamContentObjects.bulkPut([
        {
          hash: "hashA",
          mimeType: "text/plain",
          byteLength: 1,
          data: new Uint8Array([1]),
          createdAt: 1,
        },
        {
          hash: "hashB",
          mimeType: "text/plain",
          byteLength: 1,
          data: new Uint8Array([2]),
          createdAt: 1,
        },
      ])
      await db.projectEnvironments.bulkPut([
        {
          id: "envA",
          projectId: "A",
          name: "A",
          isEnabled: true,
          setupScript: { default: "" },
          actions: [],
          variables: {},
          keyringReferences: [],
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "envB",
          projectId: "B",
          name: "B",
          isEnabled: true,
          setupScript: { default: "" },
          actions: [],
          variables: {},
          keyringReferences: [],
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ])

      // The same bytes, named by a run of each workspace.
      await db.agentTeamEvidence.put({
        id: "evidenceA",
        runId: "runA",
        contentHash: "hashB",
        createdAt: 1,
      } as never)

      const swept: string[][] = []
      const observeSweep = () => {
        swept.push(Dexie.currentTransaction!.storeNames)
      }
      db.agentTeamContentObjects.hook("deleting", observeSweep)
      try {
        await deleteProjectCascade("A")
      } finally {
        db.agentTeamContentObjects.hook("deleting").unsubscribe(observeSweep)
      }
      expect(swept).toEqual([
        expect.arrayContaining([
          "agentTeamTrajectory",
          "agentTeamEvidence",
          "agentTeamRetrospectives",
          "agentTeamContentObjects",
        ]),
      ])
      expect(await db.agentTeamRuns.get("runA")).toBeUndefined()
      expect(await db.agentTeamTrajectory.get("runA:1")).toBeUndefined()
      expect(await db.agentTeamContentObjects.get("hashA")).toBeUndefined()
      expect(await db.projectEnvironments.get("envA")).toBeUndefined()
      expect(await db.agentTeamRuns.get("runB")).toBeDefined()
      expect(await db.agentTeamContentObjects.get("hashB")).toBeDefined()
      expect(await db.projectEnvironments.get("envB")).toBeDefined()
    }, 30000)

    it("drops the workspace's vector collection best-effort", async () => {
      mockDropCollection.mockClear()
      await deleteProjectCascade("A")
      expect(mockDropCollection).toHaveBeenCalledWith("A")
    }, 30000)

    it("reports a failed remote collection drop as residue, and a retry finishes it", async () => {
      mockDropCollection.mockRejectedValueOnce(new Error("remote down"))
      const db = getDb()
      await db.projectChunks.put({
        id: "pc",
        projectId: "A",
        fileId: "f",
        vectorDocId: "A__f__0",
        content: "",
        contentRedacted: "",
        charStart: 0,
        charEnd: 0,
        vectorBackend: "native",
        vectorCollection: "cognia_project_A",
        strategy: "paragraph",
        tokenCount: 1,
        metadata: {},
        contentHash: "h",
        createdAt: 1,
      } as never)
      await expect(deleteProjectCascade("A")).resolves.toEqual({ residue: ["vectors"] })
      // Local rows are still dropped despite the remote failure.
      expect(await db.projectChunks.get("pc")).toBeUndefined()
      mockDropCollection.mockClear()
      await expect(retryProjectCleanup("A", ["vectors"])).resolves.toEqual([])
      expect(mockDropCollection).toHaveBeenCalledWith("A")
      mockDropCollection.mockRejectedValueOnce(new Error("still down"))
      await expect(retryProjectCleanup("A", ["vectors"])).resolves.toEqual(["vectors"])
    }, 30000)

    it("keeps the history of a conversation moved out before deleting its old workspace (F10)", async () => {
      const db = getDb()
      // A conversation that started in A and was moved to B by a move that
      // only rewrote the session row: its rows still say A.
      await db.sessions.bulkPut([
        { id: "moved", title: "moved", projectId: "B", createdAt: 1, updatedAt: 1 },
        { id: "stays", title: "stays", projectId: "A", createdAt: 1, updatedAt: 1 },
      ] as never)
      await db.messages.bulkPut([
        {
          id: "m-moved",
          sessionId: "moved",
          projectId: "A",
          role: "user",
          content: "x",
          createdAt: 1,
        },
        {
          id: "m-stays",
          sessionId: "stays",
          projectId: "A",
          role: "user",
          content: "y",
          createdAt: 1,
        },
        // A row of A's own conversation stamped elsewhere goes with A.
        {
          id: "m-stray",
          sessionId: "stays",
          projectId: "C",
          role: "user",
          content: "z",
          createdAt: 2,
        },
        // A labeled row whose conversation is gone is A's to delete.
        {
          id: "m-orphan",
          sessionId: "gone",
          projectId: "A",
          role: "user",
          content: "o",
          createdAt: 3,
        },
      ] as never)
      await db.chatGoals.put({
        id: "g-moved",
        sessionId: "moved",
        projectId: "A",
        status: "active",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await db.chatGoalEvents.put({
        id: "ge",
        goalId: "g-moved",
        kind: "x",
        ts: 1,
        projectId: "A",
      } as never)
      await db.artifacts.put({
        id: "a-moved",
        sessionId: "moved",
        projectId: "A",
        type: "code",
        updatedAt: 1,
      } as never)

      await expect(deleteProjectCascade("A")).resolves.toEqual({ residue: [] })

      expect((await db.messages.get("m-moved"))?.projectId).toBe("B")
      expect((await db.chatGoals.get("g-moved"))?.projectId).toBe("B")
      expect((await db.chatGoals.get("g-moved"))?.updatedAt).toBeGreaterThan(1)
      expect(await db.chatGoalEvents.get("ge")).toBeDefined()
      expect((await db.artifacts.get("a-moved"))?.projectId).toBe("B")
      expect(await db.sessions.get("moved")).toBeDefined()
      expect(await db.messages.get("m-stays")).toBeUndefined()
      expect(await db.messages.get("m-stray")).toBeUndefined()
      expect(await db.messages.get("m-orphan")).toBeUndefined()
      // Only what was deleted is tombstoned for a paired device.
      const tombstoned = (await db.syncTombstones.where("table").equals("messages").toArray()).map(
        (row) => row.id
      )
      expect(tombstoned.sort()).toEqual(["m-orphan", "m-stays", "m-stray"])
    }, 30000)

    it("keeps the canvas of a conversation moved out, and deletes the workspace's own", async () => {
      const db = getDb()
      await db.sessions.bulkPut([
        { id: "moved", title: "moved", projectId: "A", createdAt: 1, updatedAt: 1 },
        { id: "stays", title: "stays", projectId: "A", createdAt: 1, updatedAt: 1 },
      ] as never)
      const canvas = { title: "c", content: "", language: "ts", type: "code", createdAt: 1 }
      await db.canvasDocuments.bulkPut([
        { ...canvas, id: "c-moved", sessionId: "moved", projectId: "A", updatedAt: 1 },
        { ...canvas, id: "c-stays", sessionId: "stays", projectId: "A", updatedAt: 1 },
        { ...canvas, id: "c-alone", sessionId: "standalone", projectId: "A", updatedAt: 1 },
        // A conversation's canvas can carry an old label.
        { ...canvas, id: "c-stray", sessionId: "stays", projectId: "C", updatedAt: 1 },
      ] as never)
      for (const id of ["c-moved", "c-stays", "c-alone"]) {
        await db.canvasVersions.put({ id: `v-${id}`, documentId: id, projectId: "A" } as never)
        await db.contextComments.put({
          id: `n-${id}`,
          resourceKind: "canvas-document",
          resourceId: id,
          projectId: "A",
          createdAt: 1,
        } as never)
      }
      await db.contextComments.put({
        id: "n-file",
        resourceKind: "project-file",
        resourceId: "A:root:notes.md",
        projectId: "A",
        createdAt: 1,
      } as never)
      await db.libraryItems.put({
        key: "canvas:c-moved",
        kind: "canvas",
        sourceId: "c-moved",
        projectId: "A",
      } as never)

      await db.sessions.update("moved", { projectId: "B" })
      await restampSessionOwnedRows("moved", "B", 100)
      expect(await db.canvasDocuments.get("c-moved")).toMatchObject({ projectId: "B" })
      expect(await db.canvasVersions.get("v-c-moved")).toMatchObject({ projectId: "B" })
      expect(await db.contextComments.get("n-c-moved")).toMatchObject({ projectId: "B" })
      expect(await db.libraryItems.get("canvas:c-moved")).toMatchObject({
        projectId: "B",
        originSessionId: "moved",
      })
      expect(await db.canvasDocuments.get("c-stays")).toMatchObject({ projectId: "A" })

      await expect(deleteProjectCascade("A")).resolves.toEqual({ residue: [] })

      expect(await db.canvasDocuments.toCollection().primaryKeys()).toEqual(["c-moved"])
      expect(await db.canvasVersions.toCollection().primaryKeys()).toEqual(["v-c-moved"])
      expect(await db.contextComments.toCollection().primaryKeys()).toEqual(["n-c-moved"])
      expect(await db.libraryItems.get("canvas:c-moved")).toBeDefined()
    }, 30000)

    it("keeps a canvas whose conversation left by a move that did not re-stamp it", async () => {
      const db = getDb()
      await db.sessions.put({ id: "moved", projectId: "B", createdAt: 1, updatedAt: 1 } as never)
      await db.canvasDocuments.put({ id: "c", sessionId: "moved", projectId: "A" } as never)
      await db.canvasVersions.put({ id: "v", documentId: "c", projectId: "A" } as never)
      await db.libraryItems.put({
        key: "canvas:c",
        kind: "canvas",
        sourceId: "c",
        projectId: "A",
      } as never)

      await expect(deleteProjectCascade("A")).resolves.toEqual({ residue: [] })

      expect(await db.canvasDocuments.get("c")).toMatchObject({ projectId: "B" })
      expect(await db.canvasVersions.get("v")).toMatchObject({ projectId: "B" })
      expect(await db.libraryItems.get("canvas:c")).toMatchObject({ projectId: "B" })
    }, 30000)

    it.each(["delete-data", "detach"] as const)(
      "files in Default what belongs to a conversation of no workspace (%s)",
      async (mode) => {
        const db = getDb()
        await ensureDefaultProject()
        await db.projects.put({ id: "A", name: "A", updatedAt: new Date(1) } as never)
        await db.sessions.put({ id: "loose", createdAt: 1, updatedAt: 1 } as never)
        await db.canvasDocuments.put({ id: "c", sessionId: "loose", projectId: "A" } as never)
        await db.canvasVersions.put({ id: "v", documentId: "c", projectId: "A" } as never)
        await db.messages.put({ id: "m", sessionId: "loose", projectId: "A" } as never)

        if (mode === "detach") await detachProjectContents("A")
        else await deleteProjectCascade("A")

        const landed = { projectId: DEFAULT_PROJECT_ID }
        expect(await db.canvasDocuments.get("c")).toMatchObject(landed)
        expect(await db.canvasVersions.get("v")).toMatchObject(landed)
        expect(await db.messages.get("m")).toMatchObject(landed)
        // The conversation itself is filed nowhere, as before.
        expect((await db.sessions.get("loose"))?.projectId).toBeUndefined()
      },
      30000
    )

    it("reads no other run's history when the workspace has no runs of its own", async () => {
      const db = getDb()
      await db.agentTeamTrajectory.put({
        id: "t1",
        runId: "elsewhere",
        sequence: 1,
        kind: "message",
        createdAt: 1,
        contentHash: "used",
      } as never)
      await db.agentTeamContentObjects.bulkPut([
        { hash: "used", mimeType: "text/plain", byteLength: 1, createdAt: 1 },
      ] as never)
      const reads = [db.agentTeamTrajectory, db.agentTeamEvidence, db.agentTeamRetrospectives].map(
        (table) => jest.spyOn(table, "toCollection")
      )
      try {
        await expect(deleteProjectCascade("A")).resolves.toEqual({ residue: [] })
        for (const read of reads) expect(read).not.toHaveBeenCalled()
      } finally {
        for (const read of reads) read.mockRestore()
      }
      expect(await db.agentTeamContentObjects.get("used")).toBeDefined()
    }, 30000)

    it("refuses to delete a conversation frozen for a handoff, leaving the workspace whole", async () => {
      const db = getDb()
      mockDeleteExternalSession.mockClear()
      await db.sessions.put({
        id: "locked",
        engineSession: {
          engine: "external",
          agentId: "agent",
          nativeId: "cognia-gateway:frozen:native",
        },
        title: "l",
        projectId: "A",
        createdAt: 1,
        updatedAt: 1,
        handoffLock: { ticketId: "t1", state: "frozen", at: 1 },
      } as never)
      await db.messages.put({
        id: "ml",
        sessionId: "locked",
        projectId: "A",
        role: "user",
        content: "x",
        createdAt: 1,
      } as never)
      await expect(deleteProjectCascade("A")).rejects.toThrow(/handoff/)
      expect(mockDeleteExternalSession).not.toHaveBeenCalled()
      expect(await db.messages.get("ml")).toBeDefined()
    }, 30000)

    it("deletes the workspace's folders with tombstones and unfiles survivors (F33)", async () => {
      const db = getDb()
      await db.sessionFolders.bulkPut([
        { id: "fa", projectId: "A", name: "A's", order: 0, createdAt: 1, updatedAt: 1 },
        { id: "fb", projectId: "B", name: "B's", order: 0, createdAt: 1, updatedAt: 1 },
      ] as never)
      await db.sessions.bulkPut([
        { id: "sa", title: "a", projectId: "A", folderId: "fa", createdAt: 1, updatedAt: 1 },
        // A conversation of no workspace may be filed into a workspace folder.
        { id: "loose", title: "l", folderId: "fa", createdAt: 1, updatedAt: 1, lastMessageAt: 1 },
        { id: "sb", title: "b", projectId: "B", folderId: "fb", createdAt: 1, updatedAt: 1 },
      ] as never)

      await deleteProjectCascade("A")

      expect(await db.sessionFolders.get("fa")).toBeUndefined()
      expect(await db.sessionFolders.get("fb")).toBeDefined()
      const tombstones = await db.syncTombstones.where("table").equals("sessionFolders").toArray()
      expect(tombstones.map((row) => row.id)).toEqual(["fa"])
      const loose = await db.sessions.get("loose")
      expect(loose?.folderId).toBeUndefined()
      // Stamped so a paired device's cursor sees the unfile, without moving it in the list.
      expect(loose?.updatedAt).toBeGreaterThan(1)
      expect(loose?.lastMessageAt).toBe(1)
      expect((await db.sessions.get("sb"))?.folderId).toBe("fb")
    }, 30000)
  })

  describe("restampSessionOwnedRows", () => {
    it("re-labels a moved conversation's own rows and Files items, and nothing else", async () => {
      const db = getDb()
      await db.messages.bulkPut([
        { id: "m1", sessionId: "s", projectId: "A", role: "user", content: "x", createdAt: 1 },
        { id: "m2", sessionId: "other", projectId: "A", role: "user", content: "y", createdAt: 1 },
      ] as never)
      await db.agentPlans.put({
        id: "p1",
        sessionId: "s",
        projectId: "A",
        status: "draft",
        createdAt: 1,
        updatedAt: 5,
      } as never)
      await db.libraryItems.put({
        key: "image:i1",
        kind: "image",
        sourceId: "i1",
        originSessionId: "s",
        projectId: "A",
      } as never)

      await restampSessionOwnedRows("s", "B", 100)

      expect((await db.messages.get("m1"))?.projectId).toBe("B")
      expect((await db.messages.get("m2"))?.projectId).toBe("A")
      expect(await db.agentPlans.get("p1")).toMatchObject({ projectId: "B", updatedAt: 100 })
      expect((await db.libraryItems.get("image:i1"))?.projectId).toBe("B")
    })
  })

  describe("detachProjectContents", () => {
    it("hands the rows to Default instead of destroying them", async () => {
      const db = getDb()
      await db.projects.put({
        id: "project-a",
        name: "Alpha",
        roots: [{ id: "ra", path: "/repos/a", isPrimary: true }],
        sessionIds: [],
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await db.sessions.put({
        id: "s1",
        title: "kept",
        projectId: "project-a",
        createdAt: 1,
        updatedAt: 1,
        // Names the workspace being removed, so every later send would resolve
        // against a project that no longer exists.
        executionContext: {
          location: "local",
          projectId: "project-a",
          projectRoot: "/repos/a",
          taskWorkspace: { taskId: "t", workspaceKey: "w" },
        },
      } as never)

      const landedIn = await detachProjectContents("project-a")

      expect(landedIn.id).toBe(DEFAULT_PROJECT_ID)
      const moved = await db.sessions.get("s1")
      expect(moved?.projectId).toBe(DEFAULT_PROJECT_ID)
      // Dropped so the next send rebuilds the binding cleanly rather than
      // failing forever against a workspace that is gone.
      expect(moved?.executionContext).toBeUndefined()
      expect(await db.sessions.count()).toBeGreaterThan(0)
    })

    it("moves the issue tracker with every relation intact, and deletes none of it", async () => {
      const db = getDb()
      await db.projects.put({ id: "A", name: "Alpha", knowledgeBase: [], updatedAt: 1 } as never)
      await db.issueProjects.put({
        id: "box",
        projectId: "A",
        key: "ALF",
        name: "Work",
        updatedAt: 5,
        resources: [
          { kind: "workspace-root", rootId: "ra", addedAt: 1 },
          { kind: "github-repo", repoFullName: "o/r", addedAt: 1 },
        ],
      } as never)
      await db.issues.bulkPut([
        { id: "i1", projectId: "A", issueProjectId: "box", cycleId: "cy", updatedAt: 5 },
        { id: "i2", projectId: "A", issueProjectId: "box", parentId: "i1", updatedAt: 5 },
        { id: "other", projectId: "B", issueProjectId: "x", updatedAt: 5 },
      ] as never)
      await db.issueEvents.put({ id: "e1", issueId: "i1", ts: 1, kind: "created" } as never)
      await db.issueCycles.put({
        id: "cy",
        projectId: "A",
        issueProjectId: "box",
        updatedAt: 5,
      } as never)
      await db.issueRuns.put({
        id: "r1",
        issueId: "i1",
        projectId: "A",
        status: "completed",
        updatedAt: 5,
      } as never)

      await detachProjectContents("A")
      // Filed while the removal was finishing its other stages.
      await db.issues.put({ id: "late", projectId: "A", updatedAt: 5 } as never)
      await db.projects.update("A", {
        metadata: metadataWithRemovalMarker(
          {},
          { mode: "detach", startedAt: 1, done: ["contents"], schedules: [], residue: [] }
        ),
      })
      await deleteProjectRow("A")

      expect(await db.projects.get("A")).toBeUndefined()
      for (const id of ["i1", "i2", "late"]) {
        const issue = await db.issues.get(id)
        expect(issue).toMatchObject({ projectId: DEFAULT_PROJECT_ID })
        expect(issue!.updatedAt).toBeGreaterThan(5)
      }
      expect(await db.issues.get("i2")).toMatchObject({ parentId: "i1", issueProjectId: "box" })
      expect(await db.issues.get("other")).toMatchObject({ projectId: "B", updatedAt: 5 })
      expect(await db.issueProjects.get("box")).toMatchObject({
        projectId: DEFAULT_PROJECT_ID,
        key: "ALF",
        resources: [{ kind: "github-repo", repoFullName: "o/r" }],
      })
      expect(await db.issueCycles.get("cy")).toMatchObject({ projectId: DEFAULT_PROJECT_ID })
      expect(await db.issueRuns.get("r1")).toMatchObject({ projectId: DEFAULT_PROJECT_ID })
      expect(await db.issueEvents.get("e1")).toBeDefined()
      expect(await db.syncTombstones.where("table").equals("issues").count()).toBe(0)
    })

    it("moves knowledge files together with their chunks and index", async () => {
      const db = getDb()
      const file = (id: string, name: string) => ({ id, name, content: name, type: "markdown" })
      await db.projects.bulkPut([
        { id: "A", name: "Alpha", updatedAt: 1, knowledgeBase: [file("fa", "notes.md")] },
        {
          id: DEFAULT_PROJECT_ID,
          name: "Default",
          updatedAt: 1,
          knowledgeBase: [file("fd", "notes.md")],
        },
      ] as never)
      await db.projectChunks.put({
        id: "pc",
        projectId: "A",
        fileId: "fa",
        vectorDocId: "A__fa__0",
        vectorCollection: "cognia_project_A",
        generationId: "gen",
        content: "text",
        contentRedacted: "text",
        contentHash: "h",
        tokenCount: 1,
        charStart: 0,
        charEnd: 4,
        createdAt: 1,
      } as never)
      await db.retrievalGenerations.put({
        id: "gen",
        corpusId: "project:A:file:fa",
        domain: "project",
        status: "active",
        profileFingerprint: "p",
        createdAt: 1,
      } as never)
      await db.retrievalActivePointers.put({
        corpusId: "project:A:file:fa",
        generationId: "gen",
        domain: "project",
        profileFingerprint: "p",
        updatedAt: 1,
      } as never)

      const landing = await detachProjectContents("A")

      expect(landing.knowledgeBase.map(({ id, name }) => [id, name])).toEqual([
        ["fd", "notes.md"],
        ["fa", "notes (2).md"],
      ])
      expect((await db.projects.get("A"))?.knowledgeBase).toEqual([])
      const moved = `project:${DEFAULT_PROJECT_ID}:file:fa`
      expect(await db.retrievalGenerations.get("gen")).toMatchObject({ corpusId: moved })
      expect(await db.retrievalActivePointers.toArray()).toEqual([
        expect.objectContaining({ corpusId: moved, generationId: "gen" }),
      ])
      const { port } = await import("@/lib/project-knowledge/retrieval-domain")
      const { rows } = await port.searchRows({
        projectId: DEFAULT_PROJECT_ID,
        fileIds: landing.knowledgeBase.map(({ id }) => id),
        fileNames: {},
      })
      // The vectors were not copied, so the row still names where they are.
      expect(rows).toEqual([
        expect.objectContaining({
          id: "A__fa__0",
          sourceId: "fa",
          vectorCollection: "cognia_project_A",
        }),
      ])
    })

    it("keeps an SSH conversation bound to its machine (W03)", async () => {
      const db = getDb()
      const workspaceBinding = { kind: "ssh", profileId: "box", remoteRoot: "/srv/app" }
      await db.sessions.put({
        id: "remote",
        title: "r",
        projectId: "project-a",
        createdAt: 1,
        updatedAt: 1,
        executionContext: {
          location: "local",
          projectId: "project-a",
          projectRoot: "",
          workspaceBinding,
          taskWorkspace: { taskId: "t", workspaceKey: "w" },
        },
      } as never)

      await detachProjectContents("project-a")

      expect((await db.sessions.get("remote"))?.executionContext).toMatchObject({
        projectId: DEFAULT_PROJECT_ID,
        workspaceBinding,
      })
    })

    it("moves kept files with their conversation, and the rest to Default (W05)", async () => {
      const db = getDb()
      await db.sessions.bulkPut([
        { id: "s1", title: "s", projectId: "project-a", createdAt: 1, updatedAt: 1 },
        { id: "s2", title: "s", projectId: "project-b", createdAt: 1, updatedAt: 1 },
      ] as never)
      const item = (key: string, projectId: string | undefined, originSessionId?: string) => ({
        key,
        projectId,
        originSessionId,
        updatedAt: 1,
      })
      await db.libraryItems.bulkPut([
        item("image:own", "project-a", "s1"),
        item("image:relabelled", "project-c", "s1"),
        item("image:shared", undefined, "s1"),
        { ...item("artifact:draft", undefined, "s1"), kind: "artifact", sourceId: "draft" },
        item("image:moved-out", "project-a", "s2"),
        item("upload:loose", "project-a"),
        item("image:orphan", "project-a", "gone"),
      ] as never)

      await detachProjectContents("project-a")

      const owners = Object.fromEntries(
        (await db.libraryItems.toArray()).map((row) => [row.key, row.projectId])
      )
      expect(owners).toEqual({
        "image:own": DEFAULT_PROJECT_ID,
        "image:relabelled": DEFAULT_PROJECT_ID,
        "image:shared": undefined,
        "artifact:draft": DEFAULT_PROJECT_ID,
        "image:moved-out": "project-b",
        "upload:loose": DEFAULT_PROJECT_ID,
        "image:orphan": DEFAULT_PROJECT_ID,
      })
    })

    it("moves nothing when the caller's record cannot be written (W01)", async () => {
      const db = getDb()
      await db.sessions.put({
        id: "s1",
        title: "s",
        projectId: "project-a",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await expect(
        detachProjectContents("project-a", async () => {
          throw new Error("changed")
        })
      ).rejects.toThrow("changed")
      expect((await db.sessions.get("s1"))?.projectId).toBe("project-a")
    })

    it("stamps moved rows so a paired device with an old cursor learns the new owner (F14)", async () => {
      const db = getDb()
      await db.sessions.put({
        id: "s1",
        title: "t",
        projectId: "project-a",
        createdAt: 1,
        updatedAt: 10,
      } as never)
      await db.chatGoals.put({
        id: "g1",
        sessionId: "s1",
        projectId: "project-a",
        status: "active",
        createdAt: 1,
        updatedAt: 10,
      } as never)
      await db.templateInstances.put({ id: "ti", projectId: "project-a", updatedAt: 10 } as never)

      await detachProjectContents("project-a")

      const session = await db.sessions.get("s1")
      expect(session?.updatedAt).toBeGreaterThan(10)
      // Recency order is pinned, so the move does not float the row to the top.
      expect(session?.lastMessageAt).toBe(10)
      expect((await db.chatGoals.get("g1"))?.updatedAt).toBeGreaterThan(10)
      expect((await db.chatGoals.get("g1"))?.projectId).toBe(DEFAULT_PROJECT_ID)
      expect((await db.templateInstances.get("ti"))?.updatedAt).toBeGreaterThan(10)
    })

    it("moves the workspace's folders after Default's own (F33)", async () => {
      const db = getDb()
      await ensureDefaultProject()
      await db.sessionFolders.bulkPut([
        {
          id: "fd",
          projectId: DEFAULT_PROJECT_ID,
          name: "Mine",
          order: 0,
          createdAt: 1,
          updatedAt: 1,
        },
        { id: "fa2", projectId: "project-a", name: "Second", order: 1, createdAt: 1, updatedAt: 1 },
        { id: "fa1", projectId: "project-a", name: "First", order: 0, createdAt: 1, updatedAt: 1 },
      ] as never)
      await db.sessions.put({
        id: "s1",
        title: "t",
        projectId: "project-a",
        folderId: "fa1",
        createdAt: 1,
        updatedAt: 1,
      } as never)

      await detachProjectContents("project-a")

      const folders = await db.sessionFolders
        .where("projectId")
        .equals(DEFAULT_PROJECT_ID)
        .sortBy("order")
      expect(folders.map((folder) => [folder.id, folder.order])).toEqual([
        ["fd", 0],
        ["fa1", 1],
        ["fa2", 2],
      ])
      expect(await db.sessionFolders.where("projectId").equals("project-a").count()).toBe(0)
      // The moved conversation still names a folder that exists, in its workspace.
      expect((await db.sessions.get("s1"))?.folderId).toBe("fa1")
    })

    it("sends rows of a conversation moved out earlier to where it lives, not to Default", async () => {
      const db = getDb()
      await db.sessions.put({
        id: "moved",
        title: "m",
        projectId: "project-b",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await db.messages.put({
        id: "mm",
        sessionId: "moved",
        projectId: "project-a",
        role: "user",
        content: "x",
        createdAt: 1,
      } as never)

      await detachProjectContents("project-a")

      expect((await db.messages.get("mm"))?.projectId).toBe("project-b")
    })

    it("refuses while a conversation of the workspace is frozen for a handoff", async () => {
      const db = getDb()
      await db.sessions.put({
        id: "locked",
        title: "l",
        projectId: "project-a",
        createdAt: 1,
        updatedAt: 1,
        handoffLock: { ticketId: "t1", state: "frozen", at: 1 },
      } as never)
      await expect(detachProjectContents("project-a")).rejects.toThrow(/handoff/)
      expect((await db.sessions.get("locked"))?.projectId).toBe("project-a")
    })

    it("refuses to detach Default into itself", async () => {
      await ensureDefaultProject()
      await expect(detachProjectContents(DEFAULT_PROJECT_ID)).rejects.toThrow(/Default/)
    })
  })
})
