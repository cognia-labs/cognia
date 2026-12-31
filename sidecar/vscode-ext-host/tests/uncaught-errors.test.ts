import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { activation, startHost } from "./host-harness.ts"

const { createUncaughtErrorGuard, UNCAUGHT_ERROR_BUDGET, UNCAUGHT_ERROR_WINDOW_MS } =
  await import("../dist/uncaught-errors.js")

test("the rule is the one of the agent process", async () => {
  const lifecycle = new URL("../../src/host/lifecycle.ts", import.meta.url).href
  const agent = await import(lifecycle)
  assert.equal(UNCAUGHT_ERROR_BUDGET, agent.UNCAUGHT_ERROR_BUDGET)
  assert.equal(UNCAUGHT_ERROR_WINDOW_MS, agent.UNCAUGHT_ERROR_WINDOW_MS)
})

test("errors within the budget are logged, one more inside the window ends the host", () => {
  let now = 0
  const lines: string[] = []
  const exits: number[] = []
  const guard = createUncaughtErrorGuard({
    log: (line: string) => lines.push(line),
    exit: (code: number) => exits.push(code),
    now: () => now,
  })
  for (let i = 0; i < UNCAUGHT_ERROR_BUDGET; i += 1) guard("Uncaught exception", new Error("e"))
  assert.deepEqual(exits, [])
  now += UNCAUGHT_ERROR_WINDOW_MS + 1
  for (let i = 0; i < UNCAUGHT_ERROR_BUDGET; i += 1) guard("Unhandled rejection", "text")
  assert.deepEqual(exits, [], "a new window starts at zero")
  guard("Uncaught exception", new Error("one too many"))
  assert.deepEqual(exits, [1])
  assert.ok(lines.some((line) => line.includes("one too many")))
})

/** A host with an extension that fails `count` times on its own after it was activated. */
async function hostWithFailures(t: any, count: number) {
  const id = "cognia.failing-extension"
  const path = mkdtempSync(join(tmpdir(), "cognia-failing-"))
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, "package.json"), JSON.stringify({ name: "failing", main: "./main.js" }))
  writeFileSync(
    join(path, "main.js"),
    `exports.activate = () => {
      for (let i = 0; i < ${count}; i += 1) {
        if (i % 2) setTimeout(() => { throw new Error("stray throw") }, 20)
        else setTimeout(() => void Promise.reject(new Error("stray rejection")), 20)
      }
    }`
  )
  const host = startHost(id)
  t.after(() => {
    host.stop()
    rmSync(path, { recursive: true, force: true })
  })
  await host.request("protocol:start", {
    ownerId: id,
    serverId: "relay",
    family: "dap",
    transport: "stdio",
    command: process.execPath,
    args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
  })
  const { pid } = host.notifications.find((n) => n.method === "host:processStarted").params
  await host.request("extension:load", {
    extensionId: id,
    extensionPath: path,
    main: "./main.js",
    bundleFormat: "cjs",
    grantedModules: [],
  })
  await host.request("extension:activate", activation(id, path))
  return { host, pid }
}

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test("a host survives stray errors within the budget", async (t: any) => {
  const { host, pid } = await hostWithFailures(t, UNCAUGHT_ERROR_BUDGET)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.deepEqual(
    (await host.request("protocol:status", {})).map((entry: any) => entry.serverId),
    ["relay"]
  )
  assert.equal(isRunning(pid), true)
})

test("a host that keeps failing ends what it started and exits as failed", async (t: any) => {
  const { host, pid } = await hostWithFailures(t, UNCAUGHT_ERROR_BUDGET + 1)
  assert.equal(await host.exited, 1)
  assert.equal(isRunning(pid), false)
  assert.ok(host.stderr.some((line) => line.includes("stray rejection")))
})
