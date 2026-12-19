import type {
  SessionKey,
  SessionStoreEntry,
  SessionSummaryEntry,
} from "@anthropic-ai/claude-agent-sdk"
import type { SessionStoreDeps } from "./session-store.ts"
import { randomUUID } from "node:crypto"
import test from "node:test"
import assert from "node:assert/strict"
import { runSessionStoreConformance } from "@anthropic-ai/claude-agent-sdk/testing"

import {
  createHostSessionStore,
  createMemorySessionStore,
  memorySessionScopeCount,
  sessionChainKey,
  serialize,
  sessionStoreFromSendOptions,
  storeScope,
  SUMMARY_CAS_ATTEMPTS,
  usesMemorySessionStore,
} from "./session-store.ts"

test("resuming a stored workspace keeps its namespace after cwd changes", () => {
  const current = { execution: { tenantId: "tenant" }, cwd: "/new" }
  assert.deepEqual(
    storeScope({ ...current, claudeAgentSdk: { sessionStore: { workspace: "/old" } } }),
    { tenant: "tenant", workspace: "/old" }
  )
  assert.deepEqual(
    storeScope({ ...current, claudeAgentSdk: { sessionStore: { workspace: null } } }),
    { tenant: "tenant", workspace: "default" }
  )
  assert.deepEqual(storeScope(current), { tenant: "tenant", workspace: "/new" })
})

/**
 * A fake host that records calls and answers with whatever the test queued.
 * Summary state is modelled properly (version + CAS) because the CAS loop is
 * the part worth testing.
 */
function fakeHost({ failWrites = 0 } = {}) {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  let summary: (SessionSummaryEntry & { version: number }) | null = null
  let remainingFailures = failWrites
  return {
    calls,
    get summary() {
      return summary
    },
    call(method: string, params: Record<string, unknown>): Promise<unknown> {
      calls.push({ method, params: params as Record<string, unknown> })
      switch (method) {
        case "sessionStore.append":
          return Promise.resolve({ inserted: (params.entries as unknown[]).length })
        case "sessionStore.load":
          return Promise.resolve({ entries: null })
        case "sessionStore.readSummary":
          return Promise.resolve({ summary })
        case "sessionStore.writeSummary": {
          if (remainingFailures > 0) {
            remainingFailures -= 1
            // Simulate a concurrent writer bumping the version under us.
            summary = { sessionId: params.sessionId as string, mtime: 1, data: {}, version: 99 }
            return Promise.resolve({ ok: false, conflict: true })
          }
          if ((summary?.version ?? undefined) !== params.expectedVersion) {
            return Promise.resolve({ ok: false, conflict: true })
          }
          summary = {
            sessionId: params.sessionId as string,
            mtime: 2,
            data: params.data as Record<string, unknown>,
            version: (summary?.version ?? 0) + 1,
          }
          return Promise.resolve({ ok: true, summary })
        }
        case "sessionStore.listSessions":
          return Promise.resolve({ sessions: [{ sessionId: "s1", mtime: 5 }] })
        case "sessionStore.listSummaries":
          return Promise.resolve({
            summaries: [{ sessionId: "s1", mtime: 5, data: { n: 1 }, version: 3 }],
          })
        case "sessionStore.listSubkeys":
          return Promise.resolve({ subkeys: ["subagents/agent-1"] })
        case "sessionStore.delete":
          return Promise.resolve({ removed: 1 })
        default:
          return Promise.reject(new Error(`unexpected ${method}`))
      }
    },
  }
}

const KEY = { projectKey: "proj", sessionId: "s1" }
const ENTRY = { type: "user", uuid: "a" }
const fold = (
  previous: SessionSummaryEntry | undefined,
  key: SessionKey,
  entries: SessionStoreEntry[]
) => ({
  sessionId: key.sessionId,
  mtime: 0,
  data: { count: Number(previous?.data?.count ?? 0) + entries.length },
})

const store = (host: SessionStoreDeps["hostRpc"], extra: Partial<SessionStoreDeps> = {}) =>
  createHostSessionStore({
    hostRpc: host,
    scope: { tenant: "t", workspace: "w" },
    foldSummary: fold,
    ...extra,
  })

// ---- scope ------------------------------------------------------------------

test("the scope comes from the frozen spec, never from the SDK key", () => {
  // `projectKey` is caller-supplied; deriving isolation from it would let a
  // crafted value reach another tenant's rows.
  assert.deepEqual(storeScope({ execution: { hostRef: "desktop-sidecar" }, cwd: "/w/a" }), {
    tenant: "desktop-sidecar",
    workspace: "/w/a",
  })
  assert.deepEqual(storeScope({ execution: { hostRef: "h", tenantId: "acme" }, cwd: "/w/a" }), {
    tenant: "acme",
    workspace: "/w/a",
  })
  // A send with no spec still gets a well-formed scope rather than undefined
  // columns, so rows can never land unscoped.
  assert.deepEqual(storeScope({}), { tenant: "default", workspace: "default" })
})

