#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dns, kubectl, pinned } from "./sandbox-kubectl.mjs"

// Compare two raw /metrics scrapes from one kubelet. A gate alone does not
// show that containerd is delivering events or that fallback hasn't occurred.
function snapshot(text) {
  const lines = text.split(/\r?\n/)
  function sample(pattern) {
    const matches = lines.filter((line) => pattern.test(line))
    if (matches.length !== 1) throw new Error("Expected exactly one metric matching " + pattern)
    const [metric, raw] = matches[0].trim().split(/\s+/)
    const value = Number(raw)
    if (!/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw) || !Number.isFinite(value))
      throw new Error("Invalid value for " + metric)
    return { metric, value }
  }
  const node = sample(/^kubelet_node_name\{node="[a-z0-9.-]+"\}\s/).metric.split('"')[1]
  const boot = sample(/^process_start_time_seconds\s/).value
  const counters = {
    gate: sample(/^kubernetes_feature_enabled\{name="EventedPLEG",stage="[A-Z]+"\}\s/).value,
    connections: sample(/^kubelet_evented_pleg_connection_success_count\s/).value,
    errors: sample(/^kubelet_evented_pleg_connection_error_count\s/).value,
    events: sample(/^kubelet_evented_pleg_connection_latency_seconds_count\s/).value,
    relists: sample(/^kubelet_pleg_relist_duration_seconds_count\s/).value,
    sandboxes: sample(
      /^kubelet_runtime_operations_duration_seconds_count\{operation_type="run_podsandbox"\}\s/
    ).value,
    starts: sample(
      /^kubelet_runtime_operations_duration_seconds_count\{operation_type="start_container"\}\s/
    ).value,
  }
  if (!Object.values(counters).every(Number.isSafeInteger) || boot <= 0)
    throw new Error("Invalid kubelet sample")
  return { node, boot, ...counters }
}

export function verifyProfile(profile, before, after) {
  if (profile !== "generic" && profile !== "evented") throw new Error("Unknown profile")
  const a = snapshot(before)
  const b = snapshot(after)
  if (a.node !== b.node || a.boot !== b.boot)
    throw new Error("Node or reported process start changed. Capture a fresh pair.")
  const enabled = Number(profile === "evented")
  for (const s of [a, b]) {
    if (s.gate !== enabled) throw new Error("Unexpected EventedPLEG gate")
    if (s.errors !== 0 || s.connections !== enabled)
      throw new Error("Missing or unstable event stream")
  }
  const result = { profile, node: a.node }
  for (const key of ["sandboxes", "starts", "events", "relists"]) {
    if (b[key] < a[key]) throw new Error("Counter reset for " + key)
    result[key] = b[key] - a[key]
  }
  if (!result.sandboxes || !result.starts) throw new Error("No sandbox startup activity")
  if (enabled && !result.events) throw new Error("No new CRI event latency samples")
  if (!enabled && (b.events || !result.relists))
    throw new Error("Expected polling relists without events")
  return result
}

export function verifyImageCache(worker, pins, node, summary, config) {
  if (node.metadata?.name !== worker || summary.node?.nodeName !== worker)
    throw new Error("Mismatched worker samples")
  const { capacityBytes, availableBytes } = summary.node.runtime?.imageFs ?? {}
  const highThresholdPercent = config.kubeletconfig?.imageGCHighThresholdPercent
  if (
    ![capacityBytes, availableBytes, highThresholdPercent].every(Number.isSafeInteger) ||
    capacityBytes <= 0 ||
    availableBytes < 0 ||
    availableBytes > capacityBytes ||
    highThresholdPercent < 1 ||
    highThresholdPercent > 100
  )
    throw new Error("Missing or invalid image filesystem or GC threshold for " + worker)

  // Kubelet uses free space across the filesystem, including non-image data.
  const usagePercent = 100 - Math.floor((availableBytes * 100) / capacityBytes)
  if (usagePercent >= highThresholdPercent)
    throw new Error(
      `${worker} image filesystem at ${usagePercent}% meets GC threshold ${highThresholdPercent}%`
    )
  for (const pin of pins) {
    if (!node.status?.images?.some(({ names }) => Array.isArray(names) && names.includes(pin)))
      throw new Error(`${worker} does not report ${pin}. Verify the local CRI image inventory.`)
  }
  return { node: worker, usagePercent, highThresholdPercent }
}

