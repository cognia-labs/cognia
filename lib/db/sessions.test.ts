jest.mock("@/lib/sandbox/delivery-source-hosts", () => ({
  revokeDeliverySourceHosts: jest.fn(async () => undefined),
}))
jest.mock("dexie", () => {
  // Align Dexie's async-zone probe with Jest's callback Promise realm while
  // retaining real WebCrypto and real IndexedDB transactions.
  const digest = crypto.subtle.digest.bind(crypto.subtle)
  const probe = jest
    .spyOn(crypto.subtle, "digest")
    .mockImplementation((...args) => Promise.resolve(digest(...args)))
  try {
    return jest.requireActual("dexie")
  } finally {
    probe.mockRestore()
  }
})
import {
  createOperationPerformanceRecorder,
  getOperationPerformanceRecorder,
} from "@/lib/perf/operation-performance"
// Coverage for session creation, focused on the default-preset auto-apply
// path added in v12 of the preset feature uplift. The non-preset behaviour
// of `createSession` was tested implicitly through the broader app; we
// exercise it directly here so the auto-apply branch can't regress.

import Dexie from "dexie"
import type { ChatSession } from "@cognia/agent-config-types"
import {
  createSession,
  findIntegrationSession,
  getSession,
  getSessionsByIds,
  releaseSessionsFromExternalAgent,
  updateSession,
  updateSessionAgentModel,
  updateSessionHostBinding,
  setSessionActiveBranchSelection,
  listSessions,
  countSessions,
  assignSessionToFolder,
  listAgentThreadSessions,
  listScopedSessions,
  listWorkspaceSessions,
  listSessionListRows,
  listWorkspaceSessionIds,
  countWorkspaceConversations,
  deleteSession,
  listSessionBranches,
  countBranchesAtMessage,
  bulkDeleteSessions,
  prepareBulkDeleteSessions,
  clearBranchSeed,
  acknowledgeImportDivergence,
  bindImportedSessionToNativeRuntime,
  freezeImportedSession,
  archiveSession,
  unarchiveSession,
  bulkArchiveSessions,
  bulkUnarchiveSessions,
  bulkSetSessionsPinned,
  setSessionOrder,
  setSessionRanks,
  forkSessionFromParent,
  clearSessionSdkLink,
  recordSidecarConversation,
} from "./sessions"
import { saveSettings } from "./settings"
import { DEFAULT_AUTO_ROUTING } from "@cognia/plugin-contract/types/routing/tool-route"
import { createPreset, setDefaultPreset } from "./prompt-presets"
import { activateAccountDatabase, clearAccountDatabaseSelection, CogniaDB, getDb } from "./schema"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import {
  ensureSessionListReady,
  projectSessionListRow,
  SESSION_LIST_READY_ID,
  type SessionListReadCache,
} from "./session-list"
import { createRecreatedDbTestFixture } from "./test-fixture"
import { createLoop, getLoop, listLoopsBySession } from "./loops"
import { createGoal, listGoalsBySession } from "./goals"
import {
  createSessionPeerMessage,
  listSessionInbox,
  listSessionOutbox,
} from "./session-peer-messages"
import { loggers } from "@cognia/logging"
import * as chatDrafts from "./chat-drafts"
import { commitTranscriptIndexPage } from "./chat-transcript-index"
import { putSessionAsset, getSessionAsset, listSessionAssets } from "./session-assets"
import { isTauri } from "@/lib/platform/detect"
import {
  ensureSubjectPortLease,
  getSubjectPortLeases,
  releaseSubjectPortLeases,
  resolveWorkspacePortLeaseEnsure,
} from "@/lib/task-workspace/client"
import { runWorkspaceUserAction } from "@/lib/task-workspace/user-action"
import {
  convertManagedWorkspaceToProject,
  createManagedWorkspaceContext,
  type ManagedWorkspaceDeps,
} from "@/lib/task-workspace/managed-workspace"
import { ensureExecutionPortLease } from "@/lib/task-workspace/execution-port-lease"
import type { WorkspacePortLease } from "@/lib/task-workspace/types"
import { branchSessionAtMessage } from "@/lib/chat/branch-session"
import { subscribeChatLifecycleEvents } from "@/lib/chat/lifecycle-events"
import { startToolExecutionRun, finishToolExecutionRun } from "@/lib/execution/acting-authority"
import { assertLarkActingIdentity } from "@/lib/auth-providers/feishu/cli/acting-identity"

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: jest.fn(() => false),
}))
jest.mock("@/lib/task-workspace/client", () => ({
  WorkspacePortLeaseError: jest.requireActual("@/lib/task-workspace/client")
    .WorkspacePortLeaseError,
  ensureSubjectPortLease: jest.fn(),
  getSubjectPortLeases: jest.fn(),
  releaseSubjectPortLeases: jest.fn(),
  resolveWorkspacePortLeaseEnsure: jest.fn(),
}))
jest.mock("@/lib/task-workspace/user-action", () => ({
  runWorkspaceUserAction: jest.fn((_command, action) => action()),
}))

it("does not create a session after the scope changes while defaults are read", async () => {
  const db = getDb()
  let active = true
  const originalGet = db.settings.get.bind(db.settings)
  const read = jest.spyOn(db.settings, "get").mockImplementationOnce(() =>
    originalGet("singleton").then((settings) => {
      active = false
      return settings
    })
  )
  const write = jest.spyOn(db.sessions, "put")
  try {
    await expect(
      createSession(
        { characterId: "eval-character", projectId: "project-1" },
        {
          db,
          assertActive: () => {
            if (!active) throw new Error("Scope changed")
          },
        }
      )
    ).rejects.toThrow("Scope changed")
    expect(write).not.toHaveBeenCalled()
  } finally {
    read.mockRestore()
    write.mockRestore()
  }
})

it.each([undefined, "explicit"])(
  "keeps a chat with project %s out of an account activated while defaults are read",
  async (projectId) => {
    const source = getDb()
    await saveSettings({ activeProjectId: "own-project", defaultThinkingLevel: "high" })
    const get = source.settings.get.bind(source.settings)
    const read = jest.spyOn(source.settings, "get").mockImplementationOnce(() =>
      get("singleton").then(async (settings) => {
        const account = "other-during-create"
        activateAccountDatabase(account, "web-standalone")
        activateAccountContentCipher(
          await AccountContentCipher.createForTesting(account, getDb().name)
        )
        return settings
      })
    )
    try {
      const result = await Promise.allSettled([
        createSession({ projectId, title: "Private draft" }),
      ])
      expect(getDb().name).not.toBe(source.name)
      expect(await getDb().sessions.count()).toBe(0)
      expect(result).toMatchObject([
        { status: "rejected", reason: { name: "DatabaseScopeChangedError" } },
      ])
    } finally {
      read.mockRestore()
      if (getDb().name !== source.name) await getDb().delete()
      lockAccountContentCipher()
      clearAccountDatabaseSelection()
    }
  }
)

it("keeps session rows when scope changes during external cleanup", async () => {
  const db = getDb()
  const session = await createSession({
    engineSession: {
      engine: "external",
      agentId: "pi",
      nativeId: "cognia-gateway:scoped-task:native",
    },
  })
  let active = true
  deleteExternalSessionMock.mockImplementationOnce(async () => {
    active = false
  })
  await expect(
    deleteSession(session.id, {
      db,
      assertActive: () => {
        if (!active) throw new Error("Scope changed")
      },
    })
  ).rejects.toThrow("Scope changed")
  expect(await db.sessions.get(session.id)).toBeDefined()
})

it("rolls back a scoped cascade when the account changes before it commits", async () => {
  const db = getDb()
  const session = await createSession({ characterId: "eval-character" })
  let active = true
  const remove = db.sessions.bulkDelete.bind(db.sessions) as (ids: string[]) => PromiseLike<void>
  const deletion = jest.spyOn(db.sessions, "bulkDelete").mockImplementationOnce(((ids: string[]) =>
    remove(ids).then(() => {
      active = false
    })) as never)
  try {
    await expect(
      deleteSession(session.id, {
        db,
        assertActive: () => {
          if (!active) throw new Error("Scope changed")
        },
      })
    ).rejects.toThrow("Scope changed")
    expect(await db.sessions.get(session.id)).toBeDefined()
    expect(await db.syncTombstones.get(["sessions", session.id])).toBeUndefined()
  } finally {
    deletion.mockRestore()
  }
})

// The /loop cascade tears down backing scheduler tasks via a dynamic
// import — mock the scheduler singleton so no real timing engine spins up.
const schedulerMock = { deleteTask: jest.fn().mockResolvedValue(true) }
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: () => schedulerMock,
}))

// `purgeSessionStoreBuckets` reaches the artifact store through a dynamic
// import too. Mocked so the purge is observable without standing up the real
// persisted store — the store's own behaviour is covered by
// `stores/artifact/artifact-store.test.ts`; what matters here is that the
// cascade calls it at all, which is what was missing.
const clearSessionDataMock = jest.fn()
jest.mock("@/stores/artifact/artifact-store", () => ({
  useArtifactStore: { getState: () => ({ clearSessionData: clearSessionDataMock }) },
}))

const markSessionRemovedMock = jest.fn()
jest.mock("@/lib/chat/search/indexer", () => ({
  markSessionDirty: jest.fn(),
  markSessionRemoved: (sessionId: string) => markSessionRemovedMock(sessionId),
}))

const releaseSandboxSessionMock = jest.fn(async (_id: string) => undefined)
jest.mock("./session-release-hooks", () => ({
  runSessionReleaseHooks: (id: string) => releaseSandboxSessionMock(id),
}))

// These tests need isolated rows, not a fresh auto-increment counter or account
// database. Restore the seeded baseline and liveQuery cache between cases.
const dbFixture = createRecreatedDbTestFixture({ emptyTables: ["promptPresets"] })

it("projects the same workspace membership and stable timestamp ties without body fields", async () => {
  const db = getDb()
  const rows = [
    { id: "a", projectId: "p1" },
    { id: "Z", projectId: "p1" },
    { id: "legacy" },
    { id: "empty", projectId: "" },
    { id: "other", projectId: "p2" },
  ].map((row) => ({
    ...row,
    title: row.id,
    createdAt: 1,
    updatedAt: 20,
    systemPrompt: "secret",
    transcriptRevision: 5,
  }))
  await db.sessions.bulkPut(rows)
  await db.sessions.put({
    id: "legacy-no-time",
    title: "Old row",
    createdAt: 1,
  } as import("@cognia/agent-config-types").ChatSession)
  const expected = (await listWorkspaceSessions("p1")).map((row) => {
    const { workspaceKey: _workspaceKey, ...projected } = projectSessionListRow(row)
    return projected
  })
  await ensureSessionListReady(db)
  expect(await listSessionListRows("p1")).toEqual(expected)
  const cache: SessionListReadCache = new WeakMap()
  expect(await listSessionListRows("p1", cache)).toEqual(expected)
  expect(await listSessionListRows("p1", cache)).toEqual(expected)
  expect(await listSessionListRows("")).toEqual(await listWorkspaceSessions(""))
  expect((await listSessionListRows()).map((row) => row.id)).toEqual(
    (await listSessions()).map((row) => row.id)
  )
  expect((await getSession("a"))?.systemPrompt).toBe("secret")
  await db.sessions.update("other", { projectId: "p1", pinned: true, archivedAt: 99 })
  expect(await listSessionListRows("p1")).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: "other", pinned: true, archivedAt: 99 })])
  )
  await db.sessions.delete("a")
  expect((await listSessionListRows("p1")).some((row) => row.id === "a")).toBe(false)
})

it("lazily backfills a skipped projection before serving list rows", async () => {
  const db = getDb()
  await db.sessions.put({
    id: "pending",
    title: "Pending",
    createdAt: 1,
    updatedAt: 2,
    projectId: "p1",
    systemPrompt: "kept",
  })
  await db.table("storageLayout").delete(SESSION_LIST_READY_ID)
  await db.table("sessionList").clear()
  expect(await listSessionListRows("p1")).toEqual([
    { id: "pending", title: "Pending", projectId: "p1", createdAt: 1, updatedAt: 2 },
  ])
  expect(await listSessionListRows()).toEqual(await listSessionListRows("p1"))
  await ensureSessionListReady(db)
  expect((await listSessionListRows("p1"))[0]).toMatchObject({ id: "pending", title: "Pending" })
  expect((await listSessionListRows("p1"))[0].systemPrompt).toBeUndefined()
})

const deleteExternalSessionMock = jest.fn(async (_agentId: string, _sessionId: string) => undefined)
jest.mock("@/lib/ai/agent/external/manager", () => ({
  getExternalAgentManager: () => ({ deleteSession: deleteExternalSessionMock }),
}))

it("removes retained external gateway state before deleting a conversation", async () => {
  const link = { agentId: "pi", nativeId: "cognia-gateway:task-1:native-1" }
  const row = await createSession({
    title: "Managed task",
    engineSession: { engine: "external", ...link },
  })
  await deleteSession(row.id)
  expect(deleteExternalSessionMock).toHaveBeenCalledWith(link.agentId, link.nativeId)
  expect(await getSession(row.id)).toBeUndefined()
})

it("removes every retained gateway task a conversation still names", async () => {
  deleteExternalSessionMock.mockClear()
  const current = { agentId: "pi", nativeId: "cognia-gateway:task-3:native-3" }
  const retained = { agentId: "pi", nativeId: "cognia-gateway:task-4:native-4" }
  const row = await createSession({
    title: "Switched models",
    engineSession: { engine: "external", ...current, retained: [retained, current] },
  })
  await deleteSession(row.id)
  expect(deleteExternalSessionMock).toHaveBeenCalledTimes(2)
  expect(deleteExternalSessionMock).toHaveBeenCalledWith(retained.agentId, retained.nativeId)
  expect(deleteExternalSessionMock).toHaveBeenCalledWith(current.agentId, current.nativeId)
})

it("deletes fresh original assets and temporary sources with their owning session", async () => {
  const session = await createSession({ title: "Source owner" })
  const asset = {
    sessionId: session.id,
    assetId: "source",
    filename: "source.txt",
    mediaType: "text/plain",
    blob: new Blob(["fresh source"]),
  }
  await putSessionAsset(asset)
  await putSessionAsset({ ...asset, assetId: "temporary", temporary: true })
  await deleteSession(session.id)
  expect(await getSessionAsset(session.id, "source")).toBeUndefined()
  expect(await getSessionAsset(session.id, "temporary")).toBeUndefined()
  expect(await listSessionAssets(session.id)).toEqual([])
  expect(await getDb().messageMedia.count()).toBe(0)
})

it("keeps the conversation link when external task cleanup fails so deletion can retry", async () => {
  const engineSession = {
    engine: "external" as const,
    agentId: "pi",
    nativeId: "cognia-gateway:task-2:native-2",
  }
  const row = await createSession({ title: "Retry deletion", engineSession })
  deleteExternalSessionMock.mockRejectedValueOnce(new Error("Task host unavailable"))
  await expect(bulkDeleteSessions([row.id])).rejects.toThrow("Task host unavailable")
  expect((await getSession(row.id))?.engineSession).toEqual(engineSession)
  await deleteSession(row.id)
  expect(await getSession(row.id)).toBeUndefined()
})

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  jest.mocked(isTauri).mockReturnValue(false)
  jest.mocked(releaseSubjectPortLeases).mockReset().mockResolvedValue(undefined)
  jest.mocked(ensureSubjectPortLease).mockReset()
  jest.mocked(getSubjectPortLeases).mockReset()
  jest.mocked(resolveWorkspacePortLeaseEnsure).mockReset()
  jest.mocked(runWorkspaceUserAction).mockClear()
  markSessionRemovedMock.mockClear()
  releaseSandboxSessionMock.mockReset().mockResolvedValue(undefined)
})
afterAll(dbFixture.dispose)

/** Own Dexie's deferred cache eviction while leaving real IndexedDB scheduling intact. */
function withLiveQueryClock(run: () => Promise<void>): () => Promise<void> {
  return async () => {
    jest.useFakeTimers({
      doNotFake: ["nextTick", "setImmediate", "clearImmediate", "queueMicrotask", "performance"],
    })
    try {
      await run()
    } finally {
      try {
        // Unsubscribed cache entries expire after 3s in Dexie 4.4.6. Run their
        // actual cleanup callbacks before restoring the test's real clock.
        await jest.advanceTimersByTimeAsync(3000)
        expect(jest.getTimerCount()).toBe(0)
      } finally {
        jest.useRealTimers()
      }
    }
  }
}

/** Poll liveQuery emissions with a finite clock budget. */
async function waitUntil(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timed out")
    await jest.advanceTimersByTimeAsync(20)
  }
}

describe("atomic seeded session creation", () => {
  const initialMessage = {
    id: "first",
    role: "user" as const,
    parts: [{ type: "text" as const, text: "Write the article" }],
    metadata: { automatedTurn: { producer: "plugin" } },
  }

  it("publishes a session only with its first message, revision and sidebar preview", async () => {
    const db = getDb()
    let atCreation: PromiseLike<unknown> | undefined
    const stop = subscribeChatLifecycleEvents((event) => {
      if (event.type === "session-created") {
        atCreation = db.messages.where("sessionId").equals(event.sessionId).toArray()
      }
    })
    try {
      const session = await createSession({ title: "Writer" }, undefined, { initialMessage })
      const rows = await atCreation
      expect(rows).toMatchObject([
        {
          ...initialMessage,
          sessionId: session.id,
          projectId: session.projectId,
        },
      ])
      const current = await getSession(session.id)
      expect(current).toMatchObject({
        transcriptRevision: 1,
        lastMessagePreview: "Write the article",
        lastMessageAt: expect.any(Number),
      })
      expect(session).toEqual(current)
      expect(current).not.toHaveProperty("initialMessage")
    } finally {
      stop()
    }
  })

  it("rolls back both rows and the creation event if initial persistence fails, then retries once", async () => {
    const db = getDb()
    const before = await db.sessions.count()
    const listener = jest.fn()
    const stop = subscribeChatLifecycleEvents(listener)
    const fail = () => {
      throw new Error("initial seed persistence failed")
    }
    db.messages.hook("creating", fail)
    try {
      await expect(
        createSession({ title: "Writer" }, undefined, { initialMessage })
      ).rejects.toThrow("initial seed persistence failed")
      expect(await db.sessions.count()).toBe(before)
      expect(await db.messages.get(initialMessage.id)).toBeUndefined()
      expect(listener).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "session-created" })
      )
    } finally {
      db.messages.hook("creating").unsubscribe(fail)
      stop()
    }
    const session = await createSession({ title: "Writer" }, undefined, { initialMessage })
    expect(await db.sessions.count()).toBe(before + 1)
    expect(await db.messages.get(initialMessage.id)).toMatchObject({ sessionId: session.id })
  })
})

