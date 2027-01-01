/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"

import Dexie from "dexie"

import {
  COMPANION_SYNC_DELETE_STRATEGY,
  SYNC_TABLE_SOURCES,
} from "@/lib/data-governance/table-catalog"
import { getDb } from "@/lib/db/schema"
import { DELTA_PAGE_ROWS } from "./delta"
import type { SyncableTable } from "./types"
import { invoke as tauriInvoke } from "@tauri-apps/api/core"
import { listen as tauriListen } from "@tauri-apps/api/event"

const mockAccountStoreState = {
  unlockedAccountId: "local_acct_a" as string | null,
}

jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: {
    getState: () => mockAccountStoreState,
  },
}))

// A hook that runs as the reader starts reading tombstones, under either
// reader: a deletion landing mid-pull, between the rows and the tombstones.
const mockTombstoneRead: { hook: (() => Promise<void>) | null } = { hook: null }
async function runMockTombstoneHook(): Promise<void> {
  const hook = mockTombstoneRead.hook
  mockTombstoneRead.hook = null
  await hook?.()
}

jest.mock("@/lib/db/tombstones", () => {
  const actual = jest.requireActual("@/lib/db/tombstones") as typeof import("@/lib/db/tombstones")
  return {
    ...actual,
    readTombstonesFrom: async (...args: Parameters<typeof actual.readTombstonesFrom>) => {
      await runMockTombstoneHook()
      return actual.readTombstonesFrom(...args)
    },
  }
})

jest.mock("@/lib/files/allowed-roots-sync", () => ({
  registerDialogPathInRust: jest.fn(),
}))

jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: {
    getState: () => ({
      createProject: jest.fn(),
      addSessionToProject: jest.fn(),
    }),
  },
}))

import {
  __resetInstalledForTests,
  GOAL_EVENTS_PAGE_SIZE,
  HEARTBEAT_FIRST_SYNC_WINDOW_MS,
  HEARTBEAT_PAGE_SIZE,
  installDesktopSyncSource,
  projectBotDeliveryRow,
  projectBotInstallationRow,
  projectOutboundJobRow,
  readDexieDelta,
  SESSION_USAGE_FIRST_SYNC_WINDOW_MS,
  SESSION_USAGE_PAGE_SIZE,
} from "./desktop-sync-source"
import {
  publishProvisionedTurnServers,
  resetProvisionedTurnServersForTests,
} from "@/lib/signaling/provisioned-turn-state"

