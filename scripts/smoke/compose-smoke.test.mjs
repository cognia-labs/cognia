import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { EventEmitter, once } from "node:events"
import { readFileSync } from "node:fs"
import http from "node:http"
import https from "node:https"
import { test } from "node:test"
import { parse } from "yaml"
import { newDeviceKeys, tokenClaims } from "./lib/host-device.mjs"

import {
  cappedTurn,
  characterNames,
  chatTurn,
  hostStateAction,
  memberAgentChoices,
  openOneBotStub,
  orgOperator,
  pairPerson,
  parsePersons,
  partitionAccountId,
  personsExecPrefix,
  personsFirstMessageTitle,
  personsFollowUp,
  collectRpcItems,
  containerRpcResponse,
  personsLiveWatch,
  personsSettledUsage,
  personsTurn,
  rpc,
  SERVER_URL,
  probeShareDeployment,
  signalingRelay,
  jsonSocket,
  smokeFailureCount,
  submitPartition,
  verifyPersonsAdministration,
  waitForBrainReady,
  waitForTurns,
} from "./compose-smoke.mjs"

test("TLS smoke requires the share API and its matching reader at the edge", async () => {
  const origin = "https://cognia.test:8443"
  function edge(marker, api) {
    return async (url, init) => {
      assert.equal(init.redirect, "error")
      assert.equal(new URL(url).origin, origin)
      if (url === origin + "/v1/share-capabilities") return Response.json(api)
      assert.equal(url, origin + "/share/view")
      return new Response(`<meta name="cognia-share-api" content="${marker}"/>`, {
        headers: { "Content-Type": "text/html" },
      })
    }
  }
  const current = { drafts: true, claims: true }
  await probeShareDeployment(origin + "/", edge(origin, current))
  await assert.rejects(probeShareDeployment(origin, edge(origin, {})), /capabilities/)
  await assert.rejects(probeShareDeployment(origin, edge("https://other.test", current)), /reader/)
})

test("waits for required readiness even after bridge hello and tolerates optional degradation", async (t) => {
  const responses = [
    new Response(JSON.stringify({ status: "not_ready", checks: { bootstrapped: false } }), {
      status: 503,
    }),
    new Response(
      JSON.stringify({ status: "not_ready", checks: { failedRequiredRuntimes: ["scheduler"] } }),
      { status: 503 }
    ),
    new Response(
      JSON.stringify({ status: "ready", degraded: true, failedRuntimes: ["backup-scheduler"] })
    ),
  ]
  const urls = []
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(url)
    return responses.shift()
  })
  const ready = await waitForBrainReady({ tries: 3, intervalMs: 0 })
  assert.equal(ready.degraded, true)
  assert.equal(urls.length, 3)
  assert.ok(urls.every((url) => url.endsWith("/readyz")))
})

test("fails smoke with required runtime diagnostics when readiness never recovers", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        JSON.stringify({
          status: "not_ready",
          checks: { failedRequiredRuntimes: ["scheduler"] },
        }),
        { status: 503 }
      )
  )
  await assert.rejects(waitForBrainReady({ tries: 1, intervalMs: 0 }), /scheduler/)
})

test("readiness bounds each stalled probe", async (t) => {
  let signal
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    signal = options?.signal
    return Response.json({ status: "starting" }, { status: 503 })
  })
  await assert.rejects(waitForBrainReady({ tries: 1, intervalMs: 0 }), /never became ready/)
  assert.ok(signal instanceof AbortSignal)
})

test("a rate-limited RPC uses the caller's deadline for both fetch and backoff", async (t) => {
  const keys = await newDeviceKeys()
  const controller = new AbortController()
  const send = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(init.signal, controller.signal)
    controller.abort()
    return Response.json(
      { code: "rate_limited", details: { retryAfterSeconds: 86400 } },
      { status: 429 }
    )
  })
  await assert.rejects(
    rpc("session_list", {}, { privateKey: keys.auth.privateKey }, controller.signal),
    { name: "AbortError" }
  )
  assert.equal(send.mock.callCount(), 1)
})

test("a business quota refusal is final even though it uses HTTP 429", async (t) => {
  const keys = await newDeviceKeys()
  const send = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ code: "member_usage_cap_reached" }, { status: 429 })
  )
  const result = await rpc(
    "session_list",
    {},
    { privateKey: keys.auth.privateKey },
    AbortSignal.timeout(150)
  )
  assert.equal(result.status, 429)
  assert.equal(result.body.code, "member_usage_cap_reached")
  assert.equal(send.mock.callCount(), 1)
})

test("a long-running persons smoke re-signs before expiry with the renewed token's nonce", async (t) => {
  const pending = []
  const access = (jti) =>
    `test.${Buffer.from(JSON.stringify({ jti })).toString("base64url")}.fixture`
  let signs = 0
  let challenges = 0
  t.mock.method(globalThis, "fetch", async (url, init) => {
    pending.push(init.signal)
    const endpoint = new URL(url).pathname
    if (endpoint.endsWith("/e2e/token")) return Response.json({ access_token: "fixture" })
    if (endpoint.endsWith("/challenge")) {
      if (++challenges === 1)
        return Response.json(
          { code: "rate_limited" },
          { status: 429, headers: { "retry-after": "0.01" } }
        )
      return Response.json({ challengeId: "id", nonce: "salt" })
    }
    if (endpoint.endsWith("/register")) {
      assert.equal(JSON.parse(init.body).challengeNonce, "salt")
      return Response.json({})
    }
    if (endpoint.endsWith("/auth/token")) {
      signs++
      return Response.json({ accessToken: access(signs), expiresIn: signs === 1 ? 1 : 300 })
    }
    assert.equal(endpoint, "/api/_rpc/session_list")
    assert.equal(init.headers.Authorization, `Bearer ${access(2)}`)
    assert.equal(tokenClaims(init.headers.DPoP).nonce, 2)
    return Response.json({ result: { items: [] } })
  })
  const device = await pairPerson({ subject: "test" }, "fixture")
  const result = await rpc("session_list", {}, device)
  assert.deepEqual(result.body, { items: [] })
  assert.equal(signs, 2)
  assert.equal(challenges, 4)
  assert.ok(pending.every((signal) => signal instanceof AbortSignal))
})