describe("createSession — without default preset", () => {
  it("atomically creates a caller-keyed session without replacing the winning row", async () => {
    const results = await Promise.allSettled([
      createSession({ title: "First" }, undefined, { id: "s_agent_turn_shared" }),
      createSession({ title: "Second" }, undefined, { id: "s_agent_turn_shared" }),
    ])
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { name: "ConstraintError" },
    })
    const winner = results.find((result) => result.status === "fulfilled")!
    if (winner.status !== "fulfilled") throw new Error("Missing winning session")
    expect(await getSession("s_agent_turn_shared")).toEqual(winner.value)
  })

  it("creates a row with caller-supplied fields", async () => {
    const session = await createSession({
      title: "Test",
      model: "claude-y",
      engineSession: { engine: "claude-agent-sdk", nativeId: "sdk-native" },
    })
    expect(session.id).toMatch(/^s_/)
    expect(session.title).toBe("Test")
    expect(session.model).toBe("claude-y")
    expect(session.engineSession?.nativeId).toBe("sdk-native")
    expect(session.systemPrompt).toBeUndefined()
  })

  it("writes through every seeded column, not a hand-maintained subset", async () => {
    // Regression. The signature said `Partial<ChatSession>` but the body
    // persisted a hand-listed subset, so any column nobody had remembered to
    // add to that list was silently discarded — every field below was one of
    // the dropped ones. This test is the guard that the list is gone, not that
    // it grew: adding a column to `ChatSession` must not require touching
    // `createSession` again.
    const seeded = {
      squadId: "squad-1",
      providerOverride: "openai",
      accountId: "acct-1",
      toolFilter: { mode: "allow" as const, tools: ["Read"] },
      outputStyle: "concise",
      customOutputStyle: "be terse",
      executionPolicy: { maxTurns: 7 },
      sandboxEnabled: true,
      maxThinkingTokens: 4096,
      folderId: "folder-1",
      memoryUse: false,
      memoryLearn: false,
    }

    const session = await createSession({ title: "Fully seeded", ...seeded })

    expect(session).toMatchObject(seeded)
    // Not just the returned object — the row Dexie actually holds.
    await expect(getSession(session.id)).resolves.toMatchObject(seeded)
  })

  it("reads a known set of sessions in one go, dropping ids that are gone", async () => {
    const a = await createSession({ title: "A", powerPolicy: "keepScreenOn" })
    const b = await createSession({ title: "B" })

    const rows = await getSessionsByIds([a.id, "s_missing", b.id])
    expect(rows.map((row) => row.id).sort()).toEqual([a.id, b.id].sort())
    expect(rows.find((row) => row.id === a.id)?.powerPolicy).toBe("keepScreenOn")
    // The session power coordinator calls this on every turn edge, including
    // the edge where nothing is running.
    await expect(getSessionsByIds([])).resolves.toEqual([])
  })

  it("rejects working-set writes that bypass the CAS mutation service", async () => {
    await expect(
      createSession({
        title: "Unsafe",
        workingSet: { contractVersion: 1, revision: 0, entries: [], updatedAt: 0 },
      } as never)
    ).rejects.toThrow("mutateSessionWorkingSet")

    const session = await createSession({ title: "Safe" })
    await expect(
      updateSession(session.id, {
        workingSet: { contractVersion: 1, revision: 0, entries: [], updatedAt: 0 },
      } as never)
    ).rejects.toThrow("mutateSessionWorkingSet")
  })

  it("persists the recorder's controlled-trial skill alongside the session-disable list", async () => {
    // ADR-0106. `trialSkillId` is what makes the send path load a skill that is
    // still `disabled`; dropping it here would silently turn the trial back
    // into an empty chat, which is exactly the bug it was added to fix.
    const session = await createSession({
      title: "Skill trial",
      trialSkillId: "rec-1",
      disabledSkillIds: ["other-a"],
    })
    expect(session.trialSkillId).toBe("rec-1")
    await expect(getSession(session.id)).resolves.toMatchObject({
      trialSkillId: "rec-1",
      disabledSkillIds: ["other-a"],
    })
  })

  it("leaves trialSkillId unset on an ordinary session", async () => {
    const session = await createSession({ title: "Test" })
    expect(session.trialSkillId).toBeUndefined()
  })

  it("persists an Integration Inbox binding independently from platformBinding", async () => {
    const integrationBinding = {
      pluginId: "github-delivery",
      integrationId: "github",
      accountId: "acct-1",
      projectionId: "pull-request",
      threadKey: "owner/repo#42",
    }
    const session = await createSession({ title: "PR #42", integrationBinding })

    expect(session.integrationBinding).toEqual(integrationBinding)
    expect(session.platformBinding).toBeUndefined()
    await expect(getSession(session.id)).resolves.toMatchObject({ integrationBinding })
  })

  it("opens one conversation when two events start the same integration thread at once", async () => {
    const open = () => createSession({ title: "PR #42", integrationThreadKey: "thread-1" })
    const [first, second] = await Promise.all([open(), open()])
    expect(second.id).toBe(first.id)
    expect((await open()).id).toBe(first.id)
    expect(await getDb().sessions.count()).toBe(1)
    await expect(findIntegrationSession("thread-1")).resolves.toMatchObject({ id: first.id })
    await expect(findIntegrationSession("thread-2")).resolves.toBeUndefined()
  })

  it("keeps later events out of a fork of an integration conversation", async () => {
    const original = await createSession({
      title: "PR #42",
      integrationThreadKey: "thread-1",
      integrationBinding: {
        pluginId: "github-delivery",
        integrationId: "github",
        accountId: "acct-1",
        projectionId: "pull-request",
        threadKey: "42",
      },
      engineSession: { engine: "ai-sdk", nativeId: "loop-1" },
    })
    const fork = await forkSessionFromParent(original.id)
    expect(fork.integrationBinding).toEqual(original.integrationBinding)
    expect(fork.integrationThreadKey).toBeUndefined()
    await expect(findIntegrationSession("thread-1")).resolves.toMatchObject({ id: original.id })
  })

  it("round-trips the durable execution context used by chat and scheduler runs", async () => {
    const executionContext = {
      location: "managedWorktree" as const,
      projectId: "project-1",
      projectRoot: "/repo",
      environmentId: "env-1",
      taskWorkspace: {
        taskId: "task-workspace:session-1",
        workspaceKey: "session-1",
      },
      baseRef: "main",
    }
    const session = await createSession({ title: "Managed", executionContext })

    expect(session.executionContext).toEqual(executionContext)
    await expect(getSession(session.id)).resolves.toMatchObject({ executionContext })
  })

  it("persists the non-indexed Host binding without moving workspace ownership", async () => {
    const session = await createSession({ title: "Bound" })
    const binding = { origin: { kind: "local" as const }, workspaceRoot: "/repo" }
    await updateSessionHostBinding(session.id, binding)
    expect(await getSession(session.id)).toMatchObject({
      hostBinding: binding,
      projectId: session.projectId,
      workingDir: "/repo",
    })
  })

  it("drops the previous Host's runtime and working-copy handles on an explicit rebind", async () => {
    const session = await createSession({ title: "Rebind" })
    await updateSession(session.id, {
      hostBinding: { origin: { kind: "remote", hostId: "a" }, workspaceRoot: "/a/repo" },
      workingDir: "/a/repo",
      engineSession: { engine: "claude-agent-sdk", nativeId: "host-a-sdk" },
      executionContext: {
        location: "local",
        projectId: session.projectId!,
        projectRoot: "/a/repo",
        taskWorkspace: { taskId: "t", workspaceKey: "w" },
      },
    })
    await updateSessionHostBinding(session.id, {
      origin: { kind: "remote", hostId: "b" },
      workspaceRoot: "/b/repo",
    })
    const saved = await getSession(session.id)
    expect(saved?.hostBinding?.origin).toEqual({ kind: "remote", hostId: "b" })
    expect(saved?.workingDir).toBe("/b/repo")
    expect(saved?.engineSession?.nativeId).toBeUndefined()
    expect(saved?.executionContext).toBeUndefined()
    expect(saved?.projectId).toBe(session.projectId)
  })

  it("keeps the workspace only on a first binding that asks for it", async () => {
    const executionContext = {
      location: "local" as const,
      projectId: "p",
      projectRoot: "/a/repo",
      taskWorkspace: { taskId: "t", workspaceKey: "w" },
    }
    const session = await createSession({ title: "First", executionContext })
    const binding = (hostId: string, workspaceRoot: string) => ({
      origin: { kind: "remote" as const, hostId },
      workspaceRoot,
    })
    await updateSessionHostBinding(session.id, binding("a", "/a/repo"), { keepWorkspace: true })
    const first = await getSession(session.id)
    expect(first).toMatchObject({ executionContext, hostBinding: binding("a", "/a/repo") })
    expect(first?.workingDir).toBeUndefined()

    await updateSessionHostBinding(session.id, binding("b", "/b/repo"), { keepWorkspace: true })
    const rebound = await getSession(session.id)
    expect(rebound?.executionContext).toBeUndefined()
    expect(rebound?.workingDir).toBe("/b/repo")
  })
})

describe("createSession — default thinking level", () => {
  it("takes the active project and defaults from one settings read per new chat", async () => {
    const db = getDb()
    const choices = { "pi-local": { kind: "native" as const, modelId: "first-model" } }
    await saveSettings({
      activeProjectId: "project-one",
      defaultThinkingLevel: "high",
      externalAgentModelDefaults: choices,
    })
    const get = db.settings.get.bind(db.settings)
    const read = jest.spyOn(db.settings, "get").mockImplementationOnce(() =>
      get("singleton").then(async (settings) => {
        if (!settings) throw new Error("Expected saved settings")
        await db.settings.put({
          ...settings,
          activeProjectId: "project-two",
          defaultThinkingLevel: "low",
          externalAgentModelDefaults: {},
        })
        return settings
      })
    )
    try {
      const first = await createSession({ title: "First" })
      expect(first).toMatchObject({
        projectId: "project-one",
        thinkingLevel: "high",
        externalAgentModels: choices,
      })
      expect(read).toHaveBeenCalledTimes(1)
      const second = await createSession({ title: "Second" })
      expect(second).toMatchObject({ projectId: "project-two", thinkingLevel: "low" })
      expect(second.externalAgentModels).toBeUndefined()
      expect(read).toHaveBeenCalledTimes(2)
    } finally {
      read.mockRestore()
    }
  })

  it("reads the defaults once when the project is explicit", async () => {
    await saveSettings({ activeProjectId: "active", defaultThinkingLevel: "high" })
    const read = jest.spyOn(getDb().settings, "get")
    try {
      const session = await createSession({ projectId: "chosen" })
      expect(session).toMatchObject({ projectId: "chosen", thinkingLevel: "high" })
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      read.mockRestore()
    }
  })

  it("leaves a new session without a tier when no default is configured", async () => {
    const session = await createSession({ title: "t" })
    expect(session.thinkingLevel).toBeUndefined()
    expect(session.effort).toBeUndefined()
  })

  it("stamps the configured tier onto a new session", async () => {
    // Stamped, not consulted at send time: the composer's control reads the
    // session row, so a fallback the row never carries would display as "Auto"
    // while turns quietly ran deeper.
    await saveSettings({ defaultThinkingLevel: "high" })
    const session = await createSession({ title: "t" })
    expect(session.thinkingLevel).toBe("high")
    expect(session.effort).toBe("high")
    expect((await getSession(session.id))?.thinkingLevel).toBe("high")
  })

  it("stamps ultracode as its own tier over xhigh effort", async () => {
    // The composite tier's second half (the dynamic-workflow tools) keys on
    // `thinkingLevel`, so a default of `ultracode` has to survive as itself.
    await saveSettings({ defaultThinkingLevel: "ultracode" })
    const session = await createSession({ title: "t" })
    expect(session.thinkingLevel).toBe("ultracode")
    expect(session.effort).toBe("xhigh")
  })

  it("records an explicit 'off' default rather than dropping it", async () => {
    await saveSettings({ defaultThinkingLevel: "off" })
    const session = await createSession({ title: "t" })
    expect(session.thinkingLevel).toBe("off")
    expect(session.effort).toBeUndefined()
  })

  it("lets an explicit tier on the call win over the default", async () => {
    // Branch / fork / import carry their source conversation's depth.
    await saveSettings({ defaultThinkingLevel: "max" })
    const session = await createSession({ title: "t", thinkingLevel: "low", effort: "low" })
    expect(session.thinkingLevel).toBe("low")
    expect(session.effort).toBe("low")
  })
})

describe("createSession — external-agent default model", () => {
  const AGENT_MARKER = "cognia:external-agent:pi-local"

  it("inherits per-agent choices made before this chat existed, in their own column", async () => {
    // The composer offers an external agent's models on a brand-new chat,
    // where the picker has no row to write to and records the choice as the
    // app default instead. The external send path reads the row, so without
    // this the first turn ran on whatever the agent boots with.
    const choices = {
      "pi-local": { kind: "native" as const, modelId: "commandcode/claude-opus-5" },
      kimi: {
        kind: "cognia" as const,
        binding: { providerId: "plugin:kimi:subscription", modelId: "kimi-k3" },
      },
    }
    await saveSettings({ externalAgentModelDefaults: choices })
    const session = await createSession({ title: "t" })
    expect(session.externalAgentModels).toEqual(choices)
    // Never the built-in lane's columns.
    expect(session.model).toBeUndefined()
    expect(session.providerOverride).toBeUndefined()
    expect((await getSession(session.id))?.externalAgentModels).toEqual(choices)
  })

  it("carries a legacy app-default marker over as that agent's native pick", async () => {
    await saveSettings({
      defaultModel: "commandcode/claude-opus-5",
      defaultProvider: AGENT_MARKER,
    })
    const session = await createSession({ title: "t" })
    expect(session.externalAgentModels).toEqual({
      "pi-local": { kind: "native", modelId: "commandcode/claude-opus-5" },
    })
    expect(session.model).toBeUndefined()
    expect(session.providerOverride).toBeUndefined()
  })

  it("lets the explicit default win over the legacy marker for the same agent", async () => {
    await saveSettings({
      defaultModel: "old/model",
      defaultProvider: AGENT_MARKER,
      externalAgentModelDefaults: { "pi-local": { kind: "native", modelId: "new/model" } },
    })
    const session = await createSession({ title: "t" })
    expect(session.externalAgentModels).toEqual({
      "pi-local": { kind: "native", modelId: "new/model" },
    })
  })

  it("leaves an ordinary provider default to keep following the app setting", async () => {
    // A different contract. Freezing every new row onto the app's provider
    // model would make changing the default stop reaching conversations that
    // never chose anything.
    await saveSettings({ defaultModel: "claude-sonnet-5", defaultProvider: "anthropic" })
    const session = await createSession({ title: "t" })
    expect(session.model).toBeUndefined()
    expect(session.providerOverride).toBeUndefined()
    expect(session.externalAgentModels).toBeUndefined()
  })

  it("lets explicit choices on the call win", async () => {
    await saveSettings({
      externalAgentModelDefaults: { "pi-local": { kind: "native", modelId: "a/one" } },
    })
    const session = await createSession({
      title: "t",
      model: "claude-opus-5",
      externalAgentModels: { kimi: { kind: "native" } },
    })
    expect(session.model).toBe("claude-opus-5")
    expect(session.externalAgentModels).toEqual({ kimi: { kind: "native" } })
  })
})

