import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { parse } from "yaml"

import {
  hostStateAction,
  parsePersons,
  partitionAccountId,
  probeShareDeployment,
  signalingRelay,
  smokeFailureCount,
  waitForBrainReady,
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
  assert.throws(() => parsePersons("a:usr_a"), /exactly two/)
  assert.throws(() => parsePersons("a,b:usr_b"), /subject:userId/)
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
