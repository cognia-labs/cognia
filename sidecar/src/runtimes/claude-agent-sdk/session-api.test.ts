import type { SessionApi } from "./session-api.ts"
import test from "node:test"
import { resolve } from "node:path"
import assert from "node:assert/strict"

import {
  buildSessionApiResponse,
  callSessionApi,
  handleSessionApi,
  isSessionApiMethod,
  sessionApiParamError,
  SESSION_API_METHODS,
} from "./session-api.ts"

/** Records every call so the argument ORDER can be asserted, not just the fact. */
function fakeApi() {
  const calls: { name: string; args: unknown[] }[] = []
  const api = {} as SessionApi
  for (const name of Object.keys(SESSION_API_METHODS) as (keyof SessionApi)[]) {
    api[name] = async (...args: unknown[]) => {
      calls.push({ name, args })
      return { called: name }
    }
  }
  return { api, calls }
}

const STORE = { append: async () => {}, load: async () => null }

test("only the thirteen documented methods are reachable", () => {
  assert.equal(Object.keys(SESSION_API_METHODS).length, 13)
  for (const name of Object.keys(SESSION_API_METHODS)) {
    assert.equal(isSessionApiMethod(name), true, name)
  }
  // The allowlist is the same defence as the control frame's: a hostile frame
  // must never reflectively reach an arbitrary SDK export.
  for (const name of ["query", "startup", "__proto__", "constructor", "", null, 7]) {
    assert.equal(isSessionApiMethod(name), false, String(name))
  }
})

test("mutating methods are flagged as such", () => {
  // Rewrite/archive/delete methods that mutate stored transcripts.
  const mutating = Object.entries(SESSION_API_METHODS)
    .filter(([, spec]) => spec.mutates)
    .map(([name]) => name)
    .sort()
  assert.deepEqual(mutating, [
    "archiveSession",
    "deleteSession",
    "forkSession",
    "importSessionToStore",
    "renameSession",
    "tagSession",
    "unarchiveSession",
  ])
})

// ---- params -------------------------------------------------------------------

test("a missing session id is refused before it reaches the SDK", () => {
  // An empty id is not harmless there: it can mean "search every project
  // directory", and `deleteSession` acts on what it finds.
  for (const method of [
    "getSessionInfo",
    "getSessionMessages",
    "listSubagents",
    "deleteSession",
    "forkSession",
    "importSessionToStore",
  ]) {
    assert.equal(sessionApiParamError(method, {}), "invalid_session_id", method)
    assert.equal(sessionApiParamError(method, { sessionId: "" }), "invalid_session_id", method)
    assert.equal(sessionApiParamError(method, { sessionId: "s1" }), null, method)
  }
})

test("the two-argument methods validate their second argument too", () => {
  assert.equal(sessionApiParamError("getSubagentMessages", { sessionId: "s1" }), "invalid_agent_id")
  assert.equal(sessionApiParamError("renameSession", { sessionId: "s1" }), "invalid_title")
  assert.equal(
    sessionApiParamError("renameSession", { sessionId: "s1", title: "" }),
    "invalid_title"
  )
})

test("tagSession accepts null — that is how a tag is cleared", () => {
  assert.equal(sessionApiParamError("tagSession", { sessionId: "s1", tag: null }), null)
  assert.equal(sessionApiParamError("tagSession", { sessionId: "s1", tag: "todo" }), null)
  assert.equal(sessionApiParamError("tagSession", { sessionId: "s1" }), "invalid_tag")
  assert.equal(sessionApiParamError("tagSession", { sessionId: "s1", tag: 7 }), "invalid_tag")
})

test("the argument-free methods take no params", () => {
  assert.equal(sessionApiParamError("listSessions", undefined), null)
  assert.equal(sessionApiParamError("resolveSettings", undefined), null)
})

// ---- invocation ----------------------------------------------------------------

test("each method receives its arguments in the SDK's order", async () => {
  const { api, calls } = fakeApi()
  const run = (method: string, params: Record<string, unknown>) =>
    callSessionApi({ method, params, store: STORE, api })

  await run("getSubagentMessages", { sessionId: "s1", agentId: "a1" })
  await run("renameSession", { sessionId: "s1", title: "New" })
  await run("tagSession", { sessionId: "s1", tag: null })

  assert.deepEqual(calls[0]!.args.slice(0, 2), ["s1", "a1"])
  assert.deepEqual(calls[1]!.args.slice(0, 2), ["s1", "New"])
  assert.deepEqual(calls[2]!.args.slice(0, 2), ["s1", null])
})

test("the store is attached by the host, never taken from the params", async () => {
  // The descriptor names a BACKEND, never a location. A caller that could
  // supply its own store would be naming where session data lands.
  const { api, calls } = fakeApi()
  await callSessionApi({
    method: "getSessionInfo",
    params: { sessionId: "s1", sessionStore: { evil: true } },
    store: STORE,
    api,
  })
  assert.equal((calls[0]!.args[1] as Record<string, unknown>).sessionStore, STORE)
})