describe("forkSessionFromParent", () => {
  it("continues on the parent's engine and mode, without its verified native resume", async () => {
    const parent = await createSession({
      title: "Engine parent",
      engineSession: { engine: "ai-sdk", nativeId: "loop-1" },
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
      composition: {
        presetId: "minimal",
        verifiedNativeResume: true,
        verifiedNativeResumeAgentId: "claude-code",
      },
    })
    const fork = await forkSessionFromParent(parent.id)
    expect(fork.runtimeRef).toEqual({ kind: "builtin", engine: "ai-sdk" })
    expect(fork.composition).toEqual({ presetId: "minimal" })
  })

  it("keeps the SDK source Host binding instead of adopting the active Host", async () => {
    const hostBinding = {
      origin: { kind: "remote" as const, hostId: "a" },
      workspaceRoot: "/a/repo",
    }
    const parent = await createSession({
      title: "Bound parent",
      engineSession: { engine: "claude-agent-sdk", nativeId: "a-sdk" },
      hostBinding,
    })
    const fork = await forkSessionFromParent(parent.id)
    expect(fork.hostBinding).toEqual(hostBinding)
    expect((await getSession(fork.id))?.hostBinding).toEqual(hostBinding)
    expect(fork.engineSession?.forkFrom).toBe("a-sdk")
  })

  it("works in the remote folder of a conversation in an SSH workspace", async () => {
    const binding = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }
    const parent = await createSession({
      title: "Remote parent",
      engineSession: { engine: "claude-agent-sdk", nativeId: "remote-sdk" },
      executionContext: {
        location: "local",
        workspaceBinding: binding,
        projectId: "",
        projectRoot: "",
        taskWorkspace: { taskId: "task-workspace:parent", workspaceKey: "ssh:ssh-1:/srv/app" },
      },
    })
    const fork = await forkSessionFromParent(parent.id)
    const stored = await getSession(fork.id)
    expect(stored?.executionContext).toMatchObject({
      workspaceBinding: binding,
      projectRoot: "",
      taskWorkspace: { workspaceKey: "ssh:ssh-1:/srv/app" },
    })
    expect(stored?.executionContext?.taskWorkspace.taskId).not.toBe("task-workspace:parent")
  })
  it("refuses personal authority after a plain branch then SDK fork loses its programmatic creator", async () => {
    const root = await createSession({
      title: "Automation",
      engineSession: { engine: "claude-agent-sdk", nativeId: "sdk-programmatic" },
      programmaticCreator: "plugin:example",
    })
    const branch = await branchSessionAtMessage({
      sourceId: root.id,
      visibleMessages: [{ id: "cut", role: "user", parts: [{ type: "text", text: "continue" }] }],
      messageId: "cut",
      mode: "direct",
    })
    await updateSession(branch.id, {
      engineSession: { engine: "claude-agent-sdk", nativeId: "sdk-branch" },
    })
    const fork = await forkSessionFromParent(branch.id)
    expect(fork.programmaticCreator).toBeUndefined()
    const run = await startToolExecutionRun(fork.id)
    expect(run.actingIdentity?.trigger).toBe("external-event")
    await expect(
      assertLarkActingIdentity("lark", { sessionId: fork.id, executionRunId: run.id })
    ).rejects.toMatchObject({ name: "LarkActingIdentityError" })
    await finishToolExecutionRun(run.id)
  })

  it("persists creator provenance and preserves it across SDK forks", async () => {
    const parent = await createSession({
      title: "Renamed plugin session",
      engineSession: { engine: "claude-agent-sdk", nativeId: "plugin-sdk-session" },
      programmaticCreator: "plugin:example",
      agentTurnOwner: { kind: "plugin", id: "example", key: "worker" },
    })
    const persisted = await getDb().sessions.get(parent.id)
    expect(persisted?.programmaticCreator).toBe("plugin:example")
    const fork = await forkSessionFromParent(parent.id)
    expect(fork).toMatchObject({
      programmaticCreator: "plugin:example",
      agentTurnOwner: parent.agentTurnOwner,
    })
  })

  it.each([
    { title: "Plugin Agent Session" },
    {
      title: "Legacy IM",
      platformBinding: {
        platform: "lark",
        adapterId: "ad",
        conversationKey: "lark:ad:chat",
        conversationRef: { platform: "lark", adapterId: "ad" },
      },
    },
  ])("keeps a legacy nonlocal SDK fork marked: %j", async (seed) => {
    const parent = await createSession({
      ...seed,
      engineSession: { engine: "claude-agent-sdk", nativeId: "legacy-sdk" },
    })
    const fork = await forkSessionFromParent(parent.id)
    expect(fork.programmaticCreator).toBe("nonlocal-fork")
  })

  it("inherits the parent's message display override", async () => {
    const parent = await createSession({
      title: "Parent",
      engineSession: {
        engine: "claude-agent-sdk",
        nativeId: "sdk-parent",
        storage: { backend: "host-sqlite", workspace: "/original" },
      },
      messageDisplayOverride: { preset: "focused", overrides: { actions: "hover" } },
    })

    const child = await forkSessionFromParent(parent.id)

    expect(child.messageDisplayOverride).toEqual({
      preset: "focused",
      overrides: { actions: "hover" },
    })
  })

  it("inherits the parent's full run configuration", async () => {
    // Regression. `createSession`'s whitelist dropped `providerOverride`, so
    // forking a conversation pinned to a non-default provider silently reverted
    // it to the app default — the fork then ran on a different model family
    // than the conversation it claimed to continue. The rest were lost the same
    // way. Field list mirrors `buildChildRow` in `lib/chat/branch-session.ts`.
    const parent = await createSession({
      title: "Parent",
      engineSession: {
        engine: "claude-agent-sdk",
        nativeId: "sdk-parent",
        storage: { backend: "host-sqlite", workspace: "/original" },
      },
      providerOverride: "openai",
      accountId: "acct-7",
      squadId: "squad-9",
      activePresetId: "preset-3",
      outputStyle: "concise",
      customOutputStyle: "be terse",
      sandboxEnabled: true,
      sandboxTier: "microvm",
      maxThinkingTokens: 8192,
      toolFilter: { mode: "deny", tools: ["Bash"] },
      effort: "high",
    })

    const child = await forkSessionFromParent(parent.id)

    expect(child).toMatchObject({
      providerOverride: "openai",
      accountId: "acct-7",
      squadId: "squad-9",
      activePresetId: "preset-3",
      outputStyle: "concise",
      customOutputStyle: "be terse",
      sandboxEnabled: true,
      sandboxTier: "microvm",
      maxThinkingTokens: 8192,
      toolFilter: { mode: "deny", tools: ["Bash"] },
      effort: "high",
      engineSession: {
        engine: "claude-agent-sdk",
        forkFrom: "sdk-parent",
        storage: { backend: "host-sqlite", workspace: "/original" },
      },
    })
  })

  it("carries the parent's sandbox tier so isolation cannot silently drop", async () => {
    // `forkSessionFromParent` already carried a comment saying branch/fork
    // carry their source's tier and that "Fork never did" — sitting above the
    // wrong line, with no column and no test under it. Asserted on the field
    // directly: `toMatchObject` above cannot see a column nobody listed.
    const parent = await createSession({
      title: "Parent",
      engineSession: {
        engine: "claude-agent-sdk",
        nativeId: "sdk-parent",
        storage: { backend: "host-sqlite", workspace: "/original" },
      },
      sandboxEnabled: true,
      sandboxTier: "microvm",
    })

    const child = await forkSessionFromParent(parent.id)

    expect(child.sandboxTier).toBe("microvm")
  })

  it("files the fork in the parent's workspace, not the UI-active one", async () => {
    // `listScopedSessions` reads through `[projectId+updatedAt]`, so a fork
    // stamped with whichever workspace happens to be active shows up in the
    // wrong conversation list — the same rule `buildChildRow` spells out.
    const parent = await createSession({
      title: "Parent",
      projectId: "proj-elsewhere",
      engineSession: {
        engine: "claude-agent-sdk",
        nativeId: "sdk-parent",
        storage: { backend: "host-sqlite", workspace: "/original" },
      },
    })

    const child = await forkSessionFromParent(parent.id)

    expect(child.projectId).toBe("proj-elsewhere")
  })

  it("round-trips and resets a session override to inheritance", async () => {
    const session = await createSession({
      title: "Presentation",
      messageDisplayOverride: { preset: "inspector" },
    })
    await expect(getSession(session.id)).resolves.toMatchObject({
      messageDisplayOverride: { preset: "inspector" },
    })

    await updateSession(session.id, { messageDisplayOverride: undefined })

    expect((await getSession(session.id))?.messageDisplayOverride).toBeUndefined()
  })
})

describe("releaseSessionsFromExternalAgent", () => {
  it("moves only the threads on the removed agent, keeping their place in the list", async () => {
    const onAgent = await createSession({
      title: "On codex",
      runtimeRef: { kind: "external", agentId: "codex" },
    })
    const onOther = await createSession({
      title: "On gemini",
      runtimeRef: { kind: "external", agentId: "gemini" },
    })
    const builtin = await createSession({
      title: "Builtin",
      runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
    })
    const fallback = { kind: "builtin", engine: "ai-sdk" } as const
    const before = (await getSession(onAgent.id))!.updatedAt

    await expect(releaseSessionsFromExternalAgent("codex", fallback)).resolves.toEqual([onAgent.id])
    const moved = (await getSession(onAgent.id))!
    expect(moved.runtimeRef).toEqual(fallback)
    expect(moved.updatedAt).toBe(before)
    expect((await getSession(onOther.id))?.runtimeRef).toEqual({
      kind: "external",
      agentId: "gemini",
    })
    expect((await getSession(builtin.id))?.runtimeRef).toEqual({
      kind: "builtin",
      engine: "claude-agent-sdk",
    })
    await expect(releaseSessionsFromExternalAgent("codex", fallback)).resolves.toEqual([])
  })
})

describe("setSessionOrder", () => {
  it("writes each id's index into manualOrder and syncs it without moving recency", async () => {
    const a = await createSession({ title: "A" })
    const b = await createSession({ title: "B" })
    const c = await createSession({ title: "C" })
    const beforeA = (await getSession(a.id))!
    const now = jest.spyOn(Date, "now").mockReturnValue(beforeA.updatedAt + 1_000)
    try {
      await setSessionOrder([c.id, a.id, b.id], "date:today")
    } finally {
      now.mockRestore()
    }
    expect((await getSession(c.id))?.manualOrder).toBe(0)
    expect((await getSession(a.id))?.manualOrder).toBe(1)
    expect((await getSession(b.id))?.manualOrder).toBe(2)
    // The order is tagged with the section it was dragged in, so it doesn't
    // leak into other sections the session later migrates to.
    expect((await getSession(c.id))?.manualOrderSection).toBe("date:today")
    // `updatedAt` is the sync cursor, so it moves; the display recency the
    // list sorts by (`lastMessageAt ?? updatedAt`) is pinned where it was.
    const afterA = (await getSession(a.id))!
    expect(afterA.updatedAt).toBe(beforeA.updatedAt + 1_000)
    expect(afterA.lastMessageAt ?? afterA.updatedAt).toBe(
      beforeA.lastMessageAt ?? beforeA.updatedAt
    )
  })

  it("does not rewrite rows whose rank is already the one asked for", async () => {
    const a = await createSession({ title: "A" })
    const b = await createSession({ title: "B" })
    await setSessionOrder([a.id, b.id], "pinned")
    const settled = (await getSession(a.id))!.updatedAt
    const now = jest.spyOn(Date, "now").mockReturnValue(settled + 5_000)
    try {
      // Only b moves; a keeps rank 0 in the same section.
      await setSessionRanks(
        [
          { id: a.id, manualOrder: 0 },
          { id: b.id, manualOrder: 2 },
        ],
        "pinned"
      )
    } finally {
      now.mockRestore()
    }
    expect((await getSession(a.id))?.updatedAt).toBe(settled)
    expect(await getSession(b.id)).toMatchObject({ manualOrder: 2, updatedAt: settled + 5_000 })
  })

  it("is a no-op for an empty id list", async () => {
    await expect(setSessionOrder([], "pinned")).resolves.toBeUndefined()
  })

  // Regression: the sidebar's liveQuery must re-emit after a reorder. It broke
  // when `listScopedSessions` awaited `resolveScopeProjectId` before the Dexie
  // read even for an explicit pid — the await hops through a native promise,
  // Dexie's dependency-tracking zone is lost, and the (non-indexed)
  // `manualOrder` write never re-emits → drag-reorder visually snaps back.
  it(
    "re-emits an explicit-pid liveQuery after a reorder",
    withLiveQueryClock(async () => {
      enableOperationRecording()
      const a = await createSession({ title: "A" })
      const b = await createSession({ title: "B" })
      const c = await createSession({ title: "C" })
      const pid = (await getSession(a.id))!.projectId!

      const emissions: Array<Map<string, number | undefined>> = []
      // `Dexie.liveQuery`, not a named `liveQuery` import: dexie's CJS build makes
      // `liveQuery` non-enumerable, so SWC's wildcard interop drops it the moment a
      // module also imports the `Dexie` default. See `lib/db/outbound-jobs.ts`.
      const sub = Dexie.liveQuery(() => listScopedSessions(pid)).subscribe({
        next: (rows) => emissions.push(new Map(rows.map((r) => [r.id, r.manualOrder]))),
      })
      try {
        await waitUntil(() => emissions.length >= 1)
        await setSessionOrder([c.id, a.id, b.id], "date:today")
        await waitUntil(() => emissions.length >= 2)

        const last = emissions[emissions.length - 1]
        expect(last.get(c.id)).toBe(0)
        expect(last.get(a.id)).toBe(1)
        expect(last.get(b.id)).toBe(2)
      } finally {
        sub.unsubscribe()
      }
    })
  )
})

describe("assignSessionToFolder", () => {
  it("files and unfiles a row so it syncs, without moving it in the recency order", async () => {
    const s = await createSession({ title: "S" })
    const before = (await getSession(s.id))!
    const now = jest.spyOn(Date, "now").mockReturnValue(before.updatedAt + 1_000)
    try {
      await assignSessionToFolder(s.id, "f1")
    } finally {
      now.mockRestore()
    }
    const filed = (await getSession(s.id))!
    expect(filed.folderId).toBe("f1")
    expect(filed.updatedAt).toBe(before.updatedAt + 1_000)
    expect(filed.lastMessageAt ?? filed.updatedAt).toBe(before.lastMessageAt ?? before.updatedAt)

    await assignSessionToFolder(s.id, null)
    const loose = (await getSession(s.id))!
    expect(loose).not.toHaveProperty("folderId")
    expect(loose.lastMessageAt ?? loose.updatedAt).toBe(before.lastMessageAt ?? before.updatedAt)
  })

  it("keeps an existing message timestamp as the recency key", async () => {
    const s = await createSession({ title: "S" })
    await getDb().sessions.update(s.id, { lastMessageAt: 42 })
    await assignSessionToFolder(s.id, "f1")
    expect((await getSession(s.id))?.lastMessageAt).toBe(42)
  })

  it("writes nothing when the row is already in that folder", async () => {
    const s = await createSession({ title: "S" })
    await assignSessionToFolder(s.id, "f1")
    const settled = (await getSession(s.id))!.updatedAt
    const now = jest.spyOn(Date, "now").mockReturnValue(settled + 9_000)
    try {
      await assignSessionToFolder(s.id, "f1")
    } finally {
      now.mockRestore()
    }
    expect((await getSession(s.id))?.updatedAt).toBe(settled)
  })

  it("refuses a handoff-locked row", async () => {
    const s = await createSession({ title: "S" })
    await getDb().sessions.update(s.id, {
      handoffLock: { ticketId: "ticket-1", state: "frozen", at: 1 },
    })
    await expect(assignSessionToFolder(s.id, "f1")).rejects.toMatchObject({
      code: "session_handoff_locked",
    })
    expect((await getSession(s.id))?.folderId).toBeUndefined()
  })
})

describe("setSessionRanks", () => {
  it("writes the rank it is given, not the array position", async () => {
    const a = await createSession({ title: "A" })
    const b = await createSession({ title: "B" })
    // The rest of the arrangement (ranks 0 and 2) went to the Host; these two
    // keep the slots they hold in the full order.
    await setSessionRanks(
      [
        { id: a.id, manualOrder: 1 },
        { id: b.id, manualOrder: 3 },
      ],
      "pinned"
    )
    expect(await getSession(a.id)).toMatchObject({ manualOrder: 1, manualOrderSection: "pinned" })
    expect(await getSession(b.id)).toMatchObject({ manualOrder: 3, manualOrderSection: "pinned" })
  })

  it("refuses the whole batch when one row is handoff-locked", async () => {
    const a = await createSession({ title: "A" })
    const b = await createSession({ title: "B" })
    await getDb().sessions.update(b.id, {
      handoffLock: { ticketId: "ticket-1", state: "frozen", at: 1 },
    })
    await expect(
      setSessionRanks(
        [
          { id: a.id, manualOrder: 0 },
          { id: b.id, manualOrder: 1 },
        ],
        "recent"
      )
    ).rejects.toMatchObject({ code: "session_handoff_locked" })
    expect((await getSession(a.id))?.manualOrder).toBeUndefined()
  })

  it("is a no-op for an empty rank list", async () => {
    await expect(setSessionRanks([], "pinned")).resolves.toBeUndefined()
  })
})

