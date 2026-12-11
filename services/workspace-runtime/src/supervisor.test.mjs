import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { AgentSupervisor } from "./supervisor.mjs"

test("supervisor supports repeated agent spawn/send/status/kill", async (t) => {
  const events = []
  const supervisor = new AgentSupervisor({ onEvent: (event) => events.push(event) })
  t.after(() => supervisor.close())
  const script = [
    "process.stdin.setEncoding('utf8')",
    "process.stdin.on('data', data => process.stdout.write('echo:' + data))",
  ].join(";")

  await supervisor.spawn({ id: "agent-1", command: process.execPath, args: ["-e", script] })
  assert.equal(supervisor.status("agent-1").state, "running")
  await supervisor.send("agent-1", "ping\n")
  await waitFor(() =>
    events.some((event) => event.type === "stdout" && event.data.includes("echo:ping"))
  )
  await supervisor.kill("agent-1")
  assert.equal(supervisor.status("agent-1").state, "stopped")

  await supervisor.spawn({
    id: "agent-2",
    command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"],
  })
  await supervisor.killAll()
  assert.equal(supervisor.status("agent-2").state, "stopped")
})

test("supervisor never inherits runtime secrets into agent children", async () => {
  const events = []
  const supervisor = new AgentSupervisor({
    hostEnv: {
      PATH: process.env.PATH,
      HOME: "/home/pwuser",
      LANG: "C.UTF-8",
      COGNIA_WORKSPACE_RUNTIME_SECRET: "must-not-cross-boundary",
      UNRELATED_HOST_SECRET: "also-private",
    },
    onEvent: (event) => events.push(event),
  })
  const script = "process.stdout.write(JSON.stringify(process.env))"

  await supervisor.spawn({
    id: "agent-env",
    command: process.execPath,
    args: ["-e", script],
    env: { EXPLICIT_AGENT_VALUE: "allowed" },
  })
  await new Promise((resolve) => {
    const poll = () => {
      if (supervisor.status("agent-env").state === "stopped") resolve()
      else setTimeout(poll, 10)
    }
    poll()
  })
  const output = events
    .filter((event) => event.type === "stdout")
    .map((event) => event.data)
    .join("")
  const childEnv = JSON.parse(output)

  assert.equal(childEnv.PATH, process.env.PATH)
  assert.equal(childEnv.HOME, "/home/pwuser")
  assert.equal(childEnv.EXPLICIT_AGENT_VALUE, "allowed")
  assert.equal(childEnv.COGNIA_WORKSPACE_RUNTIME_SECRET, undefined)
  assert.equal(childEnv.UNRELATED_HOST_SECRET, undefined)
})

test("supervisor rejects a workspace symlink that escapes the mounted root", async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-supervisor-workspace-"))
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-supervisor-outside-"))
  t.after(() =>
    Promise.all([fs.rm(workspace, { recursive: true }), fs.rm(outside, { recursive: true })])
  )
  await fs.symlink(outside, path.join(workspace, "escape"))
  const supervisor = new AgentSupervisor({ workspaceRoot: workspace })

  await assert.rejects(
    () =>
      supervisor.spawn({
        id: "escaped",
        command: process.execPath,
        cwd: path.join(workspace, "escape"),
      }),
    /outside workspace/
  )
})

