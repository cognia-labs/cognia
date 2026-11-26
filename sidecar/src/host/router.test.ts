import test from "node:test"
import assert from "node:assert/strict"
import { blockUnsupportedCommand, routeCommand } from "./router.ts"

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