test("readiness probes cannot restart a healthy server process", () => {
  const kube = readFileSync(
    new URL("../../deploy/k8s/base/cognia-server.yaml", import.meta.url),
    "utf8"
  )
  for (const probe of ["startupProbe", "livenessProbe"]) {
    assert.match(kube, new RegExp(`${probe}:\\s+httpGet:\\s+path: /livez`))
  }
  assert.match(kube, /readinessProbe:\s+httpGet:\s+path: \/readyz/)
  for (const file of [
    "docker-compose.yml",
    "docker-compose.web-headless-e2e.yml",
    "compose.production.yaml",
  ]) {
    const compose = readFileSync(new URL(`../../deploy/compose/${file}`, import.meta.url), "utf8")
    assert.ok(compose.includes("https://localhost:27890/readyz"), file)
    assert.ok(!compose.includes("https://localhost:27890/healthz"), file)
    assert.ok(!compose.includes("autoheal"), file)
  }
})

test("signaling relay observes both sockets opening in the same event-loop turn", async (t) => {
  const originalWebSocket = globalThis.WebSocket
  const clients = []
  const failuresBefore = smokeFailureCount()
  t.after(() => {
    globalThis.WebSocket = originalWebSocket
  })
  globalThis.WebSocket = class extends EventTarget {
    closed = false

    constructor() {
      super()
      clients.push(this)
      queueMicrotask(() => {
        this.dispatchEvent(new Event("open"))
        this.receive({ kind: "challenge", challenge: "test-challenge" })
      })
    }

    receive(frame) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }))
    }

    send(raw) {
      const frame = JSON.parse(raw)
      if (frame.kind === "subscribe") this.receive({ kind: "subscribed" })
      if (frame.kind === "relay") {
        clients.find((client) => client !== this).receive(frame)
      }
    }

    close() {
      this.closed = true
    }
  }

  let timer
  try {
    await Promise.race([
      signalingRelay(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("relay missed an open event after both sockets opened")),
          1000
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  assert.equal(clients.length, 2)
  assert.ok(clients.every((client) => client.closed))
  assert.equal(smokeFailureCount(), failuresBefore)
})

test("timed-out signaling reads never consume the next frame and close releases pending reads", async (t) => {
  const original = globalThis.WebSocket
  t.after(() => {
    globalThis.WebSocket = original
  })
  const clients = []
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super()
      clients.push(this)
      queueMicrotask(() => this.dispatchEvent(new Event("open")))
    }
    close() {
      this.dispatchEvent(new Event("close"))
    }
  }
  const relay = jsonSocket("local")
  await relay.open()
  assert.equal(await relay.next(5), null)
  const read = relay.next(100)
  clients[0].dispatchEvent(new MessageEvent("message", { data: '{"kind":"subscribed"}' }))
  assert.deepEqual(await read, { kind: "subscribed" })
  const pending = relay.next(5000)
  relay.close()
  assert.equal(await pending, null)
})

test(
  "a stalled signaling peer cannot block the relay or leave its sibling open",
  { timeout: 1000 },
  async (t) => {
    const original = globalThis.WebSocket
    t.after(() => {
      globalThis.WebSocket = original
    })
    const clients = []
    globalThis.WebSocket = class extends EventTarget {
      constructor() {
        super()
        clients.push(this)
        if (clients.length === 1) queueMicrotask(() => this.dispatchEvent(new Event("open")))
      }
      close() {
        this.closed = true
      }
    }
    await assert.rejects(signalingRelay({ openTimeoutMs: 10 }), /timed out/)
    assert.equal(clients.length, 2)
    assert.ok(clients.every((client) => client.closed))
  }
)

test(
  "OneBot times out an unanswered upgrade and releases reads on a transport close",
  { timeout: 1000 },
  async (t) => {
    const client = new URL(SERVER_URL).protocol === "https:" ? https : http
    const transport = new EventEmitter()
    const requests = []
    t.mock.method(client, "request", () => {
      const request = new EventEmitter()
      requests.push(request)
      request.destroy = (error) => {
        request.destroyed = true
        if (error) request.emit("error", error)
      }
      request.end = () => {
        if (requests.length === 2) request.emit("upgrade", {}, transport, Buffer.alloc(0))
      }
      return request
    })
    const stalled = openOneBotStub("test", "synthetic", 10)
    await assert.rejects(stalled.opened, /timed out/)
    assert.equal(requests[0].destroyed, true)
    const connected = openOneBotStub("test", "synthetic", 10)
    await connected.opened
    const read = connected.next(5000)
    transport.emit("close")
    assert.equal(await read, null)
  }
)

