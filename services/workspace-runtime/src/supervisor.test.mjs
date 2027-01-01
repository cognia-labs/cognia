import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { AgentSupervisor } from "./supervisor.mjs"

test("streamed runs replay unacknowledged output and deliver the last bytes before exit", async (t) => {
  const shared = []
  const supervisor = new AgentSupervisor({ onEvent: (event) => shared.push(event) })
  t.after(() => supervisor.close())
  const spec = {
    id: "reused",
    command: process.execPath,
    args: ["-e", "process.stdout.write('x'.repeat(2 ** 21) + 'tail'); process.stderr.write('end')"],
    outputStream: true,
  }
  const { streamId } = await supervisor.spawn(spec)
  assert.ok(streamId)
  await waitFor(() => supervisor.agents.get(spec.id).child.stdout.isPaused())
  const poll = (after) => supervisor.events({ id: spec.id, streamId, after })
  const first = await poll(0)
  assert.deepEqual(await poll(0), first)
  const events = [...first]
  while (events.at(-1)?.type !== "exit") events.push(...(await poll(events.at(-1).sequence)))
  assert.deepEqual(await poll(events.at(-1).sequence), [])
  const output = (type) =>
    events
      .filter((event) => event.type === type)
      .map((e) => e.data)
      .join("")
  assert.equal(output("stdout"), "x".repeat(2 ** 21) + "tail")
  assert.equal(output("stderr"), "end")
  assert.equal(shared.length, 0)
  assert.equal(supervisor.agents.get(spec.id).child, null)
  const next = await supervisor.spawn({ ...spec, args: ["-e", "process.stdin.resume()"] })
  assert.notEqual(next.streamId, streamId)
  await assert.rejects(poll(0), { code: "agent_stream_gone" })
  await supervisor.kill(spec.id, streamId)
  await assert.rejects(supervisor.send(spec.id, "old", streamId), { code: "agent_stream_gone" })
  assert.equal(supervisor.status(spec.id).state, "running")
})

test(
  "shutdown drains a paused stream even after the client leaves",
  { timeout: 10000 },
  async () => {
    const supervisor = new AgentSupervisor()
    await supervisor.spawn({
      id: "paused",
      command: process.execPath,
      args: ["-e", "process.stdout.write('x'.repeat(4 * 1024 * 1024))"],
      outputStream: true,
    })
    await waitFor(() => supervisor.agents.get("paused").child.stdout.isPaused())
    await supervisor.close()
    assert.equal(supervisor.status("paused").state, "stopped")
  }
)

test("raw stdout preserves arbitrary bytes across the control protocol", async () => {
  const supervisor = new AgentSupervisor()
  const id = "raw"
  const { streamId } = await supervisor.spawn({
    id,
    command: process.execPath,
    args: ["-e", "process.stdout.write(Buffer.from([255, 0, 10]))"],
    outputStream: true,
    rawStdout: true,
  })
  await supervisor.agents.get(id).done
  const events = await supervisor.events({ id, streamId, after: 0 })
  const chunk = events.find((event) => event.type === "stdout")
  assert.equal(chunk.encoding, "base64")
  assert.deepEqual([...Buffer.from(chunk.data, "base64")], [255, 0, 10])
})

test("completed agents keep only a bounded status history", async () => {
  const supervisor = new AgentSupervisor()
  for (let i = 0; i < 70; i++) {
    await supervisor.spawn({ id: String(i), command: process.execPath, args: ["-e", ""] })
    await supervisor.agents.get(String(i)).done
  }
  assert.equal(supervisor.list().length, 64)
  assert.equal(supervisor.status("69").state, "stopped")
  assert.equal(supervisor.status("0").state, "not_found")
})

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
  // Callers following the Rust/Node host contract omit the trailing LF; supervisor must terminate lines.
  await supervisor.send("agent-1", '{"type":"get_state"}')
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert(
    events.some(
      (event) => event.type === "stdout" && event.data.includes('echo:{"type":"get_state"}\n')
    )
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

test("agent input that cannot start anything is refused with its own code", async () => {
  const supervisor = new AgentSupervisor({ workspaceRoot: os.tmpdir() })
  for (const input of [
    { command: undefined },
    { command: "" },
    { command: "node", args: "x" },
    { command: "node", args: [1] },
    { command: "node", cwd: null },
  ]) {
    await assert.rejects(supervisor.spawn({ id: "bad", ...input }), { code: "agent_input_invalid" })
  }
  await assert.rejects(
    supervisor.spawn({ id: "bad", command: "node", cwd: path.join(os.tmpdir(), "no-such-folder") }),
    { code: "agent_cwd_missing" }
  )
  await assert.rejects(supervisor.send("bad", "hi"), { code: "agent_not_running" })
  await assert.rejects(supervisor.send("bad", undefined), { code: "agent_input_invalid" })
})

test("a start whose command does not exist ends failed and never blocks killAll", async () => {
  const events = []
  const supervisor = new AgentSupervisor({ onEvent: (event) => events.push(event) })
  await assert.rejects(
    supervisor.spawn({ id: "missing", command: "cognia-no-such-agent-command" }),
    (error) => error.code === "agent_start_failed" && /ENOENT/.test(error.message)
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
