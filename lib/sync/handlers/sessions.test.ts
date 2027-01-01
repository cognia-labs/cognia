/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { __resetSearchIndexerForTesting, hasPendingIndexWork } from "@/lib/chat/search/indexer"
import { searchProjectionStores } from "@/lib/db/chat-search-text"
import { getDb } from "@/lib/db/schema"
import type { Transport } from "@/lib/tauri/transport-types"
import type { SyncDelta } from "../types"
import { dropMirroredSessions, syncSessions } from "./sessions"
import { resolveBuiltInSkillSessionBinding } from "@/lib/skills/built-in/context"

function transportFor(rows: unknown[]): Transport {
  const delta: SyncDelta<unknown> = { rows, deleted_ids: [], next_since: 20 }
  return {
    call: jest.fn(async () => delta) as unknown as Transport["call"],
    subscribe: jest.fn(() => () => {}) as unknown as Transport["subscribe"],
  }
}

it.each([true, false])(
  "queues removals only after the outermost transaction commits (abort: %s)",
  async (abort) => {
    const db = getDb()
    const tables = [db.sessions, db.messages, db.chatDrafts, ...searchProjectionStores(db)]
    await db.sessions.put({ id: "nested", title: "Nested", createdAt: 1, updatedAt: 1 })
    __resetSearchIndexerForTesting()
    try {
      const write = db.transaction("rw", tables, async () => {
        await db.transaction("rw", tables, async () => {
          await dropMirroredSessions(db, ["nested"])
          expect(hasPendingIndexWork()).toBe(false)
        })
        expect(hasPendingIndexWork()).toBe(false)
        if (abort) throw new Error("revoked")
      })
      if (abort) await expect(write).rejects.toThrow("revoked")
      else await write
      expect(Boolean(await db.sessions.get("nested"))).toBe(abort)
      expect(hasPendingIndexWork()).toBe(!abort)
    } finally {
      __resetSearchIndexerForTesting()
      await db.sessions.delete("nested")
    }
  }
)

