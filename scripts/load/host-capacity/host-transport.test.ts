import assert from "node:assert/strict"
import test from "node:test"

import { createDeviceSession, newDeviceKeys } from "../../smoke/lib/host-device.mjs"
import { realClock } from "../lib/arrival.ts"
import type { HostChatTurnWorkload, Scenario } from "../lib/scenario.ts"
import {
  EventStream,
  HostTransport,
  LEASE_RENEW_MARGIN_MS,
  createLeaseKeeper,
  leaseExpiryMs,
  parsePersonList,
  promptOf,
  rpc,
  type DeviceSession,
  type LoadDevice,
} from "./host-transport.ts"
import { expandSenders } from "./senders.ts"

/** What the runner's requests carry, as far as these tests read them. */
interface WireAction {
  actionId: string
  channel: string
  sessionId: string
  clientSeq: number
  clientId: string
  baseRevision?: number
  action: { kind: string; text: string; seed?: unknown }
}
interface WireBody {
  actions: WireAction[]
  adminLease?: string
  accountId?: string
}

type Handler = (path: string, body: WireBody, headers: Headers) => Response | Promise<Response>

async function deviceSession(handler: Handler) {
  const keys = await newDeviceKeys()
  const requests: Array<{ path: string; body: WireBody; headers: Headers }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    const body = init.body ? JSON.parse(String(init.body)) : null
    const headers = new Headers(init.headers)
    requests.push({ path, body, headers })
    if (path === "/api/auth/socket-ticket") return Response.json({ ticket: `t${requests.length}` })
    if (path === "/api/auth/device/challenge")
      return Response.json({ challengeId: "c", nonce: "n" })
    if (path === "/api/auth/token") {
      const claims = Buffer.from(JSON.stringify({ jti: `jti-${requests.length}` })).toString(
        "base64url"
      )
      return Response.json({ accessToken: `h.${claims}.s`, expiresIn: 300 })
    }
    return handler(path, body, headers)
  }) as unknown as typeof fetch
  const claims = Buffer.from(JSON.stringify({ jti: "jti-0" })).toString("base64url")
  const session = createDeviceSession({
    baseUrl: "https://host.test",
    tenantId: "t",
    deviceId: "d",
    privateKey: keys.auth.privateKey,
    auth: {
      baseUrl: "https://host.test",
      privateKey: keys.auth.privateKey,
      accessToken: `h.${claims}.s`,
      accessJti: "jti-0",
      expiresAt: Date.now() + 300_000,
    },
    fetchImpl,
  }) as DeviceSession
  return { session, fetchImpl, requests }
}

test("an RPC unwraps the device plane's result and counts the Host's refusals", async () => {
  const answers = [
    Response.json({ requestId: "r", result: { results: [] } }),
    Response.json(
      {
        code: "rate_limited",
        message: "device exceeded the per-minute quota; retry_after_seconds=3",
      },
      { status: 429 }
    ),
    Response.json(
      { code: "host_overloaded", message: "brain bridge overloaded: queue full" },
      { status: 503 }
    ),
    Response.json({ code: "invalid_access_token", message: "token expired" }, { status: 401 }),
    Response.json({ requestId: "r", result: { ok: true } }),
  ]
  const { session, fetchImpl, requests } = await deviceSession(() => answers.shift()!)
  const refusals: string[] = []
  const options = { fetchImpl, onRefusal: (reason: string) => refusals.push(reason) }
  const first = await rpc(session, "host_state_submit", { a: 1 }, options)
  assert.deepEqual(first.body, { results: [] })
  const submit = requests.at(-1)!
  assert.equal(submit.path, "/api/_rpc/host_state_submit")
  assert.ok(submit.headers.get("idempotency-key"), "host_state_submit needs an idempotency key")
  assert.match(submit.headers.get("authorization") ?? "", /^Bearer /)
  assert.ok(submit.headers.get("dpop"))
  // A run's 429 comes straight back, unretried.
  const limited = await rpc(session, "host_state_snapshot", {}, options)
  assert.equal(limited.status, 429)
  const overloaded = await rpc(session, "host_state_snapshot", {}, options)
  assert.equal(overloaded.status, 503)
  assert.deepEqual(refusals, ["rate-limited", "capacity"])
  assert.equal(
    requests
      .filter((item) => item.path === "/api/_rpc/host_state_snapshot")
      .at(-1)
      ?.headers.get("idempotency-key"),
    null
  )
  // A token the Host no longer knows: sign in again and repeat once.
  const again = await rpc(session, "host_feature_manifest", {}, options)
  assert.deepEqual(again.body, { ok: true })
  assert.ok(requests.some((item) => item.path === "/api/auth/token"))
})