test("server chat subscribes before sending, then verifies the same turn in persisted pages", async (t) => {
  const original = globalThis.WebSocket
  t.after(() => {
    globalThis.WebSocket = original
  })
  const auth = {
    baseUrl: "https://fixture.invalid",
    privateKey: (await newDeviceKeys()).auth.privateKey,
  }
  const channel = "claude://message"
  const sessionId = "fixture-session"
  const reply = "[web-headless-e2e] deterministic assistant reply"
  let client,
    turn,
    terminal = "success"
  const activity = []
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super()
      queueMicrotask(() => {
        this.dispatchEvent(new Event("open"))
        this.receive({ type: "stream_ready" })
      })
      client = { receive: (frame) => this.receive(frame) }
    }
    receive(frame) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }))
    }
    send(raw) {
      assert.deepEqual(JSON.parse(raw).channels, [channel])
      activity.push("subscribed")
      this.receive({ type: "subscribed", channels: [channel], rejected: [] })
    }
    close() {
      activity.push("close")
    }
  }
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const args = JSON.parse(init.body)
    assert.ok(init.signal instanceof AbortSignal)
    if (url.endsWith("/socket-ticket")) return Response.json({ ticket: "fixture" })
    assert.equal(args.session_id, sessionId)
    if (url.endsWith("/agent_send")) {
      activity.push("send")
      turn = args
      assert.equal(turn.options.execution.runtimeAdapter, "ai-sdk")
      assert.equal(turn.options.providerCredentials.baseURL, "http://anthropic-fixture:4010")
      assert.equal(turn.options.providerCredentials.apiKey, undefined)
      assert.equal(turn.options.toolSurface, "none")
      assert.ok(turn.message_id)
      if (terminal === "closed")
        client.receive({
          type: channel,
          payload: { type: "error", sessionId, code: "provider_refused" },
        })
      else
        client.receive({
          type: "event_batch",
          frames: [
            { type: channel, payload: { type: "error", sessionId: "another" } },
            {
              type: channel,
              payload: {
                type: "session_ended",
                sessionId,
                result: { type: "result", subtype: "success", is_error: false },
              },
            },
          ],
        })
      return Response.json({ result: null })
    }
    assert.ok(url.endsWith("/message_get_by_session"))
    activity.push("read")
    const user = { role: "user", id: turn.message_id, parts: [{ type: "text", text: turn.prompt }] }
    const assistant = { role: "assistant", parts: [{ type: "text", text: reply }] }
    return Response.json({
      result: args.pageToken ? { items: [assistant] } : { items: [user], nextPageToken: "next" },
    })
  })
  const env = { COGNIA_SMOKE_CHAT: "fixture", ANTHROPIC_API_KEY: "local-synthetic-only" }
  await chatTurn(auth, sessionId, env)
  assert.deepEqual(activity, ["subscribed", "send", "read", "read", "close"])
  terminal = "closed"
  await assert.rejects(chatTurn(auth, sessionId, env), /provider_refused/)
  assert.deepEqual(activity.slice(5), ["subscribed", "send", "close"])
})

test("the full Compose server tier requires chat configuration before reaching the Host", async (t) => {
  const { tierServer } = await import("./compose-smoke.mjs")
  assert.equal(typeof tierServer, "function")
  t.mock.method(globalThis, "fetch", async () =>
    assert.fail("invalid configuration must not reach the Host")
  )
  await assert.rejects(tierServer({ COGNIA_SMOKE_CHAT: "real" }), /COGNIA_SMOKE_CHAT_MODEL/)
  await assert.rejects(
    tierServer({ COMPOSE_FILE: "docker-compose.yml:docker-compose.web-headless-e2e.yml" }),
    /COGNIA_SMOKE_CHAT/
  )
})

test("the guest RPC uses its internal port and never prints the service token on failure", async (t) => {
  const saved = {
    COGNIA_SMOKE_EXEC: process.env.COGNIA_SMOKE_EXEC,
    COGNIA_PORT: process.env.COGNIA_PORT,
  }
  t.after(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
  })
  process.env.COGNIA_SMOKE_EXEC =
    'node -e console.log(JSON.stringify({url:process.argv.find(x=>x.startsWith("https:"))})+"\\n200") --'
  process.env.COGNIA_PORT = "28906"
  assert.deepEqual(await containerRpcResponse("health", {}, "local-test-token"), {
    status: 200,
    body: { url: "https://127.0.0.1:28906/internal/_rpc/health" },
  })
  process.env.COGNIA_PORT = "65536"
  await assert.rejects(containerRpcResponse("health", {}, "local-test-token"), /COGNIA_PORT/)
  process.env.COGNIA_PORT = "28906"
  process.env.COGNIA_SMOKE_EXEC = "node -e process.exit(23) --"
  await assert.rejects(containerRpcResponse("health", {}, "local-test-token"), (error) => {
    assert.match(error.message, /curl.*23/)
    assert.doesNotMatch(error.message, /local-test-token/)
    return true
  })
})

test("server chat never uses an external fixture or sends when real Host credentials are missing", async (t) => {
  const auth = {
    baseUrl: "https://fixture.invalid",
    privateKey: (await newDeviceKeys()).auth.privateKey,
  }
  const requests = []
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(new URL(url).pathname)
    return Response.json({ result: { items: [] } })
  })
  for (const endpoint of [
    "https://external.invalid",
    "http://127.0.0.1:1234/path",
    "http://user:secret@localhost:4010",
  ]) {
    await assert.rejects(
      chatTurn(auth, "session", {
        COGNIA_SMOKE_CHAT: "fixture",
        COGNIA_SMOKE_CHAT_FIXTURE_URL: endpoint,
      }),
      /fixture URL/
    )
  }
  await assert.rejects(
    chatTurn(auth, "session", { COGNIA_SMOKE_CHAT: "real" }),
    /COGNIA_SMOKE_CHAT_MODEL/
  )
  await assert.rejects(
    chatTurn(auth, "session", { COGNIA_SMOKE_CHAT: "real", COGNIA_SMOKE_CHAT_MODEL: "model" }),
    /Host.*credential/
  )
  assert.deepEqual(requests, ["/api/_rpc/host_secret_list"])
})

test("a transcript watcher accepts batches, rejects denied subscriptions and closes promptly", async (t) => {
  const original = globalThis.WebSocket
  t.after(() => {
    globalThis.WebSocket = original
  })
  const keys = await newDeviceKeys()
  const person = {
    subject: "user",
    auth: { baseUrl: "https://fixture.invalid", privateKey: keys.auth.privateKey },
  }
  const sockets = []
  const channel = "transcript://live"
  const frames = ["streaming", "settled"].map((state, seq) => ({ sessionId: "mine", seq, state }))
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.ok(init.signal instanceof AbortSignal)
    return Response.json({ ticket: "synthetic-ticket" })
  })
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super()
      sockets.push(this)
      queueMicrotask(() => {
        this.dispatchEvent(new Event("open"))
        this.receive({ type: "stream_ready" })
      })
    }
    receive(frame) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }))
    }
    send(raw) {
      assert.deepEqual(JSON.parse(raw).channels, [channel])
      if (sockets.length === 3) return this.close()
      this.receive({
        type: "subscribed",
        channels: [channel],
        rejected: sockets.length === 2 ? [channel] : [],
      })
      this.receive({
        type: "event_batch",
        frames: frames.map((payload) => ({ type: channel, payload })),
      })
    }
    close() {
      this.closed = true
      this.dispatchEvent(new Event("close"))
    }
  }
  const live = await personsLiveWatch(person)
  assert.deepEqual(live.frames, frames)
  sockets[0].close()
  assert.ok(live.closed)
  live.stop()
  await assert.rejects(personsLiveWatch(person), /subscribe/)
  await assert.rejects(personsLiveWatch(person), /closed/)
  assert.equal(sockets.length, 3)
  assert.ok(sockets.every((socket) => socket.closed))
})