describe("syncSessions managed workspace boundary", () => {
  beforeEach(async () => {
    await getDb().sessions.clear()
  })

  it("keeps a model picked here until the Host has answered for it", async () => {
    const db = getDb()
    await db.mobileOutboundQueue.clear()
    const row = { title: "t", kind: "direct" as const, createdAt: 1, updatedAt: 1 }
    const picked = { model: "new", providerOverride: "anthropic", accountId: undefined }
    await db.sessions.bulkPut([
      { ...row, id: "picked", ...picked },
      { ...row, id: "settled", ...picked },
    ])
    const intent = (sessionId: string, kind: string, status: string) =>
      ({
        id: `${sessionId}-${kind}`,
        command: "host_state_submit",
        protocol: "host-state",
        status,
        payload: { actions: [{ sessionId, action: { kind } }] },
      }) as never
    await db.mobileOutboundQueue.bulkPut([
      intent("picked", "session.model", "pending"),
      intent("settled", "session.model", "sent"),
      intent("settled", "session.rename", "pending"),
    ])
    const hostRow = {
      ...row,
      title: "Renamed on the Host",
      model: "old",
      providerOverride: "openai",
    }
    await syncSessions(
      transportFor([
        { ...hostRow, id: "picked", accountId: "acct" },
        { ...hostRow, id: "settled", accountId: "acct" },
      ]),
      { since: 0 }
    )
    expect(await db.sessions.get("picked")).toMatchObject({
      title: "Renamed on the Host",
      ...picked,
    })
    expect(await db.sessions.get("settled")).toMatchObject({
      model: "old",
      providerOverride: "openai",
      accountId: "acct",
    })
    await db.mobileOutboundQueue.clear()
  })

  it("keeps an environment picked here until the Host has it", async () => {
    const db = getDb()
    const context = (environmentId?: string) => ({
      location: "local",
      projectId: "p",
      projectRoot: "/repo",
      ...(environmentId ? { environment: { kind: "environment", environmentId } } : {}),
    })
    const row = { title: "Chat", createdAt: 1, updatedAt: 1, projectId: "p" }
    const sessions = ["picked", "settled", "unpicked"]
    await db.sessions.bulkPut(
      sessions.map((id) => ({
        ...row,
        id,
        executionContext: context(id === "unpicked" ? undefined : "here"),
      })) as never
    )
    await db.mobileOutboundQueue.bulkPut(
      sessions.map((sessionId) => ({
        id: sessionId,
        command: "host_state_submit",
        protocol: "host-state",
        status: sessionId === "settled" ? "sent" : "pending",
        payload: { actions: [{ sessionId, action: { kind: "session.environment" } }] },
      })) as never
    )
    await syncSessions(
      transportFor(
        sessions.map((id) => ({
          ...row,
          id,
          updatedAt: 2,
          executionContext: { ...context("there"), projectRoot: "/moved" },
        }))
      ),
      { since: 0 }
    )
    const chosen = async (id: string) => (await db.sessions.get(id))?.executionContext
    expect(await chosen("picked")).toEqual({ ...context("here"), projectRoot: "/moved" })
    expect(await chosen("settled")).toEqual({ ...context("there"), projectRoot: "/moved" })
    // The default is a pick like any other.
    expect((await chosen("unpicked"))?.environment).toBeUndefined()
    await db.mobileOutboundQueue.clear()
  })

  it.each([false, true])("keeps paired-Host creator provenance (managed: %s)", async (managed) => {
    await syncSessions(
      transportFor([
        {
          id: "plugin",
          title: "Custom title",
          kind: "direct",
          programmaticCreator: "plugin:example",
          agentTurnOwner: { kind: "bot", id: "lecturer-bot", key: "topic" },
          imAuthorityBinding: {
            platform: "lark",
            adapterId: "lark-1",
            conversationKey: "lark:lark-1:chat:topic",
            conversationRef: { platform: "lark", adapterId: "lark-1" },
          },
          createdAt: 1,
          updatedAt: 20,
          ...(managed
            ? {
                executionContext: {
                  location: "managedWorktree",
                  projectId: "",
                  projectRoot: "/remote/private",
                  workspaceBinding: { kind: "managed", workspaceId: "mw:plugin" },
                  managedWorkspace: { availability: "available", localRoot: "/remote/private" },
                  taskWorkspace: { taskId: "task:plugin", workspaceKey: "mw:plugin" },
                },
              }
            : {}),
        },
      ]),
      { since: 0 }
    )
    expect((await getDb().sessions.get("plugin"))?.programmaticCreator).toBe("plugin:example")
    expect((await resolveBuiltInSkillSessionBinding("plugin")).personalLane).toBe("unverified")
    expect(await getDb().sessions.get("plugin")).toMatchObject({
      agentTurnOwner: { kind: "bot", id: "lecturer-bot", key: "topic" },
      imAuthorityBinding: { conversationKey: "lark:lark-1:chat:topic" },
    })
    expect((await getDb().sessions.get("plugin"))?.platformBinding).toBeUndefined()
    expect((await resolveBuiltInSkillSessionBinding("plugin")).binding?.conversationKey).toBe(
      "lark:lark-1:chat:topic"
    )
    const { listSessionsByConversationKey } = await import("@/lib/connectors/session-bindings")
    expect(await listSessionsByConversationKey("lark:lark-1:chat:topic")).toEqual([])
  })

  it("marks a managed workspace from another device as missing instead of guessing a path", async () => {
    await syncSessions(
      transportFor([
        {
          id: "s1",
          title: "Remote",
          createdAt: 1,
          updatedAt: 20,
          executionContext: {
            location: "managedWorktree",
            workspaceBinding: { kind: "managed", workspaceId: "mw:s1" },
            managedWorkspace: { availability: "available", localRoot: "/remote/private" },
            projectId: "",
            projectRoot: "/remote/private",
            taskWorkspace: { taskId: "task:s1", workspaceKey: "mw:s1" },
          },
        },
      ]),
      { since: 0 }
    )

    const context = (await getDb().sessions.get("s1"))?.executionContext
    expect(context?.projectRoot).toBe("")
    expect(context?.managedWorkspace).toEqual({ availability: "missing-on-device" })
  })

  it("preserves a matching workspace's local binding while applying remote metadata", async () => {
    await getDb().sessions.put({
      id: "s1",
      title: "Local",
      createdAt: 1,
      updatedAt: 10,
      executionContext: {
        location: "managedWorktree",
        workspaceBinding: { kind: "managed", workspaceId: "mw:s1" },
        managedWorkspace: { availability: "available", localRoot: "/local/root" },
        projectId: "",
        projectRoot: "/local/root",
        taskWorkspace: { taskId: "task:s1", workspaceKey: "mw:s1" },
      },
    } as never)

    await syncSessions(
      transportFor([
        {
          id: "s1",
          title: "Remote title",
          createdAt: 1,
          updatedAt: 20,
          executionContext: {
            location: "managedWorktree",
            workspaceBinding: { kind: "managed", workspaceId: "mw:s1" },
            managedWorkspace: { availability: "missing-on-device" },
            projectId: "",
            projectRoot: "",
            taskWorkspace: { taskId: "task:s1", workspaceKey: "mw:s1" },
          },
        },
      ]),
      { since: 0 }
    )

    const row = await getDb().sessions.get("s1")
    expect(row?.title).toBe("Remote title")
    expect(row?.executionContext?.projectRoot).toBe("/local/root")
    expect(row?.executionContext?.managedWorkspace).toEqual(
      expect.objectContaining({ availability: "available", localRoot: "/local/root" })
    )
  })

  it("reads previous plain sessions too so their device-local binding can be preserved", async () => {
    const table = getDb().sessions
    const read = jest.spyOn(table, "bulkGet")
    const rows = [
      { id: "plain", title: "Plain", createdAt: 1, updatedAt: 20 },
      {
        id: "local",
        title: "Local",
        createdAt: 1,
        updatedAt: 20,
        executionContext: { location: "local", projectId: "p", projectRoot: "/project" },
      },
    ]
    try {
      expect((await syncSessions(transportFor(rows), { since: 0 })).ok).toBe(true)
      expect(read).toHaveBeenCalledWith(["plain", "local"])
      expect(await table.get("plain")).toEqual({ ...rows[0], syncedFromHostAt: 20 })
      expect(await table.get("local")).toEqual({ ...rows[1], syncedFromHostAt: 20 })
    } finally {
      read.mockRestore()
    }
  })

  it("reads merge rows and preserves duplicate-id last-write behavior", async () => {
    const context = {
      location: "managedWorktree",
      projectId: "p",
      projectRoot: "/local/workspace",
      workspaceBinding: { kind: "managed", workspaceId: "workspace" },
      managedWorkspace: { availability: "available", localRoot: "/local/workspace" },
      taskWorkspace: { taskId: "task:managed", workspaceKey: "workspace" },
    }
    const table = getDb().sessions
    await table.put({
      id: "managed",
      title: "Before",
      createdAt: 1,
      updatedAt: 10,
      executionContext: context,
    } as never)
    const managed = {
      id: "managed",
      title: "First",
      createdAt: 1,
      updatedAt: 20,
      executionContext: {
        ...context,
        projectRoot: "",
        managedWorkspace: { availability: "missing-on-device" },
      },
    }
    const read = jest.spyOn(table, "bulkGet")
    try {
      expect(
        (
          await syncSessions(
            transportFor([
              managed,
              { id: "plain", title: "Plain", createdAt: 1, updatedAt: 20 },
              { ...managed, title: "Last" },
            ]),
            { since: 0 }
          )
        ).ok
      ).toBe(true)
      expect(read).toHaveBeenCalledWith(["managed", "plain", "managed"])
      expect(await table.get("managed")).toMatchObject({
        title: "Last",
        executionContext: {
          projectRoot: "/local/workspace",
          managedWorkspace: context.managedWorkspace,
        },
      })
    } finally {
      read.mockRestore()
    }
  })

  it("keeps this device's binding to A when a synced update arrives", async () => {
    const hostBinding = {
      origin: { kind: "remote" as const, hostId: "a" },
      workspaceRoot: "/a/repo",
    }
    await getDb().sessions.put({
      id: "bound",
      title: "Local",
      createdAt: 1,
      updatedAt: 10,
      hostBinding,
      workingDir: "/a/repo",
      engineSession: { engine: "claude-agent-sdk", nativeId: "a-sdk" },
    })
    await syncSessions(
      transportFor([
        {
          id: "bound",
          title: "Updated",
          createdAt: 1,
          updatedAt: 20,
          workingDir: "/foreign/repo",
          sdkSessionId: "foreign-sdk",
        },
      ]),
      { since: 0 }
    )
    // The binding stays; the source Host's working dir and resume id win.
    expect(await getDb().sessions.get("bound")).toMatchObject({
      title: "Updated",
      hostBinding,
      workingDir: "/foreign/repo",
      sdkSessionId: "foreign-sdk",
    })
  })

  it("keeps what this device shared, and a share it has not finished", async () => {
    const collaboration = {
      orgId: "org",
      workspaceId: "w",
      sessionId: "room",
      policyRevision: 1,
      syncCursor: 4,
    }
    const sharingAttempt = {
      kind: "history" as const,
      operation: "op",
      orgId: "org",
      workspaceId: "w",
      digest: "d",
    }
    await getDb().sessions.bulkPut([
      { id: "shared", title: "Local", createdAt: 1, updatedAt: 10, collaboration },
      { id: "sharing", title: "Local", createdAt: 1, updatedAt: 10, sharingAttempt },
    ])
    await syncSessions(
      transportFor(
        ["shared", "sharing", "new"].map((id) => ({
          id,
          title: "Updated",
          createdAt: 1,
          updatedAt: 20,
          ...(id === "new" ? { sharingAttempt } : {}),
        }))
      ),
      { since: 0 }
    )
    expect(await getDb().sessions.get("shared")).toMatchObject({ title: "Updated", collaboration })
    expect(await getDb().sessions.get("sharing")).toMatchObject({
      title: "Updated",
      sharingAttempt,
    })
    expect(await getDb().sessions.get("new")).not.toHaveProperty("sharingAttempt")
  })

  it("takes the source Host's builtin engine but keeps this device's own agent lane", async () => {
    await getDb().sessions.bulkPut([
      {
        id: "on-builtin",
        title: "Local",
        createdAt: 1,
        updatedAt: 10,
        runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
      },
      {
        id: "on-host-agent",
        title: "Local",
        createdAt: 1,
        updatedAt: 10,
        runtimeRef: {
          kind: "host",
          configId: "cfg-1",
          revision: "r1",
          lifecycleGeneration: 1,
        },
      },
    ])
    await syncSessions(
      transportFor(
        ["on-builtin", "on-host-agent", "fresh"].map((id) => ({
          id,
          title: "Incoming",
          createdAt: 1,
          updatedAt: 20,
          runtimeRef: { kind: "builtin", engine: "ai-sdk" },
        }))
      ),
      { since: 0 }
    )
    expect((await getDb().sessions.get("on-builtin"))?.runtimeRef).toEqual({
      kind: "builtin",
      engine: "ai-sdk",
    })
    expect((await getDb().sessions.get("on-host-agent"))?.runtimeRef).toMatchObject({
      kind: "host",
      configId: "cfg-1",
    })
    expect((await getDb().sessions.get("fresh"))?.runtimeRef).toEqual({
      kind: "builtin",
      engine: "ai-sdk",
    })
  })

  // The Host's row moves with every turn it stores, and named no agent session:
  // the next message started the agent without its memory.
  it("keeps the agent session of this device's own lane, not one of a lane it left", async () => {
    const engineSession = { engine: "external", agentId: "cfg-1", nativeId: "native-1" } as const
    const lane = {
      kind: "host",
      configId: "cfg-1",
      revision: "r1",
      lifecycleGeneration: 1,
    } as const
    await getDb().sessions.bulkPut([
      { id: "agent", title: "A", createdAt: 1, updatedAt: 10, runtimeRef: lane, engineSession },
      {
        id: "builtin",
        title: "B",
        createdAt: 1,
        updatedAt: 10,
        runtimeRef: { kind: "builtin", engine: "ai-sdk" },
        engineSession,
      },
    ])
    await syncSessions(
      transportFor(
        ["agent", "builtin"].map((id) => ({ id, title: "Titled", createdAt: 1, updatedAt: 20 }))
      ),
      { since: 0 }
    )
    await expect(getDb().sessions.get("agent")).resolves.toMatchObject({
      title: "Titled",
      runtimeRef: lane,
      engineSession,
    })
    expect(await getDb().sessions.get("builtin")).not.toHaveProperty("engineSession")
  })

  it("never adopts an agent local to the source Host as this device's lane", async () => {
    await getDb().sessions.put({
      id: "mine",
      title: "Local",
      createdAt: 1,
      updatedAt: 10,
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
    })
    await syncSessions(
      transportFor(
        ["mine", "new"].map((id) => ({
          id,
          title: "Incoming",
          createdAt: 1,
          updatedAt: 20,
          runtimeRef: { kind: "external", agentId: "codex-on-host" },
        }))
      ),
      { since: 0 }
    )
    expect((await getDb().sessions.get("mine"))?.runtimeRef).toEqual({
      kind: "builtin",
      engine: "ai-sdk",
    })
    expect(await getDb().sessions.get("mine")).toHaveProperty("sourceHostAgent", true)
    expect(await getDb().sessions.get("new")).toHaveProperty("sourceHostAgent", true)
    expect(await getDb().sessions.get("new")).not.toHaveProperty("runtimeRef")
    await syncSessions(
      transportFor([
        {
          id: "new",
          title: "Incoming",
          createdAt: 1,
          updatedAt: 30,
          runtimeRef: { kind: "builtin", engine: "ai-sdk" },
          sourceHostAgent: true,
          remoteExternalRunOutcomes: { id: "foreign" },
        },
      ]),
      { since: 20 }
    )
    expect(await getDb().sessions.get("new")).not.toHaveProperty("sourceHostAgent")
    expect(await getDb().sessions.get("new")).not.toHaveProperty("remoteExternalRunOutcomes")
  })

  it("ignores an inbound Host binding on both new and existing unbound rows", async () => {
    await getDb().sessions.put({ id: "existing", title: "Local", createdAt: 1, updatedAt: 10 })
    await syncSessions(
      transportFor(
        ["new", "existing"].map((id) => ({
          id,
          title: "Incoming",
          createdAt: 1,
          updatedAt: 20,
          hostBinding: { origin: { kind: "remote", hostId: "foreign" }, workspaceRoot: "/foreign" },
        }))
      ),
      { since: 0 }
    )
    for (const id of ["new", "existing"])
      expect(await getDb().sessions.get(id)).not.toHaveProperty("hostBinding")
  })
})