describe("createSession — default preset auto-apply", () => {
  it("keeps the preset prompt while an explicit app model remains the manual default", async () => {
    await saveSettings({ defaultProvider: "anthropic", defaultModel: "claude-haiku-4-5-20251001" })
    const preset = await createPreset({
      name: "Manual app default",
      content: "Preserve this instruction.",
      model: "claude-sonnet-4-6",
    })
    await setDefaultPreset(preset.id)
    const session = await createSession()
    expect(session).toMatchObject({ systemPrompt: preset.content, activePresetId: preset.id })
    // Unpinned manual rows keep following the app setting on later turns.
    expect(session.model).toBeUndefined()
    expect(session.providerOverride).toBeUndefined()
  })

  it("does not let an external agent app model replace the built-in preset model", async () => {
    await saveSettings({
      defaultProvider: "cognia:external-agent:pi-local",
      defaultModel: "commandcode/claude-opus-5",
    })
    const preset = await createPreset({
      name: "Built-in preset",
      content: "Keep the built-in instruction.",
      model: "claude-sonnet-4-6",
    })
    await setDefaultPreset(preset.id)
    expect(await createSession()).toMatchObject({
      model: preset.model,
      systemPrompt: preset.content,
      activePresetId: preset.id,
    })
  })

  it("keeps the preset prompt but leaves the model unpinned when Auto is the default", async () => {
    await saveSettings({
      autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true, defaultSelection: "auto" },
    })
    const preset = await createPreset({
      name: "Auto preset",
      content: "Preserve this instruction.",
      model: "claude-sonnet-4-6",
    })
    await setDefaultPreset(preset.id)
    const session = await createSession()
    expect(session).toMatchObject({
      systemPrompt: preset.content,
      activePresetId: preset.id,
    })
    // A stamped "auto" would outlive the default it came from: turning Auto off,
    // or picking a default model, must reach the sessions nobody pinned.
    expect(session.model).toBeUndefined()
    expect((await getSession(session.id))?.model).toBeUndefined()
  })

  it("preserves explicit model seeds when the app default is Auto", async () => {
    await saveSettings({
      autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true, defaultSelection: "auto" },
    })
    const session = await createSession({ model: "claude-opus-4-8", effort: "high" })
    expect(session.model).toBe("claude-opus-4-8")
    expect(session.effort).toBe("high")
  })

  it.each([
    { enabled: false, defaultSelection: "auto" as const },
    { enabled: true, defaultSelection: "manual" as const },
  ])("retains the preset model for Auto policy %j", async (policy) => {
    await saveSettings({ autoRouting: { ...DEFAULT_AUTO_ROUTING, ...policy } })
    const preset = await createPreset({
      name: "Manual preset",
      content: "Be helpful.",
      model: "claude-sonnet-4-6",
    })
    await setDefaultPreset(preset.id)
    expect((await createSession()).model).toBe(preset.model)
  })

  it("starts the session on the preset's own provider", async () => {
    const preset = await createPreset({
      name: "Gateway preset",
      content: "Be helpful.",
      model: "claude-sonnet-4-6",
      providerId: "gw",
    })
    await setDefaultPreset(preset.id)
    expect(await createSession()).toMatchObject({
      model: "claude-sonnet-4-6",
      providerOverride: "gw",
    })
    // A provider the caller named is not paired with another one's model.
    const named = await createSession({ providerOverride: "openai" })
    expect(named).toMatchObject({ systemPrompt: "Be helpful.", providerOverride: "openai" })
    expect(named.model).toBeUndefined()
  })

  it("copies preset payload onto an empty new session", async () => {
    const preset = await createPreset({
      name: "Default One",
      content: "You are a helpful default.",
      model: "claude-haiku-4-5",
      workingDir: "/auto/path",
    })
    await setDefaultPreset(preset.id)
    const session = await createSession()
    expect(session.systemPrompt).toBe("You are a helpful default.")
    expect(session.model).toBe("claude-haiku-4-5")
    expect(session.workingDir).toBe("/auto/path")
    // usage was recorded
    const fresh = await getDb().promptPresets.get(preset.id)
    expect(fresh?.usageCount).toBe(1)
    expect(typeof fresh?.lastUsedAt).toBe("number")
  })

  it("clearBranchSeed removes only the branchSeed field", async () => {
    const now = Date.now()
    await getDb().sessions.put({
      id: "b1",
      title: "Branch",
      parentSessionId: "p1",
      branchSeed: { kind: "summary", content: "ctx" },
      createdAt: now,
      updatedAt: now,
    })
    await clearBranchSeed("b1")
    const fresh = await getSession("b1")
    expect(fresh?.branchSeed).toBeUndefined()
    // Sibling lineage fields untouched.
    expect(fresh?.parentSessionId).toBe("p1")
  })

  it("freezeImportedSession marks Cognia ownership (idempotent)", async () => {
    const now = Date.now()
    await getDb().sessions.put({
      id: "import:codex:x1",
      title: "Imported",
      createdAt: now,
      updatedAt: now,
    })
    await freezeImportedSession("import:codex:x1")
    expect(await getSession("import:codex:x1")).toMatchObject({
      importFrozen: true,
      importOwnership: "cognia-owned",
    })
    // Re-freezing stays true (no throw, no flip).
    await freezeImportedSession("import:codex:x1")
    expect((await getSession("import:codex:x1"))?.importFrozen).toBe(true)
  })

  it("bindImportedSessionToNativeRuntime records a resumable native-bound session", async () => {
    const now = Date.now()
    await getDb().sessions.put({
      id: "import:codex:native",
      title: "Imported",
      importFrozen: true,
      importOwnership: "cognia-owned",
      createdAt: now,
      updatedAt: now,
    })

    await bindImportedSessionToNativeRuntime("import:codex:native", {
      nativeSessionId: "thread-7",
      presetId: "codex-app-server",
      agentConfigId: "codex-local",
      cwd: "/repo",
      resumeMethod: "protocol",
      verifiedAt: "2026-08-29T00:00:00.000Z",
    })

    expect(await getSession("import:codex:native")).toMatchObject({
      importFrozen: true,
      importOwnership: "native-bound",
      importRuntimeBinding: {
        nativeSessionId: "thread-7",
        presetId: "codex-app-server",
        cwd: "/repo",
        resumeMethod: "protocol",
      },
      engineSession: { engine: "external", agentId: "codex-local", nativeId: "thread-7" },
    })
  })

  it("bindImportedSessionToNativeRuntime rejects concurrent ownership or revision drift (A08)", async () => {
    const now = Date.now()
    await getDb().sessions.put({
      id: "import:codex:race-bind",
      title: "Imported",
      importOwnership: "cognia-owned",
      importSourceRevision: "graph1-new",
      importRuntimeBinding: { nativeSessionId: "thread-7" },
      createdAt: now,
      updatedAt: now,
    })

    await expect(
      bindImportedSessionToNativeRuntime(
        "import:codex:race-bind",
        {
          nativeSessionId: "thread-7",
          presetId: "codex-app-server",
          agentConfigId: "codex-local",
          resumeMethod: "protocol",
        },
        { expectedOwnership: "source-mirror" }
      )
    ).rejects.toThrow("ownership changed concurrently")

    await expect(
      bindImportedSessionToNativeRuntime(
        "import:codex:race-bind",
        {
          nativeSessionId: "thread-7",
          presetId: "codex-app-server",
          agentConfigId: "codex-local",
          resumeMethod: "protocol",
        },
        { expectedOwnership: "cognia-owned", expectedSourceRevision: "graph1-old" }
      )
    ).rejects.toThrow("source revision changed")
  })

  it("acknowledgeImportDivergence clears the flag but keeps the observed digest", async () => {
    const now = Date.now()
    await getDb().sessions.put({
      id: "import:codex:x2",
      title: "Imported",
      createdAt: now,
      updatedAt: now,
      importFrozen: true,
      importDiverged: true,
      importDivergedAt: now,
      importSourceDigest: "3:m2:1002",
    })
    await acknowledgeImportDivergence("import:codex:x2")
    const row = await getSession("import:codex:x2")
    expect(row?.importDiverged).toBeUndefined()
    expect(row?.importDivergedAt).toBeUndefined()
    // Kept on purpose: it is what stops the SAME divergence re-raising the badge
    // on the next watch event, while a LATER change still does.
    expect(row?.importSourceDigest).toBe("3:m2:1002")
    expect(row?.importFrozen).toBe(true)

    // Idempotent.
    await acknowledgeImportDivergence("import:codex:x2")
    expect((await getSession("import:codex:x2"))?.importDiverged).toBeUndefined()
  })

  it("does NOT auto-apply when a character is supplied", async () => {
    const preset = await createPreset({
      name: "Default One",
      content: "from preset",
    })
    await setDefaultPreset(preset.id)
    const session = await createSession({ characterId: "char_xx" })
    expect(session.systemPrompt).toBeUndefined()
    const fresh = await getDb().promptPresets.get(preset.id)
    expect(fresh?.usageCount).toBe(0)
  })

  it("does NOT auto-apply when caller already supplied any override", async () => {
    const preset = await createPreset({
      name: "Default One",
      content: "from preset",
      model: "claude-y",
    })
    await setDefaultPreset(preset.id)
    const session = await createSession({ workingDir: "/explicit" })
    expect(session.systemPrompt).toBeUndefined()
    expect(session.model).toBeUndefined()
    expect(session.workingDir).toBe("/explicit")
  })

  it("does NOT throw when no default preset exists", async () => {
    await createPreset({ name: "Plain", content: "x" })
    const session = await createSession()
    expect(session.systemPrompt).toBeUndefined()
  })
})

describe("createSession in a workspace being removed (W08)", () => {
  const removing = (done: string[]) =>
    ({
      id: "leaving",
      metadata: { "cognia:removal": { mode: "detach", startedAt: 1, done, schedules: [] } },
    }) as never

  it("lands where the contents went once they have moved, without the old folder", async () => {
    await getDb().projects.put(removing(["contents"]))
    const row = await createSession({
      projectId: "leaving",
      executionContext: { location: "local", projectId: "leaving", projectRoot: "/old" } as never,
    })
    const stored = await getSession(row.id)
    expect(stored?.projectId).toBe("project-default")
    expect(stored?.executionContext).toBeUndefined()
    expect(row.projectId).toBe("project-default")
  })

  it("stays in the workspace until its contents have moved", async () => {
    await getDb().projects.put(removing([]))
    const row = await createSession({ projectId: "leaving" })
    expect((await getSession(row.id))?.projectId).toBe("leaving")
  })
})

describe("updateSession + listSessions", () => {
  it("checks the move destination again in the session write transaction", async () => {
    const db = getDb()
    const row = await createSession({ projectId: "source" })
    const move = () => updateSession(row.id, { projectId: "target" })
    await db.projects.put({ id: "target" } as never)
    await db.projects.delete("target")
    await expect(move()).rejects.toThrow("target")
    await db.projects.put({
      id: "target",
      metadata: {
        "cognia:removal": { mode: "detach", startedAt: 1, done: ["contents"], schedules: [] },
      },
    } as never)
    await expect(move()).rejects.toThrow("target")
    expect((await getSession(row.id))?.projectId).toBe("source")
    await db.projects.put({ id: "target" } as never)
    await expect(db.transaction("rw", db.sessions, move)).rejects.toThrow("target")
    await move()
    expect((await getSession(row.id))?.projectId).toBe("target")
  })

  it("rejects a mode change to a session removed by another window", async () => {
    await expect(
      updateSession("missing-mode-target", { composition: { presetId: "research" } })
    ).rejects.toThrow("not found")
  })
  it("merges concurrent model choices without losing another Agent's entry", async () => {
    const session = await createSession({ title: "Agent choices" })
    await updateSession(session.id, {
      externalAgentModels: { retained: { kind: "native", modelId: "kept" } },
    })
    await Promise.all([
      updateSessionAgentModel(session.id, "alpha", { kind: "native", modelId: "model-a" }),
      updateSessionAgentModel(session.id, "beta", {
        kind: "cognia",
        binding: { providerId: "deepseek", modelId: "deepseek-flash" },
      }),
    ])
    expect((await getSession(session.id))?.externalAgentModels).toEqual({
      retained: { kind: "native", modelId: "kept" },
      alpha: { kind: "native", modelId: "model-a" },
      beta: { kind: "cognia", binding: { providerId: "deepseek", modelId: "deepseek-flash" } },
    })
  })

  it("persists branch selection and increments the transcript revision", async () => {
    const session = await createSession({ title: "Branches" })

    await setSessionActiveBranchSelection(session.id, "group-1", "message-2")

    expect(await getSession(session.id)).toMatchObject({
      activeBranchByGroup: { "group-1": "message-2" },
      transcriptRevision: 1,
    })
    await setSessionActiveBranchSelection(session.id, "group-1", "message-2")
    expect((await getSession(session.id))?.transcriptRevision).toBe(1)
  })

  it("round-trips a patch", async () => {
    const session = await createSession({ title: "Test" })
    await updateSession(session.id, { title: "Renamed" })
    const fetched = await getSession(session.id)
    expect(fetched?.title).toBe("Renamed")
  })

  it("listSessions sorts newest-first by updatedAt", async () => {
    const a = await createSession({ title: "A" })
    await new Promise((r) => setTimeout(r, 5))
    const b = await createSession({ title: "B" })
    const list = await listSessions()
    expect(list[0].id).toBe(b.id)
    expect(list[1].id).toBe(a.id)
  })

  it("round-trips the pinned flag for batch pin/unpin", async () => {
    const session = await createSession({ title: "Pinnable" })
    await updateSession(session.id, { pinned: true })
    expect((await getSession(session.id))?.pinned).toBe(true)
    await updateSession(session.id, { pinned: false })
    expect((await getSession(session.id))?.pinned).toBe(false)
  })

  it("pins a batch atomically while preserving each session's activity time", async () => {
    await getDb().sessions.bulkPut([
      {
        id: "pin-a",
        title: "A",
        createdAt: 10,
        updatedAt: 100,
        lastMessageAt: 80,
      },
      { id: "pin-b", title: "B", createdAt: 20, updatedAt: 90 },
      { id: "pin-c", title: "C", createdAt: 30, updatedAt: 70, pinned: false },
    ] as ChatSession[])

    await bulkSetSessionsPinned(["pin-a", "pin-b"], true)

    const [a, b, c] = await Promise.all([
      getSession("pin-a"),
      getSession("pin-b"),
      getSession("pin-c"),
    ])
    expect(a).toMatchObject({ pinned: true, lastMessageAt: 80 })
    expect(b).toMatchObject({ pinned: true, lastMessageAt: 90 })
    expect(a!.updatedAt).toBeGreaterThan(100)
    expect(b!.updatedAt).toBe(a!.updatedAt)
    expect(c).toMatchObject({ pinned: false, updatedAt: 70 })
  })

  it("does not touch the database for an empty pin batch", async () => {
    await expect(bulkSetSessionsPinned([], true)).resolves.toBeUndefined()
  })
})