test("an admin lease is issued through the Host's consent and renewed before it expires", async () => {
  let issued = 0
  let now = 1_000_000
  const { session, fetchImpl } = await deviceSession((path) => {
    assert.equal(path, "/api/_rpc/host_admin_lease_issue")
    issued += 1
    if (issued === 1) {
      return Response.json(
        {
          code: "remote_consent_required",
          message: "REMOTE_CONSENT_REQUIRED: approve on the Host (code AB12CD)",
        },
        { status: 403 }
      )
    }
    return Response.json({
      requestId: "r",
      result: {
        token: `lease-${issued}`,
        operations: ["host_state_submit"],
        expiresAt: Math.floor(now / 1000) + 600,
      },
    })
  })
  const consents: string[] = []
  const lease = createLeaseKeeper({
    session,
    respondToConsent: async (code) => {
      consents.push(code)
    },
    rpcOptions: { fetchImpl },
    now: () => now,
  })
  assert.equal(await lease(), "lease-2")
  assert.deepEqual(consents, ["AB12CD"])
  now += 600_000 - LEASE_RENEW_MARGIN_MS - 1000
  assert.equal(await lease(), "lease-2")
  now += 2000
  assert.equal(await lease(), "lease-3")
  assert.equal(leaseExpiryMs(1_700_000_000), 1_700_000_000_000)
  assert.equal(leaseExpiryMs(1_700_000_000_000), 1_700_000_000_000)
})

/** A WebSocket the test drives: it records what the client sent. */
class FakeSocket extends EventTarget {
  static sockets: FakeSocket[] = []
  sent: Array<{ type?: string; mode?: string; channels?: string[] }> = []
  readonly url: string
  constructor(url: string) {
    super()
    this.url = url
    FakeSocket.sockets.push(this)
    queueMicrotask(() => this.dispatchEvent(new Event("open")))
  }
  send(text: string) {
    const message = JSON.parse(text)
    this.sent.push(message)
    if (message.type === "subscribe")
      this.receive({ type: "subscribed", channels: message.channels })
  }
  receive(message: unknown) {
    this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(message) }))
  }
  close() {
    this.dispatchEvent(new Event("close"))
  }
}

test("the event stream answers pings, unpacks batches, skips repeats and resumes from its last frame", async () => {
  FakeSocket.sockets = []
  const { session, fetchImpl } = await deviceSession(() => new Response("no", { status: 404 }))
  const frames: Array<[string, unknown]> = []
  let reconnects = 0
  let resyncs = 0
  const resumes: number[] = []
  const stream = new EventStream({
    session,
    url: "https://host.test",
    channels: ["host-state://action"],
    onFrame: (type, payload) => frames.push([type, payload]),
    onReconnect: () => (reconnects += 1),
    onResync: () => (resyncs += 1),
    onResumed: (ms) => resumes.push(ms),
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    fetchImpl,
  })
  await stream.start()
  const [socket] = FakeSocket.sockets
  assert.match(socket.url, /^wss:\/\/host\.test\/ws\/events\?ticket=t\d+$/)
  assert.deepEqual(socket.sent[0], {
    type: "subscribe",
    mode: "replace",
    channels: ["host-state://action"],
  })
  socket.receive({ type: "ping" })
  assert.deepEqual(socket.sent[1], { type: "pong" })
  socket.receive({ type: "host-state://action", seq: 1, payload: { n: 1 } })
  socket.receive({
    type: "event_batch",
    frames: [
      { type: "host-state://action", seq: 1, payload: { n: 1 } },
      { type: "agent://message", seq: 2, payload: { n: 2 } },
    ],
  })
  assert.deepEqual(frames, [
    ["host-state://action", { n: 1 }],
    ["agent://message", { n: 2 }],
  ])
  socket.close()
  assert.equal(reconnects, 1)
  await new Promise((resolve) => setTimeout(resolve, 600))
  const second = FakeSocket.sockets[1]
  assert.match(second.url, /&since=2$/)
  // The first backoff is 500 ms: the time to resume covers it and the resubscribe.
  assert.equal(resumes.length, 1)
  assert.ok(resumes[0] >= 450 && resumes[0] < 600, `resumed after ${resumes[0]} ms`)
  second.receive({ type: "resync_required", cursor: 90 })
  assert.equal(resyncs, 1)
  stream.close()
  await new Promise((resolve) => setTimeout(resolve, 600))
  assert.equal(FakeSocket.sockets.length, 2, "a closed stream does not reconnect")
})

