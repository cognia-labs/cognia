/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"
import { waitFor } from "@testing-library/dom"

jest.mock("@/lib/runtime/document-navigation", () => ({
  __esModule: true,
  ...jest.requireActual("@/lib/runtime/document-navigation"),
}))

/** Lets a test move the client onto a different host mid-run. */
let companionConfig: { deviceId: string; targetId?: string; accountId?: string } | null = null
let companionGeneration = 0
jest.mock("@/lib/tauri/transport-companion", () => ({
  loadCompanionConfig: () => companionConfig,
  getCompanionConfigGeneration: () => companionGeneration,
}))

import { createResyncNotice } from "@/lib/tauri/resync-coordinator"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { TransportTier } from "@/lib/tauri/transport-companion"
import type { Transport } from "@/lib/tauri/transport-types"

import {
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  getDb,
  whenSeeded,
} from "@/lib/db/schema"
import { enqueueOutbound } from "@/lib/db/outbound-jobs"

import {
  COMPANION_SYNC_DOMAINS,
  __resetSyncStateForTests,
  SYNC_HANDLER_TABLES,
  BEHIND_RETRY_DELAYS_MS,
  installBehindTableRetry,
  installEventDrivenSync,
  EVENT_SYNC_COALESCE_MS,
  FOREGROUND_SYNC_COOLDOWN_MS,
  FOREGROUND_SYNC_MIN_AWAY_MS,
  FOREGROUND_SYNC_RELAY_COOLDOWN_MS,
  installForegroundSync,
  installNetworkSync,
  installResumeSync,
  installWorkflowRunStatusSync,
  getSyncStateFor,
  recoverMirror,
  rewindSyncTable,
  runSyncDown,
  runStagedSyncDown,
  snapshotSyncStates,
  subscribeSyncStates,
  SYNC_MAX_CONCURRENT_PULLS,
  SYNC_RELAY_CONCURRENT_PULLS,
  SYNC_STAGES,
  SYNC_TABLE_DEPENDENCIES,
  SYNC_TABLE_STAGES,
  syncTablesBehind,
  syncTablesForStage,
} from "./companion-sync"
import { SYNC_TABLE_SOURCES } from "@/lib/data-governance/table-catalog"
import {
  SNAPSHOT_MIRROR_TABLES,
  SYNCABLE_TABLE_NAMES,
  type SyncOutcome,
  type SyncableTable,
} from "./types"
import { syncSessions } from "./handlers/sessions"

function makeOkOutcome(table: SyncableTable, applied = 1, nextSince = 1): SyncOutcome {
  return { ok: true, result: { table, applied, nextSince } }
}
function makeFailOutcome(
  table: SyncableTable,
  reason: "transport" | "not_implemented"
): SyncOutcome {
  return { ok: false, failure: { table, reason, message: `mock-${reason}` } }
}

function makeTransport(): Transport {
  return {
    call: jest.fn(),
    subscribe: jest.fn(() => () => {}),
  }
}

/** As the real `CompanionTransport` names its carrier (P02). */
function makeTieredTransport(tier: () => TransportTier): Transport {
  return Object.assign(makeTransport(), { getActiveTier: tier })
}

async function settle(ticks = 12): Promise<void> {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  __resetSyncStateForTests()
  // Unpaired unless the case says otherwise. Without this, a case that moves
  // the client onto another host leaks that host into the next one, which now
  // decides whether the cold-start mirror wipe fires.
  companionConfig = null
  companionGeneration = 0
})

describe("resumable table cursors", () => {
  it("resumes from successfully applied pages after a later page failed", async () => {
    const t = makeTransport()
    const run = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        failure: {
          table: "messages",
          reason: "transport",
          message: "page interrupted",
          progress: { table: "messages", applied: 500, nextSince: 1000, nextCursor: "row-500" },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        result: {
          table: "messages",
          applied: 100,
          nextSince: 1000,
          nextCursor: "row-600",
        },
      })
    const opts = { transport: t, handlers: [{ table: "messages" as const, run }] }
    await runSyncDown(opts)
    expect(getSyncStateFor("messages")).toMatchObject({
      since: 1000,
      cursor: "row-500",
      lastError: "page interrupted",
    })
    await runSyncDown(opts)
    expect(run.mock.calls[1][1]).toMatchObject({ since: 1000, cursor: "row-500" })
    expect(getSyncStateFor("messages")).toMatchObject({
      since: 1000,
      cursor: "row-600",
      lastError: null,
    })
  })
})

describe("a client away longer than the Host keeps its deletions (S08)", () => {
  function hostRow(table: SyncableTable, id: string, at = 10) {
    const key = getDb().table(SYNC_TABLE_SOURCES[table]).schema.primKey.keyPath as string
    return {
      ...{ id, sessionId: "s", conversationKey: id, title: id, name: id, status: "queued" },
      ...{ createdAt: at, updatedAt: at, importedAt: at, ts: at, lastReadAt: at },
      ...{ lastAccessedAt: at, unreadCount: 0, request: {}, envelope: {}, parts: [] },
      [key]: id,
    }
  }

  /** Answers each pull with the next page; a page that is an Error fails it. */
  function hostAnswering(pages: Array<object[] | Error>): Transport {
    let sent = 0
    return {
      ...makeTransport(),
      call: jest.fn(async () => {
        const page = pages[sent++]
        if (page instanceof Error) throw page
        return {
          rows: page,
          deleted_ids: [],
          next_since: sent,
          next_cursor: `page-${sent}`,
          has_more: sent < pages.length,
        }
      }) as unknown as Transport["call"],
    }
  }

  async function mirrorThenLeave(table: SyncableTable) {
    await whenSeeded()
    const store = getDb().table(SYNC_TABLE_SOURCES[table])
    await store.clear()
    const row = (id: string) => hostRow(table, id)
    const pull = (transport: Transport) => runSyncDown({ transport, only: [table] })
    const first = await pull(hostAnswering([[row("gone"), row("edited"), row("kept")]]))
    expect(first).toMatchObject([{ ok: true }])
    await store.put(row("local"))
    await store.put({ ...(await store.get("edited")), ...hostRow(table, "edited", 20) })
    __resetSyncStateForTests()
    await getDb().hostSyncCursors.put({
      serverKey: "",
      table,
      since: 500,
      cursor: "before-leaving",
      lastSyncAt: Date.now() - 91 * 86_400_000,
      lastError: null,
    })
    const ids = async () => ((await store.toCollection().primaryKeys()) as string[]).sort()
    return { row, pull, ids }
  }

  it.each([...SNAPSHOT_MIRROR_TABLES])(
    "rebuilds %s and keeps what was made or edited here",
    async (table) => {
      const { row, pull, ids } = await mirrorThenLeave(table)
      const host = hostAnswering([[row("kept")], [row("second")]])
      expect(await pull(host)).toMatchObject([{ ok: true }])
      expect((host.call as jest.Mock).mock.calls[0][1]).toMatchObject({ since: 0 })
      // An environment lives on the Host only, so one this device made before
      // that was so goes with the first full answer (ADR-0281).
      const own = table === "projectEnvironments" ? [] : ["local"]
      expect(await ids()).toEqual(["edited", "kept", ...own, "second"])
      expect(getSyncStateFor(table)).toMatchObject({ cursor: "page-2" })
    }
  )

  it("removes nothing until the last page, and goes on from a page that failed", async () => {
    const { row, pull, ids } = await mirrorThenLeave("issues")
    const dropped = await pull(hostAnswering([[row("kept")], new Error("relay dropped"), []]))
    expect(dropped).toMatchObject([{ ok: false }])
    expect(await ids()).toEqual(["edited", "gone", "kept", "local"])
    const rest = hostAnswering([[row("second")]])
    await pull(rest)
    expect((rest.call as jest.Mock).mock.calls[0][1]).toMatchObject({ since: 1, cursor: "page-1" })
    expect(await ids()).toEqual(["edited", "kept", "local", "second"])
  })

  it("starts over when the process that began the rebuild is gone", async () => {
    const { row, pull, ids } = await mirrorThenLeave("issues")
    await pull(hostAnswering([[row("kept")], new Error("app killed"), []]))
    await new Promise((resolve) => setTimeout(resolve, 5))
    const saved = await getDb().hostSyncCursors.get(["", "issues"])
    __resetSyncStateForTests()
    await getDb().hostSyncCursors.put(saved!)
    const again = hostAnswering([[row("kept")]])
    await pull(again)
    expect((again.call as jest.Mock).mock.calls[0][1]).toMatchObject({ since: 0 })
    expect(await ids()).toEqual(["edited", "kept", "local"])
  })

  it("goes on with the rebuild after a held row ended the pull", async () => {
    await mirrorThenLeave("issues")
    const answer = (extra: object) => ({
      ok: true as const,
      result: { table: "issues" as const, applied: 1, nextSince: 9, ...extra },
    })
    const run = jest
      .fn()
      .mockResolvedValue(answer({}))
      .mockResolvedValueOnce(answer({ held: true }))
    const opts = { transport: makeTransport(), handlers: [{ table: "issues" as const, run }] }
    for (let pull = 0; pull < 3; pull++) await runSyncDown(opts)
    const cursors = run.mock.calls.map(([, cursor]) => cursor)
    expect(cursors[0]).toMatchObject({ since: 0, rebuild: new Set() })
    expect(cursors[1]).toMatchObject({ since: 9 })
    expect(cursors[1].rebuild).toBe(cursors[0].rebuild)
    expect(cursors[2].rebuild).toBeUndefined()
  })

  describe("whose first pull never finished (S06)", () => {
    const DAY = 86_400_000

    /** A first pull that landed one page, then lost its Host. */
    async function interrupted() {
      companionConfig = { deviceId: "device-a", targetId: "host-a", accountId: "acct" }
      await whenSeeded()
      await getDb().issues.clear()
      const row = (id: string) => hostRow("issues", id)
      const pull = (transport: Transport) => runSyncDown({ transport, only: ["issues"] })
      const cursor = () => getDb().hostSyncCursors.where("table").equals("issues").first()
      await pull(hostAnswering([[row("gone"), row("kept")], new Error("relay dropped"), []]))
      await settle()
      const saved = (await cursor())!
      __resetSyncStateForTests()
      await settle()
      const ids = async () =>
        ((await getDb().issues.toCollection().primaryKeys()) as string[]).sort()
      return { row, pull, saved, cursor, ids }
    }

    it("goes on from its page while the Host still knows every deletion", async () => {
      const { row, pull, saved, cursor } = await interrupted()
      expect(saved).toMatchObject({ since: 1, lastSyncAt: null, startedAt: expect.any(Number) })
      await getDb().hostSyncCursors.put({ ...saved, startedAt: Date.now() - 89 * DAY })
      const rest = hostAnswering([[row("second")]])
      await pull(rest)
      expect((rest.call as jest.Mock).mock.calls[0][1]).toMatchObject({ since: 1 })
      await settle()
      const done = await cursor()
      expect(done).toMatchObject({ lastSyncAt: expect.any(Number) })
      expect(done?.startedAt).toBeUndefined()
    })

    it.each([
      ["began too long ago", { startedAt: Date.now() - 91 * DAY }],
      ["does not say when it began", { startedAt: undefined }],
    ])("is read again from zero and compared when it %s", async (_name, change) => {
      const { row, pull, saved, ids } = await interrupted()
      await getDb().hostSyncCursors.put({ ...saved, ...change })
      const again = hostAnswering([[row("kept")], [row("second")]])
      expect(await pull(again)).toMatchObject([{ ok: true }])
      expect((again.call as jest.Mock).mock.calls[0][1]).toMatchObject({ since: 0 })
      expect(await ids()).toEqual(["kept", "second"])
    })
  })

  it("never removes a row on a first pull, whatever stamp it carries", async () => {
    await whenSeeded()
    await getDb().issues.clear()
    // As a backup of another paired device restores it.
    await getDb().issues.put({ ...hostRow("issues", "restored"), syncedFromHostAt: 10 } as never)
    await runSyncDown({
      transport: hostAnswering([[hostRow("issues", "host")]]),
      only: ["issues"],
    })
    expect((await getDb().issues.toCollection().primaryKeys()).sort()).toEqual(["host", "restored"])
  })
})

describe("rewindSyncTable", () => {
  const page = (nextSince: number) => ({
    ok: true as const,
    result: { table: "memories" as const, applied: 1, nextSince, nextCursor: `c${nextSince}` },
  })

  it("makes the next pull start from zero", async () => {
    const t = makeTransport()
    const run = jest.fn().mockResolvedValueOnce(page(500)).mockResolvedValueOnce(page(500))
    const opts = { transport: t, handlers: [{ table: "memories" as const, run }] }
    await runSyncDown(opts)
    expect(getSyncStateFor("memories")).toMatchObject({ since: 500 })
    rewindSyncTable("memories")
    expect(getSyncStateFor("memories")).toMatchObject({ since: 0 })
    expect(getSyncStateFor("memories").cursor).toBeUndefined()
    await runSyncDown(opts)
    expect(run.mock.calls[1][1]).toMatchObject({ since: 0 })
    expect(run.mock.calls[1][1].cursor).toBeUndefined()
  })

  it("keeps a pull already in flight from writing its watermark over the rewind", async () => {
    const t = makeTransport()
    let release: (value: unknown) => void = () => {}
    const run = jest.fn(
      () =>
        new Promise<SyncOutcome>((resolve) => {
          release = resolve as (value: unknown) => void
        })
    )
    const pending = runSyncDown({ transport: t, handlers: [{ table: "memories", run }] })
    while (run.mock.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 1))
    rewindSyncTable("memories")
    release(page(900))
    await pending
    expect(getSyncStateFor("memories")).toMatchObject({ since: 0 })
  })
})