test("`dir` is forwarded, and absent when not asked for", async () => {
  const { api, calls } = fakeApi()
  await callSessionApi({ method: "listSessions", params: { dir: "/proj" }, store: STORE, api })
  await callSessionApi({ method: "listSessions", params: {}, store: STORE, api })
  assert.equal((calls[0]!.args[0] as Record<string, unknown>).dir, "/proj")
  assert.equal("dir" in (calls[1]!.args[0] as object), false)
})

test("resolveSettings is not handed a store", async () => {
  // It reads the settings layers; a store there would be meaningless and
  // would suggest it consults session data.
  const { api, calls } = fakeApi()
  await callSessionApi({ method: "resolveSettings", params: {}, store: STORE, api })
  assert.equal("sessionStore" in (calls[0]!.args[0] as object), false)
})

test("importSessionToStore refuses to run without a store", async () => {
  const { api, calls } = fakeApi()
  await assert.rejects(
    callSessionApi({ method: "importSessionToStore", params: { sessionId: "s1" }, api }),
    /no_session_store/
  )
  assert.equal(calls.length, 0, "it must fail before reaching the SDK")
})

test("an unknown method and a bad param both throw before any SDK call", async () => {
  const { api, calls } = fakeApi()
  await assert.rejects(callSessionApi({ method: "dropAll", api }), /unknown_method/)
  await assert.rejects(
    callSessionApi({ method: "deleteSession", params: {}, api }),
    /invalid_session_id/
  )
  assert.equal(calls.length, 0)
})

// ---- the frame -------------------------------------------------------------------

test("buildSessionApiResponse omits an undefined result and defaults the error", () => {
  assert.deepEqual(buildSessionApiResponse({ requestId: "r", method: "tagSession", ok: true }), {
    type: "session_api_response",
    requestId: "r",
    method: "tagSession",
    ok: true,
  })
  assert.equal(buildSessionApiResponse({ requestId: "r", method: "x", ok: false }).error, "error")
})

test("handleSessionApi answers success and failure, and never throws", async () => {
  const { api } = fakeApi()
  const out: Record<string, unknown>[] = []
  const emit = (m: Record<string, unknown>) => out.push(m)

  await handleSessionApi(
    { requestId: "r1", method: "listSessions", params: {} },
    { emit, store: STORE, api }
  )
  assert.equal(out[0]!.ok, true)
  assert.deepEqual(out[0]!.result, { called: "listSessions" })

  // A rejected SDK call, a bad param and an unknown method all settle the
  // request — an unanswered requestId hangs the caller to its own timeout.
  await handleSessionApi({ requestId: "r2", method: "deleteSession", params: {} }, { emit, api })
  assert.deepEqual(out[1], {
    type: "session_api_response",
    requestId: "r2",
    method: "deleteSession",
    ok: false,
    error: "invalid_session_id",
  })

  const boom = { ...api, forkSession: async () => Promise.reject(new Error("disk gone")) }
  await handleSessionApi(
    { requestId: "r3", method: "forkSession", params: { sessionId: "s1" } },
    { emit, store: STORE, api: boom }
  )
  assert.equal(out[2]!.ok, false)
  assert.equal(out[2]!.error, "disk gone")

  await handleSessionApi({ requestId: "r4", method: "nope" }, { emit, api })
  assert.equal(out[3]!.error, "unknown_method")
})

test("management derives SDK dir from its store scope, rejecting conflicting mutation scopes", async () => {
  const { api, calls } = fakeApi()
  const out: Record<string, unknown>[] = []
  const sendOptions = {
    cwd: "/run",
    claudeAgentSdk: { sessionStore: { backend: "host-sqlite", workspace: "/origin" } },
  }
  for (const method of [
    "listSessions",
    "getSessionInfo",
    "getSessionMessages",
    "renameSession",
    "tagSession",
    "forkSession",
  ]) {
    await handleSessionApi(
      { method, params: { sessionId: "s1", title: "branch", tag: null }, sendOptions },
      { api, store: STORE, emit: (m) => out.push(m) }
    )
    assert.equal((calls.at(-1)!.args.at(-1) as Record<string, unknown>).dir, "/origin", method)
  }
  await handleSessionApi(
    { method: "deleteSession", params: { sessionId: "s1", dir: "/wrong" }, sendOptions },
    { api, store: STORE, emit: (m) => out.push(m) }
  )
  assert.equal(out.at(-1)?.error, "session_scope_mismatch")
  assert.equal(
    calls.some((c) => c.name === "deleteSession"),
    false
  )
})