test("persons tier derives the Host's partition account id", () => {
  // The vector pinned by p5_partition_identity_and_task_local_are_not_caller_args.
  assert.equal(partitionAccountId("org", "user"), "pb_693259bd42dbe0fbdd073e21")
  assert.notEqual(partitionAccountId("orgu", "ser"), partitionAccountId("org", "user"))
})

test("persons tier takes exactly two subject:userId people", () => {
  assert.deepEqual(parsePersons("a:usr_a, b:usr_b"), [
    { subject: "a", userId: "usr_a" },
    { subject: "b", userId: "usr_b" },
  ])
  const env = { COMPOSE_FILE: "docker-compose.yml:docker-compose.web-headless-e2e.yml" }
  const people = "a:usr_a,b:usr_b"
  assert.throws(() => parsePersons(people, env), /COGNIA_SMOKE_PERSONS_UNUSED_MEMBER/)
  env.COGNIA_SMOKE_PERSONS_UNUSED_MEMBER = "usr_b"
  assert.throws(() => parsePersons(people, env), /unused member/i)
  env.COGNIA_SMOKE_PERSONS_UNUSED_MEMBER = "usr_idle"
  assert.throws(() => parsePersons(people, env), /COGNIA_SMOKE_PERSONS_MODEL_NAME/)
  env.COGNIA_SMOKE_PERSONS_MODEL_NAME = "Smoke model"
  assert.deepEqual(parsePersons(people, env), parsePersons(people))
  assert.throws(() => parsePersons("a:usr_a"), /exactly two/)
  assert.throws(() => parsePersons("a,b:usr_b"), /subject:userId/)
  assert.throws(() => parsePersons("a:usr_a,a:usr_b"), /distinct/)
  assert.throws(() => parsePersons("a:usr_a,b:usr_a"), /distinct/)
  assert.throws(() => parsePersons("a:usr_a:extra,b:usr_b"), /subject:userId/)
})

test("persons CLI keeps mounted overlays and every dependency profile", () => {
  const command = personsExecPrefix({})
  assert.deepEqual(command.slice(-3), ["exec", "-T", "cognia-server-cloud"])
  for (const profile of ["server", "tls", "collab", "web-headless-e2e"]) {
    assert.equal(command[command.indexOf(profile) - 1], "--profile")
  }
  assert.ok(command.includes("docker-compose.web-headless-e2e.yml"))
  const env = {
    COMPOSE_FILE: "docker-compose.yml:docker-compose.web-headless-e2e.yml:mounted.yml",
    COMPOSE_PROFILES: "server,tls,collab,web-headless-e2e,collab-bootstrap",
  }
  assert.deepEqual(personsExecPrefix(env), [
    "docker",
    "compose",
    "exec",
    "-T",
    "cognia-server-cloud",
  ])
  assert.deepEqual(personsExecPrefix({ COGNIA_SMOKE_PERSONS_EXEC: "  env   RUNNER=guest " }), [
    "env",
    "RUNNER=guest",
  ])
})

test("operator updates org credentials through the Host CLI with stdin only", async (t) => {
  const original = process.env.COGNIA_SMOKE_PERSONS_EXEC
  const originalKey = process.env.COGNIA_SMOKE_PERSONS_API_KEY
  t.after(() => {
    if (original === undefined) delete process.env.COGNIA_SMOKE_PERSONS_EXEC
    else process.env.COGNIA_SMOKE_PERSONS_EXEC = original
    if (originalKey === undefined) delete process.env.COGNIA_SMOKE_PERSONS_API_KEY
    else process.env.COGNIA_SMOKE_PERSONS_API_KEY = originalKey
  })
  const echo =
    'process.stdin.on("data",bytes=>console.log(JSON.stringify({args:process.argv.slice(1),size:bytes.length,hasEnv:!!process.env.COGNIA_SMOKE_PERSONS_API_KEY})))'
  process.env.COGNIA_SMOKE_PERSONS_EXEC = `node -e ${echo} --`
  const input = "synthetic-provider-key"
  process.env.COGNIA_SMOKE_PERSONS_API_KEY = input
  const operation = ["org-credentials", "set", "--provider", "anthropic"]
  const answer = await orgOperator(operation, input)
  assert.deepEqual(answer.args, [
    "cognia-server",
    ...operation,
    "--org",
    process.env.COGNIA_SMOKE_PERSONS_ORG_ID ?? "org_smoke-persons",
  ])
  assert.equal(answer.size, input.length)
  assert.equal(answer.hasEnv, false)
  process.env.COGNIA_SMOKE_PERSONS_EXEC =
    'node -e process.stdin.on("data",data=>console.error(String(data)));process.exitCode=1 --'
  await assert.rejects(
    orgOperator(operation, input),
    (error) => error.message.includes("org-credentials set") && !String(error).includes(input)
  )
})

test("a page failure never passes an isolation or post-purge absence check", async () => {
  let attempts = 0
  await assert.rejects(
    collectRpcItems("session_list", {}, {}, async () => {
      attempts++
      return { status: 503, body: { code: "person_brain_starting", retryable: true } }
    }),
    /session_list.*503.*person_brain_starting/
  )
  assert.equal(attempts, 1)
  const pages = [{ items: [{ id: "one" }], nextPageToken: "after" }, { items: [{ id: "two" }] }]
  const requests = []
  const fetch = async (command, args, auth) => {
    requests.push([command, args, auth])
    return { status: 200, body: pages.shift() }
  }
  const auth = { name: "fixture" }
  const args = { session_id: "topic" }
  const items = await collectRpcItems("message_get_by_session", args, auth, fetch)
  assert.deepEqual(items, [{ id: "one" }, { id: "two" }])
  assert.deepEqual(requests, [
    ["message_get_by_session", args, auth],
    ["message_get_by_session", { ...args, pageToken: "after" }, auth],
  ])
  for (const response of [{ status: 503 }, { status: 200, body: {} }]) {
    await assert.rejects(
      collectRpcItems("session_list", {}, auth, async () => response),
      /session_list/
    )
  }
  await assert.rejects(
    collectRpcItems("session_list", {}, auth, async () => ({
      status: 200,
      body: { items: [], nextPageToken: "same" },
    })),
    /repeated page token/
  )
})

