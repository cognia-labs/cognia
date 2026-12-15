import test from "node:test"
import assert from "node:assert/strict"
import type { ToolHandlerExtra } from "../kernel/define.ts"

import {
  DEFAULT_BUILTIN_TOOL_TIMEOUT_MS,
  toolBudgetMessage,
  wrapHandlerWithReadOnlyTimeout,
  wrapDefsWithReadOnlyTimeout,
} from "./read-only-timeout.ts"

/** The CallToolResult shape these tests build and read back. */
interface TextResult {
  isError?: boolean
  content: { type: string; text: string }[]
}
const asResult = (value: unknown) => value as TextResult

const READ_ONLY = new Set(["grep", "read"])

test("DEFAULT_BUILTIN_TOOL_TIMEOUT_MS is 120s", () => {
  assert.equal(DEFAULT_BUILTIN_TOOL_TIMEOUT_MS, 120_000)
})

test("toolBudgetMessage names the tool and its budget", () => {
  const msg = toolBudgetMessage("grep", 20)
  assert.match(msg, /grep.*execution budget/)
  assert.match(msg, /20ms/)
})

test("a hung read-only tool resolves to an isError result after the budget", async () => {
  const def = {
    name: "grep",
    handler: () => new Promise(() => {}), // never settles
  }
  const wrapped = wrapHandlerWithReadOnlyTimeout(def, 20, READ_ONLY)
  const res = asResult(await wrapped.handler({}, {}))
  assert.equal(res.isError, true)
  assert.match(res.content[0]!.text, /grep.*execution budget/)
})

test("a read-only tool that finishes in time passes its result through", async () => {
  const def = { name: "read", handler: async () => ({ content: [{ type: "text", text: "ok" }] }) }
  const wrapped = wrapHandlerWithReadOnlyTimeout(def, 1000, READ_ONLY)
  const res = asResult(await wrapped.handler({}, {}))
  assert.equal(res.content[0]!.text, "ok")
  assert.equal(res.isError, undefined)
})

test("a wrapped handler keeps arguments, context values and caller cancellation", async () => {
  const args = { path: "/workspace/report.md", options: { encoding: "utf8" } }
  const controller = new AbortController()
  const extra = { signal: controller.signal, toolCallId: "read-1" }
  const result = { content: [{ type: "text", text: "report contents" }] }
  let forwardedSignal: AbortSignal | undefined
  const def = {
    name: "read",
    handler: (receivedArgs: unknown, receivedExtra?: ToolHandlerExtra) => {
      assert.equal(receivedArgs, args)
      assert.equal(receivedExtra?.toolCallId, extra.toolCallId)
      forwardedSignal = receivedExtra?.signal
      return result
    },
  }
  const wrapped = wrapHandlerWithReadOnlyTimeout(def, 1000, READ_ONLY)
  assert.equal(await wrapped.handler(args, extra), result)
  assert.notEqual(forwardedSignal, controller.signal)
  assert.equal(forwardedSignal?.aborted, false)
  const reason = new Error("read cancelled")
  controller.abort(reason)
  assert.equal(forwardedSignal!.aborted, true)
  assert.equal(forwardedSignal!.reason, reason)
})

test("a read-only handler that rejects before the deadline rethrows its own error", async () => {
  const def = {
    name: "grep",
    handler: async () => {
      throw new Error("boom from handler")
    },
  }
  const wrapped = wrapHandlerWithReadOnlyTimeout(def, 1000, READ_ONLY)
  await assert.rejects(wrapped.handler({}, {}) as Promise<unknown>, /boom from handler/)
})

test("exec / non-read-only tools are NEVER bounded (returned untouched)", () => {
  const def = { name: "bash", handler: () => new Promise(() => {}) }
  const wrapped = wrapHandlerWithReadOnlyTimeout(def, 20, READ_ONLY)
  assert.equal(wrapped, def) // same reference — no wrapping
})

test("a 0 / non-finite budget disables the net (def returned untouched)", () => {
  const def = { name: "grep", handler: () => new Promise(() => {}) }
  assert.equal(wrapHandlerWithReadOnlyTimeout(def, 0, READ_ONLY), def)
  assert.equal(wrapHandlerWithReadOnlyTimeout(def, Number.POSITIVE_INFINITY, READ_ONLY), def)
  assert.equal(wrapHandlerWithReadOnlyTimeout(def, NaN, READ_ONLY), def)
})

test("wrapDefsWithReadOnlyTimeout returns the same array when disabled, wraps when enabled", async () => {
  const defs = [
    { name: "grep", handler: () => new Promise(() => {}) },
    { name: "bash", handler: () => new Promise(() => {}) },
  ]
  // Disabled → identical reference (no allocation).
  assert.equal(wrapDefsWithReadOnlyTimeout(defs, 0, READ_ONLY), defs)
  // Enabled → new array; read-only def wrapped, exec def untouched.
  const guarded = wrapDefsWithReadOnlyTimeout(defs, 20, READ_ONLY)
  assert.notEqual(guarded, defs)
  assert.notEqual(guarded[0], defs[0]) // grep wrapped
  assert.equal(guarded[1], defs[1]) // bash untouched
  const res = asResult(await guarded[0]!.handler({}, {}))
  assert.equal(res.isError, true)
})

test("timing out interrupts the underlying work but leaves the parent live", async () => {
  const parent = new AbortController()
  let child: AbortSignal | undefined
  const wrapped = wrapHandlerWithReadOnlyTimeout(
    {
      name: "read",
      handler: (_args: unknown, extra?: ToolHandlerExtra) => {
        child = extra?.signal
        return new Promise(() => {})
      },
    },
    5,
    READ_ONLY
  )
  const result = asResult(await wrapped.handler({}, { signal: parent.signal }))
  assert.equal(result.isError, true)
  assert.equal(child?.aborted, true)
  assert.equal(parent.signal.aborted, false)
})
