import "fake-indexeddb/auto"

/**
 * Devices of one person replicating their data through the in-memory server
 * (ADR-0215 phase 3): capture → push → pull → merge, every merge rule, epoch
 * changes and removal mid-stream, a lying server, and random interleavings
 * that must converge.
 */
import { encodeHlc, type OpHeader } from "@cognia/sync-protocol"

import { revokeDevice } from "../enrollment/manage"
import { TEST_SPACE } from "../enrollment/test-support"
import { __clearAccountSyncKeyCache } from "../vault-store"
import { OpIntegrityError, parkedCounts } from "./applier"
import { markRemoteTransaction } from "./capture-middleware"
import { applyClasses, replaceWithAccount } from "./join"
import { OpOriginError } from "./op-origin"
import { SyncDeviceRemovedError } from "./sync-round"
import {
  closeAll,
  sealedOp,
  settleAll,
  syncedDevices,
  verifiedKeys,
  type SyncDevice,
} from "./test-support"
import type { AccountSyncCaptureState } from "./types"
import { SYNC_SCHEMA_VERSION } from "./tables"
import { getDb } from "@/lib/db/schema"
import { resolveBuiltInSkillSessionBinding } from "@/lib/skills/built-in/context"
import { assertLarkActingIdentity } from "@/lib/auth-providers/feishu/cli/acting-identity"
import { startToolExecutionRun, finishToolExecutionRun } from "@/lib/execution/acting-authority"

jest.mock("@/lib/db/schema", () => {
  const actual = jest.requireActual("@/lib/db/schema")
  // Copied as getters: a cycle can ask for this mock while the schema module is
  // still loading, when reading its exports would throw.
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(actual),
      getDb: { enumerable: true, value: jest.fn(actual.getDb) },
    }
  )
})

beforeEach(() => __clearAccountSyncKeyCache())

const session = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, title: "Plan", createdAt: 1, updatedAt: 1, ...extra }) as never

/** Runs `write` with `Date.now()` pinned, so clocks are ordered as the test says. */
async function at<T>(ms: number, write: () => Promise<T>): Promise<T> {
  const spy = jest.spyOn(Date, "now").mockReturnValue(ms)
  try {
    return await write()
  } finally {
    spy.mockRestore()
  }
}

async function syncedView(device: SyncDevice, table: "sessions" | "characters" | "memories") {
  const rows = (await device.db.table(table).toArray()) as Record<string, unknown>[]
  return rows
    .map((row) => {
      const { syncRevision: _r, workingDir: _w, ...rest } = row
      return rest
    })
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
}