test("persons administration verifies operator policy, owner quota and member refusals separately", async () => {
  const before = smokeFailureCount()
  const owner = { auth: "owner", subject: "owner" }
  const member = { auth: "member", subject: "member" }
  const refused = new Set()
  const operators = []
  const limits = []
  let key
  let currentPolicy
  const request = async (name, args, auth) => {
    if (
      auth === "member" ||
      args.orgId ||
      [
        "org_model_credential_list",
        "org_model_credential_set",
        "org_model_credential_delete",
        "org_agent_policy_set",
        "org_agent_policy_get",
      ].includes(name)
    ) {
      refused.add(`${auth}/${name}`)
      return { status: 403, body: { code: "host_surface_forbidden" } }
    }
    assert.equal(auth, owner.auth)
    if (name === "org_usage_cap_set") limits.push(args.defaultMonthlyTokens)
    else assert.equal(name, "org_member_usage_get")
    return { status: 200, body: { defaultMonthlyTokens: limits.at(-1), members: [] } }
  }
  const operator = async ([family, verb, ...args], input) => {
    operators.push(`${family}/${verb}`)
    if (family === "org-credentials") {
      if (verb === "list") return key ? [key] : []
      assert.deepEqual(args, ["--provider", "openai"])
      if (verb === "set") {
        assert.ok(input)
        key = { provider: "openai", fingerprint: "synthetic", setBy: "operator" }
        return key
      }
      assert.equal(verb, "delete")
      key = undefined
      return null
    }
    assert.equal(family, "org-agents")
    if (verb === "set") currentPolicy = args.includes("--default") ? "claude-agent-acp" : null
    const claude = { runtimeId: "claude-agent-acp", available: Boolean(key) }
    return {
      allowedAgents: [claude],
      bundledAgents: [claude, { runtimeId: "codex-acp" }],
      defaultAgent: currentPolicy,
      updatedBy: "operator",
    }
  }
  await verifyPersonsAdministration(owner, member, request, operator)
  assert.equal(smokeFailureCount(), before)
  assert.deepEqual(limits, [1_000_000, null])
  assert.equal(currentPolicy, null)
  assert.equal(key, undefined)
  for (const operation of [
    "org-credentials/list",
    "org-credentials/set",
    "org-credentials/delete",
    "org-agents/get",
    "org-agents/set",
  ])
    assert.ok(operators.includes(operation), operation)
  for (const operation of [
    "member/org_member_usage_get",
    "member/org_usage_cap_set",
    "member/org_member_usage_cap_set",
    "owner/org_member_usage_get",
    "owner/org_model_credential_delete",
    "member/org_model_credential_delete",
    "owner/org_agent_policy_get",
    "member/org_agent_policy_get",
    "member/org_model_credential_set",
    "owner/org_model_credential_set",
    "member/org_agent_policy_set",
    "owner/org_agent_policy_set",
  ])
    assert.ok(refused.has(operation), operation)
})

test("only a complete receipt for this action and a successful character sync prove isolation", async () => {
  const person = { subject: "member", state: { scope: {} } }
  const action = { actionId: "mine" }
  for (const results of [
    [],
    [{ actionId: "another", outcome: "applied" }],
    [{ actionId: "mine", outcome: "conflicted" }],
    [{ actionId: "mine", outcome: "rejected", rejection: { code: "invalid_session" } }],
  ]) {
    await assert.rejects(
      submitPartition(person, person.state, [action], {
        request: async () => ({ status: 200, body: { results } }),
      }),
      /host_state_submit/
    )
  }
  for (const response of [
    { status: 403 },
    { status: 200, body: {} },
    { status: 200, body: { rows: [], has_more: true } },
  ]) {
    await assert.rejects(
      characterNames(person, async () => response),
      /sync_pull/
    )
  }
  assert.deepEqual(
    await characterNames(person, async () => ({
      status: 200,
      body: { rows: [{ data: { name: "Ada" } }] },
    })),
    ["Ada"]
  )
})

test("two queued turns use a shared snapshot and wait for persisted assistant text, even after acknowledgements", async () => {
  const person = { subject: "member", state: { scope: {} } }
  const actions = [
    { actionId: "one", channel: "c" },
    { actionId: "two", channel: "c" },
  ]
  const reply = {
    role: "assistant",
    parts: [{ type: "text", text: "[web-headless-e2e] deterministic assistant reply" }],
  }
  const user = { ...reply, role: "user" }
  let reads = 0
  let snapshots = 0
  const request = async (name, args, auth, signal) => {
    assert.ok(signal instanceof AbortSignal)
    if (name === "host_state_snapshot") {
      assert.equal(args.channel, "c")
      snapshots++
      const operations = actions.map(({ actionId }) => ({ actionId, status: "acknowledged" }))
      const state = { operations, turn: "completed", queue: snapshots === 1 ? [actions[1]] : [] }
      return { status: 200, body: { state } }
    }
    assert.equal(name, "message_get_by_session")
    assert.equal(args.session_id, "topic")
    reads++
    return {
      status: 200,
      body: { items: [user, reply, user, reads > 1 ? reply : { role: "assistant", parts: [] }] },
    }
  }
  const settled = await waitForTurns(person, "topic", actions, 3, request)
  assert.equal(settled.fates.length, 2)
  assert.equal(snapshots, 3)
  assert.equal(reads, 2)
  assert.deepEqual(settled.messages, [user, reply, user, reply])
})