const workload: HostChatTurnWorkload = {
  kind: "host-chat-turn",
  mode: "owner",
  conversation: "per-turn",
  promptBytes: 300,
  model: { provider: "openai", model: "stub" },
  senders: [{ group: "devices", count: 1, weight: 1 }],
}
const scenario = { requestTimeoutMs: 80, workload } as unknown as Scenario & {
  workload: HostChatTurnWorkload
}

async function transportWith(answer: Handler) {
  const { session, fetchImpl, requests } = await deviceSession(answer)
  const [sender] = expandSenders(workload)
  const device: LoadDevice = {
    sender,
    session,
    state: {
      scope: { accountId: "acct", runtimeTargetId: "target" },
      status: { hostId: "h", hostGeneration: 4 },
    },
    lease: async () => "lease-1",
    clientId: "load-run",
    clientSeq: 0,
  }
  const clock = realClock()
  const transport = new HostTransport({
    scenario,
    devices: [device],
    clock,
    runId: "run",
    fetchImpl,
  })
  return { transport, requests, clock, sender }
}

test("a send creates its conversation and enqueues in one submit, and its events time it", async () => {
  const { transport, requests, clock, sender } = await transportWith((_path, body) =>
    Response.json({
      requestId: "r",
      result: {
        results: body.actions.map((action) => ({ actionId: action.actionId, outcome: "applied" })),
      },
    })
  )
  const arrival = { index: 7, stageIndex: 0, atMs: clock.now() }
  const pending = transport.send(sender, arrival, clock.now())
  await new Promise((resolve) => setTimeout(resolve, 5))
  const submit = requests.find((item) => item.path === "/api/_rpc/host_state_submit")!
  assert.equal(submit.body.adminLease, "lease-1")
  assert.equal(submit.body.accountId, "acct")
  const [create, enqueue] = submit.body.actions
  assert.equal(create.action.kind, "session.create")
  assert.deepEqual(create.action.seed, { provider: "openai", model: "stub" })
  assert.equal(create.sessionId, "load-run-7")
  assert.equal(create.channel, "cognia://target/target/sessions/load-run-7")
  assert.deepEqual([create.clientSeq, enqueue.clientSeq, enqueue.clientId], [1, 2, "load-run"])
  assert.equal(enqueue.action.kind, "message.enqueue")
  assert.equal(enqueue.action.text.length, 300)
  assert.equal("baseRevision" in enqueue, false)
  const event = (hostSeq: number, mutation: object) => ({
    channel: create.channel,
    hostId: "h",
    hostGeneration: 4,
    hostSeq,
    outcome: "applied",
    mutation,
  })
  transport.tracker.applyHostState(
    event(1, { kind: "turn.started", turnId: "t", startedAt: 1, revision: 2 })
  )
  transport.tracker.applyAgentMessage({
    envelope: { sessionId: "load-run-7", event: { kind: "text-delta", delta: "ok" } },
  })
  transport.tracker.applyHostState(
    event(2, { kind: "turn.settled", turn: "completed", revision: 3 })
  )
  const sent = await pending
  assert.equal(sent.observation.outcome, "completed")
  assert.equal(sent.observation.admitted, true)
  assert.ok(sent.observation.admissionMs! >= 0)
  assert.ok(sent.observation.firstByteMs! >= sent.observation.admissionMs! - 1)
  assert.ok(sent.observation.firstTextMs! >= 0)
  assert.ok(sent.observation.completionMs! >= sent.observation.firstTextMs!)
  assert.deepEqual(transport.tally.snapshot().completed, 1)
  assert.deepEqual(transport.settlement(), {
    duplicateSettles: 0,
    lostAfterAdmission: 0,
    lateSettles: 0,
    eventStreamReconnects: 0,
    resyncs: 0,
    unansweredSends: 0,
    unansweredEnded: 0,
    resumeMs: [],
  })
})

