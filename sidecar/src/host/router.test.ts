import test from "node:test"
import assert from "node:assert/strict"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createPatch } from "diff"
import { blockUnsupportedCommand, routeCommand } from "./router.ts"
import {
  createApplyPatchTool,
  disposeSessionPartialRecoveries,
  type PatchPartialReport,
} from "../tools/builtin/core-files/apply-patch.ts"
import {
  CLOSED_OUTPUT_KEPT_MS,
  openConversationOutput,
} from "../tools/state/conversation-output.ts"
import { createReadTracker } from "../tools/state/read-tracker.ts"
import { asCallable } from "../../test-support/tool-result.ts"

test("commands unsupported by the frozen adapter emit a typed capability_error", () => {
  const sessions = new Map([
    ["frozen", { runtimeAdapterId: "ai-sdk" }],
    ["legacy", {}],
  ])
  const out: unknown[] = []
  const emit = (m: unknown) => out.push(m)

  // ai-sdk supports compaction/set_mode; steer is unsupported on both rails.
  assert.equal(
    blockUnsupportedCommand(sessions, { sessionId: "frozen", type: "steer" }, emit),
    true
  )
  assert.deepEqual(out, [
    { type: "capability_error", sessionId: "frozen", capability: "steer", command: "steer" },
  ])
  assert.equal(
    blockUnsupportedCommand(sessions, { sessionId: "frozen", type: "compact" }, emit),
    false
  )
  // Legacy sessions and unknown sessions are never blocked.
  assert.equal(
    blockUnsupportedCommand(sessions, { sessionId: "legacy", type: "steer" }, emit),
    false
  )
  assert.equal(
    blockUnsupportedCommand(sessions, { sessionId: "ghost", type: "steer" }, emit),
    false
  )
})

// ---- Command routing must never take the process down ----------------------

function routerHarness(handlers: Parameters<typeof routeCommand>[1]["handlers"]) {
  const emitted: unknown[] = []
  const logged: string[][] = []
  const sessions = new Map()
  const route = (msg: Parameters<typeof routeCommand>[0]) =>
    routeCommand(msg, {
      emit: (payload) => emitted.push(payload),
      log: (level, line) => logged.push([level, line]),
      sessions,
      handlers,
    })
  return { emitted, logged, sessions, route }
}

test("a send whose handler throws ends that session instead of escaping the read loop", () => {
  const closed: unknown[] = []
  const { emitted, logged, sessions, route } = routerHarness({
    send: () => {
      throw new Error("Unsupported runtime adapter: external")
    },
  })
  sessions.set("s1", {
    closeInput: () => closed.push("closeInput"),
    q: { close: () => closed.push("q.close") },
  })
  assert.doesNotThrow(() =>
    route({ type: "send", sessionId: "s1", prompt: "hi", options: { turnId: "t1" } })
  )
  assert.deepEqual(emitted, [
    {
      type: "session_ended",
      sessionId: "s1",
      sendRefused: true,
      turnId: "t1",
      error: "send failed: Unsupported runtime adapter: external",
    },
  ])
  assert.deepEqual(closed, ["closeInput", "q.close"])
  assert.equal(sessions.has("s1"), false)
  assert.equal(logged[0]![0], "error")
})

test("a rejected async command is logged and does not become an unhandled rejection", async () => {
  const { emitted, logged, route } = routerHarness({
    interrupt: async () => {
      throw new Error("no session")
    },
  })
  route({ type: "interrupt", sessionId: "s1" })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(emitted, [])
  assert.deepEqual(logged, [["error", "interrupt failed: no session"]])
})

test("a send that fails without a session id is only logged", () => {
  const { emitted, logged, route } = routerHarness({
    send: () => {
      throw new Error("boom")
    },
  })
  route({ type: "send" })
  assert.deepEqual(emitted, [])
  assert.equal(logged.length, 1)
})

test("an unknown command type is a warning, not a crash", () => {
  const { logged, route } = routerHarness({})
  route({ type: "nope" })
  assert.deepEqual(logged, [["warn", "unknown command type: nope"]])
})

test("acknowledges a sticky egress fence before returning to the Host", () => {
  const { sessions, route, emitted } = routerHarness({
    control: () => {
      throw new Error("must not reach SDK")
    },
  })
  const sendOptions = { personalEgressFenced: false }
  sessions.set("private", { sendOptions })
  route({
    type: "control",
    sessionId: "private",
    requestId: "fence-1",
    method: "updateSettings",
    params: { personalEgressFence: true },
  })
  assert.equal(sendOptions.personalEgressFenced, true)
  assert.deepEqual(emitted, [
    {
      type: "control_response",
      sessionId: "private",
      requestId: "fence-1",
      method: "updateSettings",
      ok: true,
      result: { personalEgressFenced: true },
    },
  ])
})