test("the fixture exercises both the first-message preview and the generated title", async (t) => {
  const keys = await newDeviceKeys()
  const person = {
    subject: "member",
    state: { scope: {}, status: {} },
    auth: { privateKey: keys.auth.privateKey },
  }
  const marker = "[web-headless-e2e] deterministic assistant reply"
  let sent,
    titles = 0
  const controls = []
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.startsWith("http://127.0.0.1:4010/e2e/person-reply/")) {
      controls.push(init.method)
      assert.ok(init.signal instanceof AbortSignal)
      if (init.method === "GET")
        assert.ok(sent.action.text.endsWith(`[e2e-hold:${sent.action.messageId}]`))
      if (init.method === "DELETE") assert.equal(titles, 1)
      return new Response(null, { status: 204 })
    }
    const args = JSON.parse(init.body)
    if (url.endsWith("/host_state_submit")) {
      sent = args.actions[0]
      return Response.json({
        result: { results: [{ actionId: sent.actionId, outcome: "applied" }] },
      })
    }
    if (url.endsWith("/host_state_snapshot")) {
      const title = ++titles < 3 ? sent.action.text.replace(/\s+/g, " ").slice(0, 40) : marker
      const operations = [{ actionId: sent.actionId, status: "acknowledged" }]
      const activeTurn = titles === 1 ? { turnId: "first" } : null
      return Response.json({
        result: {
          state: {
            operations,
            title,
            activeTurn,
            turn: activeTurn ? "running" : "completed",
            queue: [],
          },
        },
      })
    }
    assert.ok(url.endsWith("/message_get_by_session"))
    return Response.json({
      result: { items: [{ role: "assistant", parts: [{ type: "text", text: marker }] }] },
    })
  })
  const before = smokeFailureCount()
  await personsFirstMessageTitle(person, { provider: "anthropic", model: "claude-e2e" })
  assert.deepEqual(controls, ["PUT", "GET", "DELETE"])
  assert.equal(titles, 3)
  assert.equal(smokeFailureCount(), before)
})

test(
  "the reply fixture gates a single marked request and ignores its title and replay",
  { timeout: 10_000 },
  async (t) => {
    const child = fork(new URL("../../tests/real-e2e/anthropic-fixture.mjs", import.meta.url), {
      env: { PORT: "0", E2E_FIXTURE_HOST: "127.0.0.1" },
    })
    const exited = once(child, "exit")
    t.after(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill()
      const force = setTimeout(() => child.kill("SIGKILL"), 1_000)
      try {
        await exited
      } finally {
        clearTimeout(force)
      }
    })
    const [{ port }] = await once(child, "message", { signal: AbortSignal.timeout(4_000) })
    const id = crypto.randomUUID()
    const path = "/e2e/person-reply/" + id
    const send = (endpoint, method, body) =>
      fetch(`http://127.0.0.1:${port}` + endpoint, {
        method,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(3_000),
      })
    const text = `first [e2e-hold:${id}]`
    const message = (content, stream) =>
      send("/v1/messages", "POST", {
        messages: [{ role: "user", content }],
        stream,
      })
    assert.equal((await send(path, "PUT")).status, 204)
    assert.equal((await send(path, "GET")).status, 202)
    let completed = false
    const response = message([{ type: "text", text }], true)
      .then((reply) => reply.text())
      .then((body) => {
        completed = true
        return body
      })
    try {
      const ordinary = await message("unrelated", false)
      assert.equal(ordinary.status, 200)
      await ordinary.text()
      const ready = AbortSignal.timeout(2_000)
      let status
      do {
        ready.throwIfAborted()
        status = (await send(path, "GET")).status
      } while (status === 202)
      assert.equal(status, 204)
      assert.equal(completed, false)
    } finally {
      assert.equal((await send(path, "DELETE")).status, 204)
    }
    assert.match(await response, /event: message_stop/)
    assert.equal((await send(path, "GET")).status, 404)
    const title = await message("title for " + text, false)
    assert.equal(title.status, 200)
    assert.equal(
      (await title.json()).content[0].text,
      "[web-headless-e2e] deterministic assistant reply"
    )
  }
)

test("a follow-up must queue behind the same live turn, release on failure and persist exactly once", async (t) => {
  const keys = await newDeviceKeys()
  const person = {
    subject: "member",
    state: { scope: {}, status: {} },
    auth: { privateKey: keys.auth.privateKey },
  }
  const seed = { provider: "anthropic", model: "claude-e2e" }
  const marker = "[web-headless-e2e] deterministic assistant reply"
  let scenario, messages, timeline
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.startsWith("http://127.0.0.1:4010/e2e/person-reply/")) {
      timeline.push(init.method)
      return new Response(null, { status: 204 })
    }
    if (url.endsWith("/host_state_submit")) {
      const [action] = JSON.parse(init.body).actions
      if (action.action.kind === "message.enqueue") {
        messages.push(action)
        timeline.push("sent-" + messages.length)
        if (messages.length === 2) assert.equal(action.baseRevision, 10)
      }
      return Response.json({
        result: { results: [{ actionId: action.actionId, outcome: "applied" }] },
      })
    }
    if (url.endsWith("/host_state_snapshot")) {
      const second = messages[1]
      const held = scenario === "real" ? !second : !timeline.includes("DELETE")
      const queue =
        held && second && scenario !== "sequential"
          ? [
              {
                ...second.action,
                actionId: second.actionId,
                messageId: scenario === "wrong-message" ? "other" : second.action.messageId,
              },
            ]
          : []
      const operations = messages.map(({ actionId }, index) => ({
        actionId,
        status: held && index === 1 ? "dispatching" : "acknowledged",
      }))
      timeline.push(held ? (second ? "queued" : "running") : "settled")
      return Response.json({
        result: {
          state: {
            revision: second ? 11 : 10,
            queue,
            operations,
            turn: held ? "running" : "completed",
            activeTurn: held
              ? { turnId: second && scenario === "replaced" ? "new" : "first" }
              : null,
          },
        },
      })
    }
    assert.ok(url.endsWith("/message_get_by_session"))
    const items = messages.flatMap(({ action }) => [
      { role: "user", id: action.messageId, parts: [{ type: "text", text: action.text }] },
      {
        role: "assistant",
        id: "reply-" + action.messageId,
        parts: [{ type: "text", text: scenario === "real" ? "free-form reply" : marker }],
      },
    ])
    if (scenario === "duplicate") items.push(items[0])
    if (scenario === "wrong-content") items[2].parts = items[0].parts
    if (scenario === "wrong-reply") items[3].parts[0].text += " unexpected"
    return Response.json({ result: { items } })
  })
  for (scenario of [
    "queued",
    "sequential",
    "replaced",
    "wrong-message",
    "duplicate",
    "wrong-content",
    "wrong-reply",
  ]) {
    timeline = []
    messages = []
    const follow = personsFollowUp(person, seed, 2)
    if (scenario === "queued") {
      await follow
      assert.deepEqual(timeline, [
        "PUT",
        "sent-1",
        "GET",
        "running",
        "sent-2",
        "queued",
        "DELETE",
        "settled",
      ])
    } else {
      await assert.rejects(follow, /queued follow-up|follow-up transcript/)
      assert.equal(timeline.filter((event) => event === "DELETE").length, 1)
    }
  }
  const original = process.env.COGNIA_SMOKE_PERSONS_PROVIDER
  try {
    process.env.COGNIA_SMOKE_PERSONS_PROVIDER = "anthropic"
    const provider = await import("./compose-smoke.mjs?real-follow-up")
    scenario = "real"
    timeline = []
    messages = []
    await provider.personsFollowUp(person, seed, 2)
    assert.deepEqual(timeline, ["sent-1", "running", "sent-2", "settled"])
    for (const { action } of messages) assert.doesNotMatch(action.text, /e2e-hold/)
  } finally {
    if (original === undefined) delete process.env.COGNIA_SMOKE_PERSONS_PROVIDER
    else process.env.COGNIA_SMOKE_PERSONS_PROVIDER = original
  }
})