test("a refused send is a refusal, and an unanswered one times out and ends late", async () => {
  let refuse = true
  const { transport, clock, sender } = await transportWith((_path, body) =>
    refuse
      ? Response.json(
          {
            code: "host_overloaded",
            message: "brain bridge overloaded: in-flight request limit reached",
          },
          { status: 503, headers: { "Retry-After": "1" } }
        )
      : Response.json({
          requestId: "r",
          result: {
            results: body.actions.map((action) => ({
              actionId: action.actionId,
              outcome: "applied",
            })),
          },
        })
  )
  const refused = await transport.send(
    sender,
    { index: 0, stageIndex: 0, atMs: clock.now() },
    clock.now()
  )
  assert.equal(refused.observation.outcome, "rejected-capacity")
  assert.equal(refused.observation.status, 503)
  assert.equal(refused.refusal?.reason, "capacity")
  assert.equal(refused.refusal?.retryAfter, true)
  assert.equal(transport.tally.snapshot().capacity, 1)
  assert.equal(transport.openTurns(), 0)

  refuse = false
  const slow = await transport.send(
    sender,
    { index: 1, stageIndex: 0, atMs: clock.now() },
    clock.now()
  )
  assert.equal(slow.observation.outcome, "timeout")
  assert.equal(slow.observation.admitted, true)
  assert.equal(transport.openTurns(), 1)
  transport.tracker.applyHostState({
    channel: "cognia://target/target/sessions/load-run-1",
    hostId: "h",
    hostGeneration: 4,
    hostSeq: 9,
    outcome: "applied",
    mutation: { kind: "turn.settled", turn: "completed", revision: 3 },
  })
  assert.equal(transport.settlement().lateSettles, 1)
  assert.equal(transport.tally.snapshot().completed, 1)
})

test("prompts are the scenario's size and person lists read as the smoke's", () => {
  assert.equal(promptOf(3, 256).length, 256)
  assert.equal(promptOf(3, 10).length, 10)
  assert.notEqual(promptOf(1, 256), promptOf(2, 256))
  assert.deepEqual(parsePersonList("ada:usr_a, bob:usr_b"), [
    { subject: "ada", userId: "usr_a" },
    { subject: "bob", userId: "usr_b" },
  ])
  assert.throws(() => parsePersonList("ada"), /is not subject:userId/)
})

test("a send whose answer is lost stays tracked, and its turn counts if the Host had it", async () => {
  const { transport, clock, sender } = await transportWith(() => {
    throw new TypeError("fetch failed: other side closed")
  })
  const lost = await transport.send(
    sender,
    { index: 3, stageIndex: 0, atMs: clock.now() },
    clock.now()
  )
  assert.equal(lost.observation.outcome, "transport-error")
  assert.equal(lost.observation.admitted, false)
  assert.equal(transport.tally.unanswered(), 1)
  // Until the Host names it, the Host may have refused it.
  assert.equal(transport.tally.possibleRefusals(0, 1), 1)
  // Not an admitted turn, but the drain waits for it.
  assert.equal(transport.settlement().lostAfterAdmission, 0)
  assert.equal(transport.openTurns(), 1)
  const channel = "cognia://target/target/sessions/load-run-3"
  const event = (hostSeq: number, extra: object) => ({
    channel,
    hostId: "h",
    hostGeneration: 4,
    hostSeq,
    outcome: "applied",
    ...extra,
  })
  // Before anything names the send, a turn on its conversation is not taken as its.
  transport.tracker.applyHostState(
    event(1, { mutation: { kind: "turn.settled", turn: "completed", revision: 2 } })
  )
  assert.equal(transport.tally.snapshot().completed, 0)
  assert.equal(transport.tracker.stats.duplicateSettles, 1)
  // The Host's commit of the enqueue names it as its origin: the Host has it.
  const actionId = transport.tracker.pending()[0].actionId
  transport.tracker.applyHostState(
    event(2, {
      origin: { clientId: "load-run", clientSeq: 2, actionId },
      mutation: { kind: "message.queued", revision: 3 },
    })
  )
  assert.equal(transport.tally.possibleRefusals(0, 1), 0)
  transport.tracker.applyHostState(
    event(3, { mutation: { kind: "turn.started", turnId: "t", startedAt: 1, revision: 4 } })
  )
  transport.tracker.applyHostState(
    event(4, { mutation: { kind: "turn.settled", turn: "completed", revision: 5 } })
  )
  assert.equal(transport.tally.snapshot().completed, 1)
  assert.deepEqual(
    {
      unansweredSends: transport.settlement().unansweredSends,
      unansweredEnded: transport.settlement().unansweredEnded,
      open: transport.openTurns(),
    },
    { unansweredSends: 1, unansweredEnded: 1, open: 0 }
  )
})