describe("replicating data", () => {
  it("gives a device that emptied its database its own rows back (S06)", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await a.db.sessions.bulkPut([session("mine"), session("mine-too")])
    await settleAll(devices)
    const target = {
      db: a.db,
      spaceId: TEST_SPACE,
      deviceId: (await a.keys()).deviceId,
      now: Date.now,
    }
    await replaceWithAccount(target)
    expect(await a.db.sessions.count()).toBe(0)
    // It writes and pushes again before it pulled, so the server settles its sequence.
    await a.db.sessions.put(session("new"))
    await a.round({ pushOnly: true })
    await a.round({ pullOnly: true })
    expect(await syncedView(a, "sessions")).toHaveLength(3)
    // And it still knows which ops are not its database's when it pulls everything once more.
    await a.db.transaction("rw", a.db.sessions, async (tx) => {
      markRemoteTransaction(tx.idbtrans)
      await a.db.sessions.delete("mine")
    })
    await a.db.syncFieldClocks.delete(["sessions", "mine"])
    await applyClasses(target, { content: true, settings: false })
    await applyClasses(target, { content: true, settings: true })
    await settleAll(devices)
    expect(await syncedView(a, "sessions")).toEqual(await syncedView(b, "sessions"))
    expect(await a.db.sessions.get("mine")).toBeDefined()
    closeAll(devices)
  })

  it.each(["bot", "plugin"])(
    "refuses a synced owned %s turn after its device-local owner disappears",
    async (kind) => {
      const { devices } = await syncedDevices(["a", "b"])
      const [a, b] = devices as [SyncDevice, SyncDevice]
      try {
        await a.db.sessions.put(
          session("owned-turn", { agentTurnOwner: { kind, id: "owner", key: "worker" } })
        )
        await settleAll(devices)
        const received = await b.db.sessions.get("owned-turn")
        expect(received?.agentTurnOwner).toBeUndefined()
        expect(received?.programmaticCreator).toBeUndefined()
        jest.mocked(getDb).mockReturnValue(b.db)
        expect((await resolveBuiltInSkillSessionBinding("owned-turn")).personalLane).toBe(
          "local-session"
        )
        const run = await startToolExecutionRun("owned-turn")
        expect(run.actingIdentity?.trigger).toBe("external-event")
        await expect(
          assertLarkActingIdentity("lark", { sessionId: "owned-turn", executionRunId: run.id })
        ).rejects.toMatchObject({ name: "LarkActingIdentityError" })
        await finishToolExecutionRun(run.id)
      } finally {
        jest
          .mocked(getDb)
          .mockReset()
          .mockImplementation(jest.requireActual("@/lib/db/schema").getDb)
        closeAll(devices)
      }
    }
  )

  it("keeps a synced plugin root out of the personal lane on the receiving device", async () => {
    const { devices, server } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    try {
      await a.db.sessions.put(
        session("plugin-root", {
          title: "Custom title",
          programmaticCreator: "plugin:example",
          agentTurnOwner: { kind: "plugin", id: "example" },
        })
      )
      await settleAll(devices)
      // A build that does not know the creator would let this into the personal lane.
      expect(server.batches[0].ops[0].schemaVer).toBe(2)
      const received = await b.db.sessions.get("plugin-root")
      expect(received?.programmaticCreator).toBe("plugin:example")
      expect(received?.agentTurnOwner).toBeUndefined()
      jest.mocked(getDb).mockReturnValue(b.db)
      expect((await resolveBuiltInSkillSessionBinding("plugin-root")).personalLane).toBe(
        "unverified"
      )
      await expect(
        assertLarkActingIdentity("lark", { sessionId: "plugin-root" })
      ).rejects.toMatchObject({ name: "LarkActingIdentityError" })
    } finally {
      jest.mocked(getDb).mockReset().mockImplementation(jest.requireActual("@/lib/db/schema").getDb)
      closeAll(devices)
    }
  })

  it("carries rows, settings keys and deletes to the other devices, never local fields", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await a.db.sessions.put(session("s1", { workingDir: "/Users/a/repo", pinned: true }))
    await a.db.characters.put({
      id: "c1",
      name: "Writer",
      systemPrompt: "Write",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    await a.db.skills.put({ id: "k0", name: "Built-in", content: "", source: "builtin" } as never)
    await a.db.memories.put({
      id: "m1",
      text: "Prefers tea",
      tags: [],
      vectorDocId: "vec_a",
    } as never)
    await a.db.settings.put({
      id: "singleton",
      profile: { displayName: "Ada" },
      gitSettings: { x: 1 },
    } as never)

    expect((await a.round()).pushed).toBe(4)
    const pulled = await b.round()
    expect(pulled.applied).toBe(4)
    expect([...pulled.tables].sort()).toEqual(["characters", "memories", "sessions", "settings"])

    expect(await b.db.sessions.get("s1")).toMatchObject({ title: "Plan", pinned: true })
    expect((await b.db.sessions.get("s1"))!.workingDir).toBeUndefined()
    expect(await b.db.characters.get("c1")).toMatchObject({ name: "Writer" })
    expect(await b.db.skills.get("k0")).toBeUndefined()
    const memory = await b.db.memories.get("m1")
    expect(memory).toMatchObject({ text: "Prefers tea" })
    expect(memory!.vectorDocId).toBeUndefined()
    const settings = (await b.db.settings.get("singleton")) as unknown as Record<string, unknown>
    expect(settings.profile).toEqual({ displayName: "Ada" })
    expect(settings.gitSettings).toBeUndefined()
    // B applied remote writes without capturing them as its own.
    expect(await b.db.accountSyncOutbox.count()).toBe(0)

    await b.db.sessions.delete("s1")
    await settleAll(devices)
    expect(await a.db.sessions.get("s1")).toBeUndefined()
    closeAll(devices)
  })

  it("replicates GA schema v4 organizational tables while stripping machine-local mounts and built-in presets", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    try {
      await a.db.projects.put({
        id: "proj-1",
        name: "Platform",
        description: "Core repo",
        pinned: true,
        roots: [{ id: "r1", path: "/Users/alice/platform" }],
        rootDir: "/Users/alice/platform",
        additionalDirs: ["/Users/alice/shared"],
        terminalConfig: { defaultShell: "/bin/zsh" },
        knowledgeBase: [],
        sessionIds: ["s-proj"],
        sessionCount: 1,
        messageCount: 1,
        createdAt: new Date(1_000),
        updatedAt: new Date(2_000),
        lastAccessedAt: new Date(2_000),
      } as never)
      await a.db.sessionFolders.put({
        id: "folder-1",
        projectId: "proj-1",
        name: "Architecture",
        order: 0,
        createdAt: 1_000,
        updatedAt: 2_000,
      } as never)
      await a.db.promptPresets.bulkPut([
        {
          id: "preset-user",
          name: "Strict Reviewer",
          content: "Be thorough",
          isBuiltIn: false,
          workingDir: "/Users/alice/local",
          mcpServerIds: ["mcp-local"],
          createdAt: 1_000,
          updatedAt: 2_000,
        },
        {
          id: "preset-builtin",
          name: "Built-in",
          content: "Default",
          isBuiltIn: true,
          createdAt: 1_000,
          updatedAt: 2_000,
        },
      ] as never)
      await a.db.promptOverrides.put({
        id: "override-1",
        promptId: "chat-system",
        scope: "project",
        targetId: "proj-1",
        activeRevisionId: "rev-1",
        rev: 1,
        createdAt: 1_000,
        updatedAt: 2_000,
      } as never)
      await a.db.chatTemplates.put({
        id: "tpl-1",
        name: "RFC",
        body: "Context / Proposal",
        revision: 1,
        usageCount: 9,
        createdAt: 1_000,
        updatedAt: 2_000,
      } as never)
      await a.db.sessions.put(
        session("s-proj", {
          projectId: "proj-1",
          folderId: "folder-1",
          activePresetId: "preset-user",
        })
      )
      await a.db.messages.put({
        id: "m-proj",
        sessionId: "s-proj",
        projectId: "proj-1",
        role: "user",
        parts: [{ type: "text", text: "Kickoff" }],
        createdAt: 2_000,
      } as never)
      await a.db.memories.put({
        id: "mem-proj",
        text: "Uses pnpm workspace",
        projectId: "proj-1",
        tags: ["tooling"],
        vectorDocId: "vec-local",
      } as never)

      await settleAll(devices)

      const proj = await b.db.projects.get("proj-1")
      expect(proj).toMatchObject({
        name: "Platform",
        description: "Core repo",
        pinned: true,
        roots: [],
        knowledgeBase: [],
        sessionIds: [],
        sessionCount: 0,
        messageCount: 0,
      })
      expect(proj?.rootDir).toBeUndefined()
      expect(proj?.additionalDirs).toBeUndefined()
      expect(proj?.terminalConfig).toBeUndefined()

      expect(await b.db.sessionFolders.get("folder-1")).toMatchObject({
        projectId: "proj-1",
        name: "Architecture",
      })
      const preset = await b.db.promptPresets.get("preset-user")
      expect(preset).toMatchObject({ name: "Strict Reviewer", content: "Be thorough" })
      expect(preset?.workingDir).toBeUndefined()
      expect(preset?.mcpServerIds).toBeUndefined()
      expect(await b.db.promptPresets.get("preset-builtin")).toBeUndefined()

      expect(await b.db.promptOverrides.get("override-1")).toMatchObject({
        promptId: "chat-system",
        targetId: "proj-1",
      })
      const tpl = await b.db.chatTemplates.get("tpl-1")
      expect(tpl).toMatchObject({ name: "RFC", body: "Context / Proposal" })
      expect(tpl?.usageCount).toBeUndefined()

      expect(await b.db.sessions.get("s-proj")).toMatchObject({
        projectId: "proj-1",
        folderId: "folder-1",
        activePresetId: "preset-user",
      })
      expect(await b.db.messages.get("m-proj")).toMatchObject({
        sessionId: "s-proj",
        projectId: "proj-1",
      })
      const mem = await b.db.memories.get("mem-proj")
      expect(mem).toMatchObject({ text: "Uses pnpm workspace", projectId: "proj-1" })
      expect(mem?.vectorDocId).toBeUndefined()
    } finally {
      closeAll(devices)
    }
  })

  it("merges concurrent edits per field, and the later write wins a field both changed", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await at(1_000, () => a.db.sessions.put(session("s1")))
    await settleAll(devices)

    await at(2_000, () => a.db.sessions.update("s1", { title: "From A", pinned: true }))
    await at(3_000, () => b.db.sessions.update("s1", { title: "From B", scratchpad: "notes" }))
    await settleAll(devices)

    for (const device of devices) {
      expect(await device.db.sessions.get("s1")).toMatchObject({
        title: "From B",
        pinned: true,
        scratchpad: "notes",
      })
    }
    expect(await syncedView(a, "sessions")).toEqual(await syncedView(b, "sessions"))
    closeAll(devices)
  })

  it("keeps both devices' edits to different properties of the profile", async () => {
    // The profile travelled as one value: one device's name change and the
    // other's bio edit, made at once, ended with one of them lost everywhere.
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await at(1_000, () =>
      a.db.settings.put({
        id: "singleton",
        profile: { displayName: "Original", bio: "Old" },
      } as never)
    )
    await settleAll(devices)
    const profileOf = async (device: SyncDevice) =>
      ((await device.db.settings.get("singleton")) as never as { profile: unknown }).profile
    expect(await profileOf(b)).toEqual({ displayName: "Original", bio: "Old" })

    await at(2_000, async () => {
      const profile = (await profileOf(a)) as Record<string, unknown>
      await a.db.settings.update("singleton", { profile: { ...profile, displayName: "New name" } })
    })
    await at(3_000, async () => {
      const profile = (await profileOf(b)) as Record<string, unknown>
      await b.db.settings.update("singleton", { profile: { ...profile, bio: "New bio" } })
    })
    await settleAll(devices)
    for (const device of devices)
      expect(await profileOf(device)).toEqual({ displayName: "New name", bio: "New bio" })

    // A clear on one device removes every property the other had seen.
    await at(4_000, () => a.db.settings.update("singleton", { profile: undefined } as never))
    await settleAll(devices)
    for (const device of devices) expect(await profileOf(device)).toBeUndefined()
    closeAll(devices)
  })

  it("keeps a row deleted against an older edit, and keeps it alive for a newer one", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await at(1_000, () => a.db.sessions.bulkPut([session("old"), session("new")]))
    await settleAll(devices)

    // `old`: A edits at 2000, B deletes at 3000 → deleted everywhere.
    // `new`: B deletes at 2000, A edits at 3000 → the row survives everywhere, whole.
    // Each device writes in clock order: a clock never moves back, so a later
    // write pinned to an earlier time would still be stamped after the first.
    await at(2_000, () => a.db.sessions.update("old", { title: "Edited" }))
    await at(2_000, () => b.db.sessions.delete("new"))
    await at(3_000, () => a.db.sessions.update("new", { pinned: true }))
    await at(3_000, () => b.db.sessions.delete("old"))
    await settleAll(devices)

    for (const device of devices) {
      expect(await device.db.sessions.get("old")).toBeUndefined()
      expect(await device.db.sessions.get("new")).toMatchObject({ title: "Plan", pinned: true })
    }
    closeAll(devices)
  })

  it("sends a streamed message once, with its final text", async () => {
    const { server, devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    for (let i = 1; i <= 20; i++) {
      await a.db.messages.put({
        id: "m1",
        sessionId: "s1",
        role: "assistant",
        parts: [{ type: "text", text: "word ".repeat(i) }],
        createdAt: 5,
      } as never)
    }
    const before = server.batches.length
    expect((await a.round()).pushed).toBe(1)
    expect(server.batches.length).toBe(before + 1)
    await b.round()
    expect((await b.db.messages.get("m1"))!.parts).toEqual([
      { type: "text", text: "word ".repeat(20) },
    ])
    closeAll(devices)
  })

  it("applies another device's chat into a database that encrypts its content, and back", async () => {
    // As in the app: B's rows and clocks are encrypted at rest, so every read
    // inside the apply transaction decrypts while holding it open.
    const { devices } = await syncedDevices(["a", "b"], undefined, { encrypted: "b" })
    const [a, b] = devices as [SyncDevice, SyncDevice]
    expect(b.db.name.startsWith("cognia-account-")).toBe(true)
    await a.db.sessions.put(session("s1"))
    await a.db.messages.put({
      id: "m1",
      sessionId: "s1",
      role: "user",
      parts: [{ type: "text", text: "hello from a" }],
      createdAt: 5,
    } as never)
    await settleAll(devices)
    expect((await b.db.sessions.get("s1"))!.title).toBe("Plan")
    expect((await b.db.messages.get("m1"))!.parts).toEqual([{ type: "text", text: "hello from a" }])

    // A second write to rows B already holds reads them back (and their clocks) to merge.
    await a.db.messages.put({
      id: "m1",
      sessionId: "s1",
      role: "user",
      parts: [{ type: "text", text: "hello again" }],
      createdAt: 5,
    } as never)
    await b.db.messages.put({
      id: "m2",
      sessionId: "s1",
      role: "assistant",
      parts: [{ type: "text", text: "reply from b" }],
      createdAt: 6,
    } as never)
    await settleAll(devices)
    expect((await b.db.messages.get("m1"))!.parts).toEqual([{ type: "text", text: "hello again" }])
    expect((await a.db.messages.get("m2"))!.parts).toEqual([{ type: "text", text: "reply from b" }])
    closeAll(devices)
  })

  it("leaves a class alone on a device that switched it off", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const capture = (await a.db.accountSyncState.get("capture")) as AccountSyncCaptureState
    await a.db.accountSyncState.put({ ...capture, classes: { content: false, settings: true } })
    await a.db.sessions.put(session("s1"))
    await a.db.settings.put({ id: "singleton", profile: { displayName: "Ada" } } as never)
    await settleAll(devices)
    expect(await b.db.sessions.get("s1")).toBeUndefined()
    expect(
      ((await b.db.settings.get("singleton")) as never as { profile: unknown }).profile
    ).toEqual({
      displayName: "Ada",
    })
    closeAll(devices)
  })
})