function checkWorker(worker, pins) {
  try {
    dns(worker, "worker")
    pinned(pins[0], "image")
    pinned(pins[1], "bundle")
    if (pins[0] === pins[1]) throw new Error("Expected distinct artifacts")
  } catch {
    throw new Error("Invalid worker or image pins")
  }

  function get(resource) {
    try {
      return kubectl("get", resource, undefined, 16 * 1024 * 1024)
    } catch {
      // Do not print node configuration or raw API responses.
      throw new Error("Unable to read " + resource + " with the current kubectl context")
    }
  }
  const path = "/api/v1/nodes/" + worker
  return verifyImageCache(
    worker,
    pins,
    get(path),
    get(path + "/proxy/stats/summary"),
    get(path + "/proxy/configz")
  )
}

// Two synchronized cgroup v2 snapshots from the operator's worker monitor.
// Keep node identities and raw paths out of the Host's pressure file.
export function creationPressure(providerId, before, after) {
  const ms = after.atMs - before.atMs
  const workers = Object.keys(after.workers)
  if (
    !providerId ||
    !Number.isSafeInteger(before.atMs) ||
    !Number.isSafeInteger(after.atMs) ||
    ms < 500 ||
    ms > 4000 ||
    !workers.length ||
    workers.length !== Object.keys(before.workers).length
  )
    throw new Error("Expected matching workers sampled 0.5 to 4 seconds apart")
  let periods = 0
  let throttled = 0
  let memoryHigh = 0
  let maxStall = 0
  for (const node of workers) {
    const a = before.workers[node]
    const b = after.workers[node]
    if (!a?.id || a.id !== b.id) throw new Error("Worker or cgroup changed between samples")
    const delta = (key) => {
      if (
        !Number.isSafeInteger(a[key]) ||
        !Number.isSafeInteger(b[key]) ||
        a[key] < 0 ||
        b[key] < a[key]
      )
        throw new Error("Invalid or reset pressure counter " + key)
      return b[key] - a[key]
    }
    const ticks = delta("periods")
    const limited = delta("throttled")
    if (limited > ticks) throw new Error("Throttled periods exceed CPU periods")
    periods += ticks
    throttled += limited
    memoryHigh += delta("high")
    maxStall = Math.max(maxStall, delta("stallUs"))
  }
  const memoryStallPct = Math.min(100, Math.floor(maxStall / (ms * 10)))
  return {
    providerId,
    sampledAt: Math.floor(after.atMs / 1000),
    periods,
    throttled,
    memoryHigh,
    memoryStallPct,
  }
}

function run([mode, ...args]) {
  if (mode === "pressure" && args.length === 3) {
    const read = (path) => JSON.parse(readFileSync(path, "utf8"))
    return creationPressure(args[0], read(args[1]), read(args[2]))
  }
  if (mode === "image-cache" && args.length === 3) return checkWorker(args[0], args.slice(1))
  if (args.length !== 2 || !["evented", "generic"].includes(mode))
    throw new Error(
      "Usage: sandbox-node-profile.mjs generic|evented BEFORE.metrics AFTER.metrics or image-cache WORKER SANDBOX@sha256:… BUNDLE@sha256:… or pressure PROVIDER BEFORE.json AFTER.json"
    )
  return verifyProfile(mode, readFileSync(args[0], "utf8"), readFileSync(args[1], "utf8"))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(run(process.argv.slice(2))))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