it("rejects cancellation after asynchronous merge preparation", async () => {
  const table = getDb().sessions
  let current = true
  const read = jest.spyOn(table, "bulkGet").mockImplementation(() =>
    Dexie.Promise.resolve().then(() => {
      current = false
      return []
    })
  )
  const write = jest.spyOn(table, "bulkPut")
  const assertCurrent = () => {
    if (!current) throw new Error("scope cancelled")
  }
  try {
    expect(
      (
        await syncSessions(
          transportFor([
            {
              id: "cancelled",
              executionContext: { workspaceBinding: { kind: "managed", workspaceId: "cancelled" } },
            },
          ]),
          { since: 0, assertCurrent }
        )
      ).ok
    ).toBe(false)
    expect(read).toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  } finally {
    read.mockRestore()
    write.mockRestore()
  }
})

it("preserves local externalAgentModels across Host session deltas and ignores Host externalAgentModels", async () => {
  await getDb().sessions.put({
    id: "ext-model-keep",
    title: "Local",
    createdAt: 1,
    updatedAt: 10,
    runtimeRef: { kind: "external", agentId: "codex" },
    externalAgentModels: { codex: { kind: "native", modelId: "o4-mini" } },
  })
  await syncSessions(
    transportFor([
      {
        id: "ext-model-keep",
        title: "Host Title",
        createdAt: 1,
        updatedAt: 20,
        externalAgentModels: { "foreign-host-agent": { kind: "native", modelId: "foreign" } },
      },
    ]),
    { since: 0 }
  )
  const row = await getDb().sessions.get("ext-model-keep")
  expect(row?.title).toBe("Host Title")
  expect(row?.runtimeRef).toEqual({ kind: "external", agentId: "codex" })
  expect(row?.externalAgentModels).toEqual({ codex: { kind: "native", modelId: "o4-mini" } })
})