describe("readDexieDelta", () => {
  it("never sends a session's Host binding, source path or unfinished share in a companion delta", async () => {
    const hostBinding = {
      origin: {
        kind: "remote" as const,
        hostId: "device-local-registry-id",
        accountId: "private-account",
      },
      workspaceRoot: "/host/private-workspace",
    }
    await getDb().sessions.put({
      id: "bound-session",
      title: "Bound",
      createdAt: 1,
      updatedAt: 2,
      hostBinding,
      importLocator: "/Users/me/.codex/sessions/a.jsonl",
      sharingAttempt: {
        kind: "history",
        operation: "op",
        orgId: "o",
        workspaceId: "w",
        digest: "d",
      },
    })
    const delta = await readDexieDelta("sessions", 0)
    expect(delta.rows).toHaveLength(1)
    expect(delta.rows[0]).toMatchObject({ id: "bound-session" })
    expect(delta.rows[0]).not.toHaveProperty("hostBinding")
    expect(delta.rows[0]).not.toHaveProperty("importLocator")
    expect(delta.rows[0]).not.toHaveProperty("sharingAttempt")
    expect((await getDb().sessions.get("bound-session"))?.hostBinding).toEqual(hostBinding)
  })

  it("keeps the wakeup relay mark of an issue trail entry on this device", async () => {
    await getDb()
      .table("issueEvents")
      .put({ id: "e1", issueId: "i1", kind: "created", ts: 5, payload: {}, relayPending: 1 })
    const delta = await readDexieDelta("issueEvents", 0)
    expect(delta.rows).toEqual([expect.objectContaining({ id: "e1", issueId: "i1" })])
    expect(delta.rows[0]).not.toHaveProperty("relayPending")
  })

  it("carries pending provider correlation in the body-free outbound status projection", () => {
    const pendingReceipt = { id: "audit", acceptedAt: 1 }
    const result = projectOutboundJobRow({
      id: "job",
      adapterId: "a",
      conversationKey: "matrix:a:chat",
      status: "delivery_unknown",
      pendingReceipt,
      claimedAt: 2,
      platformCheckedAt: 3,
      deliveredParts: [{ id: "part" }],
      attempts: 1,
      createdAt: 1,
      nextAttemptAt: 0,
      idempotencyKey: "key",
      source: "manual",
      request: {
        conversationRef: { platform: "matrix", adapterId: "a" },
        segments: [{ type: "text", text: "private body" }],
        metadata: { idempotencyKey: "key" },
      },
    })
    // What a paired device shows a person who settles it from there (G01).
    expect(result).toMatchObject({
      pendingReceipt,
      claimedAt: 2,
      platformCheckedAt: 3,
      deliveredParts: [{ id: "part" }],
      syncedFromHost: true,
      request: { segments: [] },
    })
    expect(JSON.stringify(result)).not.toContain("private body")
  })
  beforeEach(async () => {
    __resetInstalledForTests()
    resetProvisionedTurnServersForTests()
    // Wipe the tables we touch.
    const db = getDb()
    await db.characters.clear()
    await db.skills.clear()
    await db.sessions.clear()
    await db.messages.clear()
    await db.workflows.clear()
    await db.twinProfile.clear()
    await db.plugins.clear()
    await db.adapterInstances.clear()
    await db.mcpServers.clear()
    await db.mcpServerSummaries.clear()
    await db.terminalHistory.clear()
    await db.conversationOverrides.clear()
    await db.settings.clear()
    await db.workflowRuns.clear()
    await db.executionRuns.clear()
    await db.memories.clear()
    await db.syncTombstones.clear()
    await db.connectorHeartbeats.clear()
    await db.platformIdentities.clear()
    await db.connectorCallbackBindings.clear()
    await db.workflowDeployments.clear()
    await db.executionRunBindings.clear()
    await db.sessionFolders.clear()
    ;(tauriListen as jest.Mock).mockReset()
    ;(tauriInvoke as jest.Mock).mockReset()
  })

  // ADR-0270 §4: a snooze or a handled error crosses on its own watermark,
  // and the wire `updatedAt` stays the unread snapshot a device read reports.
  it("sends a sessionState row whose attention state moved, unread watermark untouched", async () => {
    const db = getDb()
    await db.sessionState.clear()
    await db.sessionState.bulkPut([
      { sessionId: "quiet", lastReadAt: 5, unreadCount: 0, updatedAt: 10 },
      {
        sessionId: "snoozed",
        lastReadAt: 5,
        unreadCount: 1,
        updatedAt: 10,
        snoozedUntil: 900,
        attentionAt: 40,
      },
    ])
    const delta = await readDexieDelta("sessionState", 20)
    expect(delta.rows).toEqual([
      expect.objectContaining({ id: "snoozed", updatedAt: 10, snoozedUntil: 900, attentionAt: 40 }),
    ])
    expect(delta.next_since).toBe(40)
    expect((await readDexieDelta("sessionState", 40)).rows).toEqual([])
  })

  it("rejects memory sync clients that do not support encrypted content protocol v1", async () => {
    await expect(readDexieDelta("memories", 0)).rejects.toThrow("upgrade_required")
    await expect(readDexieDelta("memories", 0, 0)).rejects.toThrow("upgrade_required")
  })

  it("returns memory rows as ciphertext-only protocol v1 envelopes", async () => {
    await getDb().memories.add({
      id: "memory-1",
      scope: "global",
      type: "semantic",
      text: "private memory statement",
      tags: [],
      importance: 7,
      createdAt: 1,
      updatedAt: 2,
      lastAccessedAt: 2,
      accessCount: 0,
      version: 1,
      status: "active",
      pinned: false,
      provenance: "user",
    })
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ])
    const delta = await readDexieDelta("memories", 0, 1, {
      getMemoryDek: async () => ({ profileId: "memory-shared", keyId: "dek-1", key }),
    })
    const serialized = JSON.stringify(delta)

    expect(delta.rows).toHaveLength(1)
    expect(delta.rows[0]).toMatchObject({
      id: "memory-1",
      protocolVersion: 1,
      envelope: { keyId: "dek-1", algorithm: "AES-256-GCM" },
    })
    expect(serialized).not.toContain("private memory statement")
  })

  it("bounds a cold-start memory snapshot to the newest rows", async () => {
    const row = (id: string, updatedAt: number) => ({
      id,
      scope: "global" as const,
      type: "semantic" as const,
      text: `private ${id}`,
      tags: [],
      importance: 5,
      createdAt: 1,
      updatedAt,
      lastAccessedAt: updatedAt,
      accessCount: 0,
      version: 1,
      status: "active" as const,
      pinned: false,
      provenance: "user" as const,
    })
    await getDb().memories.bulkAdd([row("oldest", 1), row("middle", 2), row("newest", 3)])
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ])

    const delta = await readDexieDelta("memories", 0, 1, {
      getMemoryDek: async () => ({ profileId: "memory-shared", keyId: "dek-1", key }),
      memoryColdStartLimit: 2,
    })

    expect(delta.rows.map((value) => (value as { id: string }).id).sort()).toEqual([
      "middle",
      "newest",
    ])
  })

  it("sends environments whole to the owner's devices and only their outline to others", async () => {
    const db = getDb()
    await db.projectEnvironments.clear()
    const environment = {
      id: "env",
      projectId: "p",
      name: "Tools",
      isEnabled: true,
      setupScript: { default: "pnpm install" },
      actions: [],
      variables: { NODE_ENV: "development" },
      keyringReferences: [{ variable: "TOKEN", keyringRef: "credential" }],
      revision: 1,
      createdAt: 1,
      updatedAt: 5,
    }
    await db.projectEnvironments.bulkPut([environment, { ...environment, id: "old", updatedAt: 1 }])
    const read = async (pairedReader?: string) =>
      (await readDexieDelta("projectEnvironments", 1, 1, {}, undefined, pairedReader)).rows
    expect(await read("owner")).toEqual([environment])
    for (const reader of ["member", undefined]) {
      const [row] = await read(reader)
      expect(row).toMatchObject({ id: "env", name: "Tools", isEnabled: true, updatedAt: 5 })
      expect(JSON.stringify(row)).not.toMatch(/pnpm|development|credential|TOKEN/)
    }
  })

  it("enforces device principalGrants and pairedReader personal filtering on memory cold-start and incremental sync", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ])
    const { saveSettings } = await import("@/lib/db/settings")
    await saveSettings(
      {
        memory: {
          enabled: true,
          principalGrants: {
            "companion:dev-restricted": { scopes: ["workspace"], projects: ["p-allowed"] },
          },
        },
      } as never,
      { mirrorToHost: false }
    )
    await getDb().messages.bulkPut([
      {
        id: "msg-public",
        sessionId: "sess-1",
        role: "user",
        createdAt: 1,
        parts: [{ type: "text", text: "public" }],
        metadata: { personalMarkVersion: 1 },
      },
      {
        id: "msg-personal",
        sessionId: "sess-1",
        role: "user",
        createdAt: 2,
        parts: [{ type: "text", text: "owner secret" }],
        metadata: {
          personalMarkVersion: 1,
          personalMarks: [{ person: { kind: "local-person" }, source: "test", markedAt: 2 }],
        },
      },
    ] as never)
    await getDb().memories.bulkPut([
      {
        id: "mem-allowed-public",
        scope: "workspace",
        projectId: "p-allowed",
        type: "semantic",
        text: "allowed workspace fact",
        tags: [],
        importance: 5,
        createdAt: 1,
        updatedAt: 10,
        lastAccessedAt: 10,
        accessCount: 0,
        version: 1,
        status: "active",
        pinned: false,
        provenance: "external",
        sourceMessageId: "msg-public",
      },
      {
        id: "mem-allowed-personal",
        scope: "workspace",
        projectId: "p-allowed",
        type: "semantic",
        text: "owner personal workspace fact",
        tags: [],
        importance: 5,
        createdAt: 1,
        updatedAt: 11,
        lastAccessedAt: 11,
        accessCount: 0,
        version: 1,
        status: "active",
        pinned: false,
        provenance: "user",
        sourceMessageId: "msg-personal",
      },
      {
        id: "mem-forbidden-project",
        scope: "workspace",
        projectId: "p-secret",
        type: "semantic",
        text: "other workspace fact",
        tags: [],
        importance: 5,
        createdAt: 1,
        updatedAt: 12,
        lastAccessedAt: 12,
        accessCount: 0,
        version: 1,
        status: "active",
        pinned: false,
        provenance: "external",
        sourceMessageId: "msg-public",
      },
    ])

    const deps = {
      getMemoryDek: async () => ({ profileId: "memory-shared", keyId: "dek-1", key }),
    }

    const coldMember = await readDexieDelta(
      "memories",
      0,
      1,
      deps,
      undefined,
      "member",
      "dev-restricted"
    )
    expect(coldMember.rows.map((r) => (r as { id: string }).id)).toEqual(["mem-allowed-public"])

    const coldOwner = await readDexieDelta(
      "memories",
      0,
      1,
      deps,
      undefined,
      "owner",
      "dev-restricted"
    )
    expect(coldOwner.rows.map((r) => (r as { id: string }).id).sort()).toEqual([
      "mem-allowed-personal",
      "mem-allowed-public",
    ])

    // Incremental pull: if a previously synced row changes into an unauthorized project,
    // incremental sync emits it in deleted_ids rather than leaking its envelope.
    await getDb().memories.update("mem-allowed-public", {
      projectId: "p-secret",
      updatedAt: 20,
    })
    const incremental = await readDexieDelta(
      "memories",
      15,
      1,
      deps,
      undefined,
      "member",
      "dev-restricted"
    )
    expect(incremental.rows).toEqual([])
    expect(incremental.deleted_ids).toContain("mem-allowed-public")
  })

  it("emits deleted_ids on incremental pull for an unrestricted member when older rows are personal or newly marked personal (N2)", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ])
    const { saveSettings } = await import("@/lib/db/settings")
    await saveSettings({ memory: { enabled: true } } as never, { mirrorToHost: false })
    await getDb().messages.bulkPut([
      {
        id: "msg-shared",
        sessionId: "sess-n2",
        role: "user",
        createdAt: 1,
        parts: [{ type: "text", text: "shared fact" }],
        metadata: { personalMarkVersion: 1 },
      },
      {
        id: "msg-marked-later",
        sessionId: "sess-n2",
        role: "user",
        createdAt: 2,
        parts: [{ type: "text", text: "became private" }],
        metadata: {
          personalMarkVersion: 1,
          personalMarks: [{ person: { kind: "local-person" }, source: "test", markedAt: 20 }],
        },
      },
    ] as never)
    await getDb().memories.bulkPut([
      {
        id: "mem-shared-old",
        scope: "workspace",
        projectId: "p1",
        type: "semantic",
        text: "shared workspace memory",
        tags: [],
        importance: 5,
        createdAt: 1,
        updatedAt: 5,
        lastAccessedAt: 5,
        accessCount: 0,
        version: 1,
        status: "active",
        pinned: false,
        provenance: "external",
        sourceMessageId: "msg-shared",
      },
      {
        id: "mem-personal-old",
        scope: "global",
        type: "semantic",
        text: "owner private fact synced before demotion",
        tags: [],
        importance: 5,
        createdAt: 1,
        updatedAt: 6,
        lastAccessedAt: 6,
        accessCount: 0,
        version: 1,
        status: "active",
        pinned: false,
        provenance: "user",
        sourceMessageId: "msg-marked-later",
      },
    ])

    const deps = {
      getMemoryDek: async () => ({ profileId: "memory-shared", keyId: "dek-1", key }),
    }
    // No principalGrants narrowing; since=10 is AFTER both rows' updatedAt (5, 6),
    // and the device already pulled as the member it still is.
    const { next_cursor } = await readDexieDelta(
      "memories",
      0,
      1,
      deps,
      undefined,
      "member",
      "dev-1"
    )
    const incremental = await readDexieDelta(
      "memories",
      10,
      1,
      deps,
      next_cursor,
      "member",
      "dev-1"
    )
    expect(incremental.rows).toEqual([])
    expect(incremental.deleted_ids).toContain("mem-personal-old")
    expect(incremental.deleted_ids).not.toContain("mem-shared-old")
  })

  it("returns characters whose updatedAt > since", async () => {
    const db = getDb()
    await db.characters.bulkPut([
      { id: "c1", name: "old", systemPrompt: "x", createdAt: 0, updatedAt: 5 } as never,
      { id: "c2", name: "new", systemPrompt: "x", createdAt: 0, updatedAt: 50 } as never,
      {
        id: "c3",
        name: "built-in",
        systemPrompt: "x",
        isBuiltIn: true,
        createdAt: 0,
        updatedAt: 60,
      } as never,
    ])
    const delta = await readDexieDelta("characters", 10)
    expect(delta.rows).toHaveLength(1)
    expect(delta.next_since).toBe(50)
    expect(delta.deleted_ids).toEqual([])
  })

  it("returns sessions whose updatedAt > since", async () => {
    const db = getDb()
    await db.sessions.bulkPut([
      { id: "s1", title: "old", kind: "direct", createdAt: 0, updatedAt: 1 } as never,
      {
        id: "s2",
        title: "new",
        kind: "direct",
        programmaticCreator: "plugin:example",
        agentTurnOwner: { kind: "bot", id: "lecturer-bot", key: "topic" },
        imAuthorityBinding: {
          platform: "lark",
          adapterId: "lark-1",
          conversationKey: "lark:lark-1:chat:topic",
          conversationRef: { platform: "lark", adapterId: "lark-1" },
        },
        createdAt: 0,
        updatedAt: 10,
      } as never,
    ])
    const delta = await readDexieDelta("sessions", 5)
    expect(delta.rows.map((r) => (r as { id: string }).id)).toEqual(["s2"])
    expect(delta.rows[0]).toMatchObject({
      programmaticCreator: "plugin:example",
      agentTurnOwner: { kind: "bot", id: "lecturer-bot", key: "topic" },
      imAuthorityBinding: { conversationKey: "lark:lark-1:chat:topic" },
    })
    expect(delta.rows[0]).not.toHaveProperty("platformBinding")
    expect(delta.rows[0]).not.toHaveProperty("platformConversationKey")
    expect(delta.next_since).toBe(10)
  })

  it("delivers the newest sessions in the first apply slice without dropping older sessions", async () => {
    await getDb().sessions.bulkPut(
      Array.from({ length: 1_000 }, (_, index) => ({
        id: `s-${String(index + 1).padStart(4, "0")}`,
        title: `Session ${index + 1}`,
        createdAt: index + 1,
        updatedAt: index + 1,
      }))
    )

    const delta = await readDexieDelta("sessions", 0, undefined, undefined, undefined, "owner")
    const timestamps = delta.rows.map((row) => (row as { updatedAt: number }).updatedAt)
    const firstSlice = timestamps.slice(0, 200)
    expect({
      rows: timestamps.length,
      firstSliceMin: Math.min(...firstSlice),
      firstSliceMax: Math.max(...firstSlice),
      nextSince: delta.next_since,
      hasMore: delta.has_more,
    }).toEqual({
      rows: 1_000,
      firstSliceMin: 801,
      firstSliceMax: 1_000,
      nextSince: 1_000,
      hasMore: false,
    })
    expect(timestamps).toEqual(Array.from({ length: 1_000 }, (_, index) => 1_000 - index))
  })

  it("keeps timestamp ties deterministic and advances past session tombstones", async () => {
    const db = getDb()
    await db.sessions.bulkPut([
      { id: "s-a", title: "A", createdAt: 1, updatedAt: 10 },
      { id: "s-c", title: "C", createdAt: 1, updatedAt: 10 },
      { id: "s-b", title: "B", createdAt: 1, updatedAt: 10 },
      { id: "s-old", title: "Old", createdAt: 1, updatedAt: 5 },
    ])
    await db.syncTombstones.put({ table: "sessions", id: "s-deleted", deletedAt: 20 })

    const delta = await readDexieDelta("sessions", 5)
    expect(delta.rows.map((row) => (row as { id: string }).id)).toEqual(["s-c", "s-b", "s-a"])
    expect(delta.next_since).toBe(20)
    expect(delta.deleted_ids).toEqual(["s-deleted"])
    expect((await readDexieDelta("sessions", delta.next_since)).rows).toEqual([])
  })

  it("never syncs a managed workspace's device-local filesystem paths", async () => {
    const db = getDb()
    await db.sessions.put({
      id: "s-managed",
      title: "Managed",
      kind: "direct",
      createdAt: 0,
      updatedAt: 10,
      executionContext: {
        location: "managedWorktree",
        workspaceBinding: { kind: "managed", workspaceId: "managed-workspace:s-managed" },
        managedWorkspace: { availability: "available", localRoot: "/Users/a/private" },
        projectId: "",
        projectRoot: "/Users/a/private",
        worktreePath: "/Users/a/private/.run",
        branch: "codex/private",
        taskWorkspace: { taskId: "task-workspace:s-managed", workspaceKey: "s-managed" },
      },
    } as never)

    const delta = await readDexieDelta("sessions", 0, undefined, undefined, undefined, "owner")
    const row = delta.rows[0] as Record<string, unknown>
    expect(row.executionContext).toEqual(
      expect.objectContaining({
        projectRoot: "",
        managedWorkspace: { availability: "missing-on-device" },
      })
    )
    expect(JSON.stringify(row)).not.toContain("/Users/a/private")
    expect(JSON.stringify(row)).not.toContain("codex/private")
  })

  it("includes embedded resource sessions in authenticated device sync without changing visibility", async () => {
    const db = getDb()
    await db.sessions.put({
      id: "resource-workbench:canvas:doc",
      title: "Canvas",
      kind: "resource-workbench",
      visibility: "embedded",
      surfaceBinding: { kind: "canvas-document", documentId: "doc" },
      createdAt: 1,
      updatedAt: 10,
    })
    const delta = await readDexieDelta("sessions", 0, undefined, undefined, undefined, "owner")
    expect(delta.rows).toContainEqual(
      expect.objectContaining({
        id: "resource-workbench:canvas:doc",
        kind: "resource-workbench",
        visibility: "embedded",
      })
    )
  })

  it("folds a cold-start message sync to the newest bounded page", async () => {
    const db = getDb()
    const rows = Array.from({ length: 750 }, (_, i) => ({
      id: `m${String(i).padStart(4, "0")}`,
      sessionId: "s",
      createdAt: i + 1,
      updatedAt: i + 1,
    })) as never[]
    await db.messages.bulkPut(rows)

    const delta = await readDexieDelta("messages", 0)
    expect(delta.rows).toHaveLength(500)
    const first = delta.rows[0] as { createdAt: number }
    const last = delta.rows[delta.rows.length - 1] as { createdAt: number }
    expect(first.createdAt).toBe(251)
    expect(last.createdAt).toBe(750)
    expect(delta.next_since).toBe(750)
    // Older rows are folded behind per-session on-demand hydration rather
    // than making the generic sync handler drain the whole database at boot.
    expect(delta.has_more).toBe(false)
  })

  it("uses createdAt as the cursor fallback for message rows without updatedAt", async () => {
    const db = getDb()
    await db.messages.put({
      id: "m-created-only",
      sessionId: "s",
      createdAt: 75,
    } as never)

    const delta = await readDexieDelta("messages", 0)

    expect(delta.rows.map((row) => (row as { id: string }).id)).toEqual(["m-created-only"])
    expect(delta.next_since).toBe(75)
  })

  it("sets has_more for a full incremental page", async () => {
    const db = getDb()
    const rows = Array.from({ length: 600 }, (_, i) => ({
      id: `m${String(i).padStart(4, "0")}`,
      sessionId: "s",
      createdAt: i + 1,
      updatedAt: i + 1,
    })) as never[]
    await db.messages.bulkPut(rows)

    const delta = await readDexieDelta("messages", 50)
    expect(delta.rows).toHaveLength(500)
    expect(delta.has_more).toBe(true)
  })

  it("syncs an existing message update without changing its createdAt", async () => {
    const db = getDb()
    await db.messages.put({
      id: "edited",
      sessionId: "s",
      createdAt: 100,
      parts: [{ type: "text", text: "partial" }],
    } as never)
    const first = await readDexieDelta("messages", 0, undefined, undefined, "")
    await db.messages.update("edited", { parts: [{ type: "text", text: "complete" }] })
    const second = await readDexieDelta(
      "messages",
      first.next_since,
      undefined,
      undefined,
      first.next_cursor
    )
    expect(second.rows).toMatchObject([
      { id: "edited", createdAt: 100, parts: [{ text: "complete" }] },
    ])
    const empty = await readDexieDelta(
      "messages",
      second.next_since,
      undefined,
      undefined,
      second.next_cursor
    )
    expect(empty.rows).toEqual([])
  })

  it("upgrades a creation-time cursor by catching up every existing message once", async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 505 }, (_, i) => ({
        id: `old-${i}`,
        sessionId: "s",
        createdAt: 1,
      })) as never[]
    )
    const legacy = JSON.stringify({
      version: 1,
      table: "messages",
      at: 999,
      id: "old-z",
      deletedAt: 999,
    })
    const first = await readDexieDelta("messages", 999, undefined, undefined, legacy)
    expect(first.rows).toHaveLength(500)
    expect(JSON.parse(first.next_cursor!)).toMatchObject({ version: 2 })
    const next = await readDexieDelta(
      "messages",
      first.next_since,
      undefined,
      undefined,
      first.next_cursor
    )
    expect(next.rows).toHaveLength(5)
    expect(next.has_more).toBe(false)
  })

  it("drains timestamp ties in bounded pages and then returns an empty delta", async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 600 }, (_, i) => ({
        id: `tie-${String(i).padStart(4, "0")}`,
        sessionId: "s",
        createdAt: 100,
      })) as never[]
    )
    const first = await readDexieDelta("messages", 1, undefined, undefined, "")
    expect(first.rows).toHaveLength(500)
    expect(first.has_more).toBe(true)
    const second = await readDexieDelta(
      "messages",
      first.next_since,
      undefined,
      undefined,
      first.next_cursor
    )
    expect(second.rows).toHaveLength(100)
    expect(second.has_more).toBe(false)
    expect(
      new Set([...first.rows, ...second.rows].map((row) => (row as { id: string }).id)).size
    ).toBe(600)
    const empty = await readDexieDelta(
      "messages",
      second.next_since,
      undefined,
      undefined,
      second.next_cursor
    )
    expect(empty.rows).toEqual([])
  })

  it("keeps a newer deletion watermark from skipping an unsent message page", async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 600 }, (_, i) => ({
        id: `message-${i}`,
        sessionId: "s",
        createdAt: 100 + i,
      })) as never[]
    )
    await getDb().syncTombstones.put({ table: "messages", id: "deleted", deletedAt: 10_000 })
    const first = await readDexieDelta("messages", 1, undefined, undefined, "")
    const second = await readDexieDelta(
      "messages",
      first.next_since,
      undefined,
      undefined,
      first.next_cursor
    )
    expect(first.rows.length + second.rows.length).toBe(600)
    expect([...first.deleted_ids, ...second.deleted_ids]).toEqual(["deleted"])
    expect(second.has_more).toBe(false)
  })

  it.each([
    ["executionRuns", 200, "updatedAt"],
    ["workflowRuns", 200, "startedAt"],
    ["connectorHeartbeats", 500, "at"],
  ] as const)(
    "paginates %s timestamp ties independently of newer tombstones",
    async (table, size, stamp) => {
      await getDb()
        .table(table)
        .bulkPut(
          Array.from({ length: size + 5 }, (_, i) => ({
            id: `row-${String(i).padStart(4, "0")}`,
            [stamp]: 100,
          }))
        )
      await getDb().syncTombstones.put({ table, id: "removed", deletedAt: 1000 })
      const first = await readDexieDelta(table, 1, undefined, undefined, "")
      const second = await readDexieDelta(
        table,
        first.next_since,
        undefined,
        undefined,
        first.next_cursor
      )
      expect(first.rows).toHaveLength(size)
      expect(second.rows).toHaveLength(5)
      expect(second.deleted_ids).toEqual([])
      expect(second.has_more).toBe(false)
    }
  )

  // Every synced table whose deletions travel as tombstones, so a new one is
  // covered by declaring it.
  const TOMBSTONED = (Object.keys(COMPANION_SYNC_DELETE_STRATEGY) as SyncableTable[]).filter(
    (table) => COMPANION_SYNC_DELETE_STRATEGY[table] === "tombstoned"
  )

  /** A row with every field any table's reader cursors on or projects. */
  function doomedRow(table: SyncableTable, at: number) {
    const key = getDb().table(SYNC_TABLE_SOURCES[table]).schema.primKey.keyPath as string
    return {
      ...{ id: "doomed", sessionId: "s", createdAt: at, updatedAt: at, importedAt: at, ts: at, at },
      ...{ startedAt: at, lastSeenAt: at, lastReadAt: at, lastAccessedAt: at },
      ...{ request: {}, envelope: {}, parts: [], text: "note", type: "semantic", scope: "global" },
      ...{ status: "active", tags: [], importance: 5, accessCount: 0, version: 1 },
      [key]: "doomed",
    }
  }

  async function pullerOf(table: SyncableTable) {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ])
    const deps = {
      getMemoryDek: async () => ({ profileId: "memory-shared", keyId: "dek-1", key }),
    }
    return (since: number, cursor?: string) => readDexieDelta(table, since, 1, deps, cursor)
  }

  it.each(TOMBSTONED.flatMap((table) => [[table, "first"] as const, [table, "next"] as const]))(
    "delivers a %s delete that lands while a %s pull reads the rows (S05)",
    async (table, pullKind) => {
      const db = getDb()
      const store = db.table(SYNC_TABLE_SOURCES[table])
      const at = Date.now() - 1_000
      await store.put(doomedRow(table, at))
      const pull = await pullerOf(table)
      let deleted: Promise<void> | undefined
      const onRead = (row: unknown) => {
        deleted ??= Dexie.ignoreTransaction(() =>
          db.transaction("rw", store, db.syncTombstones, async () => {
            await store.delete("doomed")
            await db.syncTombstones.put({ table, id: "doomed", deletedAt: at + 50 })
          })
        )
        return row
      }
      store.hook("reading", onRead)
      const since = pullKind === "first" ? 0 : at - 1
      let first
      try {
        first = await pull(since)
        await deleted
      } finally {
        store.hook("reading").unsubscribe(onRead)
      }
      expect(deleted).toBeDefined()
      expect(await store.get("doomed")).toBeUndefined()
      const next = await pull(first.next_since, first.next_cursor)
      expect([...first.deleted_ids, ...next.deleted_ids]).toContain("doomed")
    }
  )

  // The other half of the race: the deletion's later stamp must not carry the
  // cursor past a row written between the two reads. A memory first pull reads
  // its cut before the walk, so its walk starts at the second row read.
  it.each([
    ["issues", "first", 1],
    ["issues", "next", 1],
    ["labels", "first", 1],
    ["memories", "first", 1],
    ["memories", "first", 2],
    ["memories", "next", 1],
  ] as const)(
    "sends a %s row rewritten while a %s pull reads, whatever is deleted after it (S05, read %i)",
    async (table, pullKind, atRead) => {
      const db = getDb()
      const store = db.table(SYNC_TABLE_SOURCES[table])
      const at = Date.now() - 1_000
      await store.bulkPut([
        { ...doomedRow(table, at), id: "edited" },
        { ...doomedRow(table, at + 1), id: "doomed" },
      ])
      const pull = await pullerOf(table)
      let reads = 0
      let written: Promise<void> | undefined
      const onRead = (row: unknown) => {
        if (++reads === atRead) {
          written = Dexie.ignoreTransaction(() =>
            db.transaction("rw", store, db.syncTombstones, async () => {
              await store.put({ ...doomedRow(table, at + 20), id: "edited" })
              await store.delete("doomed")
              await db.syncTombstones.put({ table, id: "doomed", deletedAt: at + 50 })
            })
          )
        }
        return row
      }
      store.hook("reading", onRead)
      let first
      try {
        first = await pull(pullKind === "first" ? 0 : at - 1)
        await written
      } finally {
        store.hook("reading").unsubscribe(onRead)
      }
      expect(written).toBeDefined()
      const next = await pull(first.next_since, first.next_cursor)
      const stamps = [...first.rows, ...next.rows]
        .filter((row) => (row as { id: string }).id === "edited")
        .map((row) => (row as { updatedAt: number }).updatedAt)
      expect(stamps.at(-1)).toBe(at + 20)
      expect([...first.deleted_ids, ...next.deleted_ids]).toContain("doomed")
    }
  )

  it("pages a first issue pull and resumes it from any page (S09)", async () => {
    const total = 1_501
    await getDb().issues.clear()
    await getDb().issues.bulkPut(
      Array.from({ length: total }, (_, i) => ({
        id: `issue-${i}`,
        title: `Issue ${i}`,
        createdAt: 1,
        // Three share each instant, so a page boundary always meets a tie.
        updatedAt: 1 + Math.floor(i / 3),
      })) as never
    )
    const seen: string[] = []
    for (let since = 0; ;) {
      const page = await readDexieDelta("issues", since)
      expect(page.rows.length).toBeLessThanOrEqual(500)
      seen.push(...page.rows.map((row) => (row as { id: string }).id))
      if (!page.has_more) break
      since = page.next_since
    }
    expect(seen).toHaveLength(total)
    expect(new Set(seen).size).toBe(total)
  })

  it("sends connector instances in one response, which an older desktop reads as all of them", async () => {
    await getDb().adapterInstances.bulkPut(
      Array.from({ length: 600 }, (_, i) => ({ id: `cai_${i}`, updatedAt: i + 1 })) as never
    )
    const delta = await readDexieDelta("adapterInstances", 0)
    expect(delta.rows).toHaveLength(600)
    expect(delta.has_more).toBe(false)
  })

  it("catches older remote sessions while upgrading a numeric watermark", async () => {
    await getDb().sessions.put({ id: "behind", title: "Plan", createdAt: 1, updatedAt: 50 })
    const first = await readDexieDelta("sessions", 100)
    const next = await readDexieDelta(
      "sessions",
      first.next_since,
      undefined,
      undefined,
      first.next_cursor
    )
    expect([...first.rows, ...next.rows]).toContainEqual(expect.objectContaining({ id: "behind" }))
  })

  it.each([
    ["goals", "chatGoals"],
    ["plans", "agentPlans"],
    ["projects", "projects"],
    ["sessions", "sessions"],
  ] as const)(
    "sends a restored %s row even when its saved timestamp predates the pull",
    async (table, local) => {
      const db = getDb()
      await db.syncTombstones.bulkPut([
        { table, id: "restored", deletedAt: 150 },
        { table, id: "missing", deletedAt: 151 },
      ])
      await db.table(local).put({
        id: "restored",
        title: "from-backup",
        createdAt: 1,
        updatedAt: 50,
        lastAccessedAt: 50,
      })
      try {
        const delta = await readDexieDelta(table, 100)
        expect(delta.deleted_ids).toEqual(["missing"])
        expect(delta.rows).toContainEqual(
          expect.objectContaining({ id: "restored", updatedAt: 50 })
        )
        expect(delta.next_since).toBe(151)
      } finally {
        await db.table(local).delete("restored")
      }
    }
  )

  it.each(["sessions", "executionRuns"] as const)(
    "does not acknowledge earlier or tied deletions during a numeric %s cursor upgrade",
    async (table) => {
      const db = getDb()
      // Markers retained from a pre-v277 client have no syncRevision index entry.
      await db.transaction("rw", db.syncTombstones, (tx) => {
        tx.idbtrans.objectStore("syncTombstones").put({ table, id: "behind", deletedAt: 50 })
      })
      await db.syncTombstones.bulkPut([
        { table, id: "tied", deletedAt: 100 },
        { table, id: "recreated", deletedAt: 100 },
      ])
      await db.table(table).put({ id: "recreated", createdAt: 1, updatedAt: 50, title: "active" })
      const first = await readDexieDelta(
        table,
        100,
        undefined,
        undefined,
        table === "sessions" ? undefined : ""
      )
      const next = await readDexieDelta(
        table,
        first.next_since,
        undefined,
        undefined,
        first.next_cursor
      )
      expect([...first.deleted_ids, ...next.deleted_ids].sort()).toEqual(["behind", "tied"])
      const settled = await readDexieDelta(
        table,
        next.next_since,
        undefined,
        undefined,
        next.next_cursor
      )
      expect(settled.deleted_ids).toEqual([])
    }
  )

  it("sends a late smaller execution run at the same timestamp once", async () => {
    const db = getDb()
    await db.executionRuns.put({ id: "z", updatedAt: 100 } as never)
    const first = await readDexieDelta("executionRuns", 0, undefined, undefined, "")
    await db.executionRuns.put({ id: "a", updatedAt: 100 } as never)
    const next = await readDexieDelta(
      "executionRuns",
      first.next_since,
      undefined,
      undefined,
      first.next_cursor
    )
    expect(next.rows).toEqual([{ id: "a", updatedAt: 100 }])
    expect(
      (
        await readDexieDelta(
          "executionRuns",
          next.next_since,
          undefined,
          undefined,
          next.next_cursor
        )
      ).rows
    ).toEqual([])
  })

  it("replays a late run behind an unfinished legacy walk and resumes the saved page", async () => {
    const db = getDb()
    await db.executionRuns.bulkPut(
      Array.from({ length: 201 }, (_, i) => ({ id: `z${i}`, updatedAt: 50 })) as never[]
    )
    const legacy = JSON.stringify({
      table: "executionRuns",
      version: 1,
      at: 51,
      id: "z",
      deletedAt: 0,
    })
    const first = await readDexieDelta("executionRuns", 51, undefined, undefined, legacy)
    expect(first.rows).toHaveLength(200)
    expect(Object.keys(first.rows[0] as object)).not.toContain("syncRevision")
    await db.executionRuns.put({ id: "a", updatedAt: 10 } as never)
    await db.executionRuns.put({ id: "after", updatedAt: 80 } as never)
    const resume = () =>
      readDexieDelta("executionRuns", first.next_since, undefined, undefined, first.next_cursor)
    const last = await resume()
    expect(await resume()).toEqual(last)
    expect(last.rows).toHaveLength(1)
    expect(last.has_more).toBe(true)
    const replay = await readDexieDelta(
      "executionRuns",
      last.next_since,
      undefined,
      undefined,
      last.next_cursor
    )
    expect(replay.rows).toEqual([
      { id: "a", updatedAt: 10 },
      { id: "after", updatedAt: 80 },
    ])
    expect(replay.has_more).toBe(false)
  })

  it("keeps a failed deletion page available when the row cursor advances", async () => {
    const db = getDb()
    await db.syncTombstones.put({ table: "executionRuns", id: "gone", deletedAt: 2 })
    await db.executionRuns.put({ id: "z", updatedAt: 100 } as never)
    mockTombstoneRead.hook = async () => {
      throw new Error("injected read failure")
    }
    const first = await readDexieDelta("executionRuns", 0, undefined, undefined, "")
    expect(first.deleted_ids).toEqual([])
    expect(first.next_since).toBe(100)
    expect(first.has_more).toBe(true)
    const second = await readDexieDelta(
      "executionRuns",
      first.next_since,
      undefined,
      undefined,
      first.next_cursor
    )
    expect(second.deleted_ids).toEqual(["gone"])
    mockTombstoneRead.hook = async () => {
      throw new Error("stable cursor read failed")
    }
    await expect(
      readDexieDelta("executionRuns", second.next_since, undefined, undefined, second.next_cursor)
    ).rejects.toThrow("stable cursor read failed")
  })

  it("bounds deletion pages and resumes across same-time late writes without rereading an exhausted bucket", async () => {
    const db = getDb()
    const ids = Array.from({ length: 2200 }, (_, i) => String(i + 1000))
    await db.syncTombstones.bulkPut(
      ids.map((id) => ({ table: "executionRuns" as const, id, deletedAt: 1000 }))
    )
    let delta = await readDexieDelta("executionRuns", 0, undefined, undefined, "")
    expect(delta.has_more).toBe(true)
    expect(delta.deleted_ids.length).toBeLessThanOrEqual(500)
    const received = [...delta.deleted_ids]
    await db.syncTombstones.put({ table: "executionRuns", id: "0001", deletedAt: 1000 })
    const next = () =>
      readDexieDelta("executionRuns", delta.next_since, undefined, undefined, delta.next_cursor)
    for (let i = 0; i < 10 && delta.has_more; i++) {
      delta = await next()
      expect(delta.deleted_ids.length).toBeLessThanOrEqual(500)
      received.push(...delta.deleted_ids)
    }
    expect(delta.has_more).toBe(false)
    expect(received.sort()).toEqual(["0001", ...ids])
    const spy = jest.fn()
    const onRead = (row: unknown) => {
      spy()
      return row
    }
    db.syncTombstones.hook("reading", onRead)
    try {
      expect((await next()).deleted_ids).toEqual([])
      expect(spy).not.toHaveBeenCalled()
    } finally {
      db.syncTombstones.hook("reading").unsubscribe(onRead)
    }
  })

  it("sends a deletion recorded in the millisecond the last pull ended on (F26)", async () => {
    const db = getDb()
    await db.syncTombstones.put({ table: "executionRuns", id: "first", deletedAt: 1000 })
    const first = await readDexieDelta("executionRuns", 1, undefined, undefined, "")
    expect(first.deleted_ids).toEqual(["first"])
    // Same millisecond, recorded after that pull; and a row the first
    // deletion named is live again by now.
    await db.syncTombstones.put({ table: "executionRuns", id: "second", deletedAt: 1000 })
    await db.executionRuns.put({ id: "first", kind: "chat", status: "done", updatedAt: 5 } as never)
    const second = await readDexieDelta(
      "executionRuns",
      first.next_since,
      undefined,
      undefined,
      first.next_cursor
    )
    expect(second.deleted_ids).toEqual(["second"])
    const settled = await readDexieDelta(
      "executionRuns",
      second.next_since,
      undefined,
      undefined,
      second.next_cursor
    )
    expect(settled.deleted_ids).toEqual([])
  })

  it("keeps the old exclusive rule for a cursor without a boundary digest", async () => {
    await getDb().syncTombstones.put({ table: "executionRuns", id: "sent", deletedAt: 1000 })
    const legacyCursor = JSON.stringify({
      version: 1,
      table: "executionRuns",
      at: 1,
      id: "",
      deletedAt: 1000,
    })
    const delta = await readDexieDelta("executionRuns", 1, undefined, undefined, legacyCursor)
    expect(delta.deleted_ids).toEqual([])
    expect(JSON.parse(delta.next_cursor!)).toMatchObject({
      deletedAt: 1000,
      deletedDigest: expect.any(String),
    })
  })

  it("never loses a deletion that lands while the pull is reading (F26)", async () => {
    const db = getDb()
    await db.executionRuns.put({
      id: "doomed",
      kind: "chat",
      status: "done",
      updatedAt: 50,
    } as never)
    const client = new Map<string, unknown>([["doomed", {}]])
    const apply = (delta: Awaited<ReturnType<typeof readDexieDelta>>) => {
      for (const row of delta.rows) client.set((row as { id: string }).id, row)
      for (const id of delta.deleted_ids) client.delete(id)
    }
    mockTombstoneRead.hook = async () => {
      await db.executionRuns.delete("doomed")
      await db.syncTombstones.put({ table: "executionRuns", id: "doomed", deletedAt: 2000 })
    }
    const first = await readDexieDelta("executionRuns", 10, undefined, undefined, "")
    apply(first)
    apply(
      await readDexieDelta(
        "executionRuns",
        first.next_since,
        undefined,
        undefined,
        first.next_cursor
      )
    )
    expect(client.has("doomed")).toBe(false)
  })

  it("keeps legacy message clients complete across ties and interleaved deletions", async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 600 }, (_, i) => ({
        id: `legacy-${i}`,
        sessionId: "s",
        createdAt: 100,
      })) as never[]
    )
    const tied = await readDexieDelta("messages", 1)
    expect(tied.rows).toHaveLength(600)
    expect((await readDexieDelta("messages", tied.next_since)).rows).toEqual([])
    await getDb().messages.clear()
    await getDb().messages.bulkPut(
      Array.from({ length: 600 }, (_, i) => ({
        id: `legacy-${i}`,
        sessionId: "s",
        createdAt: 100 + i,
      })) as never[]
    )
    await getDb().syncTombstones.put({ table: "messages", id: "removed", deletedAt: 1000 })
    const first = await readDexieDelta("messages", 1)
    const second = await readDexieDelta("messages", first.next_since)
    expect(first.rows.length + second.rows.length).toBe(600)
    expect(first.deleted_ids).toEqual([])
    expect(second.deleted_ids).toEqual(["removed"])
  })

  it.each([
    "not-json",
    "null",
    '{"version":2}',
    '{"version":1,"table":"sessions","at":1,"id":"a","deletedAt":1}',
  ])("rejects invalid or foreign paging cursors: %s", async (cursor) => {
    await expect(readDexieDelta("messages", 1, undefined, undefined, cursor)).rejects.toThrow(
      "invalid sync cursor"
    )
  })

  it("returns a durable cursor for the bounded cold-start tail", async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 750 }, (_, i) => ({
        id: `cold-${i}`,
        sessionId: "s",
        createdAt: i + 1,
      })) as never[]
    )
    const first = await readDexieDelta("messages", 0, undefined, undefined, "")
    expect(first.rows).toHaveLength(500)
    expect(first.has_more).toBe(false)
    const unchanged = await readDexieDelta(
      "messages",
      first.next_since,
      undefined,
      undefined,
      first.next_cursor
    )
    expect(unchanged.rows).toEqual([])
  })

  describe("a page has to fit one WebRTC message (P01)", () => {
    type Sent = { id: string; createdAt: number }
    const RTC_LIMIT = 1024 * 1024
    // 768 characters of three bytes each: 2,304 bytes a row counts as 768 units.
    const text = "\u4e2d".repeat(768)
    const message = (id: string, createdAt: number, body = text) => ({
      id,
      sessionId: "s",
      createdAt,
      parts: [{ type: "text", text: body }],
    })

    async function pull(table: string, from: { since: number; cursor: string }) {
      const pages: Awaited<ReturnType<typeof readDexieDelta>>[] = []
      for (let { since, cursor } = from; ;) {
        const page = await readDexieDelta(table, since, undefined, undefined, cursor)
        expect(new TextEncoder().encode(JSON.stringify(page)).byteLength).toBeLessThan(RTC_LIMIT)
        if (page.has_more) expect(page.next_cursor).not.toBe(cursor)
        pages.push(page)
        since = page.next_since
        cursor = page.next_cursor!
        if (!page.has_more) return { pages, end: { since, cursor } }
        expect(pages.length).toBeLessThan(50)
      }
    }
    const ids = (pages: Awaited<ReturnType<typeof readDexieDelta>>[]) =>
      pages.flatMap((page) => page.rows.map((row) => (row as Sent).id))

    it("sends the whole cold tail, newest page first, then goes on by revision", async () => {
      await getDb().messages.bulkPut(
        Array.from({ length: 600 }, (_, i) =>
          message(`m${String(i).padStart(3, "0")}`, Math.floor(i / 7) + 1)
        ) as never[]
      )
      const cold = await pull("messages", { since: 0, cursor: "" })
      expect(cold.pages.length).toBeGreaterThan(1)
      expect(new Set(ids(cold.pages)).size).toBe(500)
      expect(ids(cold.pages)).toHaveLength(500)
      expect(ids(cold.pages).sort()[0]).toBe("m100")
      expect((cold.pages[0].rows.at(-1) as Sent).id).toBe("m599")
      // No page may hand out a creation time as the numeric position.
      const revision = (await getDb().messageSyncClock.get("singleton"))!.revision
      expect(cold.pages.map((page) => page.next_since)).toEqual(cold.pages.map(() => revision))

      await getDb().messages.update("m000", { parts: [{ type: "text", text: "edited" }] })
      expect(ids((await pull("messages", cold.end)).pages)).toEqual(["m000"])
    })

    it("delivers what changed while the cold tail was being sent", async () => {
      const db = getDb()
      await db.messages.bulkPut(
        Array.from({ length: 500 }, (_, i) =>
          message(`m${String(i).padStart(3, "0")}`, i + 1)
        ) as never[]
      )
      const first = await readDexieDelta("messages", 0, undefined, undefined, "")
      expect(first.has_more).toBe(true)
      await db.messages.update("m499", { parts: [{ type: "text", text: "edited" }] })
      await db.messages.put(message("late", 1, "late") as never)
      await db.messages.delete("m000")
      await db.syncTombstones.put({ table: "messages", id: "m000", deletedAt: 5_000 })
      const rest = await pull("messages", { since: first.next_since, cursor: first.next_cursor! })
      expect(ids(rest.pages)).toEqual(expect.arrayContaining(["m001", "m499", "late"]))
      expect(ids(rest.pages)).not.toContain("m000")
      expect(rest.pages.flatMap((page) => page.deleted_ids)).toContain("m000")
    })

    it("cuts an incremental page by bytes and loses nothing", async () => {
      const start = await pull("messages", { since: 0, cursor: "" })
      await getDb().messages.bulkPut(
        Array.from({ length: 500 }, (_, i) => message(`m${i}`, 9)) as never[]
      )
      const next = await pull("messages", start.end)
      expect(next.pages.length).toBeGreaterThan(1)
      expect(new Set(ids(next.pages)).size).toBe(500)
      expect(ids(next.pages)).toHaveLength(500)
    })

    it("sends a row over the budget by itself and goes on past it", async () => {
      const start = await pull("messages", { since: 0, cursor: "" })
      await getDb().messages.bulkPut([
        message("before", 1, "a"),
        message("huge", 2, "x".repeat(700 * 1024)),
        message("after", 3, "b"),
      ] as never[])
      const next = await pull("messages", start.end)
      expect(next.pages.map((page) => page.rows.map((row) => (row as Sent).id))).toEqual([
        ["before"],
        ["huge"],
        ["after"],
      ])
    })

    it("bounds the one answer an older client gets for a cold start", async () => {
      await getDb().messages.bulkPut(
        Array.from({ length: 500 }, (_, i) =>
          message(`m${String(i).padStart(3, "0")}`, i + 1)
        ) as never[]
      )
      const delta = await readDexieDelta("messages", 0)
      expect(JSON.stringify(delta).length).toBeLessThan(RTC_LIMIT)
      expect((delta.rows.at(-1) as Sent).id).toBe("m499")
      expect(delta.next_since).toBe(500)
    })

    it.each([
      [
        "sessions",
        (id: string, i: number) => ({
          id,
          title: id,
          kind: "direct",
          createdAt: i,
          updatedAt: i,
          scratchpad: "x".repeat(8 * 1024),
        }),
      ],
      [
        "workflowRuns",
        (id: string) => ({
          id,
          workflowId: "w",
          status: "succeeded",
          startedAt: Date.now(),
          completedAt: Date.now(),
          workflowSnapshot: { note: "x".repeat(8 * 1024) },
        }),
      ],
    ])("bounds %s the same way", async (table, row) => {
      await getDb()
        .table(table)
        .bulkPut(
          Array.from({ length: 150 }, (_, i) => row(`r${String(i).padStart(3, "0")}`, i + 1))
        )
      const { pages } = await pull(table, { since: 0, cursor: "" })
      expect(pages.length).toBeGreaterThan(1)
      expect([...new Set(ids(pages))]).toHaveLength(150)
    })

    it("refuses a tail position without the clock it was read at", async () => {
      const cursor = JSON.stringify({
        version: 1,
        table: "messages",
        at: 1,
        id: "m",
        deletedAt: 0,
        tail: 3,
      })
      await expect(readDexieDelta("messages", 1, undefined, undefined, cursor)).rejects.toThrow(
        "invalid sync cursor"
      )
    })
  })

  it("surfaces tombstones as deleted_ids and folds deletedAt into next_since", async () => {
    const db = getDb()
    await db.sessions.bulkPut([
      { id: "s1", title: "live", kind: "direct", createdAt: 0, updatedAt: 5 } as never,
    ])
    await db.syncTombstones.bulkPut([
      { table: "sessions", id: "sGone", deletedAt: 80 },
      { table: "sessions", id: "sOld", deletedAt: 1 }, // before the cursor
      { table: "messages", id: "mGone", deletedAt: 90 }, // other table
    ])
    const delta = await readDexieDelta("sessions", 2)
    expect(delta.rows.map((r) => (r as { id: string }).id)).toEqual(["s1"])
    expect(delta.deleted_ids).toEqual(["sGone"])
    // next_since = max(maxUpdatedAt=5, maxDeletedAt=80)
    expect(delta.next_since).toBe(80)
  })

  it("returns conversationOverrides whose updatedAt > since", async () => {
    const db = getDb()
    await db.conversationOverrides.bulkPut([
      { id: "o1", conversationKey: "k1", updatedAt: 3 } as never,
      { id: "o2", conversationKey: "k2", updatedAt: 30 } as never,
    ])
    const delta = await readDexieDelta("conversationOverrides", 10)
    expect(delta.rows.map((r) => (r as { id: string }).id)).toEqual(["o2"])
    expect(delta.next_since).toBe(30)
  })

  it("returns chatTemplates whose updatedAt > since and ignores usage-only writes", async () => {
    const db = getDb()
    // Cleared here rather than in the shared beforeEach: this is the only
    // suite that touches the table.
    await db.chatTemplates.clear()
    await db.chatTemplates.bulkPut([
      {
        id: "tpl_old",
        name: "Old",
        body: "a",
        revision: 1,
        usageCount: 0,
        createdAt: 0,
        updatedAt: 3,
      } as never,
      {
        id: "tpl_new",
        name: "New",
        body: "b",
        revision: 1,
        usageCount: 0,
        createdAt: 0,
        updatedAt: 30,
      } as never,
    ])

    const delta = await readDexieDelta("chatTemplates", 10)
    expect(delta.rows.map((r) => (r as { id: string }).id)).toEqual(["tpl_new"])
    expect(delta.next_since).toBe(30)

    // `recordChatTemplateUse` rewrites the row without touching `updatedAt`.
    // That is what keeps a per-send counter off the wire, so a pull at the
    // settled cursor has to stay empty afterwards.
    await db.chatTemplates.put({
      id: "tpl_new",
      name: "New",
      body: "b",
      revision: 1,
      usageCount: 7,
      lastUsedAt: 900,
      createdAt: 0,
      updatedAt: 30,
    } as never)
    await expect(readDexieDelta("chatTemplates", 30)).resolves.toMatchObject({
      rows: [],
      deleted_ids: [],
      next_since: 30,
    })
  })

  it("emits the settings singleton on first pull and re-emits after a change", async () => {
    const db = getDb()
    await db.settings.put({ id: "singleton", theme: "dark", updatedAt: 100 } as never)

    // First pull (since 0) always warms the cache.
    const first = await readDexieDelta("settings", 0)
    expect(first.rows).toHaveLength(1)
    expect(first.next_since).toBe(100)

    // A pull at the current cursor returns nothing…
    const steady = await readDexieDelta("settings", 100)
    expect(steady.rows).toHaveLength(0)

    // …until the row changes (new updatedAt), then it re-emits.
    await db.settings.put({ id: "singleton", theme: "light", updatedAt: 150 } as never)
    const afterChange = await readDexieDelta("settings", 100)
    expect(afterChange.rows).toHaveLength(1)
    expect(afterChange.next_since).toBe(150)
  })

  it("sends a cleared mirrored key as null so the client drops it too", async () => {
    // JSON has no `undefined`: a key the Host cleared used to be left out, and
    // the client kept its old value after receiving a valid newer row.
    await getDb().settings.put({ id: "singleton", theme: "dark", updatedAt: 100 } as never)
    const row = (await readDexieDelta("settings", 0)).rows[0] as Record<string, unknown>
    expect(row.theme).toBe("dark")
    expect(row).toHaveProperty("colorTheme", null)
    expect(JSON.parse(JSON.stringify(row))).toHaveProperty("colorTheme", null)
  })

  it("mirrors host-provisioned TURN credentials without exposing the provider secret", async () => {
    const db = getDb()
    await db.settings.put({
      id: "singleton",
      updatedAt: 100,
      turnServers: [{ urls: "turn:static.example", username: "static", credential: "safe" }],
      turnProvider: {
        kind: "cloudflare-calls",
        cloudflareKeyId: "provider-key",
        secretRef: "kr:host-only-secret",
      },
    } as never)
    publishProvisionedTurnServers(
      [{ urls: "turn:ephemeral.example", username: "ephemeral", credential: "short-lived" }],
      200
    )

    const delta = await readDexieDelta("settings", 100)
    const row = delta.rows[0] as Record<string, unknown>

    expect(row.turnServers).toEqual([
      { urls: "turn:static.example", username: "static", credential: "safe" },
      { urls: "turn:ephemeral.example", username: "ephemeral", credential: "short-lived" },
    ])
    expect(row).not.toHaveProperty("turnProvider")
    expect(delta.next_since).toBe(200)
    expect(JSON.stringify(row)).not.toContain("host-only-secret")
  })

  it("never puts host credentials on the wire with the settings singleton", async () => {
    // The client only *applies* the mirrored subset, which made emitting the
    // whole row look harmless — but the row had already crossed the wire, so
    // every paired device received the host's provider credentials. Redaction
    // has to happen here, at the source: a client cannot un-receive a secret.
    const db = getDb()
    await db.settings.put({
      id: "singleton",
      updatedAt: 100,
      theme: "dark",
      signalingUrl: "wss://self-hosted.example/signaling",
      apiKey: "sk-ant-secret",
      apiBaseUrl: "https://internal.example",
      providerSettings: { openai: { apiKey: "sk-openai-secret" } },
      customProviders: [{ id: "p1", apiKey: "sk-custom-secret" }],
      searchProviders: { tavily: { apiKey: "tvly-secret" } },
      skillsShToken: "skills-secret",
      webdavSync: { url: "https://dav.example", password: "dav-secret" },
      networkProxy: { mode: "manual", username: "u", password: "proxy-secret" },
      defaultWorkingDir: "/Users/someone/private",
      modelMappings: [{ alias: "fast", providers: [{ providerId: "p1", modelId: "m" }] }],
    } as never)

    const delta = await readDexieDelta("settings", 0)
    const row = delta.rows[0] as Record<string, unknown>

    // Mirrored fields still arrive — including the transport config the phone
    // needs to reach a self-hosted signaling server.
    expect(row.theme).toBe("dark")
    expect(row.signalingUrl).toBe("wss://self-hosted.example/signaling")
    // An alias names a provider without carrying anything of it.
    expect(row.modelMappings).toEqual([
      { alias: "fast", providers: [{ providerId: "p1", modelId: "m" }] },
    ])
    // Envelope fields the client keys and cursors on.
    expect(row.id).toBe("singleton")
    expect(row.updatedAt).toBe(100)

    for (const secret of [
      "apiKey",
      "apiBaseUrl",
      "providerSettings",
      "customProviders",
      "searchProviders",
      "skillsShToken",
      "webdavSync",
      "networkProxy",
      "defaultWorkingDir",
    ]) {
      expect(row).not.toHaveProperty(secret)
    }
    // Belt and braces: no secret value survives anywhere in the payload.
    expect(JSON.stringify(delta)).not.toMatch(/secret|private/)
  })

  it("filters skills by updatedAt", async () => {
    const db = getDb()
    await db.skills.bulkPut([
      { id: "k0", name: "missing", createdAt: 0 } as never,
      { id: "k1", name: "a", createdAt: 0, updatedAt: 0 } as never,
      { id: "k2", name: "b", createdAt: 0, updatedAt: 100 } as never,
    ])
    const delta = await readDexieDelta("skills", 50)
    expect(delta.rows).toHaveLength(1)
    expect((delta.rows[0] as { id: string }).id).toBe("k2")
  })

  it("reads no plugin row for a pull with nothing new (P01)", async () => {
    const db = getDb()
    await db.plugins.bulkPut(
      Array.from({ length: 50 }, (_, index) => ({
        ...{ id: `p${index}`, name: `p${index}`, version: "1", status: "installed" },
        ...{ source: "local", type: "frontend", enabled: false, path: "", capabilities: [] },
        ...{ manifest: {}, createdAt: 1, updatedAt: index === 49 ? 20 : 10 },
      })) as never
    )
    let read = 0
    const count = (row: unknown) => {
      read += 1
      return row
    }
    db.plugins.hook("reading", count as never)
    const quiet = await readDexieDelta("plugins", 20)
    const readWhenQuiet = read
    const changed = await readDexieDelta("plugins", 10)
    db.plugins.hook("reading").unsubscribe(count as never)
    expect([quiet.rows, readWhenQuiet]).toEqual([[], 0])
    expect(changed.rows).toEqual([expect.objectContaining({ id: "p49" })])
    expect(read).toBe(1)
  })

  it("returns workflow, twin profile, plugin, and adapter instance deltas", async () => {
    const db = getDb()
    await db.workflows.bulkPut([
      { id: "wf-old", updatedAt: 1 } as never,
      { id: "wf-new", updatedAt: 20 } as never,
    ])
    await db.workflowFolders.bulkPut([
      { id: "wff-old", updatedAt: 1 } as never,
      { id: "wff-new", updatedAt: 25 } as never,
    ])
    await db.twinProfile.bulkPut([
      { id: "twin-missing" } as never,
      { id: "twin-old", updatedAt: 2 } as never,
      { id: "twin-new", updatedAt: 30 } as never,
    ])
    await db.plugins.bulkPut([
      { id: "plugin-missing" } as never,
      { id: "plugin-old", updatedAt: 3 } as never,
      { id: "plugin-new", updatedAt: 40 } as never,
    ])
    await db.adapterInstances.bulkPut([
      { id: "adapter-old", updatedAt: 4 } as never,
      { id: "adapter-new", updatedAt: 50 } as never,
    ])
    await db.mcpServerSummaries.bulkPut([
      { id: "mcp-old", updatedAt: 6 } as never,
      { id: "mcp-new", updatedAt: 60 } as never,
    ])

    await expect(readDexieDelta("mcpServers", 10)).resolves.toEqual(
      expect.objectContaining({ rows: [expect.objectContaining({ id: "mcp-new" })] })
    )
    await expect(readDexieDelta("workflows", 10)).resolves.toEqual(
      expect.objectContaining({ rows: [expect.objectContaining({ id: "wf-new" })] })
    )
    await expect(readDexieDelta("workflowFolders", 10)).resolves.toEqual(
      expect.objectContaining({ rows: [expect.objectContaining({ id: "wff-new" })] })
    )
    await expect(readDexieDelta("twinProfile", 10)).resolves.toEqual(
      expect.objectContaining({ rows: [expect.objectContaining({ id: "twin-new" })] })
    )
    await expect(readDexieDelta("plugins", 10)).resolves.toEqual(
      expect.objectContaining({ rows: [expect.objectContaining({ id: "plugin-new" })] })
    )
    await expect(readDexieDelta("adapterInstances", 10)).resolves.toEqual(
      expect.objectContaining({ rows: [expect.objectContaining({ id: "adapter-new" })] })
    )
  })

  it("keeps host-owned plugin storage out of paired registry sync", async () => {
    const db = getDb()
    await db.plugins.put({
      id: "private-owner",
      updatedAt: 100,
      storage: {
        cursor: '"private cursor"',
        "__encrypted:token": '"ciphertext"',
      },
    } as never)
    const delta = await readDexieDelta("plugins", 0)
    const row = delta.rows.find((item) => (item as { id: string }).id === "private-owner")
    expect(row).toEqual({ id: "private-owner", updatedAt: 100 })
    expect((await db.plugins.get("private-owner"))?.storage).toBeDefined()
  })

  it("does not tombstone a plugin that was deleted and re-put under the same id in one window", async () => {
    const db = getDb()
    await db.syncTombstones.bulkPut([
      { table: "plugins", id: "reinstalled", deletedAt: 15 },
      { table: "plugins", id: "uninstalled", deletedAt: 16 },
    ])
    await db.plugins.put({ id: "reinstalled", updatedAt: 20 } as never)

    const delta = await readDexieDelta("plugins", 10)

    expect(delta.rows.map((r) => (r as { id: string }).id)).toEqual(["reinstalled"])
    expect(delta.deleted_ids).toEqual(["uninstalled"])
    expect(delta.deleted_ids).not.toContain("reinstalled")
    expect(delta.next_since).toBe(20)
  })

  it("reads cogsets past the cursor with their tombstones, and the cogset state (ADR-0209)", async () => {
    const db = getDb()
    await db.pluginCogsets.clear()
    await db.pluginCogsetState.clear()
    await db.pluginCogsets.bulkPut([
      {
        id: "old",
        name: "Old",
        members: [],
        source: { kind: "manual" },
        createdAt: 1,
        updatedAt: 5,
      },
      {
        id: "new",
        name: "New",
        members: [],
        source: { kind: "manual" },
        createdAt: 1,
        updatedAt: 30,
      },
    ])
    await db.syncTombstones.put({ table: "pluginCogsets", id: "deleted", deletedAt: 25 })
    await db.pluginCogsetState.put({
      id: "host",
      alwaysOn: ["core"],
      appliedCogsetId: "new",
      updatedAt: 40,
    })

    const cogsets = await readDexieDelta("pluginCogsets", 10)
    expect(cogsets.rows.map((r) => (r as { id: string }).id)).toEqual(["new"])
    expect(cogsets.deleted_ids).toEqual(["deleted"])
    expect(cogsets.next_since).toBe(30)

    const state = await readDexieDelta("pluginCogsetState", 10)
    expect(state.rows).toEqual([expect.objectContaining({ id: "host", appliedCogsetId: "new" })])
    await expect(readDexieDelta("pluginCogsetState", 40)).resolves.toMatchObject({ rows: [] })
  })

  it("returns workflow runs whose start OR completion is past the cursor, cursored on max(startedAt, completedAt)", async () => {
    const db = getDb()
    await db.workflowRuns.bulkPut([
      // Started + completed before the cursor — excluded.
      {
        id: "r-old",
        workflowId: "wf-1",
        status: "succeeded",
        startedAt: 5,
        completedAt: 8,
      } as never,
      // Started before the cursor but COMPLETED after it — must re-sync so the
      // phone learns the final status (the core run-status flip case).
      {
        id: "r-finishing",
        workflowId: "wf-1",
        status: "succeeded",
        startedAt: 9,
        completedAt: 40,
      } as never,
      // Started after the cursor, still running — included as "running".
      { id: "r-running", workflowId: "wf-2", status: "running", startedAt: 30 } as never,
    ])

    const delta = await readDexieDelta("workflowRuns", 10)
    expect(delta.rows.map((r) => (r as { id: string }).id).sort()).toEqual([
      "r-finishing",
      "r-running",
    ])
    // next_since rides the highest max(startedAt, completedAt) = 40.
    expect(delta.next_since).toBe(40)
  })

  it("never ships an execution lease or a cancel request to another machine", async () => {
    // `lease.expiresAt` is an absolute timestamp from THIS desktop's clock, and
    // the receiving client judges it with its own `Date.now()` — so copying the
    // row whole hands a phone a lease it can call live or stale purely by clock
    // skew, owned by a process it cannot reach. `cancelRequestedAt` is a request
    // addressed to that lease holder and equally meaningless once it travels.
    const db = getDb()
    await db.workflowRuns.bulkPut([
      {
        id: "r-leased",
        workflowId: "wf-1",
        status: "running",
        startedAt: 30,
        lease: { ownerId: "exec_local", expiresAt: Date.now() + 60_000, heartbeatAt: Date.now() },
        cancelRequestedAt: 31,
      } as never,
    ])

    const delta = await readDexieDelta("workflowRuns", 10)
    const row = delta.rows.find((candidate) => (candidate as { id: string }).id === "r-leased")

    expect(row).toBeDefined()
    expect(row).not.toHaveProperty("lease")
    expect(row).not.toHaveProperty("cancelRequestedAt")
    // Everything a remote surface actually reads still travels.
    expect(row).toMatchObject({ status: "running", startedAt: 30, workflowId: "wf-1" })
  })

  it("keeps a draft run's resume scope and seeded step outputs on the executing Host", async () => {
    const db = getDb()
    await db.workflowRuns.bulkPut([
      {
        id: "r-draft",
        workflowId: "wf-1",
        status: "running",
        startedAt: 30,
        draftScope: { restrictToStepIds: ["a"], seedOutputs: { a: { secret: "step output" } } },
      } as never,
    ])

    const delta = await readDexieDelta("workflowRuns", 10)
    const row = delta.rows.find((candidate) => (candidate as { id: string }).id === "r-draft")

    expect(row).toMatchObject({ status: "running", workflowId: "wf-1" })
    expect(row).not.toHaveProperty("draftScope")
  })

  it("returns canonical execution summaries without syncing private event rows", async () => {
    const db = getDb()
    await db.executionRuns.bulkPut([
      {
        id: "execution-old",
        kind: "goal",
        sourceId: "goal-old",
        title: "Old",
        status: "completed",
        currentRevision: 1,
        startedAt: 1,
        updatedAt: 5,
      },
      {
        id: "execution-new",
        kind: "plan",
        sourceId: "plan-new",
        title: "New",
        status: "running",
        currentRevision: 2,
        startedAt: 10,
        updatedAt: 30,
      },
    ] as never)
    await db.executionRunEvents.put({
      id: "private-event",
      runId: "execution-new",
      seq: 2,
      ts: 30,
      type: "step.progress",
      visibility: "private",
      payload: { detail: "host only" },
    })

    const delta = await readDexieDelta("executionRuns", 10)

    expect(delta.rows).toEqual([expect.objectContaining({ id: "execution-new" })])
    expect(JSON.stringify(delta)).not.toContain("host only")
    expect(delta.next_since).toBe(30)
  })

  it("pages workflow runs (oldest activity first) and sets has_more past the page size", async () => {
    const db = getDb()
    const rows = Array.from({ length: 205 }, (_, i) => ({
      id: `run-${i}`,
      workflowId: "wf-1",
      status: "succeeded",
      startedAt: 100 + i,
      completedAt: 100 + i,
    }))
    await db.workflowRuns.bulkPut(rows as never)
    // Use a real cursor (not 0) so the 30-day first-sync window — which floors
    // on Date.now() — doesn't exclude these synthetic low timestamps.
    const delta = await readDexieDelta("workflowRuns", 50)
    expect(delta.rows).toHaveLength(200)
    expect(delta.has_more).toBe(true)
    // Oldest-activity-first paging: the first page starts at the earliest run.
    expect((delta.rows[0] as { id: string }).id).toBe("run-0")
  })

  it("returns terminalHistory rows past the cursor and rides next_since on max(ts)", async () => {
    const db = getDb()
    await db.terminalHistory.bulkPut([
      // ts before the cursor — excluded.
      {
        id: "th-old",
        command: "ls",
        projectId: "",
        shell: "pwsh.exe",
        cwd: null,
        exitCode: 0,
        ts: 5,
        uses: 1,
        sessionId: "sess-1",
      } as never,
      // ts past the cursor — included.
      {
        id: "th-mid",
        command: "git status",
        projectId: "proj-a",
        shell: "pwsh.exe",
        cwd: "C:/repo",
        exitCode: 0,
        ts: 20,
        uses: 3,
        sessionId: "sess-1",
      } as never,
      // highest ts — sets next_since.
      {
        id: "th-new",
        command: "pnpm test",
        projectId: "proj-a",
        shell: "pwsh.exe",
        cwd: "C:/repo",
        exitCode: 1,
        ts: 60,
        uses: 2,
        sessionId: "sess-2",
      } as never,
    ])

    const delta = await readDexieDelta("terminalHistory", 10)
    expect(delta.rows.map((r) => (r as { id: string }).id).sort()).toEqual(["th-mid", "th-new"])
    // Cursor rides the highest ts — without the cursorOf override it would stay
    // at `since` forever and the phone would re-pull the same rows every sync.
    expect(delta.next_since).toBe(60)
    expect(delta.deleted_ids).toEqual([])
    expect(delta.has_more).toBe(false)
  })

  describe("the Inbox sidebar's host-only tables", () => {
    const beat = (id: string, at: number) => ({
      id,
      adapterId: "tg-1",
      kind: "adapter.heartbeat" as const,
      at,
      fields: { state: "healthy" },
    })

    it("pages connectorHeartbeats on `at` and floors a cold pull to the recent window", async () => {
      const now = 10_000_000_000
      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(now)
      try {
        await getDb().connectorHeartbeats.bulkPut([
          beat("stale", now - HEARTBEAT_FIRST_SYNC_WINDOW_MS - 1),
          beat("recent", now - 1_000),
          beat("newest", now - 10),
        ])
        const cold = await readDexieDelta("connectorHeartbeats", 0)
        expect(cold.rows.map((r) => (r as { id: string }).id)).toEqual(["recent", "newest"])
        expect(cold.next_since).toBe(now - 10)
        expect(cold.has_more).toBe(false)

        // Incremental pulls use the real cursor, never the floor.
        const warm = await readDexieDelta("connectorHeartbeats", now - 1_000)
        expect(warm.rows.map((r) => (r as { id: string }).id)).toEqual(["newest"])
      } finally {
        nowSpy.mockRestore()
      }
    })

    it("signals has_more when a heartbeat page fills to capacity", async () => {
      const now = 10_000_000_000
      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(now)
      try {
        await getDb().connectorHeartbeats.bulkPut(
          Array.from({ length: HEARTBEAT_PAGE_SIZE + 1 }, (_, i) => beat(`h${i}`, now - 2_000 + i))
        )
        const first = await readDexieDelta("connectorHeartbeats", 0)
        expect(first.rows).toHaveLength(HEARTBEAT_PAGE_SIZE)
        expect(first.has_more).toBe(true)
        const second = await readDexieDelta("connectorHeartbeats", first.next_since)
        expect(second.rows).toHaveLength(1)
        expect(second.has_more).toBe(false)
      } finally {
        nowSpy.mockRestore()
      }
    })

    it("cursors platformIdentities on updatedAt, falling back to lastSeenAt for legacy rows", async () => {
      await getDb().platformIdentities.bulkPut([
        {
          id: "legacy",
          platform: "telegram",
          adapterId: "tg-1",
          remoteUserId: "u1",
          lastSeenAt: 5,
        },
        // A merge rewrote this tree without a sighting: lastSeenAt is old, updatedAt is new.
        {
          id: "merged",
          platform: "telegram",
          adapterId: "tg-1",
          remoteUserId: "u2",
          lastSeenAt: 3,
          updatedAt: 20,
        },
        {
          id: "quiet",
          platform: "telegram",
          adapterId: "tg-1",
          remoteUserId: "u3",
          lastSeenAt: 8,
          updatedAt: 8,
        },
      ] as never[])
      const delta = await readDexieDelta("platformIdentities", 8)
      expect(delta.rows.map((r) => (r as { id: string }).id).sort()).toEqual(["merged"])
      expect(delta.next_since).toBe(20)
      const cold = await readDexieDelta("platformIdentities", 0)
      expect(cold.rows.map((r) => (r as { id: string }).id).sort()).toEqual([
        "legacy",
        "merged",
        "quiet",
      ])
    })

    it("cursors connectorCallbackBindings on the later of createdAt and consumedAt, skipping expired rows", async () => {
      const now = 10_000_000_000
      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(now)
      try {
        const base = {
          adapterId: "tg-1",
          kind: "callback_query" as const,
          surfaceId: "s",
          expiresAt: now + 1_000,
        }
        await getDb().connectorCallbackBindings.bulkPut([
          { ...base, id: "tg-1:old", actionId: "old", createdAt: 10 },
          { ...base, id: "tg-1:consumed", actionId: "consumed", createdAt: 10, consumedAt: 50 },
          { ...base, id: "tg-1:new", actionId: "new", createdAt: 60 },
          { ...base, id: "tg-1:dead", actionId: "dead", createdAt: 70, expiresAt: now - 1 },
        ])
        const delta = await readDexieDelta("connectorCallbackBindings", 40)
        expect(delta.rows.map((r) => (r as { actionId: string }).actionId).sort()).toEqual([
          "consumed",
          "new",
        ])
        expect(delta.next_since).toBe(60)
      } finally {
        nowSpy.mockRestore()
      }
    })

    it("reads workflowDeployments past the cursor on their indexed updatedAt", async () => {
      const row = (id: string, updatedAt: number) => ({
        id,
        accountId: "a",
        workflowId: `wf-${id}`,
        environment: "production",
        versionId: "v1",
        revision: 1,
        status: "active",
        createdAt: 1,
        updatedAt,
      })
      await getDb().workflowDeployments.bulkPut([row("d-old", 5), row("d-new", 15)] as never[])
      const delta = await readDexieDelta("workflowDeployments", 5)
      expect(delta.rows.map((r) => (r as { id: string }).id)).toEqual(["d-new"])
      expect(delta.next_since).toBe(15)
    })

    it("reads sessionFolders past the cursor and folds in their tombstones", async () => {
      const row = (id: string, updatedAt: number) => ({
        id,
        projectId: "p1",
        name: id,
        order: 0,
        createdAt: 1,
        updatedAt,
      })
      await getDb().sessionFolders.bulkPut([row("f-old", 5), row("f-new", 15)])
      await getDb().syncTombstones.put({ table: "sessionFolders", id: "f-gone", deletedAt: 20 })
      const delta = await readDexieDelta("sessionFolders", 5)
      expect(delta.rows.map((r) => (r as { id: string }).id)).toEqual(["f-new"])
      expect(delta.deleted_ids).toEqual(["f-gone"])
      expect(delta.next_since).toBe(20)
    })

    it("reads executionRunBindings past the cursor on updatedAt", async () => {
      const row = (id: string, updatedAt: number) => ({
        id,
        runId: `run-${id}`,
        adapterId: "tg-1",
        conversationKey: "telegram:tg-1:chat",
        status: "active",
        deliveryMode: "native",
        lastProjectedRevision: 0,
        createdAt: 1,
        updatedAt,
      })
      await getDb().executionRunBindings.bulkPut([row("b-old", 5), row("b-new", 15)] as never[])
      const delta = await readDexieDelta("executionRunBindings", 5)
      expect(delta.rows.map((r) => (r as { id: string }).id)).toEqual(["b-new"])
      expect(delta.next_since).toBe(15)
    })
  })

  it("emits settings with Date.now cursor when the singleton has no updatedAt", async () => {
    const db = getDb()
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(123_456)
    await db.settings.put({ id: "singleton", theme: "dark" } as never)

    const delta = await readDexieDelta("settings", 0)

    expect(delta.rows).toHaveLength(1)
    expect(delta.next_since).toBe(123_456)
    nowSpy.mockRestore()
  })

  it("returns an empty settings delta when the singleton does not exist", async () => {
    await expect(readDexieDelta("settings", 42)).resolves.toEqual({
      rows: [],
      deleted_ids: [],
      next_since: 42,
    })
  })

  it("throws on an unknown table", async () => {
    await expect(readDexieDelta("unknown" as never, 0)).rejects.toThrow(/unknown sync table/)
  })
})