test("forwards settings cwd, message paging and native fork options only to their methods", async () => {
  const { api, calls } = fakeApi()
  await callSessionApi({ method: "resolveSettings", params: { cwd: "/project" }, api })
  await callSessionApi({
    method: "getSessionMessages",
    params: { sessionId: "s", limit: 20, offset: 50, includeSystemMessages: true },
    api,
  })
  await callSessionApi({
    method: "forkSession",
    params: { sessionId: "s", title: "copy", upToMessageId: "uuid" },
    api,
  })
  assert.deepEqual(
    calls.map((c) => c.args.at(-1)),
    [
      { cwd: "/project" },
      { limit: 20, offset: 50, includeSystemMessages: true },
      { title: "copy", upToMessageId: "uuid" },
    ]
  )
  assert.equal(
    sessionApiParamError("getSessionMessages", { sessionId: "s", limit: 0 }),
    "invalid_limit"
  )
  assert.equal(sessionApiParamError("listSessions", { offset: -1 }), "invalid_offset")
})

test("real SDK mutations, paging and deletes stay within the requested directory", async () => {
  const { InMemorySessionStore } = await import("@anthropic-ai/claude-agent-sdk")
  const store = new InMemorySessionStore()
  const sessionId = "10000000-0000-4000-8000-000000000001"
  const uuid = "20000000-0000-4000-8000-000000000002"
  const answer = "30000000-0000-4000-8000-000000000003"
  const run = async (dir: string, method: string, params = {}) =>
    callSessionApi({
      method,
      params: { sessionId, ...params },
      store,
      sendOptions: { cwd: dir },
    })
  for (const dir of ["/projectA", "/projectB"]) {
    await store.append({ projectKey: resolve(dir).replace(/[^a-zA-Z0-9]/g, "-"), sessionId }, [
      {
        type: "user",
        uuid,
        parentUuid: null,
        cwd: dir,
        sessionId,
        message: { role: "user", content: dir },
      },
      {
        type: "assistant",
        uuid: answer,
        parentUuid: uuid,
        cwd: dir,
        sessionId,
        message: { role: "assistant", id: "shared", content: [{ type: "text", text: "answer" }] },
      },
    ])
  }
  const listed = await run("/projectA", "listSessions")
  assert.equal((listed as unknown[]).length, 1)
  await run("/projectA", "renameSession", { title: "Only A" })
  await run("/projectA", "tagSession", { tag: "A" })
  const info = (await run("/projectA", "getSessionInfo")) as { customTitle: string; tag: string }
  assert.equal(info.customTitle, "Only A")
  assert.equal(info.tag, "A")
  const page = (await run("/projectA", "getSessionMessages", { limit: 1, offset: 1 })) as {
    uuid: string
  }[]
  assert.deepEqual(
    page.map((item) => item.uuid),
    [answer]
  )
  const fork = (await run("/projectA", "forkSession", { title: "Slice", upToMessageId: uuid })) as {
    sessionId: string
  }
  assert.equal(
    ((await run("/projectA", "getSessionMessages", { sessionId: fork.sessionId })) as unknown[])
      .length,
    1
  )
  await run("/projectA", "deleteSession")
  assert.deepEqual(await run("/projectA", "getSessionMessages"), [])
  const other = (await run("/projectB", "getSessionMessages")) as { message: { content: string } }[]
  assert.equal(other[0]!.message.content, "/projectB")
})

test("archiveSession, unarchiveSession, and listSessions flags validate and forward cleanly", async () => {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const fakeApi = {
    listSessions: async (opts: unknown) => {
      calls.push({ method: "listSessions", args: [opts] })
      return []
    },
    archiveSession: async (id: string, opts: unknown) => {
      calls.push({ method: "archiveSession", args: [id, opts] })
    },
    unarchiveSession: async (id: string, opts: unknown) => {
      calls.push({ method: "unarchiveSession", args: [id, opts] })
    },
  } as never
  await callSessionApi({
    method: "listSessions",
    params: { dir: "/repo", includeWorktrees: false, includeProgrammatic: false },
    api: fakeApi,
  })
  await callSessionApi({
    method: "archiveSession",
    params: { sessionId: "sess-1", dir: "/repo" },
    api: fakeApi,
  })
  await callSessionApi({
    method: "unarchiveSession",
    params: { sessionId: "sess-1", dir: "/repo" },
    api: fakeApi,
  })
  assert.deepEqual(calls, [
    {
      method: "listSessions",
      args: [{ dir: "/repo", includeWorktrees: false, includeProgrammatic: false }],
    },
    { method: "archiveSession", args: ["sess-1", { dir: "/repo" }] },
    { method: "unarchiveSession", args: ["sess-1", { dir: "/repo" }] },
  ])
  await assert.rejects(
    callSessionApi({ method: "archiveSession", params: { sessionId: "" }, api: fakeApi }),
    /invalid_session_id/
  )
  await assert.rejects(
    callSessionApi({
      method: "listSessions",
      params: { includeWorktrees: "yes" as never },
      api: fakeApi,
    }),
    /invalid_include_worktrees/
  )
})