test("every call carries the scope", async () => {
  const host = fakeHost()
  await store(host).load(KEY)
  assert.deepEqual(host.calls[0]!.params.scope, { tenant: "t", workspace: "w" })
})

// ---- construction from the descriptor ----------------------------------------

test("a send with no descriptor gets no store at all", () => {
  assert.equal(sessionStoreFromSendOptions({}, { hostRpc: fakeHost() }), null)
  assert.equal(
    sessionStoreFromSendOptions({ claudeAgentSdk: { version: 1 } }, { hostRpc: fakeHost() }),
    null
  )
})

test("an unknown backend turns persistence OFF rather than picking a default", () => {
  // Silently persisting somewhere other than the caller asked is worse than
  // not persisting: they would believe the data is where they said.
  const warnings: string[] = []
  const built = sessionStoreFromSendOptions(
    { claudeAgentSdk: { sessionStore: { backend: "s3" } } },
    { hostRpc: fakeHost(), log: (_l, m) => warnings.push(m) }
  )
  assert.equal(built, null)
  assert.match(warnings.join("\n"), /unknown backend "s3"/)
})

test("a host with no host_rpc channel is reported, not silently ignored", () => {
  const warnings: string[] = []
  const built = sessionStoreFromSendOptions(
    { claudeAgentSdk: { sessionStore: { backend: "host-sqlite" } } },
    { hostRpc: null, log: (_l, m) => warnings.push(m) }
  )
  assert.equal(built, null)
  assert.match(warnings.join("\n"), /no host_rpc channel/)
})

test("a valid descriptor produces the full optional surface", () => {
  const built = sessionStoreFromSendOptions(
    { claudeAgentSdk: { sessionStore: { backend: "host-sqlite" } }, execution: { hostRef: "h" } },
    { hostRpc: fakeHost() }
  )
  // The SDK treats each optional method's ABSENCE as a capability gap:
  // no `listSubkeys` means resume silently drops subagent transcripts.
  for (const name of [
    "append",
    "load",
    "listSessions",
    "listSessionSummaries",
    "delete",
    "listSubkeys",
  ]) {
    assert.equal(typeof built![name as keyof typeof built], "function", name)
  }
})

// ---- append + summary --------------------------------------------------------

test("store list and delete operations preserve scoped keys and normalize absent lists", async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  let sessions: { sessionId: string; mtime: number }[] | undefined = undefined
  const sdkStore = createHostSessionStore({
    hostRpc: {
      call: async (method, params) => {
        calls.push({ method, params: params as Record<string, unknown> })
        return method === "sessionStore.delete" ? { removed: 1 } : { sessions }
      },
    },
    scope: { tenant: "tenant", workspace: "workspace" },
  })
  assert.deepEqual(await sdkStore.listSessions("project"), [])
  sessions = [{ sessionId: "s", mtime: 1 }]
  assert.deepEqual(await sdkStore.listSessions("project"), sessions)
  await sdkStore.delete(KEY)
  assert.deepEqual(calls.at(-1), {
    method: "sessionStore.delete",
    params: { scope: { tenant: "tenant", workspace: "workspace" }, key: KEY },
  })
})

test("an empty batch never reaches the host", async () => {
  const host = fakeHost()
  await store(host).append(KEY, [])
  await store(host).append(KEY, null)
  assert.equal(host.calls.length, 0)
})

test("append writes the rows and then folds the summary", async () => {
  const host = fakeHost()
  await store(host).append(KEY, [ENTRY, ENTRY])
  assert.deepEqual(
    host.calls.map((c) => c.method),
    ["sessionStore.append", "sessionStore.readSummary", "sessionStore.writeSummary"]
  )
  assert.equal(host.summary!.data.count, 2)
})

test("a subagent batch is stored but never folded into the parent's summary", async () => {
  // The fold describes the MAIN conversation; folding a subagent's turns in
  // would inflate counts for turns the user never sees in that thread.
  const host = fakeHost()
  await store(host).append({ ...KEY, subpath: "subagents/agent-1" }, [ENTRY])
  assert.deepEqual(
    host.calls.map((c) => c.method),
    ["sessionStore.append"]
  )
})