it("preserves mobile executionContext when a Host session delta omits executionContext and workingDir (F2)", async () => {
  const localContext = {
    location: "managedWorktree" as const,
    projectId: "proj-1",
    projectRoot: "/repo",
    rootId: "r-2",
    environment: { kind: "environment" as const, environmentId: "env-1" },
    taskWorkspace: { taskId: "task-workspace:s-mobile", workspaceKey: "s-mobile" },
    execution: {
      mode: "managed" as const,
      base: { kind: "gitRef" as const, gitRef: "origin/feature" },
      roots: [],
    },
  }
  await getDb().sessions.put({
    id: "s-mobile",
    title: "Mobile chat",
    createdAt: 1,
    updatedAt: 10,
    projectId: "proj-1",
    executionContext: localContext,
  } as never)

  await syncSessions(
    transportFor([
      {
        id: "s-mobile",
        title: "Host synced title",
        projectId: "proj-1",
        createdAt: 1,
        updatedAt: 20,
      },
    ]),
    { since: 0 }
  )

  const row = await getDb().sessions.get("s-mobile")
  expect(row?.title).toBe("Host synced title")
  expect(row?.executionContext).toEqual(localContext)
})

it("does not shadow a Host handoff workingDir with stale local executionContext (F2, F13)", async () => {
  await getDb().sessions.put({
    id: "s-handoff",
    title: "Local before handoff",
    createdAt: 1,
    updatedAt: 10,
    executionContext: {
      location: "local",
      projectId: "proj-1",
      projectRoot: "/old-desktop/repo",
      taskWorkspace: { taskId: "task-workspace:s-handoff", workspaceKey: "s-handoff" },
    },
  } as never)

  await syncSessions(
    transportFor([
      {
        id: "s-handoff",
        title: "Handed off",
        projectId: "proj-1",
        workingDir: "/host/checkouts/handoff-1",
        handoffSource: "thread-handoff",
        createdAt: 1,
        updatedAt: 20,
      },
    ]),
    { since: 0 }
  )

  const row = await getDb().sessions.get("s-handoff")
  expect(row?.workingDir).toBe("/host/checkouts/handoff-1")
  expect(row?.executionContext).toBeUndefined()
})

