import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { PROTOCOL_LOAD_DIR, parseScenario, type NetworkProfile } from "../lib/scenario.ts"
import {
  NetworkController,
  ToxiproxyClient,
  activeToxics,
  stageTransitions,
  toxiproxyToxic,
  type ToxiproxyToxic,
} from "./network.ts"

const weak = () =>
  parseScenario(
    JSON.parse(
      readFileSync(path.join(PROTOCOL_LOAD_DIR, "scenarios/host-weak-network.json"), "utf8")
    )
  )

test("each toxic kind maps to Toxiproxy's type and attributes", () => {
  const [slowUp, , narrow, resets, stalls] = weak().network!.toxics
  assert.deepEqual(toxiproxyToxic(slowUp), {
    name: "slow-up",
    type: "latency",
    stream: "upstream",
    toxicity: 1,
    attributes: { latency: 250, jitter: 50 },
  })
  assert.deepEqual(toxiproxyToxic(narrow), {
    name: "narrow",
    type: "bandwidth",
    stream: "downstream",
    toxicity: 1,
    attributes: { rate: 128 },
  })
  assert.deepEqual(toxiproxyToxic(resets), {
    name: "resets",
    type: "reset_peer",
    stream: "downstream",
    toxicity: 0.3,
    attributes: { timeout: 10000 },
  })
  assert.deepEqual(toxiproxyToxic(stalls), {
    name: "stalls",
    type: "timeout",
    stream: "downstream",
    toxicity: 0.1,
    attributes: { timeout: 15000 },
  })
})

const network: NetworkProfile = {
  toxics: [
    {
      name: "always",
      kind: "latency",
      stream: "downstream",
      toxicity: 1,
      latencyMs: 20,
      jitterMs: 0,
    },
    {
      name: "a-b",
      kind: "bandwidth",
      stream: "downstream",
      toxicity: 1,
      stages: ["a", "b"],
      rateKBps: 64,
    },
    { name: "only-c", kind: "reset", stream: "upstream", toxicity: 0.5, stages: ["c"], afterMs: 0 },
  ],
}
const stages = [{ name: "a" }, { name: "b" }, { name: "c" }]

test("a stage gets the toxics that name it, and one spanning stages is left alone", () => {
  assert.deepEqual(
    activeToxics(network, "b").map((toxic) => toxic.name),
    ["always", "a-b"]
  )
  assert.deepEqual(
    stageTransitions(network, stages).map((transition) => ({
      stage: transition.stageIndex,
      remove: transition.remove,
      add: transition.add.map((toxic) => toxic.name),
    })),
    [
      { stage: 0, remove: [], add: ["always", "a-b"] },
      // a-b spans a and b: nothing changes at their boundary.
      { stage: 1, remove: [], add: [] },
      { stage: 2, remove: ["a-b"], add: ["only-c"] },
      // The end of the stages takes everything off.
      { stage: 3, remove: ["always", "only-c"], add: [] },
    ]
  )
})

/** A Toxiproxy server's API, in memory: it records each request and keeps the proxy's toxics. */
function fakeToxiproxy(options: { failAdd?: string } = {}) {
  const requests: Array<{ method: string; path: string; body: unknown; auth: string | null }> = []
  const toxics = new Map<string, ToxiproxyToxic>()
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url)
    const body = init.body ? JSON.parse(String(init.body)) : null
    requests.push({
      method: init.method ?? "GET",
      path: pathname,
      body,
      auth: new Headers(init.headers).get("authorization"),
    })
    if (pathname === "/populate") return Response.json({ proxies: body })
    const toxicsPath = /^\/proxies\/([^/]+)\/toxics(?:\/([^/]+))?$/.exec(pathname)
    if (!toxicsPath) return new Response("not found", { status: 404 })
    const name = toxicsPath[2] ? decodeURIComponent(toxicsPath[2]) : null
    if (init.method === "GET") return Response.json([...toxics.values()])
    if (init.method === "POST") {
      if (body.name === options.failAdd) return new Response("bad toxic", { status: 400 })
      if (toxics.has(body.name)) return new Response("toxic already exists", { status: 409 })
      toxics.set(body.name, body)
      return Response.json(body)
    }
    if (init.method === "DELETE" && name) {
      if (!toxics.delete(name)) return new Response("toxic not found", { status: 404 })
      return new Response(null, { status: 204 })
    }
    return new Response("unsupported", { status: 405 })
  }) as unknown as typeof fetch
  return { fetchImpl, requests, toxics }
}

const proxy = { name: "cognia-host", listen: "0.0.0.0:27990", upstream: "cognia-server:27890" }

test("the controller starts on a clean link, moves through the stages and clears it", async () => {
  const server = fakeToxiproxy()
  // A toxic a previous run left behind.
  server.toxics.set("leftover", {
    name: "leftover",
    type: "timeout",
    stream: "upstream",
    toxicity: 1,
    attributes: { timeout: 0 },
  })
  let now = 0
  const controller = new NetworkController({
    client: new ToxiproxyClient({
      apiUrl: "http://toxiproxy:8474/",
      token: "t0k",
      fetchImpl: server.fetchImpl,
    }),
    proxy,
    network,
    stages,
    now: () => now,
  })
  await controller.prepare()
  assert.deepEqual(server.requests[0], {
    method: "POST",
    path: "/populate",
    body: [{ ...proxy, enabled: true }],
    auth: "Bearer t0k",
  })
  assert.deepEqual([...server.toxics.keys()], [])
  now = 5
  await controller.enter(0)
  assert.deepEqual([...server.toxics.keys()], ["always", "a-b"])
  const requestsBefore = server.requests.length
  now = 1000
  await controller.enter(1)
  assert.equal(server.requests.length, requestsBefore, "nothing changes between a and b")
  now = 2010
  await controller.enter(2)
  assert.deepEqual([...server.toxics.keys()], ["always", "only-c"])
  await controller.leave()
  assert.deepEqual([...server.toxics.keys()], [])
  assert.deepEqual(controller.report(), {
    toxiproxy: "http://toxiproxy:8474",
    proxy,
    stages: [
      { name: "a", toxics: ["always", "a-b"], appliedAtMs: 5 },
      { name: "b", toxics: ["always", "a-b"], appliedAtMs: 1000 },
      { name: "c", toxics: ["always", "only-c"], appliedAtMs: 2010 },
    ],
    problems: [],
  })
})

test("a change Toxiproxy refuses is a problem, never a throw, and the stage is not marked applied", async () => {
  const server = fakeToxiproxy({ failAdd: "only-c" })
  const controller = new NetworkController({
    client: new ToxiproxyClient({ apiUrl: "http://toxiproxy:8474", fetchImpl: server.fetchImpl }),
    proxy,
    network,
    stages,
    now: () => 1,
  })
  await controller.prepare()
  await controller.enter(0)
  await controller.enter(2)
  const report = controller.report()
  assert.equal(report.stages[2].appliedAtMs, null)
  assert.equal(report.problems.length, 1)
  assert.match(
    report.problems[0],
    /^stage c: adding only-c failed \(POST \/proxies\/cognia-host\/toxics → 400: bad toxic\)$/
  )
  // Whatever stage a run stopped in, clear() takes everything off.
  await controller.clear()
  assert.deepEqual([...server.toxics.keys()], [])

  const down = new ToxiproxyClient({
    apiUrl: "http://toxiproxy:8474",
    fetchImpl: (async () => {
      throw new Error("ECONNREFUSED")
    }) as unknown as typeof fetch,
  })
  await assert.rejects(down.populate(proxy), /POST \/populate: ECONNREFUSED/)
})