test("a losing CAS re-reads and re-folds instead of dropping the update", async () => {
  const host = fakeHost({ failWrites: 1 })
  await store(host).append(KEY, [ENTRY])
  const writes = host.calls.filter((c) => c.method === "sessionStore.writeSummary")
  assert.equal(writes.length, 2)
  // The retry folded from the version the conflict revealed, not from the
  // stale one — that is the whole point of the counter.
  assert.equal(writes[0]!.params.expectedVersion, undefined)
  assert.equal(writes[1]!.params.expectedVersion, 99)
  assert.equal(host.summary!.version, 100)
})

test("a summary that never converges is logged, not thrown", async () => {
  // The transcript rows are already committed. Rejecting here would make the
  // SDK retry the whole batch and eventually emit `mirror_error` — reporting
  // data loss that did not happen.
  const host = fakeHost({ failWrites: 99 })
  const warnings: string[] = []
  await store(host, { log: (_l, m) => warnings.push(m) }).append(KEY, [ENTRY])
  assert.equal(
    host.calls.filter((c) => c.method === "sessionStore.writeSummary").length,
    SUMMARY_CAS_ATTEMPTS
  )
  assert.match(warnings.join("\n"), /gave up folding the summary/)
})

test("summary contention also succeeds when the host supplies no logger", async () => {
  const host = fakeHost({ failWrites: 99 })
  await createHostSessionStore({ hostRpc: host, foldSummary: fold }).append(KEY, [ENTRY])
  assert.equal(
    host.calls.filter((call) => call.method === "sessionStore.writeSummary").length,
    SUMMARY_CAS_ATTEMPTS
  )
})

test("concurrent appends for one session are serialised", async () => {
  // The SDK batches at ~100ms and `flush: "eager"` makes every frame its own
  // batch, so overlapping appends are routine. Interleaved read-fold-writes
  // would lose one of the folds.
  const host = fakeHost()
  const s = store(host)
  await Promise.all([s.append(KEY, [ENTRY]), s.append(KEY, [ENTRY]), s.append(KEY, [ENTRY])])
  assert.equal(host.summary!.data.count, 3)
  assert.equal(host.summary!.version, 3)
})

test("a failed append does not poison the queue for the next one", async () => {
  let first = true
  const host = fakeHost()
  const original = host.call.bind(host)
  host.call = (method, params) => {
    if (method === "sessionStore.append" && first) {
      first = false
      return Promise.reject(new Error("disk full"))
    }
    return original(method, params)
  }
  const s = store(host)
  await assert.rejects(s.append(KEY, [ENTRY]), /disk full/)
  await s.append(KEY, [ENTRY])
  assert.equal(host.summary!.data.count, 1)
})

// ---- reads -------------------------------------------------------------------

test("load turns the host's null into the SDK's `never written`", async () => {
  const host = fakeHost()
  assert.equal(await store(host).load(KEY), null)
})

test("listSessionSummaries strips the host-only version from SDK state", async () => {
  // `version` is our CAS bookkeeping. Leaking it into `SessionSummaryEntry`
  // would put a field the SDK does not know about into state it round-trips.
  const host = fakeHost()
  const rows = await store(host).listSessionSummaries("proj")
  assert.deepEqual(rows, [{ sessionId: "s1", mtime: 5, data: { n: 1 } }])
})

test("listSubkeys asks by ids, not by the whole key", async () => {
  const host = fakeHost()
  assert.deepEqual(await store(host).listSubkeys(KEY), ["subagents/agent-1"])
  assert.deepEqual(host.calls[0]!.params, {
    scope: { tenant: "t", workspace: "w" },
    projectKey: "proj",
    sessionId: "s1",
  })
})

// ---- the serialisation primitive ---------------------------------------------

test("sessionChainKey separates sessions but joins their subagents", () => {
  // Subagent appends must queue behind the main transcript's: they share the
  // session row that `delete` cascades over.
  assert.equal(sessionChainKey(KEY), sessionChainKey({ ...KEY, subpath: "subagents/x" }))
  assert.notEqual(sessionChainKey(KEY), sessionChainKey({ ...KEY, sessionId: "s2" }))
  // NUL-separated: the one byte a projectKey or session id cannot contain.
  assert.equal(sessionChainKey(undefined), "\u0000")
})

test("serialize runs tasks in order and drops the chain when idle", async () => {
  const chains = new Map()
  const order: string[] = []
  const slow = () => new Promise((r) => setTimeout(r, 5)).then(() => order.push("slow"))
  const fast = () => Promise.resolve().then(() => order.push("fast"))

  await Promise.all([serialize(chains, "k", slow), serialize(chains, "k", fast)])
  assert.deepEqual(order, ["slow", "fast"])
  // Left in place, the map would grow one entry per session for the process
  // lifetime.
  await Promise.resolve()
  assert.equal(chains.size, 0)
})

