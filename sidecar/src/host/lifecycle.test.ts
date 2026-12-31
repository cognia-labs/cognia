import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import {
  RETIREMENT_LIMIT_MS,
  UNCAUGHT_ERROR_BUDGET,
  createRetirement,
  createUncaughtErrorGuard,
  installProcessShutdownGuards,
  isBrokenPipeError,
} from "./lifecycle.ts"

test("the process guard logs every escape and exits only past the budget", () => {
  const exits: number[] = []
  const logged: string[][] = []
  let now = 0
  const guard = createUncaughtErrorGuard({
    log: (level, line) => logged.push([level, line]),
    exit: (code) => exits.push(code),
    now: () => now,
  })
  for (let i = 0; i < UNCAUGHT_ERROR_BUDGET; i += 1) guard("uncaughtException", new Error("e"))
  assert.equal(exits.length, 0, "within budget the host keeps serving")
  assert.equal(logged.length, UNCAUGHT_ERROR_BUDGET)
  guard("unhandledRejection", new Error("one too many"))
  assert.deepEqual(exits, [1])
  // A new window resets the count.
  const quiet = createUncaughtErrorGuard({
    log: () => {},
    exit: (code) => exits.push(code),
    now: () => now,
  })
  for (let i = 0; i < UNCAUGHT_ERROR_BUDGET; i += 1) quiet("uncaughtException", new Error("e"))
  now += 61_000
  quiet("uncaughtException", new Error("later"))
  assert.deepEqual(exits, [1], "an error in a fresh window starts a fresh count")
})

test("isBrokenPipeError matches EPIPE and ERR_STREAM_DESTROYED only", () => {
  assert.equal(isBrokenPipeError(Object.assign(new Error("pipe"), { code: "EPIPE" })), true)
  assert.equal(
    isBrokenPipeError(Object.assign(new Error("closed"), { code: "ERR_STREAM_DESTROYED" })),
    true
  )
  assert.equal(isBrokenPipeError(Object.assign(new Error("other"), { code: "EIO" })), false)
  assert.equal(isBrokenPipeError(null), false)
})

test("installProcessShutdownGuards routes broken stdout pipe and SIGTERM/SIGINT cleanly", () => {
  const output = new EventEmitter()
  const proc = new EventEmitter()
  const broken: unknown[] = []
  const unexpected: unknown[] = []
  const signals: string[] = []

  const dispose = installProcessShutdownGuards({
    output,
    proc,
    onBrokenPipe: (err) => broken.push(err),
    onSignal: (sig) => signals.push(sig),
    onUnexpectedOutputError: (err) => unexpected.push(err),
  })

  const epipe = Object.assign(new Error("broken pipe"), { code: "EPIPE" })
  const eio = Object.assign(new Error("io fail"), { code: "EIO" })
  output.emit("error", epipe)
  output.emit("error", eio)
  proc.emit("SIGTERM")
  proc.emit("SIGINT")

  assert.deepEqual(broken, [epipe])
  assert.deepEqual(unexpected, [eio])
  assert.deepEqual(signals, ["SIGTERM", "SIGINT"])

  dispose()
  assert.equal(output.listenerCount("error"), 0)
  assert.equal(proc.listenerCount("SIGTERM"), 0)
  assert.equal(proc.listenerCount("SIGINT"), 0)
  proc.emit("SIGTERM")
  assert.equal(signals.length, 2)
})

test("after an uncaught exception the process ends once its running turns have", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] })
  const done: string[] = []
  let running = true
  const retire = createRetirement({
    tellHost: () => done.push("told"),
    hasRunningTurns: () => running,
    end: () => done.push("ended"),
  })
  retire()
  retire()
  t.mock.timers.tick(60_000)
  assert.deepEqual(done, ["told"], "the running turn goes on, and the Host is told once")
  running = false
  t.mock.timers.tick(1_000)
  assert.deepEqual(done, ["told", "ended"])
  t.mock.timers.tick(RETIREMENT_LIMIT_MS)
  assert.deepEqual(done, ["told", "ended"])
})

test("a turn that never ends holds the process no longer than the limit", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] })
  let ended = 0
  createRetirement({ tellHost: () => {}, hasRunningTurns: () => true, end: () => ended++ })()
  t.mock.timers.tick(RETIREMENT_LIMIT_MS - 1_000)
  assert.equal(ended, 0)
  t.mock.timers.tick(2_000)
  assert.equal(ended, 1)
})