test("the refusal clock starts at enqueue and stops at a terminal operation, before transcript reads", async (t) => {
  const keys = await newDeviceKeys()
  const person = {
    subject: "member",
    state: { scope: {}, status: {} },
    auth: { privateKey: keys.auth.privateKey },
  }
  let now = Date.now()
  let sent,
    snapshots = 0
  t.mock.method(Date, "now", () => now)
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/host_state_submit")) {
      sent = JSON.parse(init.body).actions[0]
      now += sent.action.kind === "session.create" ? 8_000 : 100
      return Response.json({
        result: { results: [{ actionId: sent.actionId, outcome: "applied" }] },
      })
    }
    if (url.endsWith("/host_state_snapshot")) {
      now += 500
      const code = "org_agent_not_allowed"
      const operation =
        ++snapshots === 1 ? { status: "dispatching" } : { status: "failed", errorCode: code }
      const operations = [{ ...operation, actionId: sent.actionId }]
      return Response.json({
        result: { state: { turn: "fatal-error", turnErrorCode: code, operations, queue: [] } },
      })
    }
    assert.ok(url.endsWith("/message_get_by_session"))
    now += 9_000
    return Response.json({ result: { items: [] } })
  })
  const turn = await personsTurn(person, { agentRuntimeId: "codex-acp" }, "hello")
  assert.equal(turn.operation.errorCode, "org_agent_not_allowed")
  assert.equal(turn.elapsedMs, 1100)
  assert.equal(turn.enqueueMs, 100)
  assert.equal(turn.settlementMs, 1000)
})

test("a stuck turn reports its last queue and operation states within one deadline", async () => {
  const person = { subject: "member", state: { scope: {} } }
  const action = { actionId: "queued", channel: "chat" }
  const request = async () => ({
    status: 200,
    body: {
      state: {
        turn: "running",
        queue: [action],
        operations: [{ ...action, status: "dispatching" }],
      },
    },
  })
  await assert.rejects(
    waitForTurns(person, "topic", [action], 0.02, request),
    /timed out.*running.*dispatching.*queue.*1/
  )
})

test("a chat-only Host still verifies member policy, models, usage and agent refusals", async () => {
  const person = { subject: "member", auth: "member" }
  const seed = { provider: "anthropic", model: "claude-e2e" }
  const allowed = { runtimeId: "claude-agent-acp", available: true, providers: [seed.provider] }
  const manifest = {
    allowedAgents: [allowed],
    defaultAgent: null,
    execution: "none",
    models: { anthropic: [seed.model] },
    usage: { spentTokens: 13 },
  }
  const requests = []
  const before = smokeFailureCount()
  const result = await memberAgentChoices(person, seed, 13, {
    request: async (name, _, auth) => {
      assert.equal(name, "host_feature_manifest")
      assert.equal(auth, person.auth)
      return { status: 200, body: { personAgents: manifest } }
    },
    operator: async (args) => {
      assert.deepEqual(args, ["org-credentials", "list"])
      return [{ provider: seed.provider }]
    },
    send: async (who, model) => {
      assert.equal(who, person)
      requests.push(model.agentRuntimeId)
      const errorCode =
        model.agentRuntimeId === allowed.runtimeId
          ? "execution_isolation_unavailable"
          : "org_agent_not_allowed"
      return { operation: { status: "failed", errorCode }, messages: [] }
    },
  })
  assert.equal(result, "none")
  assert.deepEqual(requests, ["codex-acp", "claude-agent-acp"])
  assert.equal(smokeFailureCount(), before)
})

test("member cap restoration survives a failed turn and verifies the readback", async () => {
  const owner = { auth: "owner" }
  const person = { subject: "member", userId: "usr_member" }
  const limits = []
  const request = async (name, args, auth) => {
    assert.equal(auth, owner.auth)
    if (name === "org_member_usage_cap_set") {
      assert.equal(args.userId, person.userId)
      limits.push(args.monthlyTokens)
      return { status: 200, body: null }
    } else assert.equal(name, "org_member_usage_get")
    const capped = limits.at(-1) === 1
    return {
      status: 200,
      body: {
        members: [
          {
            userId: person.userId,
            spentTokens: 4,
            reservedTokens: 0,
            capSource: capped ? "override" : "default",
            monthlyTokens: capped ? 1 : null,
          },
        ],
      },
    }
  }
  const before = smokeFailureCount()
  await assert.rejects(
    cappedTurn(
      owner,
      person,
      async () => {
        throw new Error("failed turn")
      },
      request
    ),
    /failed turn/
  )
  assert.deepEqual(limits, [1, "default"])
  assert.equal(smokeFailureCount(), before)
})