describe("sync stages", () => {
  it("assigns every governed table to exactly one stage", () => {
    const staged = SYNC_STAGES.flatMap((stage) => [...syncTablesForStage(stage)])
    expect(new Set(staged)).toEqual(new Set(SYNCABLE_TABLE_NAMES))
    expect(staged).toHaveLength(SYNCABLE_TABLE_NAMES.length)
  })

  it("keeps the first screen's tables in `critical` and the heavy ones out of it", () => {
    // The stage list is a product decision, so it is pinned rather than
    // derived: what a client must have before it may call itself online.
    expect(syncTablesForStage("critical")).toEqual([
      "settings",
      "characters",
      "sessions",
      "conversationOverrides",
      // The tab bar draws its unread badge before any conversation is opened,
      // so the pointers it counts belong to the first screen too.
      "sessionState",
      // Folders are sections of that same list: a conversation filed into one
      // that has not arrived renders loose, then jumps.
      "sessionFolders",
    ])
    // `messages` and `memories` are the two largest applies in the pipeline —
    // the transcript tail and the row-by-row DEK decrypt. Neither may gate
    // first paint.
    expect(SYNC_TABLE_STAGES.messages).toBe("interactive")
    expect(SYNC_TABLE_STAGES.memories).toBe("background")
  })

  it("pulls characters before sessions so no chat row paints without its identity", () => {
    const critical = syncTablesForStage("critical")
    expect(critical.indexOf("characters")).toBeLessThan(critical.indexOf("sessions"))
  })

  it("runs only the requested stage's handlers", async () => {
    const characters = jest.fn(async () => makeOkOutcome("characters"))
    const messages = jest.fn(async () => makeOkOutcome("messages"))

    const outcomes = await runSyncDown({
      transport: makeTransport(),
      stages: ["critical"],
      handlers: [
        { table: "characters", stage: "critical", run: characters },
        { table: "messages", stage: "interactive", run: messages },
      ],
    })

    expect(characters).toHaveBeenCalledTimes(1)
    expect(messages).not.toHaveBeenCalled()
    expect(outcomes).toHaveLength(1)
  })

  it("treats an injected handler with no stage as critical", async () => {
    const characters = jest.fn(async () => makeOkOutcome("characters"))

    await runSyncDown({
      transport: makeTransport(),
      stages: ["critical"],
      handlers: [{ table: "characters", run: characters }],
    })

    expect(characters).toHaveBeenCalledTimes(1)
  })
})

describe("runStagedSyncDown", () => {
  it("resolves `critical` before the later stages have run", async () => {
    const order: string[] = []
    const handler = (table: SyncableTable, stage: "critical" | "interactive" | "background") => ({
      table,
      stage,
      run: jest.fn(async () => {
        order.push(table)
        return makeOkOutcome(table)
      }),
    })
    const handlers = [
      handler("sessions", "critical"),
      handler("messages", "interactive"),
      handler("memories", "background"),
    ]

    const staged = runStagedSyncDown({ transport: makeTransport(), handlers })
    await staged.critical

    // The whole point: the boot path is released with only `critical` done.
    expect(order).toEqual(["sessions"])

    await staged.whenComplete
    expect(order).toEqual(["sessions", "messages", "memories"])
  })

  describe("a second recovery while the first still drains (S08)", () => {
    /** The Host's version of the chat list, and which one each pull read. */
    function hostWithVersion() {
      const host = { version: 1 }
      const read: number[] = []
      let openMessages: () => void = () => undefined
      const messagesGate = new Promise<void>((resolve) => {
        openMessages = resolve
      })
      const run = {
        sessions: jest.fn(async () => {
          read.push(host.version)
          return makeOkOutcome("sessions", 1, host.version)
        }),
        messages: jest.fn(async () => {
          await messagesGate
          return makeOkOutcome("messages")
        }),
        memories: jest.fn(async () => makeOkOutcome("memories")),
      }
      const handlers = [
        { table: "sessions" as const, stage: "critical" as const, run: run.sessions },
        { table: "messages" as const, stage: "interactive" as const, run: run.messages },
        { table: "memories" as const, stage: "background" as const, run: run.memories },
      ]
      return { host, read, run, handlers, openMessages }
    }

    it("reads the critical tables again after the first had finished them", async () => {
      const { host, read, run, handlers, openMessages } = hostWithVersion()
      const transport = makeTransport()
      const first = runStagedSyncDown({ transport, handlers })
      await first.critical
      await settle()

      host.version = 2
      const second = runStagedSyncDown({ transport, handlers })
      await second.critical
      expect(read).toEqual([1, 2])
      expect(getSyncStateFor("sessions")).toMatchObject({ since: 2 })

      openMessages()
      await expect(first.whenComplete).resolves.toHaveLength(2)
      await expect(second.whenComplete).resolves.toHaveLength(3)
      // The newer run took the later stages over.
      expect(run.memories).toHaveBeenCalledTimes(1)
    })

    it("does not let a revoked recovery take over live background stages", async () => {
      const { handlers, openMessages, run } = hostWithVersion()
      const transport = makeTransport()
      const current = runStagedSyncDown({ transport, handlers })
      await current.critical
      const expired = new AbortController()
      expired.abort()
      const late = runStagedSyncDown({ transport, handlers, signal: expired.signal })
      openMessages()
      await expect(late.critical).resolves.toMatchObject([{ ok: false }])
      await expect(late.whenComplete).resolves.toHaveLength(1)
      await expect(current.whenComplete).resolves.toHaveLength(3)
      expect(run.sessions).toHaveBeenCalledTimes(1)
      expect(run.memories).toHaveBeenCalledTimes(1)
    })

    it("does not join critical tables still being read from before the gap", async () => {
      const { host, read, handlers, openMessages } = hostWithVersion()
      const transport = makeTransport()
      const first = runStagedSyncDown({ transport, handlers })
      host.version = 1
      while (read.length === 0) await settle(1)
      host.version = 2
      const second = runStagedSyncDown({ transport, handlers })
      openMessages()
      await Promise.all([first.critical, second.critical])
      expect(read).toEqual([1, 2])
      await second.whenComplete
    })
  })

  it("surfaces a broken pipeline on `critical` while still draining later stages", async () => {
    const messages = jest.fn(async () => makeOkOutcome("messages"))
    const staged = runStagedSyncDown({
      transport: makeTransport(),
      handlers: [
        {
          table: "sessions",
          stage: "critical",
          run: jest.fn(async () => {
            throw new Error("transport exploded")
          }),
        },
        { table: "messages", stage: "interactive", run: messages },
      ],
    })

    // The boot path reconnects off this rejection — resolving would flip the
    // client to "online" over a sync that never ran.
    await expect(staged.critical).rejects.toThrow("transport exploded")
    // `whenComplete` is nobody's await, so it must not reject; the stages that
    // can still run, do.
    await expect(staged.whenComplete).resolves.toEqual([makeOkOutcome("messages")])
    expect(messages).toHaveBeenCalledTimes(1)
  })
})

describe("SYNC_HANDLER_TABLES registry", () => {
  it("has exactly one handler for every governed sync table", () => {
    expect(new Set(SYNC_HANDLER_TABLES)).toEqual(new Set(SYNCABLE_TABLE_NAMES))
    expect(SYNC_HANDLER_TABLES).toHaveLength(SYNCABLE_TABLE_NAMES.length)
  })

  it("has one closed authority/direction/deletion descriptor per handler", () => {
    expect(new Set(Object.keys(COMPANION_SYNC_DOMAINS))).toEqual(new Set(SYNC_HANDLER_TABLES))
    for (const descriptor of Object.values(COMPANION_SYNC_DOMAINS)) {
      expect(descriptor.authority).toBe("host")
      expect(descriptor.direction).toBe("host-to-client")
      expect(descriptor.allowedWrites).toEqual(["host"])
      expect(["tombstone", "append-only", "ttl"]).toContain(descriptor.deletionPolicy)
    }
  })
})

