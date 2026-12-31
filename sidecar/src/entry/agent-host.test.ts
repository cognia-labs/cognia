import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { routeSendIntoLiveLoop } from "../host/sessions/lifecycle.ts"
import { routeCallReserveDecision } from "../host/commands/responses.ts"
import { startAgentHost, emitObservers, emitForTests } from "./agent-host.ts"
import * as shim from "../../claude-host.mjs"

test("the claude-host shim re-exports the full agent-host surface", () => {
  for (const name of [
    "makeWrappedEmit",
    "restartReason",
    "routeClose",
    "routeRestore",
    "routeSteer",
    "buildPermissionResult",
    "startAgentHost",
    "dropDuplicateCommand",
    "blockUnsupportedCommand",
  ]) {
    assert.equal(typeof shim[name as keyof typeof shim], "function", `shim must re-export ${name}`)
  }
  assert.equal(shim.startAgentHost, startAgentHost, "same function object, not a copy")
})

test("startAgentHost is exported and idempotent by contract (guard flag)", () => {
  // We cannot start the real stdin loop in a test process; assert the export
  // exists and is a zero-arg function (the shim + packaged-CLI role rely on
  // calling it more than once safely — see the hostStarted guard).
  assert.equal(typeof startAgentHost, "function")
  assert.equal(startAgentHost.length, 0)
})

test("emitObservers see every frame and cannot break the wire", () => {
  const seen: unknown[] = []
  const observer = (payload: unknown) => seen.push((payload as { type: string }).type)
  const thrower = () => {
    throw new Error("observer bug")
  }
  emitObservers.add(observer)
  emitObservers.add(thrower)
  try {
    const originalWrite = process.stdout.write
    process.stdout.write = () => true
    try {
      emitForTests({ type: "log", level: "info", message: "hi" })
    } finally {
      process.stdout.write = originalWrite
    }
  } finally {
    emitObservers.delete(observer)
    emitObservers.delete(thrower)
  }
  assert.deepEqual(seen, ["log"])
})

test("the compatibility shim re-exports the router", () => {
  assert.equal(shim.routeCallReserveDecision, routeCallReserveDecision)
  assert.equal(shim.routeSendIntoLiveLoop, routeSendIntoLiveLoop)
})

test("loading the sidecar entry as a bundled worker does not start a second host", async () => {
  const { Worker } = await import("node:worker_threads")
  const { once } = await import("node:events")
  const worker = new Worker(new URL("../../claude-host.mjs", import.meta.url), {
    env: { ...process.env, COGNIA_ROLE: "sidecar" },
    execArgv: [],
    stdout: true,
  })
  let output = ""
  worker.stdout.on("data", (chunk) => {
    output += chunk
  })
  try {
    const [exit] = await once(worker, "exit", { signal: AbortSignal.timeout(10000) })
    assert.equal(exit, 0)
    assert.equal(output, "")
  } finally {
    await worker.terminate()
  }
})

test("the host starts by removing what killed processes left in the temp directory", async (t) => {
  const temp = mkdtempSync(path.join(tmpdir(), "agent-host-test-"))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000)
  const [output, home, foreign] = [
    path.join(temp, "cognia-bash-logs", "chat-4242-0123456789ab"),
    path.join(temp, "cognia-incognito-Ab12Cd"),
    path.join(temp, "cognia-incognito-notes-of-mine"),
  ] as const
  for (const dir of [output, home, foreign]) {
    mkdirSync(dir, { recursive: true })
    utimesSync(dir, dayAgo, dayAgo)
  }
  const host = spawn(
    process.execPath,
    [fileURLToPath(new URL("../../agent-host.mjs", import.meta.url))],
    {
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
    }
  )
  try {
    const deadline = Date.now() + 20_000
    while ((existsSync(output) || existsSync(home)) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25))
    assert.deepEqual([output, home, foreign].map(existsSync), [false, false, true])
    const exited = once(host, "exit")
    host.stdin.end()
    assert.equal((await exited)[0], 0)
  } finally {
    host.kill("SIGKILL")
  }
})