test("an answer carries the device that asked, and the Host's own request carries none", () => {
  const asker = { hostId: "host-a", originDeviceId: "device-a", sessionId: "s" }
  const { sessions, route, emitted } = routerHarness({
    control: (_message, reply) => reply({ type: "control_response", from: "handler" }),
    session_api: (_message, reply) => reply({ type: "session_api_response" }),
  })
  sessions.set("s", { sendOptions: {} })
  const control = { type: "control", sessionId: "s", requestId: "r" }
  const requests = [
    { ...control, method: "setModel" },
    { type: "session_api", requestId: "r", method: "listSessions" },
    // Answered by the router itself, before any handler.
    { ...control, method: "updateSettings", params: { personalEgressFence: true } },
    { ...control, method: "rewindFiles", params: { patchRecovery: "list" } },
  ]
  for (const request of requests) {
    route({ ...request, remoteExecutionContext: asker })
    route(request)
  }
  const frames = emitted as { remoteExecutionContext?: unknown }[]
  assert.deepEqual(
    frames.map((frame) => frame.remoteExecutionContext),
    requests.flatMap(() => [asker, undefined])
  )
  assert.ok(!("remoteExecutionContext" in frames[1]!), "an unstamped answer stays as it was")
})

test("G3: Host fence ACK follows quiescence and failed proof returns refusal", async () => {
  const { sessions, route, emitted } = routerHarness({})
  let finish!: () => void
  const quiesced = new Promise<void>((resolve) => {
    finish = resolve
  })
  sessions.set("s", { sendOptions: {}, fencePersonalEgress: () => quiesced })
  route({
    type: "control",
    sessionId: "s",
    requestId: "r",
    method: "updateSettings",
    params: { personalEgressFence: true },
  })
  assert.equal(emitted.length, 0)
  finish()
  await quiesced
  await Promise.resolve()
  assert.equal((emitted[0] as { ok?: boolean })?.ok, true)
  sessions.set("bad", {
    sendOptions: {},
    fencePersonalEgress: async () => {
      throw new Error("process alive")
    },
  })
  route({
    type: "control",
    sessionId: "bad",
    requestId: "bad",
    method: "updateSettings",
    params: { personalEgressFence: true },
  })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal((emitted[1] as { ok?: boolean })?.ok, false)
})

// ---- Process-level telemetry (F12) ------------------------------------------