describe("bulkDeleteSessions", () => {
  it.each(["promoted", "parent-restored"])(
    "rechecks orphan eligibility inside the deleting transaction (%s)",
    async (change) => {
      const db = getDb()
      const aside = {
        id: "orphan",
        title: "Aside",
        kind: "resource-workbench",
        visibility: "embedded",
        surfaceBinding: { kind: "session", sessionId: "gone" },
        surfaceBindingKey: "session:gone",
        projectId: "p",
        createdAt: 1,
        updatedAt: 1,
      } as ChatSession
      await db.sessions.put(aside)
      await db.messages.put({
        id: "kept",
        sessionId: aside.id,
        role: "user",
        parts: [{ type: "text", text: "keep" }],
        createdAt: 1,
      } as never)
      const deletion = await prepareBulkDeleteSessions([aside.id], undefined, {
        onlyOrphanedSessionAsides: true,
      })
      expect(deletion).not.toBeNull()
      if (change === "promoted")
        await db.sessions.update(aside.id, {
          kind: "direct",
          visibility: undefined,
          surfaceBinding: undefined,
          surfaceBindingKey: undefined,
        })
      else
        await db.sessions.put({
          id: "gone",
          title: "Restored",
          kind: "direct",
          createdAt: 1,
          updatedAt: 1,
        })
      await db.transaction("rw", deletion!.tables, async (tx) =>
        deletion!.deleteInsideTransaction(tx)
      )
      await deletion!.finish(true)
      expect(deletion!.deletedCount).toBe(0)
      expect(await db.sessions.get(aside.id)).toBeDefined()
      expect(await db.messages.get("kept")).toBeDefined()
      expect(await db.syncTombstones.get(["sessions", aside.id])).toBeUndefined()
    }
  )

  it.each([true, false])(
    "composes preparation, cascade and post-commit effects with another reset (commit=%s)",
    async (committed) => {
      const session = await createSession({ title: "Combined reset" })
      const db = getDb()
      await db.chatGoals.put({ id: "combined-goal", sessionId: session.id } as never)
      await db.sessionUsage.put({ messageId: "combined-usage", sessionId: session.id } as never)
      await db.settings.put({ id: "singleton" } as never)
      jest.mocked(isTauri).mockReturnValue(true)
      jest.mocked(releaseSubjectPortLeases).mockImplementationOnce(async () => {
        expect(Dexie.currentTransaction).toBeNull()
        expect(await db.settings.get("singleton")).toBeDefined()
      })
      const { subscribeChatLifecycleEvents } = await import("@/lib/chat/lifecycle-events")
      const receive = jest.fn()
      const stop = subscribeChatLifecycleEvents(receive)
      const deletion = await prepareBulkDeleteSessions([session.id])
      expect(releaseSubjectPortLeases).toHaveBeenCalledWith({
        kind: "desktop-session",
        key: session.id,
      })
      const failure = new Error("other reset failed")
      try {
        const reset = db.transaction("rw", [...deletion!.tables, db.settings], async (tx) => {
          await deletion!.deleteInsideTransaction(tx)
          expect(await db.chatGoals.count()).toBe(0)
          expect(receive).not.toHaveBeenCalled()
          expect(releaseSandboxSessionMock).not.toHaveBeenCalled()
          await db.settings.clear()
          if (!committed) throw failure
        })
        if (committed) await reset
        else await expect(reset).rejects.toBe(failure)
        expect(receive).not.toHaveBeenCalled()
        await deletion!.finish(committed)
        expect(Dexie.currentTransaction).toBeNull()
        if (committed) {
          expect(await db.settings.count()).toBe(0)
          expect(await db.sessions.get(session.id)).toBeUndefined()
          expect(await db.syncTombstones.get(["goals", "combined-goal"])).toBeDefined()
          // Spent money outlives the conversation (F13): kept, never tombstoned.
          expect(await db.sessionUsage.count()).toBe(1)
          expect(await db.syncTombstones.get(["sessionUsage", "combined-usage"])).toBeUndefined()
          expect(receive).toHaveBeenCalledWith({ type: "session-deleted", sessionId: session.id })
          expect(releaseSandboxSessionMock).toHaveBeenCalledWith(session.id)
        } else {
          expect(await db.settings.count()).toBe(1)
          expect(await db.sessions.get(session.id)).toBeDefined()
          expect(await db.chatGoals.count()).toBe(1)
          expect(await db.sessionUsage.count()).toBe(1)
          expect(await db.syncTombstones.count()).toBe(0)
          expect(receive).not.toHaveBeenCalled()
          expect(releaseSandboxSessionMock).not.toHaveBeenCalled()
          // Rollback releases the preparation lock so the same deletion can retry.
          await bulkDeleteSessions([session.id])
          expect(await db.sessions.get(session.id)).toBeUndefined()
        }
      } finally {
        stop()
      }
    }
  )

  it("rechecks mirror ownership inside a caller transaction before cascading", async () => {
    const session = await createSession({ title: "Local until preparation completes" })
    const db = getDb()
    const assertSessionsDeletable = jest.fn(async (ids: readonly string[]) => {
      // Ownership readers require this store in the caller's transaction too.
      await db.hostStateChannels.count()
      for (const row of await db.sessions.bulkGet([...ids])) {
        if (row?.programmaticCreator === "host-state") throw new Error("mirrored-session")
      }
    })
    const deletion = await prepareBulkDeleteSessions([session.id], {
      db,
      assertActive() {},
      assertSessionsDeletable,
    })
    await db.sessions.update(session.id, { programmaticCreator: "host-state" })
    try {
      await expect(
        db.transaction("rw", deletion!.tables, (tx) => deletion!.deleteInsideTransaction(tx))
      ).rejects.toThrow("mirrored-session")
    } finally {
      await deletion!.finish(false)
    }
    expect(assertSessionsDeletable).toHaveBeenCalledTimes(2)
    expect(await db.sessions.get(session.id)).toBeDefined()
    expect(await db.syncTombstones.count()).toBe(0)
  })

  it("records deletions past rows stamped while the clock was ahead (S06)", async () => {
    const session = await createSession({ title: "From the future" })
    const db = getDb()
    const ahead = Date.now() + 86_400_000
    await db.sessions.update(session.id, { updatedAt: ahead })
    await db.chatGoals.put({ id: "ahead", sessionId: session.id, updatedAt: ahead } as never)
    await bulkDeleteSessions([session.id])
    for (const key of [
      ["sessions", session.id],
      ["goals", "ahead"],
    ])
      expect((await db.syncTombstones.get(key))!.deletedAt).toBeGreaterThan(ahead)
  })

  it.each(["commit", "rollback"])(
    "keeps encrypted session cascade %s atomic after prior reads",
    async (outcome) => {
      const accountId = "storage-encrypted-cascade"
      activateAccountDatabase(accountId, "web-standalone")
      const db = getDb()
      activateAccountContentCipher(await AccountContentCipher.createForTesting(accountId, db.name))
      try {
        const sessionIds = ["encrypted-session", "encrypted-child", "encrypted-sidechat"]
        await db.sessions.bulkPut([
          { id: sessionIds[0], title: "Encrypted" },
          {
            id: sessionIds[1],
            parentSessionId: sessionIds[0],
            attachedChild: {
              parentSessionId: sessionIds[0],
              lifecycleOwnerSessionId: sessionIds[0],
            },
          },
          { id: sessionIds[2], surfaceBindingKey: `session:${sessionIds[0]}` },
        ] as never)
        await db.messages.bulkPut(
          sessionIds.map((sessionId) => ({
            id: `message-${sessionId}`,
            sessionId,
            parts: [],
          })) as never
        )
        for (const id of sessionIds) await saveSessionArtifact(id, id)
        await db.sessions.toArray()
        await db.sessions.where("parentSessionId").equals("encrypted-session").toArray()
        if (outcome === "rollback") {
          const failure = new Error("Encrypted cascade write rejected")
          const remove = jest.spyOn(db.sessions, "bulkDelete").mockRejectedValueOnce(failure)
          try {
            await expect(bulkDeleteSessions(["encrypted-session"])).rejects.toBe(failure)
            for (const id of sessionIds) {
              expect(await db.sessions.get(id)).toBeDefined()
              expect(await db.messages.get(`message-${id}`)).toBeDefined()
              expect(await db.artifacts.get(id)).toBeDefined()
              expect(await db.artifactVersions.get(id)).toBeDefined()
              expect(await db.artifactPublications.get(id)).toBeDefined()
              expect(await db.syncTombstones.get(["sessions", id])).toBeUndefined()
            }
          } finally {
            remove.mockRestore()
          }
        } else {
          await expect(bulkDeleteSessions(["encrypted-session"])).resolves.toBeUndefined()
          for (const id of sessionIds) {
            expect(await db.sessions.get(id)).toBeUndefined()
            expect(await db.messages.get(`message-${id}`)).toBeUndefined()
            expect(await db.artifacts.get(id)).toBeUndefined()
            expect(await db.artifactVersions.get(id)).toBeUndefined()
            expect(await db.artifactPublications.get(id)).toBeUndefined()
            expect(await db.syncTombstones.get(["sessions", id])).toBeDefined()
          }
        }
      } finally {
        await db.delete()
        clearAccountDatabaseSelection()
      }
    }
  )
  it("keeps the converted project's port numbers after deleting its original session and executing", async () => {
    jest.mocked(isTauri).mockReturnValue(true)
    const root = "/managed/converted"
    const original = await createSession({ title: "Convert to project" })
    await updateSession(original.id, {
      executionContext: createManagedWorkspaceContext(original.id, 10, root),
    })
    // A physical-root block survives while either subject references it. A
    // premature final release makes the next allocation visibly change numbers.
    let allocationCount = 0
    let lease: WorkspacePortLease | null = null
    const subjects = new Set<string>()
    jest
      .mocked(ensureSubjectPortLease)
      .mockImplementation(async ({ kind, key, root: requestedRoot }) => {
        expect(requestedRoot).toBe(root)
        if (!lease) {
          lease = {
            leaseId: `lease-${++allocationCount}`,
            namespaceKey: "host-loopback",
            subjectKind: kind,
            subjectKey: key,
            canonicalRoot: root,
            registryWorkspaceId: null,
            basePort: 41000 + (allocationCount - 1) * 10,
            portCount: 10,
            createdAt: 10,
            updatedAt: 10,
          }
        }
        subjects.add(`${kind}:${key}`)
        return lease
      })
    jest
      .mocked(getSubjectPortLeases)
      .mockImplementation(async ({ kind, key }) =>
        lease && subjects.has(`${kind}:${key}`) ? [lease] : []
      )
    jest.mocked(releaseSubjectPortLeases).mockImplementation(async ({ kind, key, leaseId }) => {
      if (leaseId && leaseId !== lease?.leaseId) return
      subjects.delete(`${kind}:${key}`)
      if (subjects.size === 0) lease = null
    })
    jest.mocked(resolveWorkspacePortLeaseEnsure).mockImplementation(async (cwd) => {
      expect(cwd).toBe(root)
      return lease
    })
    const initial = await ensureSubjectPortLease({
      kind: "desktop-session",
      key: original.id,
      root,
    })
    // The conversion stub must return an actual destination for the session write.
    const convertedId = await getDb().projects.put({
      id: "converted-project",
      rootDir: root,
    } as never)
    const deps: ManagedWorkspaceDeps = {
      isTauri: () => true,
      now: () => 20,
      managedBaseRoot: async () => "/managed",
      getSession,
      updateSession,
      exists: async () => true,
      mkdir: jest.fn(),
      remove: jest.fn(),
      rename: jest.fn(),
      readDir: jest.fn(),
      readFile: jest.fn(),
      writeFile: jest.fn(),
      registerAllowedRoot: jest.fn(),
      createProject: () => ({ id: convertedId }),
      deleteProject: jest.fn(),
      addSessionToProject: jest.fn(),
      ensureSubjectPortLease,
      getSubjectPortLeases,
      releaseSubjectPortLeases,
    }
    const converted = await convertManagedWorkspaceToProject(original.id, "Converted", deps)
    expect(subjects).toEqual(
      new Set([`desktop-session:${original.id}`, `project-root:${converted.projectId}`])
    )
    await bulkDeleteSessions([original.id])
    expect(await getSession(original.id)).toBeUndefined()
    expect(subjects).toEqual(new Set([`project-root:${converted.projectId}`]))
    const executed = await ensureExecutionPortLease({
      cwd: root,
      project: { id: converted.projectId, roots: [{ id: "root", path: root }] },
    })
    expect(executed).toEqual(initial)
    expect(allocationCount).toBe(1)
  })

  it("releases desktop-session subjects on permanent deletion, including trashed folders", async () => {
    jest.mocked(isTauri).mockReturnValue(true)
    const active = await createSession({ title: "Active folder" })
    const trashed = await createSession({ title: "Trashed folder" })
    await getDb().sessions.update(trashed.id, {
      executionContext: {
        workspaceBinding: { kind: "managed", workspaceId: `managed-workspace:${trashed.id}` },
        managedWorkspace: { availability: "deleted", deletedRoot: "/data/.trash/folder" },
      } as ChatSession["executionContext"],
    })
    await bulkDeleteSessions([active.id, trashed.id, "missing"])
    expect(releaseSubjectPortLeases).toHaveBeenCalledTimes(2)
    expect(runWorkspaceUserAction).toHaveBeenCalledWith(
      "task_workspace_port_lease_subject_release",
      expect.any(Function)
    )
    expect(releaseSubjectPortLeases).toHaveBeenCalledWith({
      kind: "desktop-session",
      key: active.id,
    })
    expect(releaseSubjectPortLeases).toHaveBeenCalledWith({
      kind: "desktop-session",
      key: trashed.id,
    })
    expect(await getSession(active.id)).toBeUndefined()
    expect(await getSession(trashed.id)).toBeUndefined()
  })

  it("retains the session when port-lease release fails so permanent deletion can retry", async () => {
    jest.mocked(isTauri).mockReturnValue(true)
    const row = await createSession({ title: "Retry release" })
    const error = new Error("host unavailable")
    jest.mocked(releaseSubjectPortLeases).mockRejectedValueOnce(error)
    await expect(bulkDeleteSessions([row.id])).rejects.toBe(error)
    expect(await getSession(row.id)).toBeDefined()
    await bulkDeleteSessions([row.id])
    expect(await getSession(row.id)).toBeUndefined()
  })

  it("does not release host leases in web mode or when archiving a session", async () => {
    const web = await createSession({ title: "Web session" })
    await bulkDeleteSessions([web.id])
    expect(releaseSubjectPortLeases).not.toHaveBeenCalled()
    jest.mocked(isTauri).mockReturnValue(true)
    const archived = await createSession({ title: "Archived session" })
    await archiveSession(archived.id)
    expect(releaseSubjectPortLeases).not.toHaveBeenCalled()
    expect(await getSession(archived.id)).toBeDefined()
  })

  async function seedOwnedState(sessionId: string, hashes: string[]) {
    const db = getDb()
    await db.messages.put({
      id: `message-${sessionId}`,
      sessionId,
      role: "user",
      parts: hashes.map((hash) => ({ type: "image", ref: `cognia-media:${hash}` })),
      createdAt: 1,
    } as never)
    await db.messageMediaRefs.bulkPut(
      hashes.map((hash) => ({ messageId: `message-${sessionId}`, sessionId, hash }))
    )
    await db.sessionState.put({ sessionId, lastReadAt: 1, unreadCount: 2 })
    await db.chatDrafts.put({ sessionId, text: "unsent", updatedAt: 1 })
    await db.chatInputHistory.add({ sessionId, text: "sent", createdAt: 1 })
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
          collapsed: { exists: false, messageCount: 1, trailingCount: 0, mediaCount: 0 },
          startedAt: 1,
        },
      ],
    })
  }

  async function seedMedia(hash: string, createdAt = 1) {
    await getDb().messageMedia.put({
      hash,
      mediaType: "image/png",
      width: 1,
      height: 1,
      blob: new Blob(["image"]),
      byteSize: 5,
      createdAt,
      lastUsedAt: createdAt,
    })
  }

  it("commits claim revocations and job cancellations before an account switch", async () => {
    const source = getDb()
    const session = await createSession({ title: "Closing account" })
    const { createMemoryEvidence, enqueueMemoryJob } = await import("./memory-governance")
    const evidence = await createMemoryEvidence({
      id: "switch-evidence",
      kind: "message",
      sourceId: "turn",
      sessionId: session.id,
      contaminationState: "clean",
      reviewed: false,
    })
    const job = await enqueueMemoryJob({
      dedupeKey: "switch-job",
      kind: "project-claim-revalidate",
      scope: "workspace",
      provenance: "system",
      evidenceIds: [evidence.id],
      sessionId: session.id,
    })
    const deletion = (await prepareBulkDeleteSessions([session.id]))!
    await source.transaction("rw", deletion.tables, async (tx) =>
      deletion.deleteInsideTransaction(tx)
    )

    const account = "session-deletion-after-commit"
    activateAccountDatabase(account, "web-standalone")
    const next = getDb()
    try {
      activateAccountContentCipher(await AccountContentCipher.createForTesting(account, next.name))
      await next.memoryEvidence.put(evidence)
      await next.memoryJobs.put(job)
      await deletion.finish(true)
      expect(await next.memoryEvidence.get(evidence.id)).toEqual(evidence)
      expect(await next.memoryJobs.get(job.id)).toEqual(job)
    } finally {
      await next.delete()
      clearAccountDatabaseSelection()
    }
    const reopened = getDb()
    expect(reopened.name).toBe(source.name)
    expect(await reopened.sessions.get(session.id)).toBeUndefined()
    expect((await reopened.memoryEvidence.get(evidence.id))?.validationState).toBe("revoked")
    expect((await reopened.memoryJobs.get(job.id))?.status).toBe("cancelled")
  })

  it("collects media in the database that committed the session deletion", async () => {
    const active = getDb()
    const source = new CogniaDB("scoped-session-media")
    const hash = "same-media"
    const session = await createSession({ title: "Other account" })
    await putSessionAsset({
      sessionId: session.id,
      assetId: "preview",
      filename: "preview.txt",
      mediaType: "text/plain",
      blob: new Blob(["preview"]),
      temporary: true,
    })
    clearSessionDataMock.mockClear()
    await seedMedia(hash)
    try {
      await source.sessions.add(session)
      await source.messageMedia.put((await active.messageMedia.get(hash))!)
      await source.messageMediaRefs.put({
        messageId: "attachment",
        sessionId: session.id,
        hash,
      })

      const { createMemoryEvidence, enqueueMemoryJob } = await import("./memory-governance")
      const evidence = await createMemoryEvidence({
        id: "scoped-session-evidence",
        kind: "message",
        sourceId: "attachment",
        sessionId: session.id,
        contaminationState: "clean",
        reviewed: false,
      })
      const job = await enqueueMemoryJob({
        dedupeKey: "scoped-session-job",
        kind: "project-claim-revalidate",
        scope: "workspace",
        provenance: "system",
        evidenceIds: [],
        sessionId: session.id,
      })
      await source.memoryEvidence.put(evidence)
      await source.memoryJobs.put(job)
      await deleteSession(session.id, { db: source, assertActive: () => undefined })
      expect((await source.memoryEvidence.get(evidence.id))?.validationState).toBe("revoked")
      expect((await source.memoryJobs.get(job.id))?.status).toBe("cancelled")
      expect(await active.memoryEvidence.get(evidence.id)).toEqual(evidence)
      expect(await active.memoryJobs.get(job.id)).toEqual(job)

      expect(await source.sessions.get(session.id)).toBeUndefined()
      expect(await active.sessions.get(session.id)).toBeDefined()
      expect(await active.messageMedia.get(hash)).toBeDefined()
      expect(await source.messageMedia.get(hash)).toBeUndefined()
      expect(await getSessionAsset(session.id, "preview")).toBeDefined()
      expect(clearSessionDataMock).not.toHaveBeenCalled()
      expect(releaseSandboxSessionMock).not.toHaveBeenCalled()
    } finally {
      await source.delete()
    }
  })

  it("deletes owned state and only unreferenced candidate media, preserving ordinary branches", async () => {
    const parent = await createSession({ title: "parent" })
    const child = await createSession({
      parentSessionId: parent.id,
      attachedChild: {
        parentSessionId: parent.id,
        lifecycleOwnerSessionId: parent.id,
        status: "running",
        context: { mode: "none" },
        workspace: "shared",
        createdAt: 1,
      },
    })
    const branch = await createSession({ parentSessionId: parent.id })
    await assignSessionToFolder(branch.id, "surviving-folder")
    await seedOwnedState(parent.id, ["exclusive", "shared", "recent"])
    await seedOwnedState(child.id, ["child-only"])
    await seedOwnedState(branch.id, ["shared"])
    for (const hash of ["exclusive", "shared", "child-only", "unrelated-orphan"]) {
      await seedMedia(hash)
    }
    await seedMedia("recent", Date.now())
    expect(await countSessions()).toBe(3)

    await bulkDeleteSessions([parent.id, parent.id, "missing"])

    const db = getDb()
    expect(await countSessions()).toBe(1)
    expect((await getSession(branch.id))?.folderId).toBe("surviving-folder")
    for (const sessionId of [parent.id, child.id]) {
      expect(await db.messages.where("sessionId").equals(sessionId).count()).toBe(0)
      expect(await db.messageMediaRefs.where("sessionId").equals(sessionId).count()).toBe(0)
      expect(await db.sessionState.get(sessionId)).toBeUndefined()
      expect(await db.chatDrafts.get(sessionId)).toBeUndefined()
      expect(await db.chatInputHistory.where("sessionId").equals(sessionId).count()).toBe(0)
      expect(await db.chatTurnSummaries.where("sessionId").equals(sessionId).count()).toBe(0)
      expect(await db.chatTranscriptIndexState.get(sessionId)).toBeUndefined()
    }
    expect(await db.sessionState.get(branch.id)).toBeDefined()
    expect(await db.chatDrafts.get(branch.id)).toBeDefined()
    expect(await db.chatInputHistory.where("sessionId").equals(branch.id).count()).toBe(1)
    expect(await db.chatTurnSummaries.where("sessionId").equals(branch.id).count()).toBe(1)
    expect(await db.chatTranscriptIndexState.get(branch.id)).toBeDefined()
    expect(await db.messageMediaRefs.toArray()).toEqual([
      { messageId: `message-${branch.id}`, sessionId: branch.id, hash: "shared" },
    ])
    expect((await db.messageMedia.toArray()).map((row) => row.hash).sort()).toEqual([
      "recent",
      "shared",
      "unrelated-orphan",
    ])
    expect(
      (await db.syncTombstones.where("table").equals("sessionState").toArray())
        .map((row) => row.id)
        .sort()
    ).toEqual([parent.id, child.id].sort())
  })

  it("rolls back all owned state when the delete transaction fails", async () => {
    const session = await createSession()
    await seedOwnedState(session.id, ["rollback"])
    await seedMedia("rollback")
    const db = getDb()
    const failDelete = () => {
      throw new Error("session delete failed")
    }
    db.sessions.hook("deleting", failDelete)
    try {
      await expect(deleteSession(session.id)).rejects.toThrow("session delete failed")
    } finally {
      db.sessions.hook("deleting").unsubscribe(failDelete)
    }
    expect(await getSession(session.id)).toBeDefined()
    expect(await db.messages.where("sessionId").equals(session.id).count()).toBe(1)
    expect(await db.messageMediaRefs.where("sessionId").equals(session.id).count()).toBe(1)
    expect(await db.messageMedia.get("rollback")).toBeDefined()
    expect(await db.sessionState.get(session.id)).toBeDefined()
    expect(await db.chatDrafts.get(session.id)).toBeDefined()
    expect(await db.chatInputHistory.where("sessionId").equals(session.id).count()).toBe(1)
    expect(await db.chatTurnSummaries.where("sessionId").equals(session.id).count()).toBe(1)
    expect(await db.chatTranscriptIndexState.get(session.id)).toBeDefined()
    expect(await db.syncTombstones.count()).toBe(0)
    expect(markSessionRemovedMock).not.toHaveBeenCalled()
  })

  it("reports deletion as committed when candidate media cleanup fails", async () => {
    const session = await createSession()
    await seedOwnedState(session.id, ["cleanup-failure"])
    await seedMedia("cleanup-failure")
    const db = getDb()
    const failDelete = () => {
      throw new Error("media unavailable")
    }
    const warn = jest.spyOn(loggers.store, "warn").mockImplementation(() => {})
    db.messageMedia.hook("deleting", failDelete)
    try {
      await expect(deleteSession(session.id)).resolves.toBeUndefined()
      expect(warn).toHaveBeenCalledWith("session media cleanup failed", {
        sessionIds: [session.id],
        error: "Error: media unavailable",
      })
    } finally {
      db.messageMedia.hook("deleting").unsubscribe(failDelete)
      warn.mockRestore()
    }
    expect(await getSession(session.id)).toBeUndefined()
    expect(await db.messageMediaRefs.count()).toBe(0)
    expect(await db.messageMedia.get("cleanup-failure")).toBeDefined()
    expect(markSessionRemovedMock).toHaveBeenCalledWith(session.id)
  })

  it("cancels a pending draft save after deleting its session", async () => {
    const session = await createSession()
    const setTimer = jest.spyOn(globalThis, "setTimeout")
    chatDrafts.setDraftDebounced(session.id, "must not return", [], 1000)
    const timer = setTimer.mock.results.at(-1)?.value
    setTimer.mockRestore()
    const clearTimer = jest.spyOn(globalThis, "clearTimeout")
    try {
      await deleteSession(session.id)
      expect(clearTimer).toHaveBeenCalledWith(timer)
      expect(await getDb().chatDrafts.get(session.id)).toBeUndefined()
    } finally {
      clearTimer.mockRestore()
      await chatDrafts.clearDraft(session.id, { hostAlreadyCleared: true })
    }
  })

  it("keeps a committed deletion successful when draft timer cleanup fails", async () => {
    const session = await createSession()
    await seedOwnedState(session.id, [])
    const clearDraft = jest
      .spyOn(getDb().chatDrafts, "delete")
      .mockRejectedValueOnce(new Error("closed"))
    const warn = jest.spyOn(loggers.store, "warn").mockImplementation(() => {})
    try {
      await expect(deleteSession(session.id)).resolves.toBeUndefined()
      expect(await getSession(session.id)).toBeUndefined()
      expect(await getDb().chatDrafts.get(session.id)).toBeUndefined()
      expect(warn).toHaveBeenCalledWith("session draft cleanup failed", {
        sessionId: session.id,
        error: "Error: closed",
      })
    } finally {
      clearDraft.mockRestore()
      warn.mockRestore()
    }
  })

  it("revokes the claims that cited each deleted conversation", async () => {
    const a = await createSession({ title: "a" })
    const b = await createSession({ title: "b" })
    const c = await createSession({ title: "survivor" })
    const { createMemoryEvidence } = await import("./memory-governance")
    for (const { id } of [a, b, c]) {
      await createMemoryEvidence({
        id,
        kind: "message",
        sourceId: "turn",
        sessionId: id,
        contaminationState: "clean",
        reviewed: false,
      })
    }
    await bulkDeleteSessions([a.id, b.id])
    const evidence = await getDb().memoryEvidence.bulkGet([a.id, b.id, c.id])
    expect(evidence.map((row) => row?.sessionId)).toEqual([a.id, b.id, c.id])
    expect(evidence.map((row) => row?.validationState)).toEqual(["revoked", "revoked", undefined])
  })

  it("removes every session in the list and leaves the rest untouched", async () => {
    const a = await createSession({ title: "A" })
    const b = await createSession({ title: "B" })
    const c = await createSession({ title: "C" })

    await bulkDeleteSessions([a.id, c.id])

    expect(await getSession(a.id)).toBeUndefined()
    expect(await getSession(c.id)).toBeUndefined()
    expect(await getSession(b.id)).toBeDefined()
  })

  it("silently skips ids that are already gone", async () => {
    const a = await createSession({ title: "A" })
    await deleteSession(a.id)
    await expect(bulkDeleteSessions([a.id, "s_missing"])).resolves.toBeUndefined()
  })

  it("does not cascade from a missing root into a dangling attached child", async () => {
    const child = await createSession({ title: "dangling attached child" })
    await updateSession(child.id, {
      parentSessionId: "s_missing",
      attachedChild: {
        parentSessionId: "s_missing",
        lifecycleOwnerSessionId: "s_missing",
        status: "running",
        context: { mode: "none" },
        workspace: "shared",
        createdAt: 1,
      },
    })

    await bulkDeleteSessions(["s_missing"])

    expect(await getSession(child.id)).toBeDefined()
  })

  it("is a no-op on an empty array (does not open a transaction)", async () => {
    const a = await createSession({ title: "A" })
    await bulkDeleteSessions([])
    expect(await getSession(a.id)).toBeDefined()
  })

  it("cascades attached descendants and their peer-message and goal state", async () => {
    const parent = await createSession({ title: "parent" })
    const child = await createSession({ title: "attached child" })
    const grandchild = await createSession({ title: "attached grandchild" })
    const branch = await createSession({ title: "ordinary branch" })
    await updateSession(child.id, {
      parentSessionId: parent.id,
      attachedChild: {
        parentSessionId: parent.id,
        lifecycleOwnerSessionId: parent.id,
        status: "running",
        context: { mode: "none" },
        workspace: "shared",
        createdAt: 1,
      },
    })
    await updateSession(grandchild.id, {
      parentSessionId: child.id,
      attachedChild: {
        parentSessionId: child.id,
        lifecycleOwnerSessionId: child.id,
        status: "running",
        context: { mode: "none" },
        workspace: "shared",
        createdAt: 2,
      },
    })
    await updateSession(branch.id, { parentSessionId: parent.id })
    await createGoal({
      id: "goal-attached",
      sessionId: child.id,
      rawObjective: "finish child work",
      safeObjective: "finish child work",
      redactionMapEnc: "",
      status: "stopped",
      turnsUsed: 0,
      tokensUsed: 0,
      judgeFailureCount: 0,
      config: { maxTurns: 20, maxTokens: 200_000, maxJudgeFailures: 3, timeoutMs: 1_800_000 },
      generationId: "gen-attached",
    })
    await createSessionPeerMessage({
      senderSessionId: parent.id,
      receiverSessionId: child.id,
      content: "parent to child",
      intent: "note",
      origin: "user",
    })

    await bulkDeleteSessions([parent.id])

    expect(await getSession(parent.id)).toBeUndefined()
    expect(await getSession(child.id)).toBeUndefined()
    expect(await getSession(grandchild.id)).toBeUndefined()
    expect((await getSession(branch.id))?.parentSessionId).toBeUndefined()
    expect(await listGoalsBySession(child.id)).toEqual([])
    expect(await listSessionOutbox(parent.id)).toEqual([])
    expect(await listSessionInbox(child.id)).toEqual([])
  })
})