describe("runSyncDown", () => {
  it("does not apply a late sync page from a retired document", async () => {
    await whenSeeded()
    const navigation = await import("@/lib/runtime/document-navigation")
    const owner = new AbortController()
    const current = jest.spyOn(navigation, "getDocumentNavigation").mockReturnValue({
      signal: owner.signal,
      wait: () => undefined,
    })
    const t = makeTransport()
    const id = "retired-document-session"
    ;(t.call as jest.Mock).mockImplementation(async () => {
      owner.abort()
      return {
        rows: [{ id, title: "late", createdAt: 1, updatedAt: 1 }],
        deleted_ids: [],
        next_since: 1,
      }
    })
    const run = () =>
      runSyncDown({
        transport: t,
        handlers: [{ table: "sessions", run: syncSessions }],
        only: ["sessions"],
      })
    try {
      expect((await run())[0].ok).toBe(false)
      expect(await getDb().sessions.get(id)).toBeUndefined()
      expect((await run())[0].ok).toBe(false)
      expect(t.call).toHaveBeenCalledTimes(1)
    } finally {
      current.mockRestore()
    }
  })

  it("fences a delayed real apply across A to B to A even when the database is unchanged", async () => {
    await whenSeeded()
    companionConfig = { deviceId: "identity-a", targetId: "host-a" }
    const t = makeTransport()
    let release!: (value: unknown) => void
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    ;(t.call as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve
          started()
        })
    )
    const pending = runSyncDown({
      transport: t,
      handlers: [{ table: "sessions", run: syncSessions }],
      only: ["sessions"],
    })
    await ready
    companionConfig = { deviceId: "identity-b", targetId: "host-b" }
    companionGeneration++
    companionConfig = { deviceId: "identity-a", targetId: "host-a" }
    companionGeneration++
    release({
      rows: [{ id: "stale-generation", title: "stale", createdAt: 1, updatedAt: 1 }],
      deleted_ids: [],
      next_since: 1,
    })
    expect((await pending)[0].ok).toBe(false)
    expect(await getDb().sessions.get("stale-generation")).toBeUndefined()
  })

  it("does not reuse a previous host's full in-flight run", async () => {
    companionConfig = { deviceId: "full-a", targetId: "full-a" }
    const transport = makeTransport()
    let release!: () => void
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const first = runSyncDown({
      transport,
      handlers: [
        {
          table: "sessions",
          run: async () => {
            started()
            await new Promise<void>((resolve) => {
              release = resolve
            })
            return makeOkOutcome("sessions")
          },
        },
      ],
    })
    await ready
    companionConfig = { deviceId: "full-b", targetId: "full-b" }
    companionGeneration++
    const second = runSyncDown({
      transport,
      handlers: [{ table: "sessions", run: async () => makeOkOutcome("sessions", 1, 8) }],
    })
    expect(second).not.toBe(first)
    expect((await second)[0].ok).toBe(true)
    release()
    expect((await first)[0].ok).toBe(false)
  })

  it("accepts an empty handler set with the production transport default", async () => {
    await expect(runSyncDown({ handlers: [] })).resolves.toEqual([])
  })

  it("runs every handler and aggregates outcomes", async () => {
    const transport = makeTransport()
    const handlers = [
      {
        table: "characters" as const,
        run: jest.fn().mockResolvedValue(makeOkOutcome("characters", 3, 10)),
      },
      { table: "skills" as const, run: jest.fn().mockResolvedValue(makeOkOutcome("skills", 2, 5)) },
    ]

    const outcomes = await runSyncDown({ transport, handlers })

    expect(outcomes).toHaveLength(2)
    expect(outcomes.every((o) => o.ok)).toBe(true)
    for (const h of handlers) {
      expect(h.run).toHaveBeenCalledTimes(1)
    }
  })

  it("advances the per-table cursor on success", async () => {
    const transport = makeTransport()
    const handler = jest.fn()
    handler.mockResolvedValueOnce(makeOkOutcome("characters", 1, 100))
    handler.mockResolvedValueOnce(makeOkOutcome("characters", 1, 200))

    const handlers = [{ table: "characters" as const, run: handler }]

    await runSyncDown({ transport, handlers })
    await runSyncDown({ transport, handlers })

    // Second invocation should pass `since: 100` to the handler.
    expect(handler.mock.calls[1][1]).toMatchObject({ since: 100 })
    expect(snapshotSyncStates().characters.since).toBe(200)
    expect(getSyncStateFor("characters")).toMatchObject({ since: 200, lastError: null })
  })

  // The host's read bucket is per DEVICE. Before this, one drained bucket
  // turned into one refusal per remaining table: measured against a headless
  // host on loopback, 23 of 43 tables ended every boot empty.
  it("waits out a quota refusal and re-runs the same table", async () => {
    const transport = makeTransport()
    const run = jest.fn<Promise<SyncOutcome>, [Transport, { since: number }]>()
    run.mockResolvedValueOnce({
      ok: false,
      failure: {
        table: "characters",
        reason: "rate_limited",
        message: "over quota",
        retryAfterMs: 5,
      },
    })
    run.mockResolvedValueOnce(makeOkOutcome("characters", 1, 42))

    const outcomes = await runSyncDown({
      transport,
      handlers: [{ table: "characters" as const, run }],
    })

    expect(run).toHaveBeenCalledTimes(2)
    expect(outcomes[0].ok).toBe(true)
    expect(getSyncStateFor("characters")).toMatchObject({ since: 42, lastError: null })
  })

  it("gives up on a table the host keeps refusing rather than looping forever", async () => {
    const transport = makeTransport()
    const run = jest.fn<Promise<SyncOutcome>, [Transport, { since: number }]>().mockResolvedValue({
      ok: false,
      failure: {
        table: "characters",
        reason: "rate_limited",
        message: "over quota",
        retryAfterMs: 1,
      },
    })

    const outcomes = await runSyncDown({
      transport,
      handlers: [{ table: "characters" as const, run }],
    })

    // One attempt plus the bounded retries, then reported.
    expect(run).toHaveBeenCalledTimes(4)
    expect(outcomes[0].ok).toBe(false)
    expect(getSyncStateFor("characters").lastError).toContain("over quota")
  })

  // The cooldown is shared because the quota is. A refusal recorded while one
  // table was running has to park the tables behind it too, or the staged
  // bootstrap's other chains keep the bucket pinned.
  it("parks a later table after an earlier one was refused", async () => {
    const transport = makeTransport()
    const refused = jest.fn<Promise<SyncOutcome>, [Transport, { since: number }]>()
    refused.mockResolvedValueOnce({
      ok: false,
      failure: {
        table: "characters",
        reason: "rate_limited",
        message: "over quota",
        retryAfterMs: 30,
      },
    })
    refused.mockResolvedValueOnce(makeOkOutcome("characters", 1, 1))
    const later = jest.fn().mockResolvedValue(makeOkOutcome("skills", 1, 1))

    const startedAt = Date.now()
    await runSyncDown({
      transport,
      handlers: [
        { table: "characters" as const, run: refused },
        { table: "skills" as const, run: later },
      ],
    })

    expect(later).toHaveBeenCalledTimes(1)
    // The second table did not start until the stated wait had elapsed.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(25)
  })

  it("lets another Host answer while the last one is still cooling down (P08)", async () => {
    const transport = makeTransport()
    companionConfig = { deviceId: "device-a", targetId: "host-a", accountId: "acct" }
    const cooling = jest.fn(async () => ({
      ok: false as const,
      failure: {
        table: "characters" as const,
        reason: "rate_limited" as const,
        message: "over quota",
        retryAfterMs: 30_000,
      },
    }))
    const controller = new AbortController()
    const onA = runSyncDown({
      transport,
      signal: controller.signal,
      handlers: [{ table: "characters" as const, run: cooling }],
    })
    while (cooling.mock.calls.length === 0) await settle(1)
    await settle()
    companionConfig = { deviceId: "device-b", targetId: "host-b", accountId: "acct" }
    companionGeneration++

    const startedAt = Date.now()
    const onB = await runSyncDown({
      transport,
      handlers: [{ table: "skills" as const, run: jest.fn(async () => makeOkOutcome("skills")) }],
    })
    expect(onB[0].ok).toBe(true)
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    controller.abort()
    await onA
  })

  it("wakes a parked table on the latest refusal, not the one it fell asleep on (P08)", async () => {
    const transport = makeTransport()
    const refusal = (table: SyncableTable, retryAfterMs: number): SyncOutcome => ({
      ok: false,
      failure: { table, reason: "rate_limited", message: "over quota", retryAfterMs },
    })
    const startedAt = Date.now()
    const at: number[] = []
    const early = jest
      .fn()
      .mockImplementationOnce(async () => refusal("characters", 40))
      .mockImplementation(async () => {
        at.push(Date.now() - startedAt)
        return makeOkOutcome("characters")
      })
    const late = jest
      .fn()
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return refusal("skills", 200)
      })
      .mockImplementation(async () => makeOkOutcome("skills"))
    await runSyncDown({
      transport,
      handlers: [
        // Already asking when the other is refused and parked.
        { table: "skills" as const, run: late },
        { table: "characters" as const, run: early },
      ],
    })
    expect(early).toHaveBeenCalledTimes(2)
    expect(at[0]).toBeGreaterThanOrEqual(200)
  })

  it("captures lastError on a failing handler without breaking the others", async () => {
    const transport = makeTransport()
    const handlers = [
      {
        table: "characters" as const,
        run: jest.fn().mockResolvedValue(makeFailOutcome("characters", "transport")),
      },
      {
        table: "skills" as const,
        run: jest.fn().mockResolvedValue(makeOkOutcome("skills", 1, 1)),
      },
    ]

    const outcomes = await runSyncDown({ transport, handlers })

    expect(outcomes[0].ok).toBe(false)
    expect(outcomes[1].ok).toBe(true)
    const states = snapshotSyncStates()
    expect(states.characters.lastError).toContain("mock-transport")
    expect(states.skills.lastError).toBeNull()
  })

  it("does not advance the cursor on a failing handler", async () => {
    const transport = makeTransport()
    const handler = jest.fn().mockResolvedValue(makeFailOutcome("characters", "transport"))
    const handlers = [{ table: "characters" as const, run: handler }]

    await runSyncDown({ transport, handlers })

    expect(snapshotSyncStates().characters.since).toBe(0)
  })

  it("never regresses the per-table cursor when a stale outcome lands late", async () => {
    // ADR-0027 monotonic-cursor invariant: a targeted `opts.only` run and a
    // full background pull share the same `stateMap[table]`. If the targeted
    // run's outcome arrives AFTER the full run already advanced the cursor
    // past it, the late writer must not regress `state.since`.
    const transport = makeTransport()
    const handler = jest.fn()
    // First run advances cursor to 500.
    handler.mockResolvedValueOnce(makeOkOutcome("characters", 1, 500))
    // A subsequent stale outcome with nextSince=200 must be ignored.
    handler.mockResolvedValueOnce(makeOkOutcome("characters", 1, 200))
    const handlers = [{ table: "characters" as const, run: handler }]

    await runSyncDown({ transport, handlers })
    expect(snapshotSyncStates().characters.since).toBe(500)

    await runSyncDown({ transport, handlers, only: ["characters"] })
    // Cursor must stay at 500 — stale outcome ignored by the monotonic guard.
    expect(snapshotSyncStates().characters.since).toBe(500)
  })

  it("coalesces overlapping session pulls while fetching writes made during the first response", async () => {
    const rows = Array.from({ length: 1_000 }, (_, index) => ({
      id: `transfer-${index}`,
      title: `Session ${index}`,
      createdAt: index + 1,
      updatedAt: index + 1,
      systemPrompt: "x".repeat(1_000),
    }))
    const laterRow = { id: "transfer-later", title: "Later", createdAt: 1_001, updatedAt: 1_001 }
    const initialDelta = { rows, deleted_ids: [], next_since: 1_000 }
    const laterDelta = { rows: [laterRow], deleted_ids: [], next_since: 1_001 }
    let releaseFirst!: () => void
    let started!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    const firstResponse = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let responseBytes = 0
    const transport = makeTransport()
    ;(transport.call as jest.Mock).mockImplementation(async (_command, args) => {
      const delta = args.since === 0 ? initialDelta : laterDelta
      if (args.since === 0) {
        started()
        await firstResponse
      }
      responseBytes += JSON.stringify(delta).length
      return delta
    })
    const opts = {
      transport,
      handlers: [{ table: "sessions" as const, run: syncSessions }],
      only: ["sessions" as const],
    }
    const first = runSyncDown(opts)
    await firstStarted
    const second = runSyncDown(opts)
    const third = runSyncDown(opts)
    // Let both targeted requests reach the active session pull before release.
    await new Promise((resolve) => setTimeout(resolve, 20))
    releaseFirst()
    await Promise.all([first, second, third])

    expect({ calls: (transport.call as jest.Mock).mock.calls.length, responseBytes }).toEqual({
      calls: 2,
      responseBytes: JSON.stringify(initialDelta).length + JSON.stringify(laterDelta).length,
    })
    expect((transport.call as jest.Mock).mock.calls.map(([, args]) => args.since)).toEqual([
      0, 1_000,
    ])
    expect(await getDb().sessions.get(laterRow.id)).toMatchObject(laterRow)
    expect(snapshotSyncStates().sessions.since).toBe(1_001)
  })

  it("retries queued session pulls after failure and retains invalidations during the trailing pull", async () => {
    const transport = makeTransport()
    const releases: Array<(outcome: SyncOutcome) => void> = []
    const started: Array<() => void> = []
    const starts = Array.from(
      { length: 3 },
      (_, index) =>
        new Promise<void>((resolve) => {
          started[index] = resolve
        })
    )
    const handler = jest.fn().mockImplementation(() => {
      const index = releases.length
      return new Promise<SyncOutcome>((resolve) => {
        releases.push(resolve)
        started[index]()
      })
    })
    const opts = {
      transport,
      handlers: [{ table: "sessions" as const, run: handler }],
      only: ["sessions" as const],
    }
    const first = runSyncDown(opts)
    await starts[0]
    const second = runSyncDown(opts)
    await new Promise((resolve) => setTimeout(resolve, 20))
    releases[0](makeFailOutcome("sessions", "transport"))
    await starts[1]
    expect(handler.mock.calls[1][1]).toMatchObject({ since: 0 })
    const third = runSyncDown(opts)
    await new Promise((resolve) => setTimeout(resolve, 20))
    releases[1](makeOkOutcome("sessions", 1, 10))
    await starts[2]
    expect(handler.mock.calls[2][1]).toMatchObject({ since: 10 })
    releases[2](makeOkOutcome("sessions", 1, 20))
    await Promise.all([first, second, third])
    expect(handler).toHaveBeenCalledTimes(3)
    expect(snapshotSyncStates().sessions.since).toBe(20)
    expect(snapshotSyncStates().sessions.lastError).toBeNull()
  })

  it("drops queued old-host session pulls and never saves their cursors into the new host", async () => {
    companionConfig = { deviceId: "queue-a", targetId: "queue-host-a" }
    const transport = makeTransport()
    let release!: (outcome: SyncOutcome) => void
    let started!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    const oldHandler = jest.fn().mockImplementation(
      () =>
        new Promise<SyncOutcome>((resolve) => {
          release = resolve
          started()
        })
    )
    const opts = {
      transport,
      handlers: [{ table: "sessions" as const, run: oldHandler }],
      only: ["sessions" as const],
    }
    const first = runSyncDown(opts)
    await firstStarted
    const queued = runSyncDown(opts)
    await new Promise((resolve) => setTimeout(resolve, 20))
    companionConfig = { deviceId: "queue-b", targetId: "queue-host-b" }
    const newHandler = jest.fn().mockResolvedValue(makeOkOutcome("sessions", 1, 7))
    await runSyncDown({ ...opts, handlers: [{ table: "sessions", run: newHandler }] })
    release(makeOkOutcome("sessions", 1, 999))
    const outcomes = await Promise.all([first, queued])
    expect(oldHandler).toHaveBeenCalledTimes(1)
    expect(newHandler).toHaveBeenCalledWith(transport, expect.objectContaining({ since: 0 }))
    expect(outcomes.flat()).toEqual([
      expect.objectContaining({ ok: false }),
      expect.objectContaining({ ok: false }),
    ])
    expect(snapshotSyncStates().sessions.since).toBe(7)
    // Cursor persistence is intentionally asynchronous.
    await new Promise((resolve) => setTimeout(resolve, 20))
    const cursors = await getDb().hostSyncCursors.toArray()
    expect(
      cursors.filter((row) => row.table === "sessions").every((row) => row.since !== 999)
    ).toBe(true)
  })

  it("does not block a sessions pull on a different transport", async () => {
    let release!: (outcome: SyncOutcome) => void
    let started!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    const blocked = jest.fn().mockImplementation(
      () =>
        new Promise<SyncOutcome>((resolve) => {
          release = resolve
          started()
        })
    )
    const first = runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "sessions", run: blocked }],
      only: ["sessions"],
    })
    await firstStarted
    const independent = jest.fn().mockResolvedValue(makeOkOutcome("sessions", 1, 10))
    await runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "sessions", run: independent }],
      only: ["sessions"],
    })
    expect(independent).toHaveBeenCalledTimes(1)
    release(makeOkOutcome("sessions", 1, 1))
    await first
  })

  it("dedupes concurrent calls — second call reuses the inflight promise", async () => {
    const transport = makeTransport()
    let resolveHandler: (value: SyncOutcome) => void = () => {}
    const handler = jest.fn().mockImplementation(
      () =>
        new Promise<SyncOutcome>((resolve) => {
          resolveHandler = resolve
        })
    )
    const handlers = [{ table: "characters" as const, run: handler }]

    const p1 = runSyncDown({ transport, handlers })
    const p2 = runSyncDown({ transport, handlers })
    expect(p1).toBe(p2)

    // Wave 4 / ADR-0026 — `ensureHydrated()` awaits a Dexie open. Drain
    // enough macrotasks for the IDB transaction to settle so the for loop
    // actually invokes the handler (which captures the real `resolveHandler`).
    await new Promise((r) => setTimeout(r, 50))

    resolveHandler(makeOkOutcome("characters", 1, 1))
    await p1

    expect(handler).toHaveBeenCalledTimes(1)
  })
})