describe("installDesktopSyncSource", () => {
  beforeEach(() => {
    __resetInstalledForTests()
    mockAccountStoreState.unlockedAccountId = "local_acct_a"
  })

  it("calls the response command with delta on a successful same-account pull", async () => {
    const listenHandler: { ref: ((e: { payload: unknown }) => void) | null } = { ref: null }
    const listen = jest.fn(async (_event: string, h: (e: { payload: unknown }) => void) => {
      listenHandler.ref = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))

    const teardown = await installDesktopSyncSource({
      bridge: { listen, invoke },
      forceReinstall: true,
    })

    // Wipe + seed characters.
    const db = getDb()
    await db.characters.clear()
    await db.characters.put({
      id: "c1",
      name: "x",
      systemPrompt: "y",
      createdAt: 0,
      updatedAt: 99,
    } as never)

    listenHandler.ref!({
      payload: {
        request_id: "rid-1",
        table: "characters",
        since: 0,
        account_id: "local_acct_a",
      },
    })
    // Wait for the async handler to invoke back.
    await new Promise((r) => setTimeout(r, 10))

    expect(invoke).toHaveBeenCalledWith("companion_sync_pull_response", {
      requestId: "rid-1",
      delta: expect.objectContaining({
        rows: expect.arrayContaining([expect.objectContaining({ id: "c1" })]),
        next_since: 99,
      }),
      error: null,
    })

    teardown()
  })

  it("rejects a pull for another local account before reading Dexie", async () => {
    const listenHandler: { ref: ((e: { payload: unknown }) => void) | null } = { ref: null }
    const listen = jest.fn(async (_event: string, h: (e: { payload: unknown }) => void) => {
      listenHandler.ref = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))

    await installDesktopSyncSource({
      bridge: { listen, invoke },
      forceReinstall: true,
    })

    listenHandler.ref!({
      payload: {
        request_id: "rid-account-mismatch",
        table: "bogus" as never,
        since: 0,
        account_id: "local_acct_b",
      },
    })
    await new Promise((r) => setTimeout(r, 10))

    expect(invoke).toHaveBeenCalledWith("companion_sync_pull_response", {
      requestId: "rid-account-mismatch",
      delta: null,
      error: expect.stringContaining("account"),
    })
  })

  it("never answers a pull whose account switched while it was read (F27)", async () => {
    const listenHandler: { ref: ((e: { payload: unknown }) => void) | null } = { ref: null }
    const listen = jest.fn(async (_event: string, h: (e: { payload: unknown }) => void) => {
      listenHandler.ref = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))
    await installDesktopSyncSource({ bridge: { listen, invoke }, forceReinstall: true })
    mockTombstoneRead.hook = async () => {
      mockAccountStoreState.unlockedAccountId = "local_acct_b"
    }
    try {
      listenHandler.ref!({
        payload: {
          request_id: "rid-switched",
          table: "executionRuns",
          since: 0,
          cursor: "",
          account_id: "local_acct_a",
        },
      })
      await new Promise((r) => setTimeout(r, 20))
      expect(invoke).toHaveBeenCalledWith("companion_sync_pull_response", {
        requestId: "rid-switched",
        delta: null,
        error: expect.stringContaining("account mismatch"),
      })
    } finally {
      mockAccountStoreState.unlockedAccountId = "local_acct_a"
    }
  })

  it("rejects accountless and locked sync pulls", async () => {
    const listenHandler: { ref: ((e: { payload: unknown }) => void) | null } = { ref: null }
    const listen = jest.fn(async (_event: string, h: (e: { payload: unknown }) => void) => {
      listenHandler.ref = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))

    await installDesktopSyncSource({
      bridge: { listen, invoke },
      forceReinstall: true,
    })

    listenHandler.ref!({
      payload: {
        request_id: "rid-missing-account",
        table: "characters",
        since: 0,
      },
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(invoke).toHaveBeenCalledWith("companion_sync_pull_response", {
      requestId: "rid-missing-account",
      delta: null,
      error: expect.stringContaining("missing local account id"),
    })

    mockAccountStoreState.unlockedAccountId = null
    listenHandler.ref!({
      payload: {
        request_id: "rid-locked",
        table: "characters",
        since: 0,
        account_id: "local_acct_a",
      },
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(invoke).toHaveBeenCalledWith("companion_sync_pull_response", {
      requestId: "rid-locked",
      delta: null,
      error: expect.stringContaining("no unlocked local account"),
    })
  })

  it("calls the response command with error on a failing pull", async () => {
    const listenHandler: { ref: ((e: { payload: unknown }) => void) | null } = { ref: null }
    const listen = jest.fn(async (_event: string, h: (e: { payload: unknown }) => void) => {
      listenHandler.ref = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))

    await installDesktopSyncSource({
      bridge: { listen, invoke },
      forceReinstall: true,
    })

    listenHandler.ref!({
      payload: {
        request_id: "rid-2",
        table: "bogus" as never,
        since: 0,
        account_id: "local_acct_a",
      },
    })
    await new Promise((r) => setTimeout(r, 10))

    expect(invoke).toHaveBeenCalledWith("companion_sync_pull_response", {
      requestId: "rid-2",
      delta: null,
      error: expect.stringContaining("unknown sync table"),
    })
  })

  it("serializes non-Error sync failures with String()", async () => {
    const listenHandler: { ref: ((e: { payload: unknown }) => void) | null } = { ref: null }
    const listen = jest.fn(async (_event: string, h: (e: { payload: unknown }) => void) => {
      listenHandler.ref = h
      return () => {}
    })
    const invoke = jest.fn().mockRejectedValueOnce("plain failure").mockResolvedValueOnce({})

    await installDesktopSyncSource({
      bridge: { listen, invoke },
      forceReinstall: true,
    })

    const db = getDb()
    await db.characters.put({
      id: "c1",
      name: "x",
      systemPrompt: "y",
      createdAt: 0,
      updatedAt: 99,
    } as never)

    listenHandler.ref!({
      payload: {
        request_id: "rid-string-error",
        table: "characters",
        since: 0,
        account_id: "local_acct_a",
      },
    })
    await new Promise((r) => setTimeout(r, 10))

    expect(invoke).toHaveBeenLastCalledWith("companion_sync_pull_response", {
      requestId: "rid-string-error",
      delta: null,
      error: "plain failure",
    })
  })

  it("returns a no-op teardown when the Tauri imports fail (web/Capacitor)", async () => {
    // Force the dynamic-import path; jest can't resolve @tauri-apps/api/event
    // in jsdom, so the loader rejects — but we passed a bridge so this test
    // exercises the second-call short-circuit.
    const teardown1 = await installDesktopSyncSource({
      bridge: { listen: async () => () => {}, invoke: async () => ({}) },
      forceReinstall: true,
    })
    const teardown2 = await installDesktopSyncSource({
      bridge: { listen: async () => () => {}, invoke: async () => ({}) },
      forceReinstall: false,
    })
    // Second call returns a no-op (does not re-listen).
    teardown2()
    teardown1()
  })

  it("uses the default Tauri bridge when no bridge is injected", async () => {
    const unlisten = jest.fn()
    ;(tauriListen as jest.Mock).mockResolvedValueOnce(unlisten)

    const teardown = await installDesktopSyncSource({ forceReinstall: true })

    expect(tauriListen).toHaveBeenCalledWith("companion://sync-pull-request", expect.any(Function))
    teardown()
    expect(unlisten).toHaveBeenCalled()
  })
})

describe("the Bot control plane projections", () => {
  const NOW = 1_700_000_000_000

  function installation(
    over: Partial<import("@/lib/db/bot-types").BotInstallationRow> = {}
  ): import("@/lib/db/bot-types").BotInstallationRow {
    return {
      id: "boti_1",
      definitionId: "acme:digest",
      definitionSource: "plugin",
      pinnedVersion: "1.0.0",
      scope: { kind: "account" },
      status: "enabled",
      config: { channel: "#ops" },
      credentialBindings: { gh: { integrationAccountId: "iacc_1", authSessionId: "sess_1" } },
      createdAt: 10,
      updatedAt: 20,
      ...over,
    }
  }

  function delivery(
    over: Partial<import("@/lib/db/bot-types").BotEventDeliveryRow> = {}
  ): import("@/lib/db/bot-types").BotEventDeliveryRow {
    return {
      id: "bdl_1",
      eventId: "evt_1",
      installationId: "boti_1",
      triggerId: "cron",
      source: "integration",
      type: "pull_request.opened",
      status: "failed",
      attempts: 2,
      lastError: "upstream 500",
      runId: "botrun_1",
      receivedAt: NOW,
      updatedAt: NOW + 5,
      nextAttemptAt: NOW + 60_000,
      dedupKey: "boti_1::evt_1",
      concurrencyKey: "boti_1::repo",
      leaseOwner: "darwin:acct",
      leaseExpiresAt: NOW + 120_000,
      envelope: {
        version: 1,
        eventId: "evt_1",
        deliveryId: "bdl_1",
        source: "integration",
        type: "pull_request.opened",
        occurredAt: NOW,
        actor: { kind: "system" },
        provenance: { selfProduced: false, depth: 0 },
        payload: { body: "somebody's pull request description" },
      },
      ...over,
    } as import("@/lib/db/bot-types").BotEventDeliveryRow
  }

  it("empties the two installation fields that are not the client's business", () => {
    // `credentialBindings` names integration accounts and auth sessions, and
    // the answer the client needs is already folded into `status`. `config` is
    // arbitrary user input with no editor on the far side.
    const projected = projectBotInstallationRow(installation())
    expect(projected.config).toEqual({})
    expect(projected.credentialBindings).toEqual({})
    expect(projected.status).toBe("enabled")
  })

  it("drops triggerState, which is the runner's own cursor", () => {
    const projected = projectBotInstallationRow(
      installation({ triggerState: { cron: { watermark: 99 } } })
    )
    expect("triggerState" in projected).toBe(false)
  })

  it("marks the installation mirrored, which is what fences the scheduler", () => {
    expect(projectBotInstallationRow(installation()).syncedFromHost).toBe(true)
  })

  it("reduces a delivery to what a status list renders", () => {
    const projected = projectBotDeliveryRow(delivery())
    expect(projected).toMatchObject({
      id: "bdl_1",
      status: "failed",
      attempts: 2,
      lastError: "upstream 500",
      runId: "botrun_1",
    })
  })

  it("never carries the event payload across", () => {
    // The envelope holds the whole inbound event, which is why the table is
    // classified `encrypted-content`.
    const projected = projectBotDeliveryRow(delivery())
    expect(projected.envelope).toEqual({
      deliveryId: "bdl_1",
      source: "integration",
      type: "pull_request.opened",
    })
    expect(JSON.stringify(projected)).not.toContain("pull request description")
  })

  it("drops the dedupe key and every scheduling field", () => {
    const projected = projectBotDeliveryRow(delivery()) as Record<string, unknown>
    for (const field of ["dedupKey", "concurrencyKey", "leaseOwner", "leaseExpiresAt"]) {
      expect(field in projected).toBe(false)
    }
  })

  it("marks the delivery mirrored and zeroes its next attempt", () => {
    const projected = projectBotDeliveryRow(delivery())
    expect(projected.syncedFromHost).toBe(true)
    expect(projected.nextAttemptAt).toBe(0)
  })

  it("keeps runId, the one link out to the already-synced run", () => {
    expect(projectBotDeliveryRow(delivery()).runId).toBe("botrun_1")
    expect("runId" in projectBotDeliveryRow(delivery({ runId: undefined }))).toBe(false)
  })

  it("keeps a Retry successor's link to the delivery it succeeds", () => {
    // The paired console hides a second Retry by this link; the shell envelope
    // carries no event id or causation chain to find it by instead.
    expect(projectBotDeliveryRow(delivery({ retryOf: "bdl_0" })).retryOf).toBe("bdl_0")
    expect("retryOf" in projectBotDeliveryRow(delivery())).toBe(false)
  })

  it("re-exports a delivery that arrived before the retention window and settled since (B15)", async () => {
    const db = getDb()
    await db.botEventDeliveries.clear()
    const now = Date.now()
    // Held past the window by a paused installation, then completed: the Host
    // keeps it until 14 days after it settled, so its paired clients must hear.
    await db.botEventDeliveries.put(
      delivery({
        status: "succeeded",
        receivedAt: now - 15 * 24 * 60 * 60_000,
        updatedAt: now,
        settledAt: now,
      })
    )

    const delta = await readDexieDelta("botEventDeliveries", now - 1_000)

    expect(delta.rows.map((row) => (row as { id: string }).id)).toEqual(["bdl_1"])
  })

  it.each([
    {
      table: "botEventDeliveries" as const,
      row: (id: string, updatedAt: number): unknown => delivery({ id, dedupKey: id, updatedAt }),
    },
    {
      table: "executionRunBindings" as const,
      row: (id: string, updatedAt: number): unknown => ({ id, runId: id, updatedAt }),
    },
  ])(
    "reads only the page it sends of $table, and no row when nothing changed (P07)",
    async ({ table, row }) => {
      const store = getDb().table(table)
      await store.clear()
      const total = DELTA_PAGE_ROWS * 3
      // Ten rows share the instant the first page would be cut in.
      const changedAt = (i: number) =>
        Math.abs(i - DELTA_PAGE_ROWS) <= 5 ? DELTA_PAGE_ROWS : i + 1
      await store.bulkPut(
        Array.from({ length: total }, (_, i) => row(`r${String(i).padStart(5, "0")}`, changedAt(i)))
      )
      let read = 0
      const count = (value: unknown) => {
        read++
        return value
      }
      store.hook("reading", count)
      try {
        const seen: string[] = []
        let since = 0
        for (let more = true; more;) {
          read = 0
          const delta = await readDexieDelta(table, since)
          expect(read).toBeLessThanOrEqual(DELTA_PAGE_ROWS + 1)
          seen.push(...delta.rows.map((sent) => (sent as { id: string }).id))
          since = delta.next_since
          more = delta.has_more === true
        }
        expect(seen).toHaveLength(total)
        expect(new Set(seen).size).toBe(total)
        read = 0
        expect((await readDexieDelta(table, since)).rows).toEqual([])
        expect(read).toBe(0)
      } finally {
        store.hook("reading").unsubscribe(count)
        await store.clear()
      }
    }
  )
})

it("handles rejected native unregister promises during source teardown", async () => {
  const failures: Promise<void>[] = []
  const catchSpies: jest.SpyInstance[] = []
  const unlisten = jest.fn(() => {
    const failure = Promise.reject<void>(new TypeError("listeners[eventId].handlerId"))
    catchSpies.push(jest.spyOn(failure, "catch"))
    failures.push(failure)
    return failure
  })
  const stop = await installDesktopSyncSource({
    forceReinstall: true,
    bridge: { listen: async () => unlisten, invoke: jest.fn().mockResolvedValue(undefined) },
  })
  stop()
  const attached = catchSpies.map((spy) => spy.mock.calls.length)
  await Promise.all(failures.map((failure) => failure.catch(() => {})))
  expect(attached).toEqual([1])
})

describe("the goal event log reader (goalEvents)", () => {
  const { recordTombstones } = jest.requireActual(
    "@/lib/db/tombstones"
  ) as typeof import("@/lib/db/tombstones")

  const ev = (id: string, ts: number, goalId = "g1") => ({
    id,
    goalId,
    kind: "turn_started" as const,
    ts,
    payload: { kind: "turn_started" as const, turnNumber: ts },
  })
  const ids = (rows: unknown[]) => rows.map((row) => (row as { id: string }).id)

  beforeEach(async () => {
    await Promise.all([getDb().chatGoalEvents.clear(), getDb().syncTombstones.clear()])
  })

  it("pages on ts with the event id as tie-breaker, never repeating or skipping one", async () => {
    // Two full pages plus a few, every event of the last page boundary sharing one ts.
    const total = GOAL_EVENTS_PAGE_SIZE * 2 + 3
    await getDb().chatGoalEvents.bulkPut(
      Array.from({ length: total }, (_, i) =>
        ev(`e${String(i).padStart(5, "0")}`, Math.min(i + 1, GOAL_EVENTS_PAGE_SIZE + 10))
      )
    )
    const seen: string[] = []
    let since = 0
    let cursor = ""
    for (let page = 0; page < 5; page++) {
      const delta = await readDexieDelta("goalEvents", since, undefined, undefined, cursor)
      expect(delta.rows.length).toBeLessThanOrEqual(GOAL_EVENTS_PAGE_SIZE)
      seen.push(...ids(delta.rows))
      since = delta.next_since
      cursor = delta.next_cursor!
      if (!delta.has_more) break
    }
    expect(seen).toHaveLength(total)
    expect(new Set(seen).size).toBe(total)
    // A pull at the settled cursor carries nothing.
    const settled = await readDexieDelta("goalEvents", since, undefined, undefined, cursor)
    expect(settled.rows).toEqual([])
    expect(settled.has_more).toBe(false)
  })

  it("carries only events appended after the saved cursor", async () => {
    await getDb().chatGoalEvents.bulkPut([ev("a", 10), ev("b", 20)])
    const first = await readDexieDelta("goalEvents", 0, undefined, undefined, "")
    expect(ids(first.rows)).toEqual(["a", "b"])
    expect(first.next_since).toBe(20)
    await getDb().chatGoalEvents.bulkPut([ev("c", 20, "g2"), ev("d", 30)])
    const next = await readDexieDelta(
      "goalEvents",
      first.next_since,
      undefined,
      undefined,
      first.next_cursor
    )
    // `c` shares b's millisecond but sorts after it, so it is not lost.
    expect(ids(next.rows)).toEqual(["c", "d"])
  })

  it("empties judge_parse_failed.raw on the wire and nothing else", async () => {
    await getDb().chatGoalEvents.bulkPut([
      {
        id: "pf",
        goalId: "g1",
        kind: "judge_parse_failed",
        ts: 5,
        payload: { kind: "judge_parse_failed", raw: "secret judge output", failureCount: 1 },
      },
      {
        id: "je",
        goalId: "g1",
        kind: "judge_evaluated",
        ts: 6,
        payload: { kind: "judge_evaluated", done: false, reason: "keep going", judgeTokens: 2 },
      },
    ])
    for (const delta of [
      await readDexieDelta("goalEvents", 0, undefined, undefined, ""),
      await readDexieDelta("goalEvents", 0),
    ]) {
      expect(JSON.stringify(delta.rows)).not.toContain("secret judge output")
      expect(delta.rows).toEqual([
        expect.objectContaining({
          id: "pf",
          payload: expect.objectContaining({ raw: "", failureCount: 1 }),
        }),
        expect.objectContaining({
          id: "je",
          payload: expect.objectContaining({ reason: "keep going" }),
        }),
      ])
    }
    // The host's own row keeps it.
    expect((await getDb().chatGoalEvents.get("pf"))?.payload).toMatchObject({
      raw: "secret judge output",
    })
  })

  it("serves a client without the paged cursor in bounded pages that keep a millisecond whole", async () => {
    const boundaryTs = GOAL_EVENTS_PAGE_SIZE
    await getDb().chatGoalEvents.bulkPut([
      ...Array.from({ length: GOAL_EVENTS_PAGE_SIZE - 1 }, (_, i) =>
        ev(`a${String(i).padStart(4, "0")}`, i + 1)
      ),
      // Three events in the boundary millisecond, then one more page's worth.
      ev("tie-1", boundaryTs),
      ev("tie-2", boundaryTs),
      ev("tie-3", boundaryTs),
      ev("after", boundaryTs + 1),
    ])
    const first = await readDexieDelta("goalEvents", 0)
    expect(first.rows).toHaveLength(GOAL_EVENTS_PAGE_SIZE - 1)
    expect(first.next_since).toBe(boundaryTs - 1)
    expect(first.has_more).toBe(true)
    const second = await readDexieDelta("goalEvents", first.next_since)
    expect(ids(second.rows)).toEqual(["tie-1", "tie-2", "tie-3", "after"])
    expect(second.has_more).toBe(false)
  })

  it("records no tombstones of its own: a goal's deletion travels on the goals table", async () => {
    await recordTombstones("goals", ["g1"], 50)
    const delta = await readDexieDelta("goalEvents", 0, undefined, undefined, "")
    expect(delta.deleted_ids).toEqual([])
    const goals = await readDexieDelta("goals", 0)
    expect(goals.deleted_ids).toEqual(["g1"])
  })
})

describe("the per-turn usage reader (sessionUsage)", () => {
  const { recordTombstones } = jest.requireActual(
    "@/lib/db/tombstones"
  ) as typeof import("@/lib/db/tombstones")
  const now = Date.now()
  const row = (messageId: string, at: number, extra: Record<string, unknown> = {}) => ({
    messageId,
    sessionId: "s1",
    at,
    inputTokens: 10,
    outputTokens: 5,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0,
    durationMs: 0,
    ...extra,
  })
  const ids = (rows: unknown[]) => rows.map((value) => (value as { id: string }).id)

  beforeEach(async () => {
    await Promise.all([getDb().sessionUsage.clear(), getDb().syncTombstones.clear()])
  })

  it("keys rows by message id, pages on `at` without losing a tie, and keeps scans local", async () => {
    const tie = now - 1_000
    await getDb().sessionUsage.bulkPut([
      ...Array.from({ length: SESSION_USAGE_PAGE_SIZE - 1 }, (_, i) =>
        row(`a${String(i).padStart(4, "0")}`, tie - SESSION_USAGE_PAGE_SIZE + i)
      ),
      row("tie-1", tie),
      row("tie-2", tie),
      row("scanned", tie, { sourceId: "claude-code", sourceSessionId: "x" }),
      // Older than the 90 days both sides keep: a cold pull skips it.
      row("expired", now - SESSION_USAGE_FIRST_SYNC_WINDOW_MS - 1),
    ])
    const first = await readDexieDelta("sessionUsage", 0, undefined, undefined, "")
    expect(first.rows).toHaveLength(SESSION_USAGE_PAGE_SIZE)
    expect(first.rows[0]).toEqual(expect.objectContaining({ id: "a0000", messageId: "a0000" }))
    expect(first.has_more).toBe(true)
    const second = await readDexieDelta(
      "sessionUsage",
      first.next_since,
      undefined,
      undefined,
      first.next_cursor
    )
    // The window is sent; the next pull turns to the revision walk.
    expect(second.has_more).toBe(true)
    const third = await readDexieDelta(
      "sessionUsage",
      second.next_since,
      undefined,
      undefined,
      second.next_cursor
    )
    expect(third.rows).toEqual([])
    expect(third.has_more).toBe(false)
    const seen = [...ids(first.rows), ...ids(second.rows)]
    expect(seen).toHaveLength(SESSION_USAGE_PAGE_SIZE + 1)
    expect(seen).toEqual(expect.arrayContaining(["tie-1", "tie-2"]))
    expect(seen).not.toContain("scanned")
    expect(seen).not.toContain("expired")
  })

  /** Pull until the Host says there is no more, from `cursor`. */
  async function drain(cursor: string, since = 0) {
    const pulled: Array<Record<string, unknown>> = []
    for (let i = 0; i < 10; i += 1) {
      const delta = await readDexieDelta("sessionUsage", since, undefined, undefined, cursor)
      pulled.push(...(delta.rows as Array<Record<string, unknown>>))
      cursor = delta.next_cursor!
      since = delta.next_since
      if (!delta.has_more) break
    }
    return { pulled, cursor, since }
  }

  it("sends a late row and a corrected one the walk by `at` already passed (F14)", async () => {
    await getDb().sessionUsage.bulkPut([row("first", now - 5_000), row("second", now - 1_000)])
    const synced = await drain("")
    expect(ids(synced.pulled).sort()).toEqual(["first", "second"])

    // Booked late with an older `at`, and a re-priced row already sent.
    await getDb().sessionUsage.put(row("late", now - 9_000))
    await getDb().sessionUsage.update("second", { costUsd: 0.75 })
    const delta = await drain(synced.cursor, synced.since)
    expect(ids(delta.pulled).sort()).toEqual(["late", "second"])
    expect(delta.pulled.find((r) => r.id === "second")).toMatchObject({ costUsd: 0.75 })
    expect(delta.pulled[0]).not.toHaveProperty("syncRevision")
    // Settled: nothing changed since.
    expect((await drain(delta.cursor, delta.since)).pulled).toEqual([])
  })

  it("walks the window again for a cursor from before the usage clock", async () => {
    await getDb().sessionUsage.bulkPut([row("kept", now - 5_000)])
    const old = JSON.stringify({
      version: 1,
      table: "sessionUsage",
      at: now,
      id: "zzz",
      deletedAt: 0,
    })
    expect(ids((await drain(old, now)).pulled)).toEqual(["kept"])
  })

  it("keeps scanned rows out of the revision walk", async () => {
    const synced = await drain("")
    await getDb().sessionUsage.bulkPut([
      row("turn", now - 10),
      row("scan", now - 10, { sourceId: "claude-code", sourceSessionId: "x" }),
    ])
    expect(ids((await drain(synced.cursor, synced.since)).pulled)).toEqual(["turn"])
  })

  it("carries a deleted conversation's tombstoned rows to a cursor client and a legacy one", async () => {
    await getDb().sessionUsage.bulkPut([row("kept", now - 10)])
    await recordTombstones("sessionUsage", ["gone"], now)
    const paged = await readDexieDelta("sessionUsage", 0, undefined, undefined, "")
    expect(ids(paged.rows)).toEqual(["kept"])
    expect(paged.deleted_ids).toEqual(["gone"])
    const legacy = await readDexieDelta("sessionUsage", 0)
    expect(ids(legacy.rows)).toEqual(["kept"])
    expect(legacy.deleted_ids).toEqual(["gone"])
  })

  it("hands a legacy client every row of the millisecond its page ends in (F26)", async () => {
    const tie = now - 1_000
    await getDb().sessionUsage.bulkPut(
      Array.from({ length: SESSION_USAGE_PAGE_SIZE + 1 }, (_, i) => row(`same-${i}`, tie))
    )
    const first = await readDexieDelta("sessionUsage", 0)
    expect(first.rows).toHaveLength(SESSION_USAGE_PAGE_SIZE + 1)
    const second = await readDexieDelta("sessionUsage", first.next_since)
    expect(second.rows).toEqual([])
    expect(second.has_more).toBe(false)

    await getDb().sessionUsage.clear()
    await getDb().sessionUsage.bulkPut([
      ...Array.from({ length: SESSION_USAGE_PAGE_SIZE - 1 }, (_, i) =>
        row(`early-${i}`, tie - SESSION_USAGE_PAGE_SIZE + i)
      ),
      row("tie-a", tie),
      row("tie-b", tie),
    ])
    const page = await readDexieDelta("sessionUsage", 0)
    expect(page.rows).toHaveLength(SESSION_USAGE_PAGE_SIZE - 1)
    expect(page.has_more).toBe(true)
    const rest = await readDexieDelta("sessionUsage", page.next_since)
    expect(ids(rest.rows).sort()).toEqual(["tie-a", "tie-b"])
  })

  it("never pages a legacy client on scanned rows it filters out", async () => {
    await getDb().sessionUsage.bulkPut([
      ...Array.from({ length: SESSION_USAGE_PAGE_SIZE }, (_, i) =>
        row(`scan-${i}`, now - 2_000 + i, { sourceId: "codex" })
      ),
      row("turn", now - 10),
    ])
    const delta = await readDexieDelta("sessionUsage", 0)
    expect(ids(delta.rows)).toEqual(["turn"])
    expect(delta.has_more).toBe(false)
  })
})

it("projects automation state without cancellation receipts or credentials", () => {
  const installation = projectBotInstallationRow({
    id: "bot",
    paused: true,
    triggerInputSlots: { in: "chat" },
    automationCancellations: { op: ["private-delivery"] },
    credentialBindings: { chat: { adapterId: "private-account" } },
  } as never)
  expect(installation).toMatchObject({
    paused: true,
    triggerInputSlots: { in: "chat" },
    credentialBindings: {},
  })
  expect(installation).not.toHaveProperty("automationCancellations")
  const delivery = projectBotDeliveryRow({
    id: "delivery",
    status: "dismissed",
    cancelledAt: 42,
    envelope: { deliveryId: "delivery" },
  } as never)
  expect(delivery.cancelledAt).toBe(42)
})

it("preserves effective legacy personal marks on paired sync copies", async () => {
  await getDb().sessions.put({
    id: "legacy-sync",
    title: "Legacy",
    createdAt: 1,
    updatedAt: 1,
    platformBinding: {
      platform: "lark",
      adapterId: "sync-adapter",
      conversationKey: "chat",
      conversationRef: { platform: "lark", adapterId: "sync-adapter" },
    },
  })
  await getDb().adapterInstances.put({
    id: "sync-adapter",
    type: "lark",
    settings: { connectedUser: { openId: "owner" } },
  } as never)
  await getDb().messages.put({
    id: "legacy-sync-message",
    sessionId: "legacy-sync",
    role: "assistant",
    parts: [{ type: "text", text: "legacy secret answer" }],
    createdAt: 10,
  })
  const delta = await readDexieDelta("messages", 0, undefined, undefined, undefined, "owner")
  expect(JSON.stringify(delta)).toContain('"remoteUserId":"owner"')
  expect(JSON.stringify(delta)).toContain("legacy secret answer")
  expect(JSON.stringify(delta)).not.toContain("[Withheld:")
  expect((await getDb().messages.get("legacy-sync-message"))?.metadata).toBeUndefined()
})

it("keeps owner marked bodies and derived session fields in legacy and cursor sync pages", async () => {
  await getDb().sessions.put({
    id: "private-sync",
    title: "secret sync title",
    lastMessagePreview: "secret preview",
    branchSeed: { kind: "summary", content: "secret branch seed" },
    createdAt: 1,
    updatedAt: 1,
  })
  await getDb().messages.put({
    id: "private-sync-message",
    sessionId: "private-sync",
    role: "assistant",
    createdAt: 1,
    parts: [{ type: "text", text: "secret sync body" }],
    metadata: {
      personalMarks: [{ person: { kind: "local-person" }, source: "personal", markedAt: 1 }],
    },
  })
  for (const cursor of [undefined, ""]) {
    const page = await readDexieDelta("messages", 0, undefined, undefined, cursor, "owner")
    expect(JSON.stringify(page)).toContain("secret sync body")
    expect(JSON.stringify(page)).not.toContain("[Withheld:")
  }
  const sessions = await readDexieDelta("sessions", 0, undefined, undefined, undefined, "owner")
  expect(JSON.stringify(sessions)).toMatch(/secret sync title/)
  expect(JSON.stringify(sessions)).toContain("secret preview")
  expect(JSON.stringify(sessions)).toContain("secret branch seed")
  expect((await getDb().sessions.get("private-sync"))?.title).toBe("secret sync title")
})

it("withholds private bodies, titles and seeds for members in cold and incremental sync", async () => {
  await getDb().sessions.put({
    id: "member-sync",
    title: "secret member title",
    lastMessagePreview: "secret member preview",
    branchSeed: { kind: "summary", content: "secret member seed" },
    createdAt: 1,
    updatedAt: 10,
  })
  await getDb().messages.put({
    id: "member-sync-message",
    sessionId: "member-sync",
    role: "assistant",
    createdAt: 10,
    parts: [{ type: "text", text: "secret member body" }],
    metadata: {
      personalMarks: [{ person: { kind: "local-person" }, source: "personal", markedAt: 1 }],
    },
  })
  for (const reader of ["member", undefined, "forged"]) {
    for (const since of [0, 1])
      for (const cursor of [undefined, ""]) {
        const result = await readDexieDelta("messages", since, undefined, undefined, cursor, reader)
        expect(JSON.stringify(result)).not.toContain("secret member body")
        expect(JSON.stringify(result)).toContain("[Withheld:")
      }
    const result = await readDexieDelta("sessions", 0, undefined, undefined, undefined, reader)
    expect(JSON.stringify(result)).not.toMatch(/secret member (title|preview|seed)/)
  }
})

it("delivers older-updatedAt session edits via monotonic syncRevision v2 cursor without mutating updatedAt", async () => {
  const db = getDb()
  await db.sessions.put({
    id: "s-newer",
    title: "Newer",
    createdAt: 1000,
    updatedAt: 2000,
  })
  const first = await readDexieDelta("sessions", 0, undefined, undefined, undefined, "owner")
  expect(first.next_cursor).toBeDefined()
  expect(JSON.parse(first.next_cursor!)).toMatchObject({ version: 2, table: "sessions" })

  // Account Sync applies a remote edit carrying an older wall-clock updatedAt (500 < 2000).
  await db.sessions.put({
    id: "s-older-remote",
    title: "Synced from older clock",
    createdAt: 400,
    updatedAt: 500,
  })
  const incremental = await readDexieDelta(
    "sessions",
    first.next_since,
    undefined,
    undefined,
    first.next_cursor,
    "owner"
  )
  expect(incremental.rows.map((row) => (row as { id: string }).id)).toEqual(["s-older-remote"])
  expect((incremental.rows[0] as { updatedAt: number }).updatedAt).toBe(500)
  // Internal syncRevision never leaks as an enumerable wire field.
  expect(Object.keys(incremental.rows[0] as Record<string, unknown>)).not.toContain("syncRevision")
})

// The first pull read the rows, then the revision clock in a second read. A
// session written between them carried a revision at or below the cursor the
// pull returned, so neither that pull nor the next one sent it.
it("sends a session written while a pull read its rows, in this pull or the next", async () => {
  const db = getDb()
  await db.sessions.put({ id: "s-before", title: "Before", createdAt: 1, updatedAt: 1 })
  const clockGet = db.messageSyncClock.get.bind(db.messageSyncClock)
  let wrote: Promise<unknown> | undefined
  const spy = jest.spyOn(db.messageSyncClock, "get").mockImplementation(((key: unknown) => {
    if (!wrote) {
      // Land the write between the two reads wherever the reader allows one:
      // inside a read transaction it queues behind it, outside it commits first.
      wrote = Dexie.ignoreTransaction(() =>
        db.sessions.put({ id: "s-during", title: "During", createdAt: 2, updatedAt: 2 })
      )
      if (!Dexie.currentTransaction) return wrote.then(() => clockGet(key as never))
    }
    return clockGet(key as never)
  }) as typeof db.messageSyncClock.get)
  let first
  try {
    first = await readDexieDelta("sessions", 0, undefined, undefined, undefined, "owner")
  } finally {
    spy.mockRestore()
  }
  await wrote
  const next = await readDexieDelta(
    "sessions",
    first.next_since,
    undefined,
    undefined,
    first.next_cursor,
    "owner"
  )
  const sent = [...first.rows, ...next.rows].map((row) => (row as { id: string }).id)
  expect(sent).toContain("s-before")
  expect(sent).toContain("s-during")
})

it("pages a cold revision baseline and catches updates behind the first page", async () => {
  const { sessions } = getDb()
  await sessions.clear()
  const rows = Array.from({ length: 550 }, (_, i) => ({
    id: "mobile-" + String(i).padStart(3, "0"),
    title: "title",
    updatedAt: 1,
    createdAt: 1,
  }))
  await sessions.bulkPut(rows)
  // Projecting a session can read its entire source history. A bounded
  // response must not materialize 500 conversation histories concurrently.
  let pending = 0,
    peak = 0
  const read = sessions.get.bind(sessions)
  const spy = jest.spyOn(sessions, "get").mockImplementation(((id: string) => {
    peak = Math.max(peak, ++pending)
    return read(id).finally(() => {
      pending--
    })
  }) as typeof sessions.get)
  let first
  try {
    first = await readDexieDelta("sessions", 0, undefined, undefined, "", "owner")
  } finally {
    spy.mockRestore()
  }
  expect(peak).toBeLessThanOrEqual(8)
  expect(first.has_more).toBe(true)
  expect(first.rows).toHaveLength(500)
  const id = (first.rows[0] as { id: string }).id
  await sessions.update(id, { title: "changed" })
  let page = first
  const result = new Map<string, string>()
  for (let i = 0; i < 6; i++) {
    for (const row of page.rows as { id: string; title: string }[]) result.set(row.id, row.title)
    if (!page.has_more) break
    page = await readDexieDelta(
      "sessions",
      page.next_since,
      undefined,
      undefined,
      page.next_cursor,
      "owner"
    )
  }
  expect(page.has_more).toBe(false)
  expect(result.get(id)).toBe("changed")
  for (const row of rows) expect(result.has(row.id)).toBe(true)
}, 30000)
it("keeps per-device external run outcomes out of the session mirror", async () => {
  await getDb().sessions.clear()
  const session = {
    id: "mobile-private",
    title: "session",
    createdAt: 2,
    updatedAt: 2,
    remoteExternalRunOutcomes: { one: { finalResponse: "answer" } },
  }
  await getDb().sessions.put(session as never)
  const delta = await readDexieDelta("sessions", 0, undefined, undefined, "", "owner")
  const row = delta.rows.find((r) => (r as { id: string }).id === session.id)
  expect(row).toBeDefined()
  expect(row).not.toHaveProperty("remoteExternalRunOutcomes")
})