it.each([
  ["deletes", { rows: [], deleted_ids: ["gone"] }, { since: 5 }],
  [
    "leaves out of a rebuild",
    { rows: [], deleted_ids: [] },
    { since: 0, rebuild: new Set<string>() },
  ],
] as const)(
  "a session the Host %s takes its messages, draft and index with it (S08)",
  async (_, delta, cursor) => {
    const db = getDb()
    await db.sessions.clear()
    const text = { content: "text", createdAt: 1, sessionId: "gone", messageId: "m" }
    await db.sessions.bulkPut([
      { id: "gone", title: "Gone", createdAt: 1, updatedAt: 10, syncedFromHostAt: 10 },
      { id: "local", title: "Made here", createdAt: 1, updatedAt: 10 },
    ] as never[])
    await db.messages.bulkPut([
      { id: "m", sessionId: "gone", role: "user", parts: [], createdAt: 1 },
      { id: "n", sessionId: "local", role: "user", parts: [], createdAt: 1 },
    ] as never[])
    await db.chatDrafts.put({ sessionId: "gone", updatedAt: 1 } as never)
    await db.chatSearchText.put(text as never)

    const host = {
      ...transportFor([]),
      call: jest.fn(async () => ({ ...delta, next_since: 20 })) as unknown as Transport["call"],
    }
    expect((await syncSessions(host, { ...cursor })).ok).toBe(true)

    expect(await db.sessions.toCollection().primaryKeys()).toEqual(["local"])
    expect(await db.messages.toCollection().primaryKeys()).toEqual(["n"])
    expect(await db.chatDrafts.count()).toBe(0)
    expect(await db.chatSearchText.count()).toBe(0)
  }
)