test("telemetry is routed outside sessions and answered with its revision", async () => {
  const configured: unknown[] = []
  const emitted: unknown[] = []
  routeCommand(
    {
      type: "telemetry",
      revision: 7,
      config: { otlp: { endpoint: "http://127.0.0.1:4318/v1/traces", headers: {} } },
    },
    {
      emit: (payload) => emitted.push(payload),
      log: () => {},
      sessions: new Map(),
      // No `control` or `send` handler is involved.
      handlers: {},
      configureTelemetry: async (config) => {
        configured.push(config)
        return { active: true, destinations: ["otlp"] }
      },
    }
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(configured.length, 1)
  assert.deepEqual(emitted, [
    { type: "telemetry_applied", revision: 7, ok: true, active: true, destinations: ["otlp"] },
  ])
})

test("a malformed telemetry config is refused without touching the live destinations", async () => {
  let configured = false
  const emitted: unknown[] = []
  const logged: string[] = []
  routeCommand(
    { type: "telemetry", revision: 8, config: { otlp: { endpoint: "file:///tmp/x" } } },
    {
      emit: (payload) => emitted.push(payload),
      log: (_level, line) => logged.push(line),
      sessions: new Map(),
      handlers: {},
      configureTelemetry: async () => {
        configured = true
        return { active: true, destinations: [] }
      },
    }
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(configured, false)
  assert.deepEqual(emitted, [
    { type: "telemetry_applied", revision: 8, ok: false, error: "invalid OTLP destination" },
  ])
  assert.match(logged[0] ?? "", /telemetry config refused/)
})

test("a telemetry config that fails to apply reports the failure instead of escaping", async () => {
  const emitted: unknown[] = []
  routeCommand(
    { type: "telemetry", revision: 9, config: {} },
    {
      emit: (payload) => emitted.push(payload),
      log: () => {},
      sessions: new Map(),
      handlers: {},
      configureTelemetry: async () => {
        throw new Error("exporter import failed")
      },
    }
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(emitted, [
    { type: "telemetry_applied", revision: 9, ok: false, error: "exporter import failed" },
  ])
})

test("a destination that could not start is logged and reported with the ones that did", async () => {
  const emitted: unknown[] = []
  const logged: string[] = []
  routeCommand(
    { type: "telemetry", revision: 10, config: {} },
    {
      emit: (payload) => emitted.push(payload),
      log: (level, line) => logged.push(`${level}: ${line}`),
      sessions: new Map(),
      handlers: {},
      configureTelemetry: async () => ({
        active: true,
        destinations: ["otlp"],
        unavailable: [{ destination: "langfuse", error: "Cannot find package '@langfuse/otel'" }],
      }),
    }
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(emitted, [
    {
      type: "telemetry_applied",
      revision: 10,
      ok: true,
      active: true,
      destinations: ["otlp"],
      unavailable: [{ destination: "langfuse", error: "Cannot find package '@langfuse/otel'" }],
    },
  ])
  assert.deepEqual(logged, [
    "warn: telemetry destination langfuse unavailable: Cannot find package '@langfuse/otel'",
  ])
})

test("Host control plane lists and restores partial apply_patch snapshots with session isolation", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "router-patch-recover-"))
  const tracker = createReadTracker()
  const tool = asCallable(
    createApplyPatchTool({
      cwd: dir,
      readTracker: tracker,
      sessionId: "exec-router-patch",
      delivery: { sessionId: "host-session-1" },
    })
  )
  try {
    const absA = path.join(dir, "a.txt")
    const absB = path.join(dir, "b.txt")
    await fsp.writeFile(absA, "a1\n")
    await fsp.writeFile(absB, "b1\n")
    tracker.record(absA, await fsp.stat(absA))
    tracker.record(absB, await fsp.stat(absB))

    const realWriteFile = fsp.writeFile.bind(fsp)
    t.mock.method(fsp, "writeFile", async (...args: Parameters<typeof fsp.writeFile>) => {
      if (String(args[0]) === absB) throw new Error("ENOSPC on b.txt")
      return realWriteFile(...args)
    })

    const patch = [createPatch("a.txt", "a1\n", "a2\n"), createPatch("b.txt", "b1\n", "b2\n")].join(
      "\n"
    )
    const patchRes = await tool.handler({ patch }, {})
    t.mock.restoreAll()

    const report = patchRes._meta?.["cognia/patchPartial"] as PatchPartialReport | undefined
    assert.ok(report?.recoveryId)
    const recoveryId = report!.recoveryId!

    const emitted: Array<Record<string, unknown>> = []
    const sendControl = (sessionId: string, requestId: string, params: Record<string, unknown>) =>
      routeCommand(
        {
          type: "control",
          sessionId,
          requestId,
          method: "rewindFiles",
          params,
        },
        {
          emit: (payload) => emitted.push(payload as Record<string, unknown>),
          log: () => {},
          sessions: new Map(),
          handlers: {
            control: () => {
              throw new Error("partial patch recovery must be handled before SDK control dispatch")
            },
          },
        }
      )

    // 1. List recoveries for owning session.
    sendControl("host-session-1", "req-list", { patchRecovery: "list" })
    const listResp = emitted.shift()
    assert.equal(listResp?.ok, true)
    const listed = (listResp?.result as { recoveries: PatchPartialReport[] }).recoveries
    assert.equal(listed.length, 1)
    assert.equal(listed[0]!.recoveryId, recoveryId)

    // 2. Another session cannot restore it.
    sendControl("host-session-other", "req-forbid", { patchRecovery: "restore", recoveryId })
    await new Promise((r) => setTimeout(r, 20))
    const forbidResp = emitted.shift()
    assert.equal(forbidResp?.ok, false)
    assert.equal(forbidResp?.error, "forbidden")

    // 3. Owning session restores unmodified file cleanly.
    sendControl("host-session-1", "req-restore", { patchRecovery: "restore", recoveryId })
    await new Promise((r) => setTimeout(r, 30))
    const restoreResp = emitted.shift()
    assert.equal(restoreResp?.ok, true)
    const restoreResult = restoreResp?.result as {
      recoveryId: string
      restored: string[]
      conflicts: unknown[]
      errors: unknown[]
    }
    assert.equal(restoreResult.recoveryId, recoveryId)
    assert.deepEqual(restoreResult.restored, [absA])
    assert.deepEqual(restoreResult.conflicts, [])
    assert.deepEqual(restoreResult.errors, [])
    assert.equal(await fsp.readFile(absA, "utf-8"), "a1\n")
  } finally {
    t.mock.restoreAll()
    disposeSessionPartialRecoveries("exec-router-patch")
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("closing a conversation removes its output also when no runtime is left", async (t) => {
  const earlier = openConversationOutput("between-turns")
  const spilled = await earlier.spills.writeSpillText("output\n")
  earlier.release()
  const handled: string[] = []
  const send = (type: string) =>
    routeCommand(
      { type, sessionId: "between-turns" },
      {
        emit() {},
        log() {},
        sessions: new Map(),
        handlers: { close: () => handled.push("close"), interrupt: () => handled.push("stop") },
      }
    )
  t.mock.timers.enable({ apis: ["setTimeout"] })
  send("interrupt")
  t.mock.timers.tick(2 * CLOSED_OUTPUT_KEPT_MS)
  await fsp.stat(spilled!.path)
  send("close")
  assert.deepEqual(handled, ["stop", "close"])
  t.mock.timers.tick(CLOSED_OUTPUT_KEPT_MS)
  t.mock.timers.reset()
  let left = true
  for (let i = 0; i < 200 && left; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    left = await fsp.stat(spilled!.path).then(
      () => true,
      () => false
    )
  }
  assert.equal(left, false)
})