test("serialize keeps running after a rejected task", async () => {
  const chains = new Map()
  const order: string[] = []
  const boom = serialize(chains, "k", () => Promise.reject(new Error("nope")))
  const after = serialize(chains, "k", () => Promise.resolve(order.push("after")))
  await assert.rejects(boom, /nope/)
  await after
  assert.deepEqual(order, ["after"])
})

test("the dispatcher actually builds the store and hands it to query()", async () => {
  // Same anti-dormancy check as the prewarm pool: every unit test above would
  // still pass against a store that never reaches `options.sessionStore`.
  const { readFileSync } = await import("node:fs")
  const { fileURLToPath } = await import("node:url")
  const { dirname, join } = await import("node:path")
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "options.ts"), "utf8")
  assert.match(source, /sessionStoreFromSendOptions\(sendOptions/)
  assert.match(source, /options\.sessionStore = sessionStore/)
  // `sessionStoreFlush` is what makes `flush: "eager"` mean anything; without
  // it the descriptor's field is silently inert.
  assert.match(source, /options\.sessionStoreFlush = flush/)
})

test("a cold resume and later writes use the original SDK project key even after cwd changes", async () => {
  const { listSessions } = await import("@anthropic-ai/claude-agent-sdk")
  for (const workspace of ["/original.project", "/long/" + "w".repeat(210), null]) {
    const host = fakeHost()
    const descriptor = { backend: "host-sqlite", workspace }
    const original = sessionStoreFromSendOptions(
      { cwd: workspace ?? undefined, claudeAgentSdk: { sessionStore: descriptor } },
      { hostRpc: host }
    )!
    await listSessions({ dir: workspace ?? undefined, sessionStore: original })
    const projectKey = host.calls[0]!.params.projectKey
    const resumed = sessionStoreFromSendOptions(
      { cwd: "/changed", claudeAgentSdk: { sessionStore: descriptor } },
      { hostRpc: host }
    )!
    const key = { projectKey: "-changed", sessionId: "s1" }
    await resumed.load(key)
    await resumed.append(key, [ENTRY])
    await resumed.listSubkeys(key)
    await resumed.load({ ...key, subpath: "subagents/a" })
    await resumed.delete(key)
    for (const { params } of host.calls) {
      assert.equal(((params.key ?? params) as SessionKey).projectKey, projectKey)
      assert.deepEqual(params.scope, { tenant: "default", workspace: workspace ?? "default" })
    }
  }
})

test("an absent delete receipt or zero removed entries cannot confirm deletion", async () => {
  for (const receipt of [{ removed: 0 }, {}]) {
    await assert.rejects(
      store({ call: async () => receipt }).delete(KEY),
      /session_not_found|delete_unconfirmed/
    )
  }
})

test("a summary outage after commit never replays the batch, including across store instances", async () => {
  const host = fakeHost()
  const call = host.call.bind(host)
  const records: SessionStoreEntry[] = []
  const warnings: string[] = []
  let inflight = 0
  let peak = 0
  host.call = async (method, params) => {
    if (method === "sessionStore.append") {
      peak = Math.max(peak, ++inflight)
      await Promise.resolve()
      records.push(...(params.entries as SessionStoreEntry[]))
      inflight--
    }
    if (method === "sessionStore.readSummary") throw new Error("summary unavailable")
    if (method === "sessionStore.load") return { entries: records }
    return call(method, params)
  }
  const deps: Partial<SessionStoreDeps> = { log: (_level, msg) => warnings.push(msg) }
  const one = store(host, deps)
  const two = store(host, deps)
  const second = { ...ENTRY, uuid: "b" }
  await Promise.all([one.append(KEY, [ENTRY]), two.append(KEY, [second])])
  assert.deepEqual(await one.load(KEY), [ENTRY, second])
  assert.equal(peak, 1)
  assert.equal(warnings.length, 2)
})

// ---- memory backend ---------------------------------------------------------

const memorySend = (overrides: Record<string, unknown> = {}) => ({
  cwd: "/work",
  execution: { hostRef: "cli-host" },
  claudeAgentSdk: {
    version: 1,
    sessionStore: { backend: "memory", workspace: "/work" },
  },
  ...overrides,
})
const userEntry = (text: string) =>
  ({ type: "user", uuid: text, message: { role: "user", content: text } }) as SessionStoreEntry