it("drops stale local executionContext when Host changes projectId and strips remoteExternalOwners (F2, F8)", async () => {
  await getDb().sessions.put({
    id: "s-proj-change",
    title: "Old project",
    projectId: "proj-A",
    createdAt: 1,
    updatedAt: 10,
    executionContext: {
      location: "managedWorktree",
      projectId: "proj-A",
      projectRoot: "/repo-A",
      taskWorkspace: { taskId: "t", workspaceKey: "k" },
    },
    remoteExternalOwners: { "local-agent:s1": { revision: "r1", updatedAt: 1 } },
  } as never)

  await syncSessions(
    transportFor([
      {
        id: "s-proj-change",
        title: "Moved to project B",
        projectId: "proj-B",
        createdAt: 1,
        updatedAt: 20,
        remoteExternalOwners: { "host-agent:leaked": { deviceId: "other-phone", revision: "r9" } },
      },
    ]),
    { since: 0 }
  )

  const row = (await getDb().sessions.get("s-proj-change")) as unknown as {
    projectId?: string
    executionContext?: unknown
    remoteExternalOwners?: Record<string, unknown>
  }
  expect(row?.projectId).toBe("proj-B")
  expect(row?.executionContext).toBeUndefined()
  expect(row?.remoteExternalOwners).toEqual({
    "local-agent:s1": { revision: "r1", updatedAt: 1 },
  })
})
