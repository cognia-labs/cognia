import assert from "node:assert/strict"
import { test } from "node:test"
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import { makeInputStream } from "../../shared/input-stream.ts"
import { createDoomLoopGuard } from "../../policy/doom-loop.ts"
import { createAnthropicSession } from "./session.ts"
import { captureClaudeRuntime } from "../../../test-support/claude-runtime.ts"

test("a prompt cancelled during SDK initialization never reaches the query", async () => {
  const initializing = Promise.withResolvers<void>()
  const received: string[] = []
  const { session, events } = captureClaudeRuntime({}, ({ prompt }) => ({
    initializationResult: () => initializing.promise,
    async *[Symbol.asyncIterator]() {
      for await (const message of prompt) {
        received.push(String(message.message.content))
        yield { type: "result", subtype: "success" }
      }
    },
    interrupt() {},
  }))
  await new Promise((resolve) => setImmediate(resolve))
  session.drainPending("interrupted")
  initializing.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(received, [])
  assert.equal(events.find((frame) => frame.type === "session_ended")?.interrupted, true)
})

function makeSession() {
  const inputStream = makeInputStream<SDKUserMessage>()
  const events: Record<string, unknown>[] = []
  const emit = (frame: Record<string, unknown>) => {
    events.push(frame)
  }
  const context = createAnthropicSession({
    q: { async *[Symbol.asyncIterator]() {}, interrupt() {} },
    inputStream,
    doomGuard: createDoomLoopGuard(),
    sessionId: "session",
    emit,
    pendingApprovals: new Map(),
    pendingPluginToolCalls: new Map(),
    pendingPluginHookCalls: new Map(),
    sendOptions: {},
  })
  return { ...context, inputStream, events }
}

test("only accepted user input earns a result and compaction keeps its focus", async () => {
  const { session, state, inputStream } = makeSession()
  assert.equal(session.pushUserMessage("first", "now"), true)
  session.requestCompact("  preserve decisions  ")
  assert.equal(state.pendingPromptIds.size, 2)
  session.closeInput()
  assert.equal(session.pushUserMessage("too late"), false)
  assert.equal(state.pendingPromptIds.size, 2)
  const messages = []
  for await (const message of inputStream.iterable) messages.push(message)
  assert.deepEqual(
    [...state.pendingPromptIds],
    messages.map((message) => message.uuid)
  )
  assert.equal(messages[0]!.priority, "now")
  // A send that declares no origin is unattributed, never assumed human.
  assert.equal(messages[0]!.origin, undefined)
  assert.equal(messages[0]!.isSynthetic, undefined)
  assert.equal(messages[1]!.message.content, "/compact preserve decisions")
  assert.equal(messages[1]!.isSynthetic, true)
  assert.equal(messages[1]!.origin, undefined)
  assert.equal(messages[1]!.client_composed, undefined)
})

test("only a declared origin is stamped; unattended and worker sends never carry human", async () => {
  for (const [label, sendOptions, expectedOrigin, expectedSynthetic, expectedComposed] of [
    ["undeclared interactive", {}, undefined, undefined, undefined],
    [
      "declared human",
      { messageOrigin: { kind: "human" as const } },
      { kind: "human" },
      undefined,
      undefined,
    ],
    [
      "human on an unattended run",
      { permissionProfile: { workspace: "sandbox" }, messageOrigin: { kind: "human" as const } },
      undefined,
      undefined,
      undefined,
    ],
    [
      "human on a worker run",
      { workerToolAdmission: true as const, messageOrigin: { kind: "human" as const } },
      undefined,
      undefined,
      undefined,
    ],
    [
      "unattended",
      { permissionProfile: { workspace: "sandbox" } },
      undefined,
      undefined,
      undefined,
    ],
    ["worker", { workerToolAdmission: true as const }, undefined, undefined, undefined],
    [
      "explicit channel",
      {
        permissionProfile: { workspace: "sandbox" },
        messageOrigin: { kind: "channel" as const, server: "lark" },
      },
      { kind: "channel", server: "lark" },
      undefined,
      undefined,
    ],
    ["synthetic composed", { isSynthetic: true, clientComposed: true }, undefined, true, true],
  ] as const) {
    const inputStream = makeInputStream<SDKUserMessage>()
    const { session } = createAnthropicSession({
      q: { async *[Symbol.asyncIterator]() {}, interrupt() {} },
      inputStream,
      doomGuard: createDoomLoopGuard(),
      sessionId: `session-${label}`,
      emit: () => {},
      pendingApprovals: new Map(),
      pendingPluginToolCalls: new Map(),
      pendingPluginHookCalls: new Map(),
      sendOptions,
    })
    session.pushUserMessage("hello")
    session.closeInput()
    const messages: SDKUserMessage[] = []
    for await (const entry of inputStream.iterable) messages.push(entry)
    const [message] = messages
    assert.deepEqual(message!.origin, expectedOrigin, label)
    assert.equal(message!.isSynthetic, expectedSynthetic, label)
    assert.equal(message!.client_composed, expectedComposed, label)
  }
})

test("session drain notifies approvals before settling both pending channels", () => {
  const { session, events } = makeSession()
  const settled: unknown[] = []
  session.pendingApprovals.set("approval", {
    input: {},
    resolve: (answer) => {
      assert.equal(events[0]?.type, "permission_interrupted")
      settled.push(answer)
    },
  })
  session.pendingPluginToolCalls.set("plugin", {
    resolve: (answer) => {
      settled.push(answer)
    },
  })
  session.drainPending("session closed")
  assert.deepEqual(settled, [
    { behavior: "deny", message: "session closed" },
    { error: "session closed" },
  ])
  assert.equal(session.pendingApprovals.size, 0)
  assert.equal(session.pendingPluginToolCalls.size, 0)
  session.closeInput()
})