describe("installForegroundSync", () => {
  it("returns a teardown that detaches the listener", () => {
    const transport = makeTransport()
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    const handlers = [{ table: "characters" as const, run: handler }]

    const removeListenerSpy = jest.spyOn(document, "removeEventListener")
    const teardown = installForegroundSync({ transport, handlers })
    teardown()

    expect(removeListenerSpy).toHaveBeenCalledWith("visibilitychange", expect.any(Function))
    removeListenerSpy.mockRestore()
  })

  it("triggers a sync when document becomes visible", async () => {
    const transport = makeTransport()
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    const handlers = [{ table: "characters" as const, run: handler }]

    const teardown = installForegroundSync({ transport, handlers })
    try {
      Object.defineProperty(document, "visibilityState", {
        value: "visible",
        configurable: true,
      })
      document.dispatchEvent(new Event("visibilitychange"))
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
    } finally {
      teardown()
    }
  })

  // The defect: every return to the foreground started a full pull, one
  // request per synced table, with nothing bounding the rate. A pane that
  // flickers hidden (measured at twice a second in an embedded browser) pinned
  // the Host's rate limiter, and the 429s landed on unrelated reads.
  it("skips a return the app was barely away for", async () => {
    const transport = makeTransport()
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    const handlers = [{ table: "characters" as const, run: handler }]
    let clock = 1_000_000
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    })

    const teardown = installForegroundSync({ transport, handlers }, () => clock)

    // Away for a blink, then back. Nothing accumulated: the socket never
    // suspended and the event-driven sync covered the window.
    clock += 1_000
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    })
    document.dispatchEvent(new Event("visibilitychange"))

    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
    expect(handler).not.toHaveBeenCalled()
    teardown()
  })

  it("pulls after a real absence, then holds the cooldown", async () => {
    const transport = makeTransport()
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    const handlers = [{ table: "characters" as const, run: handler }]
    let clock = 1_000_000
    const hide = () => {
      Object.defineProperty(document, "visibilityState", {
        value: "hidden",
        configurable: true,
      })
      document.dispatchEvent(new Event("visibilitychange"))
    }
    const show = () => {
      Object.defineProperty(document, "visibilityState", {
        value: "visible",
        configurable: true,
      })
      document.dispatchEvent(new Event("visibilitychange"))
    }
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    })

    const teardown = installForegroundSync({ transport, handlers }, () => clock)
    try {
      clock += FOREGROUND_SYNC_MIN_AWAY_MS
      show()
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1))

      // Away long enough again, but back inside the cooldown.
      hide()
      clock += FOREGROUND_SYNC_MIN_AWAY_MS
      show()
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
      expect(handler).toHaveBeenCalledTimes(1)

      // Past the cooldown, a genuine return pulls again.
      hide()
      clock += FOREGROUND_SYNC_COOLDOWN_MS
      show()
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(2))
    } finally {
      teardown()
    }
  })

  it("holds the longer cooldown over the relay, and none against another Host (P02, P08)", async () => {
    let tier: TransportTier = "relay"
    const transport = makeTieredTransport(() => tier)
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    const handlers = [{ table: "characters" as const, run: handler }]
    let clock = 1_000_000
    const visit = (after: number) => {
      for (const value of ["hidden", "visible"]) {
        if (value === "visible") clock += after
        Object.defineProperty(document, "visibilityState", { value, configurable: true })
        document.dispatchEvent(new Event("visibilitychange"))
      }
    }
    const teardown = installForegroundSync({ transport, handlers }, () => clock)
    try {
      visit(FOREGROUND_SYNC_MIN_AWAY_MS)
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
      visit(45_000)
      await settle()
      expect(handler).toHaveBeenCalledTimes(1)
      // TURN is a peer connection of its own, not the signaling relay.
      tier = "rtc-relay"
      visit(FOREGROUND_SYNC_MIN_AWAY_MS)
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(2))
      tier = "relay"
      visit(FOREGROUND_SYNC_RELAY_COOLDOWN_MS)
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(3))
      companionConfig = { deviceId: "device-b", targetId: "host-b", accountId: "acct" }
      companionGeneration++
      visit(FOREGROUND_SYNC_MIN_AWAY_MS)
      await waitFor(() => expect(handler).toHaveBeenCalledTimes(4))
    } finally {
      teardown()
    }
  })

  it("ignores hidden visibility changes", async () => {
    const transport = makeTransport()
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    const handlers = [{ table: "characters" as const, run: handler }]

    const teardown = installForegroundSync({ transport, handlers })

    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    })
    document.dispatchEvent(new Event("visibilitychange"))

    await new Promise((r) => setTimeout(r, 0))
    expect(handler).not.toHaveBeenCalled()
    teardown()
  })
})

describe("cursor persistence (Wave 4 / ADR-0026)", () => {
  it("refreshes a goal mirror older than tombstone retention and accepts its lower snapshot cursor", async () => {
    await whenSeeded()
    await new Promise((r) => setTimeout(r, 5))
    await getDb().hostSyncCursors.put({
      serverKey: "",
      table: "goals",
      since: 500,
      lastSyncAt: Date.now() - 91 * 86_400_000,
      lastError: null,
    })
    const run = jest.fn().mockResolvedValue(makeOkOutcome("goals", 0, 100))
    const handlers = [{ table: "goals" as const, run }]
    await runSyncDown({ transport: makeTransport(), handlers })
    await runSyncDown({ transport: makeTransport(), handlers })
    expect(run.mock.calls.map(([, cursor]) => cursor.since)).toEqual([0, 100])
  })

  it("hydrates `since` from the Dexie syncCursors table on first runSyncDown", async () => {
    await whenSeeded()
    await getDb().hostSyncCursors.put({
      // Unpaired in tests, so the orchestrator's host key is the empty string.
      serverKey: "",
      table: "characters",
      since: 777,
      lastSyncAt: Date.now(),
      lastError: null,
    })

    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters", 1, 999))
    const handlers = [{ table: "characters" as const, run: handler }]

    await runSyncDown({ transport: makeTransport(), handlers })

    expect(handler.mock.calls[0][1]).toMatchObject({ since: 777 })
    expect(snapshotSyncStates().characters.since).toBe(999)
  })

  it("reads the settings again on the first pull of a run, for the fields an update added", async () => {
    await whenSeeded()
    await getDb().hostSyncCursors.put({
      serverKey: "",
      table: "settings",
      since: 777,
      lastSyncAt: Date.now(),
      lastError: null,
    })
    const run = jest.fn().mockResolvedValue(makeOkOutcome("settings", 1, 777))
    const handlers = [{ table: "settings" as const, run }]
    await runSyncDown({ transport: makeTransport(), handlers })
    await runSyncDown({ transport: makeTransport(), handlers })
    expect(run.mock.calls.map(([, cursor]) => cursor.since)).toEqual([0, 777])
  })

  it("persists the advanced cursor back into Dexie after a successful run", async () => {
    await whenSeeded()
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters", 1, 555))
    const handlers = [{ table: "characters" as const, run: handler }]

    await runSyncDown({ transport: makeTransport(), handlers })
    // Fire-and-forget writes settle on the next microtask.
    await new Promise((r) => setTimeout(r, 5))

    const persisted = await getDb().hostSyncCursors.get(["", "characters"])
    expect(persisted?.since).toBe(555)
    expect(persisted?.lastError).toBeNull()
  })

  it("persists lastError to Dexie on a failing handler", async () => {
    await whenSeeded()
    const handler = jest.fn().mockResolvedValue(makeFailOutcome("characters", "transport"))
    const handlers = [{ table: "characters" as const, run: handler }]

    await runSyncDown({ transport: makeTransport(), handlers })
    await new Promise((r) => setTimeout(r, 5))

    const persisted = await getDb().hostSyncCursors.get(["", "characters"])
    expect(persisted?.lastError).toContain("mock-transport")
    expect(persisted?.since).toBe(0)
  })

  it("records nothing for a pull refused because there is no host", async () => {
    // A phone that never paired painted Characters and Twins red with
    // `tauri-only command from web mode: sync_pull`, persisted it, and kept it
    // across restarts. The pull never ran; there is nothing to say about the
    // table, and the outcome alone tells the caller why.
    await whenSeeded()
    const handler = jest.fn().mockResolvedValue({
      ok: false,
      failure: { table: "characters", reason: "no_host", message: "companion not paired" },
    })

    const outcomes = await runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "characters" as const, run: handler }],
    })
    await new Promise((r) => setTimeout(r, 5))

    expect(outcomes[0]).toMatchObject({ ok: false, failure: { reason: "no_host" } })
    expect(getSyncStateFor("characters")).toMatchObject({ lastError: null, lastSyncAt: null })
    expect(await getDb().hostSyncCursors.get(["", "characters"])).toBeUndefined()
  })

  it("does not carry an error filed under the unpaired key into a new run", async () => {
    await whenSeeded()
    await getDb().hostSyncCursors.put({
      serverKey: "",
      table: "twins",
      since: 3,
      lastSyncAt: null,
      lastError: "tauri-only command from web mode: sync_pull",
    })
    const handler = jest.fn().mockResolvedValue({
      ok: false,
      failure: { table: "twins", reason: "no_host", message: "no host" },
    })

    await runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "twins" as const, run: handler }],
    })

    expect(handler.mock.calls[0][1]).toMatchObject({ since: 3 })
    expect(getSyncStateFor("twins").lastError).toBeNull()
  })

  it("keeps a persisted error recorded against a paired host", async () => {
    companionConfig = { deviceId: "host-a" }
    await whenSeeded()
    const key = (await import("@/lib/companion/credential-book/adapter")).companionCursorNamespace(
      companionConfig as never
    )
    await getDb().hostSyncCursors.put({
      serverKey: key,
      table: "skills",
      since: 1,
      lastSyncAt: null,
      lastError: "schema drift",
    })
    const handler = jest.fn(
      () => new Promise<SyncOutcome>(() => undefined) // never settles: read state mid-run
    )
    void runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "skills" as const, run: handler }],
    })
    await waitForCall(handler)

    expect(getSyncStateFor("skills").lastError).toBe("schema drift")
  })
})

async function waitForCall(fn: jest.Mock): Promise<void> {
  for (let i = 0; i < 50 && fn.mock.calls.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 2))
  }
}

describe("installNetworkSync", () => {
  it("triggers runSyncDown on network connected=true", async () => {
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    const handlers = [{ table: "characters" as const, run: handler }]

    // Set up navigator.onLine + fire the `online` event so the web fallback
    // path inside `lib/capacitor/network.subscribe` triggers connected=true.
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true })

    const teardown = await installNetworkSync({ transport: makeTransport(), handlers })

    window.dispatchEvent(new Event("online"))
    await new Promise((r) => setTimeout(r, 10))

    expect(handler).toHaveBeenCalled()
    teardown()
  })

  it("does not trigger when network reports disconnected", async () => {
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    const handlers = [{ table: "characters" as const, run: handler }]

    Object.defineProperty(navigator, "onLine", { configurable: true, value: false })

    const teardown = await installNetworkSync({ transport: makeTransport(), handlers })

    window.dispatchEvent(new Event("offline"))
    await new Promise((r) => setTimeout(r, 10))

    expect(handler).not.toHaveBeenCalled()
    teardown()

    Object.defineProperty(navigator, "onLine", { configurable: true, value: true })
  })
})

describe("installResumeSync", () => {
  it.each([
    ["document", installForegroundSync],
    ["native", installResumeSync],
  ] as const)("does not spend a new session's cooldown on a late %s event", async (_, install) => {
    const grant = new AbortController()
    const stale = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    const active = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    const stopOld = await install({
      transport: makeTransport(),
      signal: grant.signal,
      handlers: [{ table: "characters", run: stale }],
    })
    grant.abort()
    const stopNew = await install({
      transport: makeTransport(),
      handlers: [{ table: "characters", run: active }],
    })
    try {
      document.dispatchEvent(new Event("visibilitychange"))
      await waitForCall(active)
      expect(active).toHaveBeenCalledTimes(1)
      expect(stale).not.toHaveBeenCalled()
    } finally {
      stopOld()
      stopNew()
    }
  })

  it("triggers runSyncDown on visibilitychange to visible (fallback path)", async () => {
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    const handlers = [{ table: "characters" as const, run: handler }]

    const teardown = await installResumeSync({ transport: makeTransport(), handlers })
    try {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
      document.dispatchEvent(new Event("visibilitychange"))
      await waitFor(() => expect(handler).toHaveBeenCalled())
    } finally {
      teardown()
    }
  })
})