describe("epoch changes and removal", () => {
  it("keeps syncing across a rotation another device made, parking ops until it has the key", async () => {
    const { devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await a.db.sessions.put(session("s1"))
    await settleAll(devices)
    // B joined by recovery, so the epoch is already 2; rotate once more from B.
    const { rotateKeys } = await import("../enrollment/manage")
    await rotateKeys(b.context, await b.keys())
    await b.db.sessions.update("s1", { title: "After rotation" })
    const pushed = await b.round()
    expect(pushed.epoch).toBe(3)
    const pulled = await a.round()
    expect(pulled.epoch).toBe(3)
    expect(await a.db.sessions.get("s1")).toMatchObject({ title: "After rotation" })
    expect(await parkedCounts(a.db)).toEqual({ schema: 0, key: 0 })
    closeAll(devices)
  })

  it("stops a removed device, and the rest carry on under the new epoch", async () => {
    const { devices } = await syncedDevices(["a", "b", "c"])
    const [a, b, c] = devices as [SyncDevice, SyncDevice, SyncDevice]
    await revokeDevice(a.context, await a.keys(), (await b.keys()).deviceId)
    await b.db.sessions.put(session("from-b"))
    await expect(b.round()).rejects.toBeInstanceOf(SyncDeviceRemovedError)
    await a.db.sessions.put(session("from-a"))
    await settleAll([a, c])
    expect(await c.db.sessions.get("from-a")).toBeDefined()
    expect(await c.db.sessions.get("from-b")).toBeUndefined()
    closeAll(devices)
  })
})

describe("a lying server", () => {
  async function sealedBy(device: SyncDevice, overrides: Partial<OpHeader> = {}) {
    const { deviceId } = await device.keys()
    const hlc = { ms: 9_000_000_000_000, c: 0 }
    return sealedOp(
      device,
      {
        t: "sessions",
        id: "forged",
        k: "upsert",
        f: { title: ["Forged", encodeHlc({ ...hlc, deviceId })] },
      },
      { hlc, ...overrides }
    )
  }

  it("cannot slip in an op whose signature or device is not from this space", async () => {
    const { server, devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const op = await sealedBy(b)
    server.batches.push({
      firstSeq: 1,
      lastSeq: 1,
      deviceId: op.deviceId,
      ops: [{ ...op, deviceSeq: 2 }],
    })
    await expect(a.round()).rejects.toBeInstanceOf(OpOriginError)
    expect(await a.db.sessions.get("forged")).toBeUndefined()
    closeAll(devices)
  })

  it("cannot replay a removed device's op under a key it never held", async () => {
    const { server, devices } = await syncedDevices(["a", "b", "c"])
    const [a, b, c] = devices as [SyncDevice, SyncDevice, SyncDevice]
    const before = (await verifiedKeys(b)).registry.state.epoch
    // B signs an op that claims the epoch its removal will open, sealed under
    // the only key it ever held, and the server slips it in after the removal.
    const forged = await sealedBy(b, { epoch: before + 1 })
    await revokeDevice(a.context, await a.keys(), (await b.keys()).deviceId)
    await c.round()
    const seq = (server.batches.at(-1)?.lastSeq ?? 0) + 1
    server.batches.push({ firstSeq: seq, lastSeq: seq, deviceId: forged.deviceId, ops: [forged] })
    await expect(c.round()).rejects.toBeInstanceOf(OpOriginError)
    expect(await c.db.sessions.get("forged")).toBeUndefined()
    closeAll(devices)
  })

  it("refuses an op whose ciphertext was swapped", async () => {
    const { server, devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await b.db.sessions.put(session("s1"))
    await b.round()
    const batch = server.batches.at(-1)!
    const other = await sealedBy(b)
    batch.ops[0] = { ...batch.ops[0]!, ct: other.ct }
    await expect(a.round()).rejects.toThrow()
    expect(await a.db.sessions.get("s1")).toBeUndefined()
    closeAll(devices)
  })

  it("parks an op from a newer sync schema instead of dropping or misreading it", async () => {
    const { server, devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    const keys = await b.keys()
    const op = await sealedOp(
      b,
      {
        t: "sessions",
        id: "future",
        k: "upsert",
        f: { title: ["From the future", encodeHlc({ ms: 1, c: 0, deviceId: keys.deviceId })] },
      },
      { schemaVer: SYNC_SCHEMA_VERSION + 1, hlc: { ms: 1, c: 0 } }
    )
    await b.context.api.pushOps(keys, [op])
    const result = await a.round()
    expect(result.parked).toBe(1)
    expect(await parkedCounts(a.db)).toEqual({ schema: 1, key: 0 })
    expect(await a.db.sessions.get("future")).toBeUndefined()
    expect(server.batches).toHaveLength(1)
    closeAll(devices)
  })

  it("never lets a server-side integrity failure change local data", async () => {
    const { server, devices } = await syncedDevices(["a", "b"])
    const [a, b] = devices as [SyncDevice, SyncDevice]
    await b.db.sessions.bulkPut([session("s1"), session("s2")])
    expect((await b.round()).pushed).toBe(2)
    const before = await a.db.accountSyncState.get("cursor")
    // One batch: a sound op, then one that is not an op at all.
    const batch = server.batches.at(-1)!
    expect(batch.ops).toHaveLength(2)
    batch.ops[1] = { deviceId: batch.ops[1]!.deviceId, garbage: true } as never

    await expect(a.round()).rejects.toBeInstanceOf(OpIntegrityError)
    expect(await a.db.sessions.get("s1")).toBeUndefined()
    expect(await a.db.sessions.get("s2")).toBeUndefined()
    expect(await a.db.syncFieldClocks.count()).toBe(0)
    expect(await a.db.accountSyncState.get("cursor")).toEqual(before)
    closeAll(devices)
  })
})

/** Mulberry32: a small seeded generator, so a failing interleaving reproduces. */
function seeded(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe("random interleavings", () => {
  it.each([1, 2, 3, 4, 5])("converge on a profile merged by property (seed %i)", async (seed) => {
    const random = seeded(seed + 100)
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!
    const { devices } = await syncedDevices(["a", "b", "c"])
    const properties = ["displayName", "bio", "pronouns", "statusMessage"]
    let clock = 10_000
    for (let step = 0; step < 60; step++) {
      const device = pick(devices)
      clock += Math.floor(random() * 3)
      const roll = random()
      await at(clock, async () => {
        const row = (await device.db.settings.get("singleton")) as
          { profile?: Record<string, unknown> } | undefined
        const profile = { ...row?.profile }
        if (roll < 0.1) {
          await device.db.settings.put({ ...row, id: "singleton", profile: undefined } as never)
        } else if (roll < 0.25) {
          delete profile[pick(properties)]
          await device.db.settings.put({ ...row, id: "singleton", profile } as never)
        } else if (roll < 0.75) {
          profile[pick(properties)] = `v${step}`
          await device.db.settings.put({ ...row, id: "singleton", profile } as never)
        } else {
          await device.round()
        }
      })
    }
    await settleAll(devices, 10)
    const profiles = await Promise.all(
      devices.map(async (device) => {
        const profile = (
          (await device.db.settings.get("singleton")) as never as {
            profile?: Record<string, unknown>
          }
        )?.profile
        // Key order differs between a local write and a merge; the content may not.
        return JSON.stringify(profile ? Object.entries(profile).sort() : null)
      })
    )
    expect(new Set(profiles).size).toBe(1)
    closeAll(devices)
  })

  it.each([1, 2, 3, 4, 5])("converge (seed %i)", async (seed) => {
    const random = seeded(seed)
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!
    const { devices } = await syncedDevices(["a", "b", "c"])
    const ids = ["s1", "s2", "s3", "s4"]
    let clock = 10_000
    for (let step = 0; step < 60; step++) {
      const device = pick(devices)
      const id = pick(ids)
      clock += Math.floor(random() * 3) // equal times happen: the device id breaks the tie
      const roll = random()
      await at(clock, async () => {
        if (roll < 0.15) await device.db.sessions.delete(id)
        else if (roll < 0.35)
          await device.db.sessions.put(session(id, { title: `t${step}`, pinned: random() < 0.5 }))
        else if (roll < 0.6) await device.db.sessions.update(id, { title: `u${step}` })
        else if (roll < 0.8) await device.db.sessions.update(id, { scratchpad: `n${step}` })
        else await device.round()
      })
    }
    await settleAll(devices, 10)
    const [first, ...others] = await Promise.all(
      devices.map((device) => syncedView(device, "sessions"))
    )
    for (const other of others) expect(other).toEqual(first)
    closeAll(devices)
  })
})
