import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import test from "node:test"
import { setImmediate as flush } from "node:timers/promises"

import {
  buildEnvironment,
  checkEvents,
  checkRpc,
  runPair,
  startHarnessPeer,
} from "./webrtc-pair-smoke.mjs"

test("limits local cargo parallelism while preserving caller overrides and CI defaults", () => {
  assert.equal(buildEnvironment({}).CARGO_BUILD_JOBS, "1")
  assert.equal(buildEnvironment({ CARGO_BUILD_JOBS: "3" }).CARGO_BUILD_JOBS, "3")
  assert.deepEqual(buildEnvironment({ CI: "true" }), { CI: "true" })
})

function childProcess() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1234,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    exitCode: null,
    signalCode: null,
    signals: [],
    kill(signal = "SIGTERM") {
      child.signals.push(signal)
      if (signal === "SIGKILL" || !child.stalled) {
        child.signalCode = signal
        child.emit("exit", null, signal)
      }
      return true
    },
  })
  return child
}

function setup(t) {
  const relay = childProcess()
  const outServer = Object.assign(new EventEmitter(), {
    address: () => ({ port: 1234 }),
    listen(_port, _host, ready) {
      this.listening = true
      ready()
    },
    close(done) {
      this.listening = false
      done()
    },
    closeAllConnections: t.mock.fn(),
  })
  const options = {
    outServer,
    remote: null,
    spawnChild: () => relay,
    loadPlaywright: async () => {
      throw new Error("unexpected browser")
    },
  }
  return { options, relay, outServer }
}

test("a stalled signaling startup reaps the child and closes the export", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { options, relay, outServer } = setup(t)
  const result = assert.rejects(runPair(options), /did not announce a port/)
  await flush()
  t.mock.timers.tick(10_000)
  await result
  assert.deepEqual(relay.signals, ["SIGTERM"])
  assert.equal(outServer.listening, false)
  assert.equal(outServer.closeAllConnections.mock.callCount(), 1)
})

test("disables the inspector before importing Playwright and rolls back a launch failure", async (t) => {
  const { options, relay, outServer } = setup(t)
  const previous = process.env.PWDEBUG
  process.env.PWDEBUG = "1"
  t.after(() => {
    if (previous === undefined) delete process.env.PWDEBUG
    else process.env.PWDEBUG = previous
  })
  let debugAtImport, launchOptions
  options.loadPlaywright = async () => {
    debugAtImport = process.env.PWDEBUG
    return {
      chromium: {
        launch(options) {
          launchOptions = options
          throw new Error("missing Chromium")
        },
      },
    }
  }
  const result = assert.rejects(runPair(options), /missing Chromium/)
  await flush()
  relay.stdout.write("bound=127.0.0.1:43")
  await flush()
  assert.equal(debugAtImport, undefined)
  relay.stdout.write("21 max_conn_per_ip=8\n")
  await result
  assert.equal(debugAtImport, "0")
  assert.equal(launchOptions.headless, true)
  assert.equal(process.env.PWDEBUG, "1")
  assert.deepEqual(relay.signals, ["SIGTERM"])
  assert.equal(outServer.listening, false)
})

test("arms both readiness deadlines and closes the browser after a failed reload", async (t) => {
  const { options, outServer } = setup(t)
  const page = Object.assign(new EventEmitter(), {
    addInitScript() {},
    route() {},
    goto() {
      this.emit("pageerror", new Error("schema upgrade still blocked"))
    },
    reload: t.mock.fn(),
    waitForFunction: t.mock.fn(async () => {
      throw new Error("not ready")
    }),
    evaluate: () => false,
  })
  const browser = { newPage: () => page, close: t.mock.fn() }
  options.remote = "ws://127.0.0.1:4321/signaling"
  options.loadPlaywright = async () => ({ chromium: { launch: () => browser } })
  await assert.rejects(runPair(options), /E2E globals did not become ready/)
  assert.deepEqual(
    page.waitForFunction.mock.calls.map((call) => call.arguments[2]?.timeout),
    [20_000, 30_000]
  )
  assert.equal(page.reload.mock.callCount(), 1)
  assert.equal(browser.close.mock.callCount(), 1)
  assert.equal(outServer.listening, false)
})

test("a hung browser close cannot hide the failure or block sibling cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { options, relay, outServer } = setup(t)
  const browser = {
    newPage() {
      throw new Error("page failed")
    },
    close: () => new Promise(() => {}),
  }
  options.loadPlaywright = async () => ({ chromium: { launch: () => browser } })
  const result = assert.rejects(runPair(options), (error) => {
    assert.deepEqual(
      error.errors.map((failure) => failure.message),
      ["page failed", "browser did not close"]
    )
    return true
  })
  await flush()
  relay.stdout.write("bound=127.0.0.1:4321\n")
  await flush()
  assert.deepEqual(relay.signals, ["SIGTERM"])
  assert.equal(outServer.listening, false)
  t.mock.timers.tick(5000)
  await result
})

test("a successful tier wait leaves no live deadline", async () => {
  const child = childProcess()
  const peer = startHarnessPeer({}, () => child)
  const timerCount = () =>
    process.getActiveResourcesInfo().filter((name) => name === "Timeout").length
  const before = timerCount()
  const ready = peer.waitForTier("awaiting", 500)
  child.stdout.write('{"kind":"tier","tier":"awaiting"}\n')
  await ready
  assert.equal(timerCount(), before)
})

test("a dead peer rejects current and future waits immediately", async () => {
  const child = childProcess()
  const peer = startHarnessPeer({}, () => child)
  const pending = peer.waitForTier("connected", 60)
  child.exitCode = 1
  child.emit("exit", 1, null)
  await assert.rejects(pending, /exited.*1/)
  await assert.rejects(peer.waitForTier("awaiting", 60), /exited.*1/)
})

test("a peer ignoring shutdown is force-stopped before reuse", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const child = childProcess()
  child.stalled = true
  const peer = startHarnessPeer({}, () => child)
  const stopped = peer.stop()
  t.mock.timers.tick(5000)
  await stopped
  assert.equal(child.signalCode, "SIGKILL")
  await peer.stop()
  assert.equal(child.signals.filter((signal) => signal === "SIGKILL").length, 1)
})

test("only a rejected RPC can prove the expected unavailable response", async () => {
  await checkRpc({
    call: async () => {
      throw new Error("service_unavailable")
    },
  })
  await assert.rejects(checkRpc({ call: async () => [] }), /P3/)
  await assert.rejects(
    checkRpc({
      call: async () => {
        throw new Error("offline")
      },
    }),
    /offline/
  )
})

test("event delivery requires both payloads in order and real increasing sequence numbers", () => {
  const first = { seq: 2, payload: { n: 1 } }
  const second = { seq: 5, payload: { n: 2 } }
  checkEvents([first, second])
  assert.throws(() => checkEvents([first, { payload: second.payload }]), /P4/)
  assert.throws(() => checkEvents([first, { ...second, seq: first.seq }]), /P4/)
  assert.throws(() => checkEvents([first, { ...second, payload: first.payload }]), /P4/)
})