describe("installEventDrivenSync", () => {
  it("runs only the invalidated table handler when the event names one", async () => {
    const characters = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    const messages = jest.fn().mockResolvedValue(makeOkOutcome("messages"))
    let subscriber: ((payload: { table?: "characters" | "messages" }) => void) | undefined
    const transport: Transport = {
      call: jest.fn(),
      subscribe: jest.fn((_channel, handler) => {
        subscriber = handler as typeof subscriber
        return jest.fn()
      }),
    }

    const teardown = installEventDrivenSync({
      transport,
      handlers: [
        { table: "characters", run: characters },
        { table: "messages", run: messages },
      ],
    })
    subscriber?.({ table: "messages" })
    await new Promise((resolve) => setTimeout(resolve, EVENT_SYNC_COALESCE_MS + 100))

    expect(messages).toHaveBeenCalledTimes(1)
    expect(characters).not.toHaveBeenCalled()
    teardown()
  })

  it("coalesces a burst of same-table invalidations into one pull per window (ADR-0131)", async () => {
    const outbound = jest.fn().mockResolvedValue(makeOkOutcome("outboundQueue"))
    const drafts = jest.fn().mockResolvedValue(makeOkOutcome("connectorDrafts"))
    let subscriber: ((payload: { table?: "outboundQueue" | "connectorDrafts" }) => void) | undefined
    const transport: Transport = {
      call: jest.fn(),
      subscribe: jest.fn((_channel, handler) => {
        subscriber = handler as typeof subscriber
        return jest.fn()
      }),
    }
    const teardown = installEventDrivenSync({
      transport,
      handlers: [
        { table: "outboundQueue", run: outbound },
        { table: "connectorDrafts", run: drafts },
      ],
    })
    for (let i = 0; i < 6; i++) subscriber?.({ table: "outboundQueue" })
    subscriber?.({ table: "connectorDrafts" })
    subscriber?.({ table: "connectorDrafts" })
    await new Promise((resolve) => setTimeout(resolve, EVENT_SYNC_COALESCE_MS + 150))

    expect(outbound).toHaveBeenCalledTimes(1)
    expect(drafts).toHaveBeenCalledTimes(1)
    teardown()
  })

  it("an untabled invalidation collapses pending keyed windows into one full run", async () => {
    const outbound = jest.fn().mockResolvedValue(makeOkOutcome("outboundQueue"))
    const drafts = jest.fn().mockResolvedValue(makeOkOutcome("connectorDrafts"))
    let subscriber: ((payload: { table?: "outboundQueue" }) => void) | undefined
    const transport: Transport = {
      call: jest.fn(),
      subscribe: jest.fn((_channel, handler) => {
        subscriber = handler as typeof subscriber
        return jest.fn()
      }),
    }
    const teardown = installEventDrivenSync({
      transport,
      handlers: [
        { table: "outboundQueue", run: outbound },
        { table: "connectorDrafts", run: drafts },
      ],
    })
    subscriber?.({ table: "outboundQueue" })
    subscriber?.({})
    await new Promise((resolve) => setTimeout(resolve, EVENT_SYNC_COALESCE_MS + 150))

    // Exactly one full run — the keyed window did not fire separately.
    expect(outbound).toHaveBeenCalledTimes(1)
    expect(drafts).toHaveBeenCalledTimes(1)
    teardown()
  })

  it("does not arm a keyed window while a full invalidation is already pending", async () => {
    const outbound = jest.fn().mockResolvedValue(makeOkOutcome("outboundQueue"))
    let subscriber: ((payload: { table?: "outboundQueue" }) => void) | undefined
    const transport: Transport = {
      call: jest.fn(),
      subscribe: jest.fn((_channel, handler) => {
        subscriber = handler as typeof subscriber
        return jest.fn()
      }),
    }
    const teardown = installEventDrivenSync({
      transport,
      handlers: [{ table: "outboundQueue", run: outbound }],
    })

    subscriber?.({})
    subscriber?.({ table: "outboundQueue" })
    await new Promise((resolve) => setTimeout(resolve, EVENT_SYNC_COALESCE_MS + 150))

    expect(outbound).toHaveBeenCalledTimes(1)
    teardown()
  })

  it("teardown cancels a pending window so no pull fires after unsubscribe", async () => {
    const outbound = jest.fn().mockResolvedValue(makeOkOutcome("outboundQueue"))
    let subscriber: ((payload: { table?: "outboundQueue" }) => void) | undefined
    const transport: Transport = {
      call: jest.fn(),
      subscribe: jest.fn((_channel, handler) => {
        subscriber = handler as typeof subscriber
        return jest.fn()
      }),
    }
    const teardown = installEventDrivenSync({
      transport,
      handlers: [{ table: "outboundQueue", run: outbound }],
    })
    subscriber?.({ table: "outboundQueue" })
    teardown()
    subscriber?.({ table: "outboundQueue" })
    await new Promise((resolve) => setTimeout(resolve, EVENT_SYNC_COALESCE_MS + 100))
    expect(outbound).not.toHaveBeenCalled()
  })

  it("ignores invalidations for tables outside an `only` scope", async () => {
    const outbound = jest.fn().mockResolvedValue(makeOkOutcome("outboundQueue"))
    let subscriber: ((payload: { table?: "connectorDrafts" }) => void) | undefined
    const transport: Transport = {
      call: jest.fn(),
      subscribe: jest.fn((_channel, handler) => {
        subscriber = handler as typeof subscriber
        return jest.fn()
      }),
    }
    const teardown = installEventDrivenSync({
      transport,
      only: ["outboundQueue"],
      handlers: [{ table: "outboundQueue", run: outbound }],
    })
    subscriber?.({ table: "connectorDrafts" })
    await new Promise((resolve) => setTimeout(resolve, EVENT_SYNC_COALESCE_MS + 100))
    expect(outbound).not.toHaveBeenCalled()
    teardown()
  })

  it("leaves the transport's resync notice to the resolver that recovered it (S04)", async () => {
    const run = jest.fn().mockResolvedValue(makeOkOutcome("characters"))
    let subscriber: (payload: unknown) => void = () => undefined
    const transport: Transport = {
      call: jest.fn(),
      subscribe: jest.fn((_channel, handler) => {
        subscriber = handler as typeof subscriber
        return jest.fn()
      }),
    }
    const teardown = installEventDrivenSync({
      transport,
      handlers: [{ table: "characters", run }],
    })
    subscriber(createResyncNotice(["*"]))
    await new Promise((resolve) => setTimeout(resolve, EVENT_SYNC_COALESCE_MS + 100))
    expect(run).not.toHaveBeenCalled()

    // A write that lands after the recovery still earns its pull.
    subscriber({ table: "characters" })
    await new Promise((resolve) => setTimeout(resolve, EVENT_SYNC_COALESCE_MS + 100))
    expect(run).toHaveBeenCalledTimes(1)
    teardown()
  })

  it("subscribes once and triggers a sync per inbound event", async () => {
    const handlers = [
      {
        table: "characters" as const,
        run: jest.fn().mockResolvedValue(makeOkOutcome("characters")),
      },
    ]
    const subscribers: Array<(payload: unknown) => void> = []
    const unsub = jest.fn()
    const transport: Transport = {
      call: jest.fn(),
      subscribe: jest.fn((_channel, handler) => {
        subscribers.push(handler as (p: unknown) => void)
        return unsub
      }),
    }

    const teardown = installEventDrivenSync({ transport, handlers })

    expect(transport.subscribe).toHaveBeenCalledWith("sync://invalidate", expect.any(Function))

    subscribers[0]?.({})
    // Wave 4 — ensureHydrated awaits Dexie; give the IDB open a moment (plus
    // the ADR-0131 coalescing window).
    await new Promise((r) => setTimeout(r, EVENT_SYNC_COALESCE_MS + 100))

    expect(handlers[0].run).toHaveBeenCalled()

    teardown()
    expect(unsub).toHaveBeenCalled()
  })
})