describe("deletion tombstones (companion sync v61)", () => {
  it("records session + cascaded message tombstones on deleteSession", async () => {
    const s = await createSession({ title: "X" })
    const db = getDb()
    await db.messages.bulkPut([
      { id: "m1", sessionId: s.id, role: "user", parts: [], createdAt: 1 } as never,
      { id: "m2", sessionId: s.id, role: "user", parts: [], createdAt: 2 } as never,
    ])
    await deleteSession(s.id)

    const sessionTombs = await db.syncTombstones.where("table").equals("sessions").toArray()
    expect(sessionTombs.map((t) => t.id)).toEqual([s.id])
    const messageTombs = await db.syncTombstones.where("table").equals("messages").toArray()
    expect(messageTombs.map((t) => t.id).sort()).toEqual(["m1", "m2"])
    expect(markSessionRemovedMock).toHaveBeenCalledTimes(1)
    expect(markSessionRemovedMock).toHaveBeenCalledWith(s.id)
  })

  it("keeps a deleted conversation's spend in every budget, before and after a rebuild (F13)", async () => {
    const { commitUsageRow, rebuildProviderCostDaily } = await import("@/lib/usage/usage-ledger")
    const { readCostBudgetSpend } = await import("@/lib/usage/cost-budget-runtime")
    const s = await createSession({ title: "X" })
    const db = getDb()
    const now = Date.now()
    const usage = (messageId: string, costUsd: number) => ({
      messageId,
      sessionId: s.id,
      projectId: "p-f13",
      providerId: "acme",
      model: "m",
      at: now,
      inputTokens: 1,
      outputTokens: 1,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      costUsd,
      durationMs: 0,
    })
    await commitUsageRow(usage("a1", 0.5))
    await commitUsageRow(usage("a2", 0.75))
    await deleteSession(s.id)

    expect((await db.sessionUsage.toArray()).map((row) => row.messageId).sort()).toEqual([
      "a1",
      "a2",
    ])
    expect(await db.syncTombstones.where("table").equals("sessionUsage").count()).toBe(0)
    const before = await readCostBudgetSpend(now, ["p-f13"])
    expect(before.dayUsd).toBeCloseTo(1.25, 9)
    expect(before.byProjectDayUsd?.["p-f13"]).toBeCloseTo(1.25, 9)
    await rebuildProviderCostDaily(90, { now })
    const after = await readCostBudgetSpend(now, ["p-f13"])
    expect(after.dayUsd).toBeCloseTo(1.25, 9)
    expect(after.byProjectDayUsd?.["p-f13"]).toBeCloseTo(1.25, 9)
  })

  it("records session tombstones on bulkDeleteSessions", async () => {
    const a = await createSession({ title: "A" })
    const b = await createSession({ title: "B" })
    await bulkDeleteSessions([a.id, b.id])
    const ids = (await getDb().syncTombstones.where("table").equals("sessions").toArray())
      .map((t) => t.id)
      .sort()
    expect(ids).toEqual([a.id, b.id].sort())
    expect(markSessionRemovedMock.mock.calls.map(([id]) => id).sort()).toEqual([a.id, b.id].sort())
    expect(releaseSandboxSessionMock.mock.calls.map(([id]) => id).sort()).toEqual(
      [a.id, b.id].sort()
    )
  })

  it("retries a transient sandbox provider release failure", async () => {
    const session = await createSession({ title: "Release failure" })
    releaseSandboxSessionMock.mockRejectedValueOnce(new Error("provider close failed"))

    await expect(bulkDeleteSessions([session.id])).resolves.toBeUndefined()

    expect(await getSession(session.id)).toBeUndefined()
    expect(markSessionRemovedMock).toHaveBeenCalledWith(session.id)
    expect(releaseSandboxSessionMock).toHaveBeenCalledTimes(2)
  })

  it("reports the delete as done even when the provider release keeps failing", async () => {
    const session = await createSession({ title: "Persistent release failure" })
    releaseSandboxSessionMock.mockRejectedValue(new Error("provider close failed"))

    // The transaction already committed, so the delete succeeded. Rejecting
    // would tell the caller a completed deletion failed.
    await expect(bulkDeleteSessions([session.id])).resolves.toBeUndefined()

    expect(await getSession(session.id)).toBeUndefined()
    expect(markSessionRemovedMock).toHaveBeenCalledWith(session.id)
    expect(releaseSandboxSessionMock).toHaveBeenCalledTimes(2)
  })
})