test("an in-memory conversation outlives the adapter that wrote it, for the next turn's resume", async () => {
  // Every query builds its own adapter; turn 2 must load what turn 1 appended.
  const turn1 = sessionStoreFromSendOptions(memorySend(), {})!
  const key = { projectKey: "-work", sessionId: "11111111-1111-4111-8111-111111111111" }
  await turn1.append(key, [userEntry("first")])
  const turn2 = sessionStoreFromSendOptions(memorySend(), {})!
  assert.deepEqual(await turn2.load(key), [userEntry("first")])
  assert.deepEqual(
    (await turn2.listSessions("-work")).map((row) => row.sessionId),
    [key.sessionId]
  )
  assert.equal(usesMemorySessionStore(memorySend()), true)
  assert.equal(
    usesMemorySessionStore({ claudeAgentSdk: { sessionStore: { backend: "host-sqlite" } } }),
    false
  )
  await turn2.delete(key)
})

test("an in-memory conversation is invisible to another tenant or workspace", async () => {
  const key = { projectKey: "-work", sessionId: "22222222-2222-4222-8222-222222222222" }
  const owner = sessionStoreFromSendOptions(memorySend(), {})!
  await owner.append(key, [userEntry("secret")])
  const otherTenant = sessionStoreFromSendOptions(
    memorySend({ execution: { tenantId: "t2" } }),
    {}
  )!
  assert.equal(await otherTenant.load(key), null)
  assert.deepEqual(await otherTenant.listSessions("-work"), [])
  const otherWorkspace = sessionStoreFromSendOptions(
    memorySend({
      cwd: "/other",
      claudeAgentSdk: { version: 1, sessionStore: { backend: "memory", workspace: "/other" } },
    }),
    {}
  )!
  assert.equal(await otherWorkspace.load(key), null)
  await owner.delete(key)
})

test("deleting the last in-memory conversation drops its scope, subagent transcripts included", async () => {
  const before = memorySessionScopeCount()
  const store = sessionStoreFromSendOptions(memorySend(), {})!
  const main = { projectKey: "-work", sessionId: "33333333-3333-4333-8333-333333333333" }
  const fork = { projectKey: "-work", sessionId: "44444444-4444-4444-8444-444444444444" }
  await store.append(main, [userEntry("main")])
  await store.append({ ...main, subpath: "subagents/agent-1" }, [userEntry("child")])
  await store.append(fork, [userEntry("fork")])
  assert.equal(memorySessionScopeCount(), before + 1)
  assert.deepEqual(await store.listSubkeys(main), ["subagents/agent-1"])

  await store.delete(main)
  assert.equal(await store.load(main), null)
  assert.equal(await store.load({ ...main, subpath: "subagents/agent-1" }), null)
  assert.equal(memorySessionScopeCount(), before + 1, "the fork still holds the scope")
  await store.delete(fork)
  assert.equal(memorySessionScopeCount(), before)
  // Same contract as the host store: there is nothing left to delete.
  await assert.rejects(store.delete(fork), /session_not_found/)
  assert.equal(await store.load(fork), null)
  assert.deepEqual(await store.listSessionSummaries("-work"), [])
  assert.deepEqual(await store.listSubkeys(main), [])
})

test("an in-memory conversation keeps its project key after the cwd moves", async () => {
  // Turn 1 ran in /work; turn 2 runs in /work/sub with the recorded workspace.
  const first = sessionStoreFromSendOptions(memorySend(), {})!
  const moved = sessionStoreFromSendOptions(memorySend({ cwd: "/work/sub" }), {})!
  const sessionId = "55555555-5555-4555-8555-555555555555"
  const originalKey = (await moved.listSessions("-work-sub")).length
  assert.equal(originalKey, 0)
  await moved.append({ projectKey: "-work-sub", sessionId }, [userEntry("moved")])
  // The moved adapter writes under the ORIGINAL directory's key, where the
  // first adapter (no remap) finds it.
  assert.deepEqual(await first.load({ projectKey: "-work", sessionId }), [userEntry("moved")])
  await first.delete({ projectKey: "-work", sessionId })
})

runSessionStoreConformance(
  () => {
    const inner = createMemorySessionStore({
      scope: { tenant: `conformance-${randomUUID()}`, workspace: "w" },
    })
    return {
      ...inner,
      // Cognia's store intentionally throws `session_not_found` on missing
      // deletes (pinned by the test above); adapt only that one precondition
      // so the remaining 14 SDK conformance invariants run verbatim.
      async delete(key) {
        try {
          await inner.delete(key)
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "session_not_found") throw error
        }
      },
    }
  },
  { test: (name, run) => test(`SDK SessionStore conformance (memory): ${name}`, run) }
)