describe("installWorkflowRunStatusSync", () => {
  const run: WorkflowRunRow = {
    id: "run-live",
    workflowId: "workflow-1",
    status: "pending",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: 1,
    workflowSnapshot: {
      id: "workflow-1",
      schemaVersion: 2,
      name: "Live",
      nodes: [],
      edges: [],
      settings: DEFAULT_WORKFLOW_SETTINGS,
      createdAt: 1,
      updatedAt: 1,
    },
  }

  it.each([
    ["switch", "present"],
    ["switch back", "present"],
    ["new pairing", "present"],
    ["unsubscribe", "present"],
    ["abort", "present"],
    ["switch", "missing"],
    ["switch back", "failed"],
    ["unsubscribe", "missing"],
  ])("drops a late read after %s when the row is %s", async (transition, outcome) => {
    const table = getDb().workflowRuns
    await table.put(run)
    const gate = Promise.withResolvers<void>()
    const stored = table.get(run.id)
    await stored
    const read = jest.spyOn(table, "get").mockReturnValueOnce(
      stored.then(async (row) => {
        await gate.promise
        if (outcome === "failed") throw new Error("old database closed")
        return outcome === "missing" ? undefined : row
      })
    )
    const pull = jest.fn().mockResolvedValue(makeOkOutcome("workflowRuns"))
    const abort = new AbortController()
    let emit!: (frame: unknown) => void
    const teardown = installWorkflowRunStatusSync({
      signal: abort.signal,
      transport: {
        call: jest.fn(),
        subscribe: (_channel, handler) => {
          emit = handler as (frame: unknown) => void
          return jest.fn()
        },
      },
      handlers: [{ table: "workflowRuns", run: pull }],
    })
    try {
      emit({ runId: run.id, workflowId: run.workflowId, status: "running" })
      expect(read).toHaveBeenCalledWith(run.id)
      if (transition === "unsubscribe") teardown()
      if (transition === "abort") abort.abort()
      if (transition === "new pairing") companionGeneration++
      if (transition === "switch" || transition === "switch back") {
        activateAccountDatabase("acct_two", "host-b")
        if (transition === "switch back") clearAccountDatabaseSelection()
        else {
          activateAccountContentCipher(
            await AccountContentCipher.createForTesting("acct_two", getDb().name)
          )
          await getDb().workflowRuns.put(run)
        }
      }
      gate.resolve()
      await settle()
      await expect(getDb().workflowRuns.get(run.id)).resolves.toMatchObject({ status: "pending" })
      expect(pull).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      if (transition !== "unsubscribe") teardown()
      read.mockRestore()
      if (transition === "switch") {
        await getDb().delete()
        lockAccountContentCipher()
        clearAccountDatabaseSelection()
      }
      await getDb().workflowRuns.delete(run.id)
    }
  })

  it("applies live status to an existing mirror and never regresses a terminal run", async () => {
    await getDb().workflowRuns.clear()
    await getDb().workflowRuns.put(run)
    let subscriber: ((frame: unknown) => void) | undefined
    const unsubscribe = jest.fn()
    const liveTransport: Transport = {
      call: jest.fn(),
      subscribe: jest.fn((_channel, handler) => {
        subscriber = handler as (frame: unknown) => void
        return unsubscribe
      }),
    }
    const teardown = installWorkflowRunStatusSync({ transport: liveTransport })

    subscriber?.({
      runId: "run-live",
      workflowId: "workflow-1",
      status: "running",
      lastStepId: "step-1",
    })
    for (let index = 0; index < 20; index += 1) {
      if ((await getDb().workflowRuns.get("run-live"))?.status === "running") break
      await Promise.resolve()
    }
    await expect(getDb().workflowRuns.get("run-live")).resolves.toMatchObject({
      status: "running",
      lastCompletedStepId: "step-1",
    })

    await getDb().workflowRuns.update("run-live", { status: "succeeded" })
    subscriber?.({ runId: "run-live", workflowId: "workflow-1", status: "running" })
    await Promise.resolve()
    await expect(getDb().workflowRuns.get("run-live")).resolves.toMatchObject({
      status: "succeeded",
    })

    teardown()
    expect(liveTransport.subscribe).toHaveBeenCalledWith(
      "workflow://run-status",
      expect.any(Function)
    )
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it("pulls the workflow run mirror when a live frame arrives before its row", async () => {
    await getDb().workflowRuns.clear()
    const workflowRuns = jest.fn().mockResolvedValue(makeOkOutcome("workflowRuns"))
    let subscriber: ((frame: unknown) => void) | undefined
    const liveTransport: Transport = {
      call: jest.fn(),
      subscribe: jest.fn((_channel, handler) => {
        subscriber = handler as (frame: unknown) => void
        return jest.fn()
      }),
    }
    installWorkflowRunStatusSync({
      transport: liveTransport,
      handlers: [{ table: "workflowRuns", run: workflowRuns }],
    })

    subscriber?.({ runId: "run-new", workflowId: "workflow-1", status: "pending" })
    for (let index = 0; index < 20 && workflowRuns.mock.calls.length === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    expect(workflowRuns).toHaveBeenCalledTimes(1)
  })

  it("rejects malformed frames and falls back to a pull when local persistence fails", async () => {
    const workflowRuns = jest.fn().mockResolvedValue(makeOkOutcome("workflowRuns"))
    let subscriber: ((frame: unknown) => void) | undefined
    const liveTransport: Transport = {
      call: jest.fn(),
      subscribe: jest.fn((_channel, handler) => {
        subscriber = handler as (frame: unknown) => void
        return jest.fn()
      }),
    }
    const getSpy = jest.spyOn(getDb().workflowRuns, "get").mockRejectedValueOnce(new Error("disk"))
    const teardown = installWorkflowRunStatusSync({
      transport: liveTransport,
      handlers: [{ table: "workflowRuns", run: workflowRuns }],
    })

    for (const frame of [
      null,
      {},
      { runId: "", workflowId: "workflow-1", status: "running" },
      { runId: "run-1", workflowId: "", status: "running" },
      { runId: "run-1", workflowId: "workflow-1", status: "unknown" },
    ]) {
      subscriber?.(frame)
    }
    expect(getSpy).not.toHaveBeenCalled()

    subscriber?.({ runId: "run-1", workflowId: "workflow-1", status: "running" })
    for (let index = 0; index < 20 && workflowRuns.mock.calls.length === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    expect(workflowRuns).toHaveBeenCalledTimes(1)

    teardown()
    subscriber?.({ runId: "run-2", workflowId: "workflow-1", status: "running" })
    await Promise.resolve()
    expect(getSpy).toHaveBeenCalledTimes(1)
    getSpy.mockRestore()
  })
})

describe("host isolation (v130)", () => {
  it("settles outbound jobs before a host-change clear drops execution summaries", async () => {
    await whenSeeded()
    const db = getDb()
    const job = await enqueueOutbound({
      adapterId: "host-change",
      conversationKey: "telegram:host-change:1",
      source: "manual",
      request: {
        conversationRef: { platform: "telegram", adapterId: "host-change" },
        segments: [{ type: "text", text: "queued" }],
        metadata: { idempotencyKey: "host-change-job" },
      },
    })
    const runId = `execution:job:outbound:${job.id}`
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters", 0, 1))
    const handlers = [{ table: "characters" as const, run: handler }]
    await runSyncDown({ transport: makeTransport(), handlers })
    companionConfig = { deviceId: "delivery-host-b" }
    await runSyncDown({ transport: makeTransport(), handlers })
    expect(await db.outboundQueue.get(job.id)).toBeUndefined()
    expect(
      (await db.executionRunEvents.where("runId").equals(runId).toArray()).map(
        (event) => event.type
      )
    ).toContain("run.cancelled")
    expect(await db.syncTombstones.get(["outboundQueue", job.id])).toBeUndefined()
  })

  it("does not resume from a cursor recorded against a different host", async () => {
    // The corruption this closes: re-pairing elsewhere used to resume from the
    // previous host's watermark and ask the new one for "everything since <a
    // timestamp that means nothing here>", blending two machines' data.
    await whenSeeded()
    await getDb().hostSyncCursors.put({
      serverKey: "other-host",
      table: "characters",
      since: 777,
      lastSyncAt: 1,
      lastError: null,
    })

    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters", 1, 5))
    await runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "characters" as const, run: handler }],
    })

    expect(handler.mock.calls[0][1]).toMatchObject({ since: 0 })
  })

  it("keeps each host's watermark separately", async () => {
    await whenSeeded()
    await getDb().hostSyncCursors.bulkPut([
      { serverKey: "", table: "characters", since: 11, lastSyncAt: Date.now(), lastError: null },
      {
        serverKey: "other-host",
        table: "characters",
        since: 99,
        lastSyncAt: Date.now(),
        lastError: null,
      },
    ])

    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters", 1, 12))
    await runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "characters" as const, run: handler }],
    })

    expect(handler.mock.calls[0][1]).toMatchObject({ since: 11 })
    // The other host's row is untouched — switching back must not re-pull.
    expect((await getDb().hostSyncCursors.get(["other-host", "characters"]))?.since).toBe(99)
  })

  it("drops the mirrored rows when the host changes under it", async () => {
    // Partitioning the cursors alone is not enough: the ROWS pulled from the
    // previous host stay in the same tables, so two machines' sessions would
    // simply pile up together. These tables are a cache of a host's state, not
    // the client's own data, so clearing and re-pulling loses nothing.
    await whenSeeded()
    const db = getDb()
    // A row that could only have come from the host we are leaving. Asserting
    // on this specific row rather than a count keeps the test honest about
    // seeded built-ins.
    await db.characters.put({ id: "from-host-a", name: "A" } as never)

    // First run hydrates against the current host key.
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters", 0, 1))
    const handlers = [{ table: "characters" as const, run: handler }]
    await runSyncDown({ transport: makeTransport(), handlers })
    expect(await db.characters.get("from-host-a")).toBeDefined()

    // Now the client is talking to a different host.
    companionConfig = { deviceId: "device-on-host-b" }
    await runSyncDown({ transport: makeTransport(), handlers })
    await new Promise((r) => setTimeout(r, 5))

    expect(await db.characters.get("from-host-a")).toBeUndefined()
  })

  it("drops the previous host's usage with its budget share, and keeps locally scanned usage (F13)", async () => {
    await whenSeeded()
    const db = getDb()
    const { commitUsageRow } = await import("@/lib/usage/usage-ledger")
    const now = Date.now()
    const base = {
      at: now,
      inputTokens: 1,
      outputTokens: 1,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      durationMs: 0,
    }
    await commitUsageRow({
      ...base,
      messageId: "host-a-turn",
      sessionId: "s",
      providerId: "acme",
      model: "m",
      costUsd: 0.5,
      costSource: "sdk",
      costKnown: true,
    })
    await commitUsageRow({
      ...base,
      messageId: "scanned",
      sessionId: "codex:1",
      sourceId: "codex",
      imported: true,
      costUsd: 0,
    })
    expect(await db.providerCostDaily.count()).toBe(1)

    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters", 0, 1))
    const handlers = [{ table: "characters" as const, run: handler }]
    await runSyncDown({ transport: makeTransport(), handlers })
    companionConfig = { deviceId: "device-on-host-b" }
    await runSyncDown({ transport: makeTransport(), handlers })
    await new Promise((r) => setTimeout(r, 5))

    expect((await db.sessionUsage.toArray()).map((row) => row.messageId)).toEqual(["scanned"])
    // No rollup left counting spend that no row backs.
    expect(await db.providerCostDaily.count()).toBe(0)
  })

  it("keeps device-local settings when the host changes", async () => {
    // `settings` is the one mirrored table the client also writes locally.
    // Clearing it would throw away preferences the host never had.
    await whenSeeded()
    const db = getDb()
    await db.settings.put({ id: "singleton", apiKey: "device-local" } as never)

    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters", 0, 1))
    const handlers = [{ table: "characters" as const, run: handler }]
    await runSyncDown({ transport: makeTransport(), handlers })

    companionConfig = { deviceId: "device-on-host-b" }
    await runSyncDown({ transport: makeTransport(), handlers })
    await new Promise((r) => setTimeout(r, 5))

    expect((await db.settings.get("singleton"))?.apiKey).toBe("device-local")
  })

  it("drops rows left by a host it stopped talking to while it was not running", async () => {
    // The in-process check only fires when THIS process already talked to
    // another host. Re-pairing is a restart, and on iOS the app is routinely
    // killed between the `CompanionConfig` write and the next sync tick — so
    // without a durable record, host A's rows sat in the tables while host B's
    // cursors started from zero, which is the blend v130 exists to prevent.
    await whenSeeded()
    const db = getDb()
    // Let the beforeEach `clearCursors()` land before seeding the state the
    // restart would have left behind.
    await new Promise((r) => setTimeout(r, 5))
    await db.characters.put({ id: "from-host-a", name: "A" } as never)
    await db.hostSyncCursors.put({
      serverKey: "device-on-host-a",
      table: "characters",
      since: 500,
      lastSyncAt: 1,
      lastError: null,
    })

    // Cold start: nothing in memory records host A — only the cursor row does.
    companionConfig = { deviceId: "device-on-host-b" }
    const handler = jest.fn().mockResolvedValue(makeOkOutcome("characters", 0, 1))
    await runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "characters" as const, run: handler }],
    })
    await new Promise((r) => setTimeout(r, 5))

    expect(await db.characters.get("from-host-a")).toBeUndefined()
    expect(await db.hostSyncCursors.get(["device-on-host-a", "characters"])).toBeUndefined()
    // ...and host B is asked for everything, not "since host A's watermark".
    expect(handler.mock.calls[0][1]).toMatchObject({ since: 0 })
  })

  it("leaves the mirror alone while the companion config is still hydrating", async () => {
    // `loadCompanionConfig` reads a cache that stays empty until
    // `hydrateCompanionConfig` resolves at boot. Reading that as "a different
    // host" would destroy the mirror of the host we are still paired to.
    await whenSeeded()
    const db = getDb()
    await new Promise((r) => setTimeout(r, 5))
    await db.characters.put({ id: "from-host-a", name: "A" } as never)
    await db.hostSyncCursors.put({
      serverKey: "device-on-host-a",
      table: "characters",
      since: 500,
      lastSyncAt: 1,
      lastError: null,
    })

    await runSyncDown({
      transport: makeTransport(),
      handlers: [
        {
          table: "characters" as const,
          run: jest.fn().mockResolvedValue(makeOkOutcome("characters", 0, 1)),
        },
      ],
    })
    await new Promise((r) => setTimeout(r, 5))

    expect(await db.characters.get("from-host-a")).toBeDefined()
    expect(await db.hostSyncCursors.get(["device-on-host-a", "characters"])).toBeDefined()
  })
})