for (const inherited of [false, true]) {
  test(`supervisor carries ${inherited ? "inherited" : "explicit"} workspace ports to a real child`, async () => {
    const events = []
    let finish
    const exited = new Promise((resolve) => {
      finish = resolve
    })
    const ports = { COGNIA_PORT: "41000", COGNIA_PORT_COUNT: "10", PORT: "41000" }
    const supervisor = new AgentSupervisor({
      hostEnv: inherited ? ports : { PORT: "1" },
      onEvent: (event) => {
        events.push(event)
        if (event.type === "exit") finish()
      },
    })
    await supervisor.spawn({
      id: "ports",
      command: process.execPath,
      args: ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      env: inherited ? {} : ports,
    })
    await exited
    const actual = JSON.parse(
      events
        .filter((e) => e.type === "stdout")
        .map((e) => e.data)
        .join("")
    )
    for (const [key, value] of Object.entries(ports)) assert.equal(actual[key], value)
  })
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

// The agent starts one grandchild in its own process group and prints the
// grandchild's pid, then (optionally) exits while the grandchild keeps running.
function descendantScript({ leaderExitsAfterMs = null, grandchildIgnoresTerm = false } = {}) {
  const grandchild = grandchildIgnoresTerm
    ? "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"
    : "setInterval(()=>{},1000)"
  return [
    "const { spawn } = require('node:child_process')",
    `const g = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' })`,
    "process.stdout.write('grandchild:' + g.pid + '\\n')",
    leaderExitsAfterMs === null
      ? "setInterval(()=>{},1000)"
      : `setTimeout(() => process.exit(0), ${leaderExitsAfterMs})`,
  ].join(";")
}

function grandchildPid(events) {
  const line = events
    .filter((event) => event.type === "stdout")
    .map((event) => event.data)
    .join("")
  const match = line.match(/grandchild:(\d+)/)
  return match ? Number(match[1]) : null
}

test("a concurrent spawn of the same id is refused instead of starting a second process", async (t) => {
  const events = []
  const supervisor = new AgentSupervisor({ onEvent: (event) => events.push(event) })
  t.after(() => supervisor.close())
  const request = {
    id: "dup",
    command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"],
  }
  const results = await Promise.allSettled([supervisor.spawn(request), supervisor.spawn(request)])

  assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"])
  const rejected = results.find((result) => result.status === "rejected")
  assert.equal(rejected.reason.code, "agent_already_running")
  assert.deepEqual(
    supervisor.list().map((entry) => entry.state),
    ["running"]
  )
  await supervisor.kill("dup")
  assert.equal(events.filter((event) => event.type === "exit").length, 1)
})

test("a kill that arrives while the start is in progress cancels that start", async () => {
  const supervisor = new AgentSupervisor()
  const spawning = supervisor.spawn({
    id: "racing",
    command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"],
  })
  // The id is reserved before the first await, so the kill sees it.
  assert.equal(supervisor.status("racing").state, "starting")
  await supervisor.kill("racing")
  await assert.rejects(spawning, (error) => error.code === "agent_stopped_while_starting")
  assert.equal(supervisor.status("racing").state, "stopped")
})

test("a start whose command does not exist ends failed and never blocks killAll", async () => {
  const events = []
  const supervisor = new AgentSupervisor({ onEvent: (event) => events.push(event) })
  await assert.rejects(
    supervisor.spawn({ id: "missing", command: "cognia-no-such-agent-command" }),
    (error) => error.code === "ENOENT"
  )
  assert.equal(supervisor.status("missing").state, "failed")
  assert.deepEqual(
    events.filter((event) => event.agentId === "missing"),
    [{ type: "state", agentId: "missing", state: "failed" }]
  )
  let settled = false
  const killing = supervisor.killAll().then(() => {
    settled = true
  })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(settled, true)
  await killing
  // The failed id is free again.
  await supervisor.spawn({
    id: "missing",
    command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"],
  })
  await supervisor.close()
  assert.equal(supervisor.status("missing").state, "stopped")
})

test("kill resolves only after every descendant in the agent's process group is gone", async () => {
  const events = []
  const supervisor = new AgentSupervisor({ onEvent: (event) => events.push(event) })
  await supervisor.spawn({
    id: "tree",
    command: process.execPath,
    args: ["-e", descendantScript()],
  })
  await waitFor(() => grandchildPid(events) !== null)
  const pid = grandchildPid(events)
  assert.equal(alive(pid), true)

  await supervisor.kill("tree")

  assert.equal(supervisor.status("tree").state, "stopped")
  assert.equal(alive(pid), false)
  assert.equal(events.filter((event) => event.type === "exit").length, 1)
})

test("a descendant that ignores SIGTERM is killed after the grace period", async () => {
  const events = []
  const supervisor = new AgentSupervisor({
    killGraceMs: 200,
    onEvent: (event) => events.push(event),
  })
  await supervisor.spawn({
    id: "stubborn",
    command: process.execPath,
    args: ["-e", descendantScript({ grandchildIgnoresTerm: true })],
  })
  await waitFor(() => grandchildPid(events) !== null)
  const pid = grandchildPid(events)
  // Let the grandchild install its SIGTERM handler.
  await new Promise((resolve) => setTimeout(resolve, 150))

  await supervisor.kill("stubborn")

  assert.equal(alive(pid), false)
  assert.equal(supervisor.status("stubborn").state, "stopped")
})

test("an agent that exits on its own is reported stopped only after its leftovers are reaped", async () => {
  const events = []
  let exitEvent
  const supervisor = new AgentSupervisor({
    onEvent: (event) => {
      events.push(event)
      if (event.type === "exit") exitEvent = event
    },
  })
  await supervisor.spawn({
    id: "leaves-work",
    command: process.execPath,
    args: ["-e", descendantScript({ leaderExitsAfterMs: 200 })],
  })
  await waitFor(() => grandchildPid(events) !== null)
  const pid = grandchildPid(events)

  await waitFor(() => exitEvent !== undefined)

  assert.equal(exitEvent.code, 0)
  assert.equal(supervisor.status("leaves-work").state, "stopped")
  assert.equal(alive(pid), false)
})

test("close refuses agents spawned after shutdown began", async () => {
  const supervisor = new AgentSupervisor()
  await supervisor.close()
  await assert.rejects(
    supervisor.spawn({ id: "late", command: process.execPath, args: ["-e", "0"] }),
    (error) => error.code === "agent_supervisor_closing"
  )
  assert.equal(supervisor.status("late").state, "not_found")
})