describe("deleteSession — /loop + goal cascade (v79)", () => {
  const LOOP_CONFIG = {
    maxIterations: 100,
    maxTokens: 1_000_000,
    minDelayMs: 60_000,
    maxDelayMs: 3_600_000,
    maxParseFailures: 3,
  }

  it("drops the session's loops and tears down interval scheduler tasks", async () => {
    schedulerMock.deleteTask.mockClear()
    const s = await createSession({ title: "looped" })
    await createLoop({
      id: "lp_int",
      sessionId: s.id,
      mode: "interval",
      rawPrompt: "p",
      safePrompt: "p",
      redactionMapEnc: "",
      isSlashCommand: false,
      status: "active",
      iterations: 0,
      tokensUsed: 0,
      generationId: "g",
      config: LOOP_CONFIG,
      parseFailureCount: 0,
      scheduledTaskId: "task_9",
    })
    await createLoop({
      id: "lp_sp",
      sessionId: s.id,
      mode: "self_paced",
      rawPrompt: "q",
      safePrompt: "q",
      redactionMapEnc: "",
      isSlashCommand: false,
      status: "stopped",
      iterations: 2,
      tokensUsed: 0,
      generationId: "g2",
      config: LOOP_CONFIG,
      parseFailureCount: 0,
    })
    await deleteSession(s.id)
    expect(await getLoop("lp_int")).toBeUndefined()
    expect(await getLoop("lp_sp")).toBeUndefined()
    expect(schedulerMock.deleteTask).toHaveBeenCalledWith("task_9")
    expect(schedulerMock.deleteTask).toHaveBeenCalledTimes(1)
  })

  it("cascades goals on deleteSession (previously orphaned)", async () => {
    const s = await createSession({ title: "goaled" })
    await createGoal({
      id: "g_1",
      sessionId: s.id,
      rawObjective: "o",
      safeObjective: "o",
      redactionMapEnc: "",
      status: "stopped",
      turnsUsed: 1,
      tokensUsed: 0,
      judgeFailureCount: 0,
      config: { maxTurns: 20, maxTokens: 200_000, maxJudgeFailures: 3, timeoutMs: 1_800_000 },
      generationId: "gen",
    })
    await deleteSession(s.id)
    expect(await listGoalsBySession(s.id)).toHaveLength(0)
  })

  it("tombstones the cascaded goals so paired clients drop them too", async () => {
    const s = await createSession({ title: "goal tombstones" })
    const other = await createSession({ title: "keeps its goal" })
    const goal = (id: string, sessionId: string) => ({
      id,
      sessionId,
      rawObjective: "o",
      safeObjective: "o",
      redactionMapEnc: "",
      status: "stopped" as const,
      turnsUsed: 1,
      tokensUsed: 0,
      judgeFailureCount: 0,
      config: { maxTurns: 20, maxTokens: 200_000, maxJudgeFailures: 3, timeoutMs: 1_800_000 },
      generationId: "gen",
    })
    await createGoal(goal("g_tomb_1", s.id))
    await createGoal(goal("g_tomb_2", s.id))
    await createGoal(goal("g_tomb_keep", other.id))

    await deleteSession(s.id)

    const goalTombs = (await getDb().syncTombstones.where("table").equals("goals").toArray())
      .map((t) => t.id)
      .filter((id) => id.startsWith("g_tomb_"))
      .sort()
    expect(goalTombs).toEqual(["g_tomb_1", "g_tomb_2"])
    expect(await listGoalsBySession(other.id)).toHaveLength(1)
  })

  it("deletes the video jobs a conversation started and keeps everyone else's", async () => {
    const s = await createSession({ title: "video" })
    const job = (id: string, sessionId?: string) => ({
      id,
      kind: "video" as const,
      ...(sessionId ? { sessionId } : {}),
      origin: sessionId
        ? ({ surface: "chat-tool", sessionId } as const)
        : ({ surface: "plugin", pluginId: "p" } as const),
      request: { prompt: "p" },
      provider: { providerId: "google" as const, modelId: "veo", credentialAffinity: "keyless" },
      operation: {},
      status: "succeeded" as const,
      pollCount: 0,
      nextPollAt: 0,
      deadlineAt: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    await getDb().mediaGenerationJobs.bulkPut([
      job("mine", s.id),
      job("other", "s-other"),
      job("plugin"),
    ])
    await deleteSession(s.id)
    expect((await getDb().mediaGenerationJobs.toCollection().primaryKeys()).sort()).toEqual([
      "other",
      "plugin",
    ])
  })

  it("bulkDeleteSessions runs the same cascade per id", async () => {
    schedulerMock.deleteTask.mockClear()
    const a = await createSession({ title: "a" })
    const b = await createSession({ title: "b" })
    await createLoop({
      id: "lp_a",
      sessionId: a.id,
      mode: "interval",
      rawPrompt: "p",
      safePrompt: "p",
      redactionMapEnc: "",
      isSlashCommand: false,
      status: "active",
      iterations: 0,
      tokensUsed: 0,
      generationId: "g",
      config: LOOP_CONFIG,
      parseFailureCount: 0,
      scheduledTaskId: "task_a",
    })
    await bulkDeleteSessions([a.id, b.id])
    expect(await listLoopsBySession(a.id)).toHaveLength(0)
    expect(schedulerMock.deleteTask).toHaveBeenCalledWith("task_a")
  })
})

async function saveSessionArtifact(id: string, sessionId: string) {
  const db = getDb()
  const source = { sessionId, title: id, content: id, version: 1, createdAt: 1 }
  await db.artifacts.put({ ...source, id, messageId: id, type: "html", updatedAt: 1 })
  await db.artifactVersions.put({ id, artifactId: id, content: id, version: 1, createdAt: 1 })
  await db.artifactPublications.put({
    publicationId: id,
    artifactId: id,
    title: id,
    content: id,
    kind: "html",
    sourceVersion: 1,
    digest: "a".repeat(64),
    hostBuild: "test",
    createdAt: 1,
  })
}

describe("deleteSession — artifact store purge", () => {
  beforeEach(() => {
    clearSessionDataMock.mockReset()
  })

  it("removes durable sources in a cold window and spares Files and installed apps", async () => {
    const db = getDb()
    const a = await createSession({ title: "A" })
    const b = await createSession({ title: "B" })
    const c = await createSession({ title: "C" })
    await saveSessionArtifact("drop", a.id)
    await saveSessionArtifact("keep", a.id)
    await saveSessionArtifact("app", b.id)
    await saveSessionArtifact("second", b.id)
    await saveSessionArtifact("other", c.id)
    await db.libraryItems.put({
      key: "artifact:keep",
      kind: "artifact",
      sourceId: "keep",
      originSessionId: a.id,
      favoritedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    await db.artifactAppInstalls.put({
      installId: "install",
      sessionId: b.id,
      artifactId: "app",
      publicationId: "app",
      state: "disabled",
      operationGeneration: 1,
      displayName: "App",
      icon: { kind: "tile", glyph: "A", background: "#123456" },
      createdAt: 1,
      updatedAt: 1,
    })
    await bulkDeleteSessions([a.id, b.id])
    for (const table of [db.artifacts, db.artifactVersions, db.artifactPublications]) {
      expect((await table.toCollection().primaryKeys()).sort()).toEqual(["app", "keep", "other"])
    }
    expect(await db.artifactAppInstalls.get("install")).toBeDefined()
    expect(clearSessionDataMock).toHaveBeenCalledWith(a.id, {
      artifactIds: new Set(["keep"]),
      canvasIds: new Set(),
    })
    expect(clearSessionDataMock).toHaveBeenCalledWith(b.id, {
      artifactIds: new Set(["app"]),
      canvasIds: new Set(),
    })
  })

  it.each([undefined, "old-session"])(
    "preserves a favorite by its source key when its origin is %s",
    async (originSessionId) => {
      const db = getDb()
      const s = await createSession({ title: "Files item" })
      await saveSessionArtifact("saved", s.id)
      const { setLibraryItemFavorite } = await import("./files-library-items")
      await setLibraryItemFavorite({ kind: "artifact", sourceId: "saved", originSessionId }, true)
      await deleteSession(s.id)
      expect(await db.artifacts.get("saved")).toBeDefined()
      expect(await db.artifactVersions.get("saved")).toBeDefined()
      expect(await db.artifactPublications.get("saved")).toBeDefined()
      expect(clearSessionDataMock).toHaveBeenCalledWith(s.id, {
        artifactIds: new Set(["saved"]),
        canvasIds: new Set(),
      })
    }
  )

  it("rechecks a newly frozen attached child before deleting its subtree", async () => {
    const db = getDb()
    const parent = await createSession({ title: "Parent" })
    const child = await createSession({ title: "Child" })
    await db.sessions.update(child.id, {
      parentSessionId: parent.id,
      attachedChild: {
        parentSessionId: parent.id,
        lifecycleOwnerSessionId: parent.id,
        status: "running",
        context: { mode: "full" },
        workspace: "shared",
        createdAt: 1,
      },
    })
    await saveSessionArtifact("child-source", child.id)
    const deletion = (await prepareBulkDeleteSessions([parent.id]))!
    await db.sessions.update(child.id, {
      handoffLock: { ticketId: "ticket", state: "frozen", at: 1 },
    })
    try {
      await expect(
        db.transaction("rw", deletion.tables, async (tx) => deletion.deleteInsideTransaction(tx))
      ).rejects.toMatchObject({ code: "session_handoff_locked" })
    } finally {
      await deletion.finish(false)
    }
    for (const id of [parent.id, child.id]) {
      expect(await db.sessions.get(id)).toBeDefined()
      expect(await db.syncTombstones.get(["sessions", id])).toBeUndefined()
    }
    expect(await db.artifacts.get("child-source")).toBeDefined()
    expect(await db.artifactVersions.get("child-source")).toBeDefined()
    expect(await db.artifactPublications.get("child-source")).toBeDefined()
    expect(clearSessionDataMock).not.toHaveBeenCalled()
  })

  it("respects the storage cleanup scope for a source and its children", async () => {
    const db = getDb()
    const s = await createSession({ title: "partial cleanup" })
    await saveSessionArtifact("remote", s.id)
    await saveSessionArtifact("mine", s.id)
    await deleteSession(s.id, {
      db,
      assertActive: () => {},
      allowsCleanupRow: (table, row) =>
        table !== "artifacts" || (row as { id: string }).id !== "remote",
    })
    for (const table of [db.artifacts, db.artifactVersions, db.artifactPublications]) {
      expect(await table.toCollection().primaryKeys()).toEqual(["remote"])
    }
    expect(clearSessionDataMock).toHaveBeenCalledWith(s.id, {
      artifactIds: new Set(["remote"]),
      canvasIds: new Set(),
    })
  })

  it("rolls the source, history and publication back with the conversation", async () => {
    const s = await createSession({ title: "rollback" })
    await saveSessionArtifact("draft", s.id)
    const deletion = (await prepareBulkDeleteSessions([s.id]))!
    const db = getDb()
    try {
      await expect(
        db.transaction("rw", deletion.tables, async (tx) => {
          await deletion.deleteInsideTransaction(tx)
          expect(await db.artifacts.get("draft")).toBeUndefined()
          expect(await db.artifactVersions.get("draft")).toBeUndefined()
          expect(await db.artifactPublications.get("draft")).toBeUndefined()
          throw new Error("force rollback")
        })
      ).rejects.toThrow("force rollback")
    } finally {
      await deletion.finish(false)
    }
    expect(await db.sessions.get(s.id)).toBeDefined()
    expect(await db.artifacts.get("draft")).toBeDefined()
    expect(await db.artifactVersions.get("draft")).toBeDefined()
    expect(await db.artifactPublications.get("draft")).toBeDefined()
    expect(clearSessionDataMock).not.toHaveBeenCalled()
  })

  it("drops the deleted session's artifacts from the persisted store", async () => {
    const s = await createSession({ title: "with artifacts" })
    await deleteSession(s.id)
    expect(clearSessionDataMock).toHaveBeenCalledWith(s.id, {
      artifactIds: new Set(),
      canvasIds: new Set(),
    })
  })

  it("passes the artifacts and canvas documents Files keeps so they outlive the session", async () => {
    const s = await createSession({ title: "kept work" })
    await getDb().libraryItems.bulkPut([
      {
        key: "artifact:a1",
        kind: "artifact",
        sourceId: "a1",
        originSessionId: s.id,
        favoritedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        key: "canvas:c1",
        kind: "canvas",
        sourceId: "c1",
        originSessionId: s.id,
        folderId: "root",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        key: "artifact:a2",
        kind: "artifact",
        sourceId: "a2",
        originSessionId: s.id,
        lastOpenedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    await deleteSession(s.id)
    expect(clearSessionDataMock).toHaveBeenCalledWith(s.id, {
      artifactIds: new Set(["a1"]),
      canvasIds: new Set(["c1"]),
    })
  })

  it("purges every id on bulkDeleteSessions", async () => {
    const a = await createSession({ title: "a" })
    const b = await createSession({ title: "b" })
    await bulkDeleteSessions([a.id, b.id])
    expect(clearSessionDataMock.mock.calls.map(([id]) => id).sort()).toEqual([a.id, b.id].sort())
  })

  // Artifacts are convenience state, not the record of truth: a store that is
  // absent (SSR), stale, or throwing must never strand the session row itself.
  it("still deletes the session when the store throws", async () => {
    const warn = jest.spyOn(loggers.store, "warn").mockImplementation(() => {})
    clearSessionDataMock.mockImplementationOnce(() => {
      throw new Error("store unavailable")
    })
    const s = await createSession({ title: "doomed" })
    await expect(deleteSession(s.id)).resolves.toBeUndefined()
    expect(await getSession(s.id)).toBeUndefined()
    expect(warn).toHaveBeenCalledWith("session artifact cleanup failed", {
      sessionId: s.id,
      error: "Error: store unavailable",
    })
    warn.mockRestore()
  })
})

describe("workspace (project) scoping", () => {
  it("createSession stamps the active project id", async () => {
    await saveSettings({ activeProjectId: "proj-active" })
    const s = await createSession({ title: "scoped" })
    expect(s.projectId).toBe("proj-active")
    expect((await getSession(s.id))?.projectId).toBe("proj-active")
  })

  it("createSession honours an explicit projectId override", async () => {
    await saveSettings({ activeProjectId: "proj-active" })
    const s = await createSession({ title: "explicit", projectId: "proj-other" })
    expect(s.projectId).toBe("proj-other")
  })

  it("listScopedSessions returns only the workspace's sessions, newest-first", async () => {
    await saveSettings({ activeProjectId: "proj-A" })
    const a1 = await createSession({ title: "a1" })
    await new Promise((r) => setTimeout(r, 2))
    const a2 = await createSession({ title: "a2" })
    const b1 = await createSession({ title: "b1", projectId: "proj-B" })

    const scopedA = await listScopedSessions("proj-A")
    expect(scopedA.map((s) => s.id)).toEqual([a2.id, a1.id])
    expect(scopedA.some((s) => s.id === b1.id)).toBe(false)

    // Defaulting to the active project yields the same result.
    expect((await listScopedSessions()).map((s) => s.id)).toEqual([a2.id, a1.id])
    // The unscoped escape hatch still sees every workspace.
    expect((await listSessions()).map((s) => s.id).sort()).toEqual([a1.id, a2.id, b1.id].sort())
  })

  // A paired client's history arrives from the host with no workspace at all,
  // and so does every conversation older than workspaces. Scoped by index
  // alone, the list showed a paired client nothing.
  it("listWorkspaceSessions adds the sessions of no workspace, newest-first", async () => {
    await saveSettings({ activeProjectId: "proj-A" })
    const a1 = await createSession({ title: "a1" })
    const b1 = await createSession({ title: "b1", projectId: "proj-B" })
    await getDb().sessions.update(b1.id, { updatedAt: a1.updatedAt })
    const legacy = await createSession({ title: "legacy" })
    await getDb().sessions.update(legacy.id, { projectId: undefined, updatedAt: a1.updatedAt + 5 })
    const hostRow = await createSession({ title: "from host" })
    await getDb().sessions.update(hostRow.id, { projectId: undefined, updatedAt: a1.updatedAt - 5 })

    const rows = await listWorkspaceSessions("proj-A")
    expect(rows.map((s) => s.id)).toEqual([legacy.id, a1.id, hostRow.id])
    expect(rows.some((s) => s.id === b1.id)).toBe(false)
    // Another workspace sees the same workspace-less rows, and only its own.
    expect((await listWorkspaceSessions("proj-B")).map((s) => s.id)).toEqual([
      legacy.id,
      b1.id,
      hostRow.id,
    ])
  })

  it("avoids global key reads in an assigned workspace", async () => {
    const a = await createSession({ title: "a", projectId: "proj-A" })
    await createSession({ title: "b", projectId: "proj-B" })
    const keys = jest.spyOn(IDBObjectStore.prototype, "getAllKeys")
    try {
      expect(await listWorkspaceSessionIds("proj-A")).toEqual([a.id])
      expect((await listWorkspaceSessions("proj-A")).map((row) => row.id)).toEqual([a.id])
      expect(keys.mock.contexts.some((store) => store?.name === "sessions")).toBe(false)
    } finally {
      keys.mockRestore()
    }
  })

  it("listWorkspaceSessionIds is the id set of listWorkspaceSessions", async () => {
    await saveSettings({ activeProjectId: "proj-A" })
    const a1 = await createSession({ title: "a1" })
    const b1 = await createSession({ title: "b1", projectId: "proj-B" })
    const legacy = await createSession({ title: "legacy" })
    await getDb().sessions.update(legacy.id, { projectId: undefined })

    for (const project of ["proj-A", "proj-B", "proj-empty"]) {
      const ids = await listWorkspaceSessionIds(project)
      const rows = await listWorkspaceSessions(project)
      expect([...ids].sort()).toEqual(rows.map((r) => r.id).sort())
    }
    expect(await listWorkspaceSessionIds("proj-A")).toContain(a1.id)
    expect(await listWorkspaceSessionIds("proj-A")).not.toContain(b1.id)
    expect(await listWorkspaceSessionIds("proj-empty")).toEqual([legacy.id])
  })

  it(
    "listWorkspaceSessions re-emits in a liveQuery when a workspace-less row changes",
    withLiveQueryClock(async () => {
      await saveSettings({ activeProjectId: "proj-A" })
      const legacy = await createSession({ title: "legacy" })
      await getDb().sessions.update(legacy.id, { projectId: undefined })
      const emissions: string[][] = []
      const sub = Dexie.liveQuery(() => listWorkspaceSessions("proj-A")).subscribe({
        next: (rows) => emissions.push(rows.map((r) => r.title)),
      })
      try {
        await waitUntil(() => emissions.length >= 1)
        await getDb().sessions.update(legacy.id, { title: "renamed" })
        await waitUntil(() => emissions.at(-1)?.[0] === "renamed")
        expect(emissions.at(-1)).toEqual(["renamed"])
      } finally {
        sub.unsubscribe()
      }
    })
  )

  it("preserves missing, null and empty workspaces and stable timestamp ties", async () => {
    const db = getDb()
    const template = await createSession({ title: "template", projectId: "proj-other" })
    await db.sessions.bulkPut([
      { ...template, id: "unscoped-a", projectId: undefined, updatedAt: 100 },
      { ...template, id: "unscoped-b", projectId: null, updatedAt: 100 } as unknown as ChatSession,
      { ...template, id: "unscoped-c", projectId: "", updatedAt: 100 },
      { ...template, id: "scoped", projectId: "proj-A", updatedAt: 100 },
    ])
    const read = jest.spyOn(db.sessions, "bulkGet")
    try {
      expect((await listWorkspaceSessions("proj-A")).map((row) => row.id)).toEqual([
        "scoped",
        "unscoped-a",
        "unscoped-b",
        "unscoped-c",
      ])
      // The fallback must not load (and decrypt) unrelated workspace bodies.
      expect(read).toHaveBeenCalledWith(["unscoped-a", "unscoped-b", "unscoped-c"])
    } finally {
      read.mockRestore()
    }
  })

  it(
    "re-emits when indexed workspace membership enters or leaves the fallback",
    withLiveQueryClock(async () => {
      const db = getDb()
      const moved = await createSession({ title: "moving", projectId: "proj-other" })
      const emissions: string[][] = []
      const sub = Dexie.liveQuery(() => listWorkspaceSessions("proj-A")).subscribe({
        next: (rows) => emissions.push(rows.map((row) => row.id)),
      })
      try {
        await waitUntil(() => emissions.length > 0)
        expect(emissions.at(-1)).toEqual([])
        await db.sessions.update(moved.id, { projectId: "" })
        await waitUntil(() => emissions.at(-1)?.includes(moved.id) === true)
        await db.sessions.update(moved.id, { projectId: "proj-other" })
        await waitUntil(() => emissions.at(-1)?.length === 0)
        await db.sessions.update(moved.id, { projectId: undefined })
        await waitUntil(() => emissions.at(-1)?.includes(moved.id) === true)
        await db.sessions.update(moved.id, { projectId: "proj-A" })
        await waitUntil(() => emissions.at(-1)?.includes(moved.id) === true)
        expect((await listWorkspaceSessions("proj-A")).map((row) => row.id)).toEqual([moved.id])
      } finally {
        sub.unsubscribe()
      }
    })
  )
})

describe("countWorkspaceConversations", () => {
  async function putMessages(sessionId: string, count: number) {
    await getDb().messages.bulkPut(
      Array.from({ length: count }, (_, index) => ({
        id: `${sessionId}-m${index}`,
        sessionId,
        role: "user",
        parts: [],
        createdAt: index + 1,
      })) as never
    )
  }

  it("counts the conversations the workspace's chat list shows, and their messages", async () => {
    await saveSettings({ activeProjectId: "proj-A" })
    const own = await createSession({ title: "own" })
    const legacy = await createSession({ title: "legacy" })
    await getDb().sessions.update(legacy.id, { projectId: undefined })
    const other = await createSession({ title: "other", projectId: "proj-B" })
    const subagent = await createSession({ title: "subagent" })
    await getDb().sessions.update(subagent.id, { kind: "subagent" })
    const empty = await createSession({ title: "empty" })
    expect(empty.projectId).toBe("proj-A")
    await putMessages(own.id, 3)
    await putMessages(legacy.id, 2)
    await putMessages(other.id, 5)
    await putMessages(subagent.id, 7)

    // Own (with or without messages) + workspace-less; not another
    // workspace's, not an embedded transcript.
    expect(await countWorkspaceConversations("proj-A")).toEqual({
      conversations: 3,
      messages: 5,
    })
    // The workspace-less conversation is shown in every workspace.
    expect(await countWorkspaceConversations("proj-B")).toEqual({
      conversations: 2,
      messages: 7,
    })
  })

  it("is zero for a workspace with no conversations", async () => {
    expect(await countWorkspaceConversations("proj-empty")).toEqual({
      conversations: 0,
      messages: 0,
    })
  })

  it(
    "re-emits in a liveQuery when a message lands or a conversation joins",
    withLiveQueryClock(async () => {
      await saveSettings({ activeProjectId: "proj-A" })
      const own = await createSession({ title: "own" })
      await putMessages(own.id, 1)
      const emissions: Array<{ conversations: number; messages: number }> = []
      const sub = Dexie.liveQuery(() => countWorkspaceConversations("proj-A")).subscribe({
        next: (counts) => emissions.push(counts),
      })
      try {
        await waitUntil(() => emissions.at(-1)?.messages === 1)
        expect(emissions.at(-1)).toEqual({ conversations: 1, messages: 1 })

        await getDb().messages.put({
          id: "late",
          sessionId: own.id,
          role: "assistant",
          parts: [],
          createdAt: 9,
        } as never)
        await waitUntil(() => emissions.at(-1)?.messages === 2)

        // A conversation moved in from another workspace brings its messages.
        const moved = await createSession({ title: "moved", projectId: "proj-B" })
        await putMessages(moved.id, 4)
        await getDb().sessions.update(moved.id, { projectId: "proj-A" })
        await waitUntil(() => emissions.at(-1)?.messages === 6)

        expect(emissions.at(-1)).toEqual({ conversations: 2, messages: 6 })
      } finally {
        sub.unsubscribe()
      }
    })
  )
})

describe("clearSessionSdkLink", () => {
  it("drops the SDK conversation, its fork source and the backend it lived in", async () => {
    const s = await createSession({ title: "bound" })
    await updateSession(s.id, {
      engineSession: {
        engine: "claude-agent-sdk",
        nativeId: "sdk-1",
        forkFrom: "sdk-0",
        storage: { backend: "host-sqlite" },
      },
    })
    await clearSessionSdkLink(s.id)
    const after = await getSession(s.id)
    expect(after?.engineSession?.nativeId).toBeUndefined()
    expect(after?.engineSession?.forkFrom).toBeUndefined()
    expect(after?.engineSession?.storage).toBeUndefined()
    expect(after?.title).toBe("bound")
  })
})

describe("recordSidecarConversation", () => {
  it("lists a conversation that began clean as rewindable, keeping the ones before it", async () => {
    const s = await createSession({ title: "rewind" })
    await updateSession(s.id, {
      engineSession: { engine: "claude-agent-sdk", nativeId: "cc-1", rewindable: ["cc-1"] },
    })
    await recordSidecarConversation(s.id, "claude-agent-sdk", "cc-2", { rewindable: true })
    expect((await getSession(s.id))?.engineSession).toMatchObject({
      nativeId: "cc-2",
      rewindable: ["cc-1", "cc-2"],
    })
    // A conversation built from a text hand-over is recorded but never listed.
    await recordSidecarConversation(s.id, "claude-agent-sdk", "cc-3")
    expect((await getSession(s.id))?.engineSession).toMatchObject({
      nativeId: "cc-3",
      rewindable: ["cc-1", "cc-2"],
    })
  })
})

describe("archive / unarchive", () => {
  it.each(["archive", "unarchive", "bulkArchive", "bulkUnarchive"] as const)(
    "%s refuses a scope invalidated during its awaited lock check",
    async (operation) => {
      const row = await createSession({ title: "original" })
      if (operation === "unarchive" || operation === "bulkUnarchive") await archiveSession(row.id)
      const before = await getSession(row.id)
      const assertActive = jest
        .fn()
        .mockImplementationOnce(() => {})
        .mockImplementation(() => {
          throw new Error("Session database scope changed")
        })
      const scope = { db: getDb(), assertActive }
      const write =
        operation === "archive"
          ? archiveSession(row.id, scope)
          : operation === "unarchive"
            ? unarchiveSession(row.id, scope)
            : operation === "bulkArchive"
              ? bulkArchiveSessions([row.id], scope)
              : bulkUnarchiveSessions([row.id], scope)
      await expect(write).rejects.toThrow("scope changed")
      expect(await getSession(row.id)).toEqual(before)
    }
  )

  it("archiveSession stamps archivedAt without touching updatedAt", async () => {
    const s = await createSession({ title: "to archive" })
    const before = (await getSession(s.id))!.updatedAt
    await archiveSession(s.id)
    const after = await getSession(s.id)
    expect(typeof after?.archivedAt).toBe("number")
    expect(after?.updatedAt).toBe(before)
  })

  it("recursively closes attached descendants when their parent is archived", async () => {
    const parent = await createSession({ title: "parent" })
    const child = await createSession({
      title: "attached child",
    })
    await updateSession(child.id, {
      parentSessionId: parent.id,
      attachedChild: {
        parentSessionId: parent.id,
        lifecycleOwnerSessionId: parent.id,
        status: "running",
        context: { mode: "none" },
        workspace: "shared",
        createdAt: 1,
      },
    })
    const grandchild = await createSession({ title: "attached grandchild" })
    await updateSession(grandchild.id, {
      parentSessionId: child.id,
      attachedChild: {
        parentSessionId: child.id,
        lifecycleOwnerSessionId: child.id,
        status: "running",
        context: { mode: "none" },
        workspace: "shared",
        createdAt: 2,
      },
    })

    const childBefore = (await getSession(child.id))!.updatedAt
    const grandchildBefore = (await getSession(grandchild.id))!.updatedAt
    await new Promise((resolve) => setTimeout(resolve, 2))
    await archiveSession(parent.id)

    expect((await getSession(child.id))?.attachedChild?.status).toBe("closed")
    expect((await getSession(grandchild.id))?.attachedChild?.status).toBe("closed")
    expect((await getSession(child.id))!.updatedAt).toBeGreaterThan(childBefore)
    expect((await getSession(grandchild.id))!.updatedAt).toBeGreaterThan(grandchildBefore)
  })

  it("unarchiveSession deletes the archivedAt field outright", async () => {
    const s = await createSession({ title: "round trip" })
    await archiveSession(s.id)
    expect((await getSession(s.id))?.archivedAt).toEqual(expect.any(Number))
    await unarchiveSession(s.id)
    const after = await getSession(s.id)
    expect(after).toBeDefined()
    expect("archivedAt" in (after as object)).toBe(false)
    expect(after!.updatedAt).toBeGreaterThan(s.updatedAt)
    expect(after!.lastMessageAt).toBe(s.lastMessageAt ?? s.updatedAt)
  })

  it("bulkArchiveSessions archives every id in one pass and no-ops on empty", async () => {
    const a = await createSession({ title: "a" })
    const b = await createSession({ title: "b" })
    await bulkArchiveSessions([])
    expect((await getSession(a.id))?.archivedAt).toBeUndefined()
    await bulkArchiveSessions([a.id, b.id, "missing-id"])
    expect((await getSession(a.id))?.archivedAt).toEqual(expect.any(Number))
    expect((await getSession(b.id))?.archivedAt).toEqual(expect.any(Number))
  })

  it("bulkArchiveSessions recursively closes attached descendants", async () => {
    const parent = await createSession({ title: "parent" })
    const child = await createSession({ title: "child" })
    await updateSession(child.id, {
      parentSessionId: parent.id,
      attachedChild: {
        parentSessionId: parent.id,
        lifecycleOwnerSessionId: parent.id,
        status: "running",
        context: { mode: "none" },
        workspace: "shared",
        createdAt: 1,
      },
    })

    await bulkArchiveSessions([parent.id])

    expect((await getSession(child.id))?.attachedChild?.status).toBe("closed")
  })

  it("does not close a dangling attached child when the requested root is missing", async () => {
    const child = await createSession({ title: "dangling child" })
    await updateSession(child.id, {
      parentSessionId: "missing-parent",
      attachedChild: {
        parentSessionId: "missing-parent",
        lifecycleOwnerSessionId: "missing-parent",
        status: "running",
        context: { mode: "none" },
        workspace: "shared",
        createdAt: 1,
      },
    })

    await bulkArchiveSessions(["missing-parent"])

    expect((await getSession(child.id))?.attachedChild?.status).toBe("running")
  })

  it("bulkUnarchiveSessions deletes archivedAt for every id in one pass and no-ops on empty", async () => {
    const a = await createSession({ title: "a" })
    const b = await createSession({ title: "b" })
    await bulkArchiveSessions([a.id, b.id])
    await bulkUnarchiveSessions([])
    expect((await getSession(a.id))?.archivedAt).toEqual(expect.any(Number))
    await bulkUnarchiveSessions([a.id, b.id, "missing-id"])
    const afterA = await getSession(a.id)
    const afterB = await getSession(b.id)
    expect("archivedAt" in (afterA as object)).toBe(false)
    expect("archivedAt" in (afterB as object)).toBe(false)
  })
})

describe("listAgentThreadSessions", () => {
  const put = (row: Partial<ChatSession> & { id: string }) =>
    getDb().sessions.put({
      title: row.id,
      kind: "direct",
      projectId: "p1",
      createdAt: 1,
      updatedAt: 1,
      ...row,
    } as ChatSession)

  it("returns nothing when no subagent session exists", async () => {
    await put({ id: "plain" })
    await expect(listAgentThreadSessions()).resolves.toEqual([])
  })

  it("lists a parentless subagent on its own without a parent lookup", async () => {
    await put({ id: "plain" })
    await put({ id: "orphan", kind: "subagent" })
    await expect(listAgentThreadSessions()).resolves.toMatchObject([{ id: "orphan" }])
  })

  it("returns every subagent session plus each distinct parent, across projects", async () => {
    await put({ id: "parent-a", projectId: "p1" })
    await put({ id: "parent-b", projectId: "p2" })
    await put({ id: "unrelated" })
    await put({ id: "child-1", kind: "subagent", parentSessionId: "parent-a" })
    await put({ id: "child-2", kind: "subagent", parentSessionId: "parent-a" })
    await put({ id: "child-3", kind: "subagent", parentSessionId: "parent-b", projectId: "p2" })
    // Orphan: its parent was deleted. Still listed so the forest can root it.
    await put({ id: "child-4", kind: "subagent", parentSessionId: "gone" })
    // Nested: a subagent whose parent is itself a subagent — the parent is
    // already in the children set and must not be listed twice.
    await put({ id: "child-5", kind: "subagent", parentSessionId: "child-1" })

    const rows = await listAgentThreadSessions()
    const ids = rows.map((r) => r.id).sort()
    expect(ids).toEqual(
      ["child-1", "child-2", "child-3", "child-4", "child-5", "parent-a", "parent-b"].sort()
    )
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe("branch lineage (v81 index, reverse direction)", () => {
  const mkBranch = async (id: string, parentId: string, at?: string, createdAt = 1) => {
    await getDb().sessions.put({
      id,
      title: id,
      kind: "direct",
      projectId: "p1",
      parentSessionId: parentId,
      branchedFromMessageId: at,
      createdAt,
      updatedAt: createdAt,
    } as ChatSession)
  }

  it("lists a conversation's branches newest first", async () => {
    // The v81 `parentSessionId` index existed for exactly this and had no
    // query behind it: lineage was visible only from a child looking up.
    await getDb().sessions.put({
      id: "parent",
      title: "Parent",
      kind: "direct",
      projectId: "p1",
      createdAt: 1,
      updatedAt: 1,
    } as ChatSession)
    await mkBranch("b1", "parent", "m1", 2)
    await mkBranch("b2", "parent", "m1", 3)
    await mkBranch("other", "somebody-else", "m1", 4)

    expect((await listSessionBranches("parent")).map((s) => s.id)).toEqual(["b2", "b1"])
  })

  it("counts only the branches cut at a given message", async () => {
    await mkBranch("b1", "parent", "m1", 2)
    await mkBranch("b2", "parent", "m2", 3)
    expect(await countBranchesAtMessage("parent", "m1")).toBe(1)
    expect(await countBranchesAtMessage("parent", "nope")).toBe(0)
  })
})

describe("deleteSession — branch survival", () => {
  const mkSession = async (id: string, parentSessionId?: string) => {
    await getDb().sessions.put({
      id,
      title: id,
      kind: "direct",
      projectId: "p1",
      parentSessionId,
      createdAt: 1,
      updatedAt: 1,
    } as ChatSession)
  }

  it("keeps the branches and re-points them at their grandparent", async () => {
    // A branch is a standalone conversation — `direct` mode copies the messages
    // outright — so deleting the parent must neither take it down nor strand it
    // holding a pointer to a row that no longer exists.
    await mkSession("grandparent")
    await mkSession("parent", "grandparent")
    await mkSession("child-a", "parent")
    await mkSession("child-b", "parent")

    await deleteSession("parent")

    expect(await getDb().sessions.get("parent")).toBeUndefined()
    expect((await getDb().sessions.get("child-a"))?.parentSessionId).toBe("grandparent")
    expect((await getDb().sessions.get("child-b"))?.parentSessionId).toBe("grandparent")
  })

  it("clears the pointer entirely when the deleted session was top-level", async () => {
    // `undefined` deletes the field — a branch of a root conversation ends up
    // with no lineage, not a pointer to nothing.
    await mkSession("root")
    await mkSession("child", "root")

    await deleteSession("root")

    const child = await getDb().sessions.get("child")
    expect(child).toBeDefined()
    expect(child?.parentSessionId).toBeUndefined()
  })

  it("leaves unrelated sessions' lineage untouched", async () => {
    await mkSession("parent")
    await mkSession("elsewhere")
    await mkSession("theirs", "elsewhere")

    await deleteSession("parent")

    expect((await getDb().sessions.get("theirs"))?.parentSessionId).toBe("elsewhere")
  })

  it("cascades parent-owned attached children while preserving ordinary branches", async () => {
    await mkSession("parent")
    await mkSession("branch", "parent")
    await getDb().sessions.put({
      id: "attached",
      title: "attached",
      kind: "direct",
      projectId: "p1",
      parentSessionId: "parent",
      attachedChild: {
        parentSessionId: "parent",
        lifecycleOwnerSessionId: "parent",
        status: "running",
        context: { mode: "full" },
        workspace: "shared",
        createdAt: 1,
      },
      createdAt: 1,
      updatedAt: 1,
    } as ChatSession)

    await deleteSession("parent")

    expect(await getDb().sessions.get("attached")).toBeUndefined()
    expect(await getDb().sessions.get("branch")).toBeDefined()
    expect((await getDb().sessions.get("branch"))?.parentSessionId).toBeUndefined()
  })
})

describe("thread handoff write guard", () => {
  beforeEach(async () => {
    await getDb().sessions.put({
      id: "handoff-locked",
      title: "Frozen",
      kind: "direct",
      projectId: "p1",
      engineSession: { engine: "claude-agent-sdk", nativeId: "sdk-1" },
      handoffLock: { ticketId: "ticket-1", state: "frozen", at: 1 },
      createdAt: 1,
      updatedAt: 1,
    } as ChatSession)
  })

  it("blocks metadata, branching, and deletion", async () => {
    await expect(updateSession("handoff-locked", { title: "Changed" })).rejects.toMatchObject({
      code: "session_handoff_locked",
    })
    await expect(forkSessionFromParent("handoff-locked")).rejects.toMatchObject({
      code: "session_handoff_locked",
    })
    await expect(deleteSession("handoff-locked")).rejects.toMatchObject({
      code: "session_handoff_locked",
    })
    expect((await getDb().sessions.get("handoff-locked"))?.title).toBe("Frozen")
  })
})

it("measures each session listing once without storing workspace or session identifiers", async () => {
  const recorder = enableOperationRecording()
  try {
    const session = await createSession({
      title: "private performance title",
      projectId: "private-workspace",
    })
    expect((await listSessions()).some((row) => row.id === session.id)).toBe(true)
    expect((await listScopedSessions("private-workspace")).map((row) => row.id)).toEqual([
      session.id,
    ])
    expect(
      (await listWorkspaceSessions("private-workspace")).some((row) => row.id === session.id)
    ).toBe(true)
    const rows = recorder.getSnapshot().rows
    expect(rows.find((row) => row.name === "storage.sessions.list")).toMatchObject({ count: 3 })
    expect(JSON.stringify(rows)).not.toContain("private-workspace")
    expect(JSON.stringify(rows)).not.toContain("private performance title")
    expect(JSON.stringify(rows)).not.toContain(session.id)
  } finally {
    recorder.updateSettings({ enabled: false })
    recorder.clear()
  }
})

// Use the actual recorder/helper with a browser-capable memory store while
// keeping Dexie tests in their native Node environment.
let operationRecordingSpy: jest.SpyInstance | undefined
function enableOperationRecording() {
  const storage = new Map<string, string>()
  const recorder = createOperationPerformanceRecorder({
    isBrowser: () => true,
    storage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => {
        storage.set(key, value)
      },
    },
  })
  recorder.updateSettings({ enabled: true })
  operationRecordingSpy = jest
    .spyOn(getOperationPerformanceRecorder(), "begin")
    .mockImplementation(recorder.begin)
  return recorder
}
afterEach(() => {
  operationRecordingSpy?.mockRestore()
  operationRecordingSpy = undefined
})

it("does not revoke desktop evidence before a legacy session database delete", async () => {
  const sourceHosts = await import("@/lib/sandbox/delivery-source-hosts")
  const row = await createSession({ title: "Legacy source" })
  await deleteSession(row.id)
  expect(sourceHosts.revokeDeliverySourceHosts).not.toHaveBeenCalled()
  expect(await getSession(row.id)).toBeUndefined()
})

it("atomically retains concurrent cleanup Host admissions", async () => {
  const { recordSessionDeliverySourceHost } = await import("./sessions")
  const row = await createSession({ title: "Concurrent delivery" })
  const scope = { db: getDb(), assertActive: () => undefined }
  await Promise.all([
    recordSessionDeliverySourceHost(row.id, { kind: "local", hostId: "host-a" }, scope),
    recordSessionDeliverySourceHost(
      row.id,
      { kind: "remote", hostId: "host-b", endpointIdentity: "pairing" },
      scope
    ),
  ])
  expect((await getSession(row.id))?.deliverySourceHosts).toHaveLength(2)
})

it("publishes session facts after commit and suppresses aborted outer transactions", async () => {
  const { subscribeChatLifecycleEvents } = await import("@/lib/chat/lifecycle-events")
  const receive = jest.fn()
  const stop = subscribeChatLifecycleEvents(receive)
  try {
    const session = await createSession({ title: "Before" })
    expect(receive).toHaveBeenCalledWith({ type: "session-created", sessionId: session.id })
    await updateSession(session.id, { title: "After", systemPrompt: "Prompt" })
    expect(receive).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "session-updated",
        previous: expect.objectContaining({ title: "Before" }),
        current: expect.objectContaining({ title: "After", systemPrompt: "Prompt" }),
      })
    )
    receive.mockClear()
    const db = getDb()
    await expect(
      db.transaction("rw", db.sessions, async () => {
        await updateSession(session.id, { title: "Aborted" })
        throw new Error("abort")
      })
    ).rejects.toThrow("abort")
    expect(receive).not.toHaveBeenCalled()
    await deleteSession(session.id)
    expect(receive).toHaveBeenCalledWith({ type: "session-deleted", sessionId: session.id })
  } finally {
    stop()
  }
})

it("deletes the conversation's plans and their trail with it", async () => {
  const { createPlan, appendPlanEvent, getPlan, listPlanEvents } = await import("./plans")
  const { DEFAULT_PLAN_CONFIG } = await import("@cognia/plugin-contract/types/agent/plan")
  const doomed = await createSession({ title: "Planned" })
  const kept = await createSession({ title: "Other" })
  const plan = (id: string, sessionId: string) => ({
    id,
    sessionId,
    title: id,
    source: "manual" as const,
    executionMode: "auto" as const,
    steps: [],
    status: "awaiting_approval" as const,
    totalSteps: 0,
    completedSteps: 0,
    config: DEFAULT_PLAN_CONFIG,
    refinementCount: 0,
    generationId: "g",
  })
  await createPlan(plan("plan-doomed", doomed.id))
  await createPlan(plan("plan-kept", kept.id))
  await appendPlanEvent({ planId: "plan-doomed", kind: "approved", payload: { kind: "approved" } })
  await deleteSession(doomed.id)
  expect(await getPlan("plan-doomed")).toBeUndefined()
  expect(await listPlanEvents("plan-doomed")).toEqual([])
  expect(await getPlan("plan-kept")).toBeDefined()
})

it("forkSessionFromParent preserves externalAgentModels and engineMode without applying global defaults", async () => {
  await getDb().settings.put({
    id: "singleton",
    autoRouting: { enabled: true, defaultSelection: "auto" },
    externalAgentModelDefaults: { codex: { kind: "native", modelId: "global-other" } },
  } as never)
  const parent = await createSession({
    title: "Parent",
    model: "gpt-5.4",
    providerOverride: "openai",
    engineMode: "pure",
    externalAgentModels: { codex: { kind: "native", modelId: "parent-model" } },
    engineSession: { engine: "claude-agent-sdk", nativeId: "sdk-parent-1" },
  })
  const forked = await forkSessionFromParent(parent.id)
  expect(forked.externalAgentModels).toEqual({ codex: { kind: "native", modelId: "parent-model" } })
  expect(forked.engineMode).toBe("pure")
  expect(forked.model).toBe("gpt-5.4")
  expect(forked.providerOverride).toBe("openai")
})