describe("cursor namespace keying (ADR-0097 D13)", () => {
  const handlerFor = (nextSince: number) =>
    jest.fn().mockResolvedValue(makeOkOutcome("characters", 0, nextSince))

  async function seedCursor(serverKey: string, since: number): Promise<void> {
    await whenSeeded()
    // Let the beforeEach `clearCursors()` land before seeding the state a
    // restart would have left behind.
    await new Promise((r) => setTimeout(r, 5))
    await getDb().hostSyncCursors.put({
      serverKey,
      table: "characters",
      since,
      lastSyncAt: Date.now(),
      lastError: null,
    })
  }

  it("files cursors under {accountNamespace}:{hostId}, not the bare device id", async () => {
    await whenSeeded()
    companionConfig = { deviceId: "dev-1", targetId: "host-a", accountId: "acct_a" }

    await runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "characters" as const, run: handlerFor(7) }],
    })
    await new Promise((r) => setTimeout(r, 5))

    // The pair {hostId, accountNamespace} is what the mirror belongs to, so it
    // is what the watermark has to be filed under: the same desktop reached
    // from a second local account must not advance this account's cursor.
    expect((await getDb().hostSyncCursors.get(["acct_a:host-a", "characters"]))?.since).toBe(7)
    expect(await getDb().hostSyncCursors.get(["dev-1", "characters"])).toBeUndefined()
  })

  it("keeps the watermark when the same host issues a new device id on re-pair", async () => {
    // `deviceId` is minted per pairing, so keying on it made re-pairing to the
    // SAME desktop read as a different host: a full re-pull of every table plus
    // a mirror wipe, for a machine whose state had not changed at all.
    await seedCursor("__local__:host-a", 500)
    const db = getDb()
    await db.characters.put({ id: "from-this-host", name: "A" } as never)

    companionConfig = { deviceId: "dev-2-after-repair", targetId: "host-a" }
    const handler = handlerFor(501)
    await runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "characters" as const, run: handler }],
    })
    await new Promise((r) => setTimeout(r, 5))

    expect(handler.mock.calls[0][1]).toMatchObject({ since: 500 })
    expect(await db.characters.get("from-this-host")).toBeDefined()
  })

  it("does not resume from the unpaired key when the pairing carries no device id", async () => {
    await seedCursor("", 500)
    companionConfig = { deviceId: "", targetId: "host-a" }

    const handler = handlerFor(1)
    await runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "characters" as const, run: handler }],
    })
    await new Promise((r) => setTimeout(r, 5))

    // `""` is the unpaired key, not this host's — resuming from it would hand
    // every unpaired client's watermark to the first host it pairs with.
    expect(handler.mock.calls[0][1]).toMatchObject({ since: 0 })
  })

  it("keeps viewer removals on re-pair, then drops them with a replaced Host mirror", async () => {
    const { readMirroredPluginSnapshot, syncPlugins } = await import("./handlers/plugins")
    const id = "cognia-anthropic-skills"
    const transport = makeTransport()
    const handlers = [{ table: "plugins" as const, run: syncPlugins }]
    companionConfig = { deviceId: "dev-a", targetId: "host-a", accountId: "acct_one" }
    jest.mocked(transport.call).mockResolvedValue({ rows: [], deleted_ids: [id], next_since: 7 })
    await runSyncDown({ transport, handlers })
    expect((await readMirroredPluginSnapshot()).removed).toEqual([id])
    companionConfig = { ...companionConfig, deviceId: "dev-repaired" }
    companionGeneration++
    jest.mocked(transport.call).mockResolvedValue({ rows: [], deleted_ids: [], next_since: 8 })
    await runSyncDown({ transport, handlers })
    expect((await readMirroredPluginSnapshot()).removed).toEqual([id])
    companionConfig = { deviceId: "dev-b", targetId: "host-b", accountId: "acct_one" }
    companionGeneration++
    expect((await readMirroredPluginSnapshot()).removed).toEqual([])
    await runSyncDown({ transport, handlers })
    expect(await getDb().hostSyncCursors.get(["acct_one:host-a", "plugins"])).toBeUndefined()
    expect((await readMirroredPluginSnapshot()).removed).toEqual([])
  })

  it("keeps both hosts' mirrors when each host has its own database", async () => {
    // ADR-0061 L3 — switching hosts activates that host's runtime-target
    // database (`activateAccountDatabase(accountId, targetId)`) instead of
    // clearing the other host's state. The wipe is driven by what THIS database
    // holds, so once the mirrors are in separate Dexie files the scan finds
    // nothing foreign and neither host loses its cache.
    await whenSeeded()
    const db = getDb()
    companionConfig = { deviceId: "dev-a", targetId: "host-a" }
    const handlers = [{ table: "characters" as const, run: handlerFor(1) }]
    await runSyncDown({ transport: makeTransport(), handlers })
    await new Promise((r) => setTimeout(r, 5))

    // The switch activated host B's own database: a different file, holding B's
    // mirror and no cursor for A. `fake-indexeddb` gives the suite a single
    // database, so that state is presented directly.
    await db.hostSyncCursors.clear()
    await db.characters.put({ id: "from-host-b", name: "B" } as never)
    companionConfig = { deviceId: "dev-b", targetId: "host-b" }
    await runSyncDown({ transport: makeTransport(), handlers })
    await new Promise((r) => setTimeout(r, 5))

    expect(await db.characters.get("from-host-b")).toBeDefined()
  })

  it("retains foreign cursors and retries before pulling if a mirror could not be cleared", async () => {
    await seedCursor("__local__:host-a", 500)
    const db = getDb()
    await db.chatGoals.put({ id: "a" } as never)
    companionConfig = { deviceId: "dev-b", targetId: "host-b" }
    const run = handlerFor(1)
    const options = {
      transport: makeTransport(),
      handlers: [{ table: "characters" as const, run }],
    }
    const clear = jest
      .spyOn(db.table("chatGoals"), "clear")
      .mockRejectedValueOnce(new Error("clear failed"))
    try {
      expect(await runSyncDown(options)).toMatchObject([{ ok: false }])
      expect(run).not.toHaveBeenCalled()
      expect(await db.hostSyncCursors.get(["__local__:host-a", "characters"])).toBeDefined()
      expect(await runSyncDown(options)).toMatchObject([{ ok: true }])
      expect(await db.chatGoals.get("a")).toBeUndefined()
      expect(run).toHaveBeenCalledTimes(1)
    } finally {
      clear.mockRestore()
    }
  })

  it("still tells two hosts apart when no progress of the first could be saved (S04)", async () => {
    await whenSeeded()
    const db = getDb()
    await db.hostSyncCursors.clear()
    const put = db.hostSyncCursors.put.bind(db.hostSyncCursors)
    const full = jest
      .spyOn(db.hostSyncCursors, "put")
      .mockImplementation((row) =>
        row.since > 0 ? (Promise.reject(new Error("quota")) as never) : put(row)
      )
    const pullFrom = async (host: string) => {
      companionConfig = { deviceId: `dev-${host}`, targetId: host }
      const run = jest.fn(async () => {
        await db.characters.put({ id: `from-${host}`, name: host } as never)
        return makeOkOutcome("characters", 1, 5)
      })
      return runSyncDown({
        transport: makeTransport(),
        handlers: [{ table: "characters" as const, run }],
      })
    }
    try {
      expect(await pullFrom("host-a")).toMatchObject([{ ok: true }])
      expect(await db.characters.get("from-host-a")).toBeDefined()
      expect(await pullFrom("host-b")).toMatchObject([{ ok: true }])
      expect(await db.characters.get("from-host-a")).toBeUndefined()
      expect(await db.characters.get("from-host-b")).toBeDefined()
    } finally {
      full.mockRestore()
    }
  })

  it("pulls nothing until the host it pulls from is on record (S04)", async () => {
    await whenSeeded()
    const db = getDb()
    await db.hostSyncCursors.clear()
    companionConfig = { deviceId: "dev-a", targetId: "host-a" }
    const run = handlerFor(1)
    const options = {
      transport: makeTransport(),
      handlers: [{ table: "characters" as const, run }],
    }
    const put = jest
      .spyOn(db.hostSyncCursors, "put")
      .mockRejectedValueOnce(new Error("quota") as never)
    try {
      expect(await runSyncDown(options)).toMatchObject([{ ok: false }])
      expect(run).not.toHaveBeenCalled()
      expect(await runSyncDown(options)).toMatchObject([{ ok: true }])
      expect(run).toHaveBeenCalledTimes(1)
    } finally {
      put.mockRestore()
    }
  })

  it("reads this host from zero again when its rows went with another host's", async () => {
    await seedCursor("__local__:host-a", 500)
    await seedCursor("__local__:host-b", 700)
    companionConfig = { deviceId: "dev-b", targetId: "host-b" }
    const run = handlerFor(1)
    await runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "characters" as const, run }],
    })
    expect(run.mock.calls[0][1]).toMatchObject({ since: 0 })
  })

  it("offers nothing of the old host's text under a session id both hosts use (S02)", async () => {
    await seedCursor("__local__:host-a", 500)
    const db = getDb()
    const { backfillChatSearchTextStep } = await import("@/lib/db/chat-search-text")
    const { invalidateResidentCorpus, searchChatHistory } = await import("@/lib/chat/search/engine")
    await db.sessions.put({ id: "s", title: "On A", createdAt: 1, updatedAt: 1 } as never)
    await db.messages.put({
      id: "m",
      sessionId: "s",
      role: "user",
      parts: [{ type: "text", text: "kestrel" }],
      createdAt: 1,
    } as never)
    await db.chatSearchState.clear()
    await backfillChatSearchTextStep()
    invalidateResidentCorpus()
    expect((await searchChatHistory({ query: "kestrel" })).results).toHaveLength(1)

    companionConfig = { deviceId: "dev-b", targetId: "host-b" }
    const run = jest.fn(async () => {
      await db.sessions.put({ id: "s", title: "On B", createdAt: 1, updatedAt: 1 } as never)
      return makeOkOutcome("sessions")
    })
    await runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "sessions" as const, run }],
    })
    expect((await searchChatHistory({ query: "kestrel" })).results).toEqual([])
    expect(await db.chatSearchText.count()).toBe(0)
    // The new host's history is walked from its newest message again.
    expect(await db.chatSearchState.count()).toBe(0)
  })

  it.each(["before", "pending"] as const)(
    "does not reset the mirror if the last grant ends %s hydration",
    async (phase) => {
      await seedCursor("__local__:host-a", 500)
      const db = getDb()
      await db.characters.put({ id: "first-host", name: "A" } as never)
      companionConfig = { deviceId: "dev-b", targetId: "host-b" }
      const grant = new AbortController()
      const run = handlerFor(42)
      if (phase === "before") grant.abort()
      const pull = runSyncDown({
        transport: makeTransport(),
        signal: grant.signal,
        handlers: [{ table: "characters", run }],
      })
      grant.abort()
      expect(await pull).toMatchObject([{ ok: false, failure: { reason: "transport" } }])
      expect(run).not.toHaveBeenCalled()
      expect(await db.characters.get("first-host")).toBeDefined()
      expect(await db.hostSyncCursors.get(["__local__:host-a", "characters"])).toMatchObject({
        since: 500,
      })
      expect(await db.hostSyncCursors.get(["__local__:host-b", "settings"])).toBeUndefined()
      expect(syncTablesBehind()).toEqual([])
    }
  )

  it("rolls back an owner claim if the grant ends during the write", async () => {
    await whenSeeded()
    const db = getDb()
    await db.hostSyncCursors.clear()
    companionConfig = { deviceId: "dev-b", targetId: "host-b" }
    const grant = new AbortController()
    const put = db.hostSyncCursors.put.bind(db.hostSyncCursors)
    const claim = jest.spyOn(db.hostSyncCursors, "put").mockImplementationOnce((row) => {
      const write = put(row)
      grant.abort()
      return write
    })
    try {
      const run = handlerFor(42)
      const outcome = await runSyncDown({
        transport: makeTransport(),
        handlers: [{ table: "characters", run }],
        signal: grant.signal,
      })
      expect(claim).toHaveBeenCalled()
      expect(run).not.toHaveBeenCalled()
      expect(await db.hostSyncCursors.count()).toBe(0)
      expect(syncTablesBehind()).toEqual([])
      expect(outcome).toMatchObject([{ ok: false, failure: { reason: "transport" } }])
    } finally {
      claim.mockRestore()
    }
  })

  it("keeps a concurrent live caller when the first hydration owner leaves", async () => {
    await seedCursor("__local__:host-a", 500)
    companionConfig = { deviceId: "dev-b", targetId: "host-b" }
    const transport = makeTransport()
    const grant = new AbortController()
    const stale = handlerFor(42)
    const active = handlerFor(12)
    const a = runSyncDown({
      signal: grant.signal,
      transport,
      handlers: [{ table: "characters", run: stale }],
    })
    const b = runSyncDown({
      signal: new AbortController().signal,
      transport,
      handlers: [{ table: "characters", run: active }],
    })
    grant.abort()
    expect(await a).toMatchObject([{ ok: false }])
    expect(await b).toMatchObject([{ ok: true }])
    expect(stale).not.toHaveBeenCalled()
    expect(active).toHaveBeenCalledTimes(1)
    expect(syncTablesBehind()).toEqual([])
  })

  it("keeps the usage ledger and queue if a later part of a mirror reset fails", async () => {
    await seedCursor("__local__:host-a", 500)
    const db = getDb()
    const job = await enqueueOutbound({
      adapterId: "host-reset",
      conversationKey: "telegram:host-reset:1",
      source: "manual",
      request: {
        conversationRef: { platform: "telegram", adapterId: "host-reset" },
        segments: [{ type: "text", text: "before the switch" }],
        metadata: { idempotencyKey: "restore-queued-job" },
      },
    })
    const { commitUsageRow } = await import("@/lib/usage/usage-ledger")
    await commitUsageRow({
      at: Date.now(),
      inputTokens: 1,
      outputTokens: 1,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      durationMs: 0,
      messageId: "before-the-switch",
      sessionId: "session-a",
      providerId: "host-reset",
      model: "m",
      costUsd: 0.5,
      costSource: "sdk",
      costKnown: true,
    })
    companionConfig = { deviceId: "dev-b", targetId: "host-b" }
    const run = handlerFor(2)
    const clear = jest
      .spyOn(db.table("chatGoals"), "clear")
      .mockRejectedValueOnce(new Error("clear failed"))
    try {
      const outcome = await runSyncDown({
        transport: makeTransport(),
        handlers: [{ table: "characters", run }],
      })
      expect(outcome).toMatchObject([{ ok: false, failure: { message: "clear failed" } }])
      expect(run).not.toHaveBeenCalled()
      expect(await db.hostSyncCursors.get(["__local__:host-a", "characters"])).toBeDefined()
      expect(await db.outboundQueue.get(job.id)).toBeDefined()
      expect(await db.sessionUsage.get("before-the-switch")).toBeDefined()
      const events = await db.executionRunEvents
        .where("runId")
        .equals(`execution:job:outbound:${job.id}`)
        .toArray()
      expect(events.map((event) => event.type)).not.toContain("run.cancelled")
    } finally {
      clear.mockRestore()
    }
  })

  it("still wipes when the two hosts share one database", async () => {
    // The other side of the same rule: an install with no runtime target keeps
    // both hosts' rows in one file, so a foreign cursor is a real blend.
    await seedCursor("__local__:host-a", 500)
    const db = getDb()
    await db.characters.put({ id: "from-host-a", name: "A" } as never)
    const mirrors = [db.chatGoals, db.chatGoalEvents, db.agentPlans, db.mcpServerSummaries]
    for (const table of mirrors) await table.put({ id: "from-host-a" } as never)
    await db.mcpServers.put({ id: "device-config" } as never)

    companionConfig = { deviceId: "dev-b", targetId: "host-b" }
    await runSyncDown({
      transport: makeTransport(),
      handlers: [{ table: "characters" as const, run: handlerFor(1) }],
    })
    await new Promise((r) => setTimeout(r, 5))

    expect(await db.characters.get("from-host-a")).toBeUndefined()
    for (const table of mirrors) expect(await table.get("from-host-a")).toBeUndefined()
    expect(await db.mcpServers.get("device-config")).toBeDefined()
    expect(await db.hostSyncCursors.get(["__local__:host-a", "characters"])).toBeUndefined()
  })
})