test("the chat cap checks distinguish a refused ticket from a prompt rejected at the gateway", async () => {
  const owner = { auth: "owner" }
  const person = { subject: "member", userId: "usr_member" }
  const limits = []
  const request = async (name, args, auth) => {
    assert.equal(auth, owner.auth)
    if (name === "org_member_usage_cap_set") {
      limits.push(args.monthlyTokens)
      return { status: 200 }
    }
    assert.equal(name, "org_member_usage_get")
    const limit = limits.at(-1)
    const member = {
      userId: person.userId,
      spentTokens: 15,
      reservedTokens: 0,
      monthlyTokens: limit === "default" ? null : limit,
      capSource: limit === "default" ? "default" : "override",
    }
    return { status: 200, body: { members: [member] } }
  }
  const before = smokeFailureCount()
  const code = "member_usage_cap_reached"
  for (const phase of ["ticket", "prompt"]) {
    const turn = async () => {
      assert.equal(limits.at(-1), phase === "ticket" ? 1 : 16)
      const fate =
        phase === "ticket"
          ? { turn: "idle", operation: { status: "failed", errorCode: code } }
          : { turn: "fatal-error", turnErrorCode: code, operation: { status: "acknowledged" } }
      return { ...fate, messages: [{ role: "user" }], queued: [] }
    }
    await cappedTurn(owner, person, turn, request, phase)
    assert.equal(limits.at(-1), "default")
  }
  assert.equal(smokeFailureCount(), before)
})

test("missing or still-reserved usage cannot pass a no-spend assertion", async () => {
  const owner = { auth: "owner" }
  const member = { userId: "member" }
  const request = (members) => async () => ({ status: 200, body: { members } })
  await assert.rejects(personsSettledUsage(owner, member, 100, request([])), /org_member_usage_get/)
  const row = { userId: "member", spentTokens: 8, reservedTokens: 2 }
  await assert.rejects(personsSettledUsage(owner, member, 10, request([row])), /abort|timed out/i)
  row.reservedTokens = 0
  assert.equal(await personsSettledUsage(owner, member, 100, request([row])), 8)
})

test("persons tier addresses each HostState action to its session channel", () => {
  const scope = { accountId: "pb_1", runtimeTargetId: "target/1" }
  const action = hostStateAction(scope, { hostId: "h", hostGeneration: 3 }, "s 1", 2, {
    kind: "session.create",
  })
  assert.equal(action.channel, "cognia://target/target%2F1/sessions/s%201")
  assert.equal(action.accountId, "pb_1")
  assert.equal(action.hostGeneration, 3)
  assert.equal(action.clientSeq, 2)
  assert.match(action.actionId, /^[0-9a-f-]{36}$/)
  assert.equal("baseRevision" in action, false)
  assert.equal(
    hostStateAction(scope, { hostId: "h", hostGeneration: 3 }, "s", 3, {}, 1).baseRevision,
    1
  )
})

const services = (file) =>
  parse(readFileSync(new URL("../../deploy/" + file, import.meta.url), "utf8")).services

test("production Caddy mounts each data directory once", () => {
  const base = services("compose/docker-compose.yml").caddy
  const production = services("compose/compose.production.yaml").caddy
  const volumeTargets = base.volumes.map((volume) => volume.split(":")[1])
  assert.ok(volumeTargets.includes("/config"))
  for (const temporary of production.tmpfs)
    assert.ok(!volumeTargets.includes(temporary.split(":")[0]))
})
test("Logto production setup can prepare data volumes and stage seed migrations", () => {
  const stack = services("compose/compose.production.logto.yaml")
  for (const name of ["logto-postgres", "logto-redis"]) {
    const service = stack[name]
    assert.deepEqual(service.cap_drop, ["ALL"])
    for (const capability of ["CHOWN", "SETGID", "SETUID"])
      assert.ok(service.cap_add?.includes(capability))
  }
  assert.equal(stack.logto.read_only, true)
  assert.equal(stack.logto.environment.NPM_CONFIG_CACHE, "/tmp/npm-cache")
  assert.ok(
    stack.logto.tmpfs.some((path) => path.startsWith("/etc/logto/packages/cli/alteration-scripts:"))
  )
})
test("controller Caddy sees only the proxy token and the public CA certificate", () => {
  const stack = services("controller/compose.yaml")
  for (const service of [stack.caddy, stack["cognia-ops-controller"]]) {
    assert.deepEqual(service.tmpfs, ["/tmp:size=32m,noexec,nosuid,nodev"])
  }
  const mounts = stack.caddy.volumes.filter((volume) => volume.includes("COGNIA_OPS_SECRET_ROOT"))
  assert.deepEqual(
    mounts.map((volume) => volume.split("}:")[0].split("}").at(-1)),
    [
      "/agent-ca.crt.pem:/run/cognia-controller-secrets/agent-ca.crt.pem:ro",
      "/agent-proxy-token:/run/cognia-controller-secrets/agent-proxy-token:ro",
    ]
  )
})

test("both TLS modes share Caddy routing and signaling uses private proxy headers", () => {
  const { signaling } = services("compose/docker-compose.yml")
  const tls = services("compose/compose.tls-existing.yaml").caddy
  assert.equal(tls.volumes, undefined)
  assert.match(tls.environment.COGNIA_TLS_DIRECTIVE, /^tls \/run\/secrets\//)
  assert.match(signaling.ports[0], /127\.0\.0\.1/)
  assert.equal(signaling.environment.SIGNALING_TRUST_PROXY_HEADERS, "xff")
  const caddy = readFileSync(new URL("../../deploy/compose/Caddyfile", import.meta.url), "utf8")
  assert.match(caddy, /\{\$COGNIA_TLS_DIRECTIVE\}/)
  assert.match(caddy, /reverse_proxy signaling:7892/)
  assert.match(caddy, /header_up X-Forwarded-For \{remote_host\}/)
})
