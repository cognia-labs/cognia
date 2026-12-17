import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import { installProcessShutdownGuards, isBrokenPipeError } from "./process-guards.ts"

test("isBrokenPipeError matches EPIPE and ERR_STREAM_DESTROYED", () => {
  assert.equal(isBrokenPipeError({ code: "EPIPE" }), true)
  assert.equal(isBrokenPipeError({ code: "ERR_STREAM_DESTROYED" }), true)
  assert.equal(isBrokenPipeError({ code: "ENOENT" }), false)
  assert.equal(isBrokenPipeError(null), false)
})

test("installProcessShutdownGuards routes broken pipe, unexpected errors, and signals and detaches cleanly", () => {
  const output = new EventEmitter()
  const proc = new EventEmitter()
  const events: string[] = []

  const dispose = installProcessShutdownGuards({
    output,
    proc,
    onBrokenPipe: () => events.push("epipe"),
    onSignal: (sig) => events.push(sig),
    onUnexpectedOutputError: () => events.push("unexpected"),
  })

  output.emit("error", Object.assign(new Error("broken"), { code: "EPIPE" }))
  output.emit("error", Object.assign(new Error("other"), { code: "EIO" }))
  proc.emit("SIGTERM")
  proc.emit("SIGINT")
  assert.deepEqual(events, ["epipe", "unexpected", "SIGTERM", "SIGINT"])

  dispose()
  proc.emit("SIGTERM")
  assert.deepEqual(events, ["epipe", "unexpected", "SIGTERM", "SIGINT"])
})