describe("concurrent table pulls", () => {
  /** Let every queued macrotask (and the `yieldToMain` hops) run. */
  async function flush(ticks = 12): Promise<void> {
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  }

  /**
   * Handlers that announce when they start and finish, and finish only when
   * the test says so.
   *
   * A handler that resolves on its own is useless here: overlap is only
   * observable while something is still in flight, so every gate stays shut
   * until the assertion has been made.
   */
  function makeGatedHandlers(tables: readonly SyncableTable[]) {
    const events: string[] = []
    const gates = new Map<SyncableTable, () => void>()
    // `releaseAll` has to latch. Under a concurrency ceiling the backlog has
    // not started yet, so opening only the gates that exist right now leaves
    // every later handler blocked on a gate nobody will ever open.
    let open = false
    const handlers = tables.map((table) => ({
      table,
      run: jest.fn(async () => {
        events.push(`start:${table}`)
        if (!open) await new Promise<void>((resolve) => gates.set(table, resolve))
        events.push(`end:${table}`)
        return makeOkOutcome(table)
      }),
    }))
    const releaseAll = () => {
      open = true
      for (const release of [...gates.values()]) release()
      gates.clear()
    }
    return { events, gates, handlers, releaseAll }
  }

  it("shares its concurrency budget across independent targeted runs", async () => {
    const tables = SYNC_HANDLER_TABLES.slice(0, SYNC_MAX_CONCURRENT_PULLS + 3)
    const { events, handlers, releaseAll } = makeGatedHandlers(tables)
    const transport = makeTransport()
    const runs = tables.map((table) => runSyncDown({ transport, handlers, only: [table] }))
    await flush()
    const count = events.filter((event) => event.startsWith("start:")).length
    releaseAll()
    await Promise.all(runs)
    expect(count).toBe(SYNC_MAX_CONCURRENT_PULLS)
  })

  it("runs two at once over the signaling relay, and follows a change of carrier (P02)", async () => {
    const tables = SYNC_HANDLER_TABLES.slice(0, SYNC_MAX_CONCURRENT_PULLS + 4)
    const { events, gates, handlers, releaseAll } = makeGatedHandlers(tables)
    let tier: TransportTier = "ws-lan"
    const transport = makeTieredTransport(() => tier)
    const active = () =>
      events.filter((event) => event.startsWith("start:")).length -
      events.filter((event) => event.startsWith("end:")).length
    const run = Promise.all(
      tables.map((table) => runSyncDown({ transport, handlers, only: [table] }))
    )
    await flush()
    expect(active()).toBe(SYNC_MAX_CONCURRENT_PULLS)

    // The LAN goes away with six in flight: the ones that finish hand their
    // place on only once the relay's own ceiling has room.
    tier = "relay"
    for (const table of [...gates.keys()].slice(0, SYNC_MAX_CONCURRENT_PULLS - 1)) {
      gates.get(table)?.()
      gates.delete(table)
    }
    await flush()
    expect(active()).toBe(SYNC_RELAY_CONCURRENT_PULLS)
    releaseAll()
    await run
  })

  it("cancels a queued table without waiting for unrelated active pulls", async () => {
    const tables = SYNC_HANDLER_TABLES.slice(0, SYNC_MAX_CONCURRENT_PULLS + 1)
    const { handlers, releaseAll } = makeGatedHandlers(tables)
    const transport = makeTransport()
    const active = runSyncDown({
      transport,
      handlers: handlers.slice(0, SYNC_MAX_CONCURRENT_PULLS),
      only: tables,
    })
    await flush()
    const controller = new AbortController()
    const queued = runSyncDown({
      transport,
      handlers: handlers.slice(-1),
      only: tables,
      signal: controller.signal,
    })
    await flush()
    controller.abort()
    const outcome = await queued
    expect(outcome[0].ok).toBe(false)
    expect(handlers.at(-1)!.run).not.toHaveBeenCalled()
    releaseAll()
    await active
  })

  it("starts several tables at once instead of one at a time", async () => {
    const { events, handlers, releaseAll } = makeGatedHandlers(["characters", "skills", "goals"])

    const run = runSyncDown({ transport: makeTransport(), handlers })
    await flush()

    // The whole point of the change: all three are in flight before any of
    // them has answered. Sequentially this read `["start:characters"]`.
    expect(events).toEqual(["start:characters", "start:skills", "start:goals"])

    releaseAll()
    await expect(run).resolves.toHaveLength(3)
  })

  it("never exceeds the concurrency ceiling", async () => {
    const tables = SYNC_HANDLER_TABLES.slice(0, SYNC_MAX_CONCURRENT_PULLS + 3)
    expect(tables.length).toBeGreaterThan(SYNC_MAX_CONCURRENT_PULLS)
    const { events, gates, handlers, releaseAll } = makeGatedHandlers(tables)

    const run = runSyncDown({ transport: makeTransport(), handlers })
    await flush()

    const started = () => events.filter((event) => event.startsWith("start:")).length
    expect(started()).toBe(SYNC_MAX_CONCURRENT_PULLS)

    // A finished pull admits exactly one more, never the whole backlog.
    const first = tables[0]
    gates.get(first)?.()
    gates.delete(first)
    await flush()
    expect(started()).toBe(SYNC_MAX_CONCURRENT_PULLS + 1)

    releaseAll()
    await expect(run).resolves.toHaveLength(tables.length)
  })

  it("holds a declared `after` edge even when the dependent is registered first", async () => {
    const { events, gates, handlers } = makeGatedHandlers(["sessions", "characters"])
    const withEdge = [{ ...handlers[0], after: ["characters"] as const }, handlers[1]]

    const run = runSyncDown({ transport: makeTransport(), handlers: withEdge })
    await flush()

    // Registry position says `sessions` runs first. The edge says otherwise,
    // and the edge is what has to win now that position means nothing.
    expect(events).toEqual(["start:characters"])

    gates.get("characters")?.()
    await flush()
    expect(events).toEqual(["start:characters", "end:characters", "start:sessions"])

    gates.get("sessions")?.()
    await expect(run).resolves.toHaveLength(2)
  })

  it("returns outcomes in registry order, not completion order", async () => {
    const { gates, handlers } = makeGatedHandlers(["characters", "skills"])

    const run = runSyncDown({ transport: makeTransport(), handlers })
    await flush()

    // Finish them backwards. Callers index these positionally against the
    // handler list they passed, so completion order must not reach them.
    gates.get("skills")?.()
    await flush()
    gates.get("characters")?.()

    const outcomes = await run
    expect(outcomes.map((outcome) => (outcome.ok ? outcome.result.table : null))).toEqual([
      "characters",
      "skills",
    ])
  })

  it("drops an edge naming a table this run excluded", async () => {
    // `only` / `stages` can filter the dependency out. Waiting for a pull that
    // will never be started is a deadlock, not an ordering.
    const { gates, handlers } = makeGatedHandlers(["sessions"])
    const run = runSyncDown({
      transport: makeTransport(),
      handlers: [{ ...handlers[0], after: ["characters"] as const }],
    })
    await flush()

    gates.get("sessions")?.()
    await expect(run).resolves.toEqual([makeOkOutcome("sessions")])
  })

  it("makes progress instead of hanging when injected edges form a cycle", async () => {
    const { handlers, releaseAll } = makeGatedHandlers(["sessions", "characters"])
    const cyclic = [
      { ...handlers[0], after: ["characters"] as const },
      { ...handlers[1], after: ["sessions"] as const },
    ]

    const run = runSyncDown({ transport: makeTransport(), handlers: cyclic })
    await flush()
    releaseAll()
    await flush()
    releaseAll()

    await expect(run).resolves.toHaveLength(2)
  })
})

describe("SYNC_TABLE_DEPENDENCIES", () => {
  it("names only real handlers, never itself, and never a later stage", () => {
    let edges = 0
    for (const [table, deps] of Object.entries(SYNC_TABLE_DEPENDENCIES)) {
      for (const dep of deps) {
        edges++
        expect(SYNC_HANDLER_TABLES).toContain(dep)
        expect(dep).not.toBe(table)
        // A stage boundary is already a barrier, so an edge may point back
        // across one. Pointing forward would be a barrier against something
        // that has not been scheduled yet, a deadlock the graph runner would
        // then have to break by guessing.
        expect(SYNC_STAGES.indexOf(SYNC_TABLE_STAGES[dep])).toBeLessThanOrEqual(
          SYNC_STAGES.indexOf(SYNC_TABLE_STAGES[table as SyncableTable])
        )
      }
    }
    // Without this the loop above also passes over an empty registry.
    expect(edges).toBeGreaterThan(0)
  })

  it("is acyclic", () => {
    const visiting = new Set<string>()
    const done = new Set<string>()
    const walk = (table: string, trail: string[]): void => {
      if (done.has(table)) return
      if (visiting.has(table)) {
        throw new Error(`cycle in SYNC_TABLE_DEPENDENCIES: ${[...trail, table].join(" -> ")}`)
      }
      visiting.add(table)
      for (const dep of SYNC_TABLE_DEPENDENCIES[table as SyncableTable] ?? []) {
        walk(dep, [...trail, table])
      }
      visiting.delete(table)
      done.add(table)
    }
    expect(() => {
      for (const table of SYNC_HANDLER_TABLES) walk(table, [])
    }).not.toThrow()
    expect(done.size).toBe(SYNC_HANDLER_TABLES.length)
  })

  it("keeps the orderings the registry comments promise", () => {
    // These are the ones a wrong order makes visible: a chat row with no
    // identity, an issue chip painted as a raw id, a teammate with no squad.
    expect(SYNC_TABLE_DEPENDENCIES.sessions).toContain("characters")
    expect(SYNC_TABLE_DEPENDENCIES.issueProjects).toContain("labels")
    expect(SYNC_TABLE_DEPENDENCIES.issues).toContain("issueProjects")
    expect(SYNC_TABLE_DEPENDENCIES.issueEvents).toContain("issues")
    expect(SYNC_TABLE_DEPENDENCIES.agentTeammates).toContain("agentTeams")
    expect(SYNC_TABLE_DEPENDENCIES.agentTeamTasks).toContain("agentTeams")
    expect(SYNC_TABLE_DEPENDENCIES.platformIdentities).toContain("adapterInstances")
    expect(SYNC_TABLE_DEPENDENCIES.executionRunBindings).toContain("executionRuns")
    expect(SYNC_TABLE_DEPENDENCIES.botEventDeliveries).toContain("botInstallations")
    // A goal tombstone applied first takes the goal's mirrored events with it,
    // and both land in the same stage so the detail never shows one without
    // the other for a whole stage.
    expect(SYNC_TABLE_DEPENDENCIES.goalEvents).toEqual(["goals"])
    expect(SYNC_TABLE_STAGES.goalEvents).toBe(SYNC_TABLE_STAGES.goals)
  })
})

describe("tables that fell behind (S03, S07)", () => {
  afterEach(() => jest.useRealTimers())

  it("names the ones asking again can help, and tells listeners when that changes", async () => {
    const transport = makeTransport()
    const listener = jest.fn()
    const stop = subscribeSyncStates(listener)
    const messages = jest
      .fn()
      .mockResolvedValueOnce(makeFailOutcome("messages", "transport"))
      .mockResolvedValue(makeOkOutcome("messages"))
    const handlers = [
      { table: "messages" as const, run: messages },
      {
        table: "goals" as const,
        run: jest.fn().mockResolvedValue(makeFailOutcome("goals", "not_implemented")),
      },
      { table: "sessions" as const, run: jest.fn().mockResolvedValue(makeOkOutcome("sessions")) },
    ]
    await runSyncDown({ transport, handlers })
    expect(syncTablesBehind()).toEqual(["messages"])
    expect(syncTablesBehind()).toBe(syncTablesBehind())
    expect(listener).toHaveBeenCalled()

    await runSyncDown({ transport, handlers, only: ["messages"] })
    expect(syncTablesBehind()).toEqual([])
    stop()
  })

  it("accepts a gap's recovery only when some table was read", async () => {
    const transport = makeTransport()
    const down = { table: "messages" as const, run: jest.fn() }
    down.run.mockResolvedValue(makeFailOutcome("messages", "transport"))
    await expect(recoverMirror({ transport, handlers: [down] })).rejects.toThrow("mock-transport")

    const up = { table: "sessions" as const, run: jest.fn() }
    up.run.mockResolvedValue(makeOkOutcome("sessions"))
    await expect(recoverMirror({ transport, handlers: [down, up] })).resolves.toBeUndefined()
    expect(syncTablesBehind()).toEqual(["messages"])

    // A Host with nothing to give has answered.
    const older = { table: "goals" as const, run: jest.fn() }
    older.run.mockResolvedValue(makeFailOutcome("goals", "not_implemented"))
    await expect(recoverMirror({ transport, handlers: [older] })).resolves.toBeUndefined()
  })

  it("does not settle a gap on a full pull that began before it", async () => {
    const transport = makeTransport()
    let open: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const run = jest.fn(async () => {
      if (run.mock.calls.length === 1) await gate
      return makeOkOutcome("sessions")
    })
    const handlers = [{ table: "sessions" as const, run }]
    const before = runSyncDown({ transport, handlers })
    while (run.mock.calls.length === 0) await settle(1)
    const recovered = recoverMirror({ transport, handlers })
    open()
    await Promise.all([before, recovered])
    expect(run).toHaveBeenCalledTimes(2)
  })

  it("pulls them again on a widening schedule until they catch up", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "queueMicrotask", "nextTick"] })
    const io = async () => {
      for (let i = 0; i < 30; i++) {
        await jest.advanceTimersByTimeAsync(0)
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
    const transport = makeTransport()
    let reachable = true
    const run = jest.fn().mockResolvedValue(makeFailOutcome("messages", "transport"))
    const stop = installBehindTableRetry({
      transport,
      handlers: [{ table: "messages", run }],
      canPull: () => reachable,
    })
    const first = runSyncDown({ transport, handlers: [{ table: "messages", run }] })
    await io()
    await first
    expect(run).toHaveBeenCalledTimes(1)

    await jest.advanceTimersByTimeAsync(BEHIND_RETRY_DELAYS_MS[0] - 1)
    expect(run).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1)
    await io()
    expect(run).toHaveBeenCalledTimes(2)

    // Nothing is asked of a Host that is not there.
    reachable = false
    await jest.advanceTimersByTimeAsync(BEHIND_RETRY_DELAYS_MS[1])
    await io()
    expect(run).toHaveBeenCalledTimes(2)

    reachable = true
    run.mockResolvedValue(makeOkOutcome("messages"))
    await jest.advanceTimersByTimeAsync(BEHIND_RETRY_DELAYS_MS[2])
    await io()
    expect(run).toHaveBeenCalledTimes(3)
    expect(syncTablesBehind()).toEqual([])
    await jest.advanceTimersByTimeAsync(BEHIND_RETRY_DELAYS_MS[3] * 2)
    expect(run).toHaveBeenCalledTimes(3)
    stop()
  })
})
