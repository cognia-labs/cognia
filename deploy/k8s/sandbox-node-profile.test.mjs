import assert from "node:assert/strict"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import { creationPressure, verifyImageCache, verifyProfile } from "./sandbox-node-profile.mjs"

test("creation feedback uses period deltas and the busiest worker's memory stalls", () => {
  const worker = { id: "boot-a/12", periods: 101, throttled: 22, high: 4, stallUs: 5000 }
  const before = { atMs: 1000, workers: { a: worker, b: { ...worker, id: "boot-b/12" } } }
  const after = {
    atMs: 2000,
    workers: {
      b: { ...before.workers.b, periods: 106 },
      a: { ...worker, periods: 116, throttled: 28, high: 5, stallUs: 25000 },
    },
  }
  assert.deepEqual(creationPressure("cloud", before, after), {
    providerId: "cloud",
    sampledAt: 2,
    periods: 20,
    throttled: 6,
    memoryHigh: 1,
    memoryStallPct: 2,
  })
  for (const bad of [
    before,
    { ...after, atMs: 7000 },
    { ...after, workers: { a: worker } },
    ...[{ id: "reboot" }, { high: 3 }, { periods: -1 }, { throttled: 99 }, { stallUs: null }].map(
      (change) => ({ ...after, workers: { ...after.workers, a: { ...worker, ...change } } })
    ),
  ])
    assert.throws(() => creationPressure("cloud", before, bad))
})

function scrape({
  enabled = 1,
  connections = enabled,
  errors = 0,
  events = 30,
  starts = 8,
  relists = 1,
  node = "worker",
  boot = 100,
} = {}) {
  return [
    'kubelet_node_name{node="' + node + '"} 1',
    "process_start_time_seconds " + boot,
    'kubernetes_feature_enabled{name="EventedPLEG",stage="ALPHA"} ' + enabled,
    "kubelet_evented_pleg_connection_success_count " + connections,
    "kubelet_evented_pleg_connection_error_count " + errors,
    "kubelet_evented_pleg_connection_latency_seconds_count " + events,
    "kubelet_pleg_relist_duration_seconds_count " + relists,
    'kubelet_runtime_operations_duration_seconds_count{operation_type="run_podsandbox"} ' + starts,
    'kubelet_runtime_operations_duration_seconds_count{operation_type="start_container"} ' +
      starts * 2,
  ].join("\n")
}

test("verify the canary and rollback from real activity, including process start in scientific notation", () => {
  const before = scrape().replace("seconds 100", "seconds 1e2")
  const after = scrape({ starts: 11, events: 48 })
  assert.deepEqual(verifyProfile("evented", before, after), {
    profile: "evented",
    node: "worker",
    sandboxes: 3,
    starts: 6,
    events: 18,
    relists: 0,
  })
  const off = { enabled: 0, events: 0 }
  const rollback = scrape({ ...off, starts: 9, relists: 6 })
  assert.equal(verifyProfile("generic", scrape(off), rollback).relists, 5)
  assert.throws(
    () => verifyProfile("generic", scrape(off), scrape({ ...off, starts: 9 })),
    /relist/i
  )
  assert.throws(() => verifyProfile("generic", before, after), /gate/i)
})

test("fail on fallback, reconnect, stale data, missing samples, mixed workers or a counter reset", () => {
  const after = { events: 40, starts: 10 }
  for (const change of [
    { errors: 1 },
    { connections: 0 },
    { connections: 2 },
    { events: 30 },
    { events: 1 },
    { events: NaN },
    { starts: 8 },
    { starts: 2 },
    { relists: 0 },
    { boot: 101 },
    { node: "other" },
    { enabled: 0 },
  ]) {
    assert.throws(
      () => verifyProfile("evented", scrape(), scrape({ ...after, ...change })),
      JSON.stringify(change)
    )
  }
  const valid = scrape(after)
  for (const invalid of [
    "",
    valid + "\n" + valid,
    valid.replace("EventedPLEG", "Other"),
    valid.replace("error_count 0", "error_count -1"),
  ]) {
    assert.throws(() => verifyProfile("evented", scrape(), invalid))
  }
  assert.throws(() =>
    verifyProfile("evented", scrape({ errors: 1 }), scrape({ ...after, errors: 1 }))
  )
})

test("CLI rejects missing or invalid modes before reading metrics and never changes the node", () => {
  const cli = fileURLToPath(new URL("./sandbox-node-profile.mjs", import.meta.url))
  for (const args of [[], ["enable", "x", "y"], ["generic", "x", "y", "z"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Usage/)
    assert.equal(result.stdout, "")
  }
})

const pinned = [
  "registry/sandbox@sha256:" + "a".repeat(64),
  "registry/bundle@sha256:" + "b".repeat(64),
]

function cache({ availableBytes = 160, high = 85, images = pinned, worker = "worker" } = {}) {
  const node = {
    metadata: { name: "worker" },
    status: { images: images.map((name) => ({ names: [name] })) },
  }
  const summary = {
    node: {
      nodeName: worker,
      runtime: { imageFs: { availableBytes, capacityBytes: 1000, usedBytes: 10 } },
    },
  }
  return verifyImageCache("worker", pinned, node, summary, {
    kubeletconfig: { imageGCHighThresholdPercent: high },
  })
}

test("check both immutable references and kubelet image GC rounding across shared filesystems", () => {
  assert.deepEqual(cache(), { node: "worker", usagePercent: 84, highThresholdPercent: 85 })
  assert.throws(() => cache({ availableBytes: 159 }), /85%/)
  assert.throws(() => cache({ availableBytes: 130 }), /87%/)
  assert.throws(() => cache({ high: 80 }), /84%/)
  for (const invalid of [
    { high: null },
    { high: 101 },
    { availableBytes: -1 },
    { availableBytes: 1001 },
    { availableBytes: null },
    { worker: "other" },
    { images: [] },
    { images: [pinned[0], "registry/bundle:latest"] },
    { images: [pinned[1]] },
  ])
    assert.throws(() => cache(invalid))
})

test("image-cache CLI rejects ambiguous pins and unsafe node names before reading the cluster", () => {
  const cli = fileURLToPath(new URL("./sandbox-node-profile.mjs", import.meta.url))
  for (const args of [
    ["--help", ...pinned],
    ["worker..a", ...pinned],
    ["a".repeat(64), ...pinned],
    ["worker", pinned[0], "bundle@sha256:" + "b".repeat(64)],
    ["worker", pinned[0], "registry:70000/" + pinned[1]],
    ["worker", pinned[0], pinned[0]],
    ["worker", pinned[0], "bundle:latest"],
  ]) {
    const result = spawnSync(process.execPath, [cli, "image-cache", ...args], {
      encoding: "utf8",
      env: { PATH: "" },
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Invalid worker or image pins/)
    assert.equal(result.stdout, "")
  }
})
