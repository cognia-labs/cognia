import { nodeCmd } from "../../../test-support/hook-command.ts"
import type { AddressInfo } from "node:net"
import assert from "node:assert/strict"
import http from "node:http"
import { test } from "node:test"

import { applyFailureContract, gateHookPayload } from "@cognia/hooks-kernel"
import { fencePersonalEgress, personalEgressState } from "../../policy/personal-egress.ts"
import type { PendingPluginHooks, PluginHookFrame } from "../kernel/types.ts"
import { runHandler } from "./index.ts"

const MANAGED = { policyClass: "managed", failClosed: false } as const
const USER = { policyClass: "user", failClosed: false } as const

test("unknown handlers have no opinion while malformed handlers report a warning", async () => {
  assert.deepEqual(await runHandler({ type: "future" }, "{}", undefined, undefined), {})
  assert.deepEqual(await runHandler(null, "{}", undefined, undefined), {
    warning: "hook entry is invalid: not an object",
    failure: "invalid",
  })
})

test("a model-backed handler with no adapter on this rail says so", async () => {
  assert.deepEqual(await runHandler({ type: "prompt", prompt: "x" }, "{}", undefined, undefined), {
    warning: "hook type prompt cannot run on this runner",
    failure: "unavailable",
  })
})

test("outbound payloads leave redacted, and not at all when the gate still finds PII", () => {
  const gated = gateHookPayload(JSON.stringify({ prompt: "email alice@example.com" }))
  assert.ok("body" in gated)
  assert.doesNotMatch(gated.body, /alice@example\.com/)
  assert.match(gated.body, /<EMAIL_001>/)
})

test("an http hook posts the redacted payload and reads the answer", async () => {
  let received = ""
  const server = http.createServer((req, res) => {
    req.on("data", (chunk) => (received += chunk))
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ additionalContext: "seen" }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  try {
    for (const type of ["http", "webhook"]) {
      received = ""
      const out = await runHandler(
        { type, url: `http://127.0.0.1:${port}/hook`, headers: { "x-hook-key": "k" } },
        JSON.stringify({ prompt: "email alice@example.com" }),
        undefined,
        undefined
      )
      assert.equal(out.additionalContext, "seen", type)
      assert.doesNotMatch(received, /alice@example\.com/)
      assert.match(received, /<EMAIL_001>/)
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test("a plugin hook receives the redacted payload, never the raw turn", async () => {
  const pending: PendingPluginHooks = new Map()
  const frames: PluginHookFrame[] = []
  const out = await runHandler(
    { type: "plugin", pluginId: "p", hookId: "onUserPromptSubmit" },
    JSON.stringify({ prompt: "email alice@example.com" }),
    undefined,
    undefined,
    {
      pendingPluginHookCalls: pending,
      newId: () => "exec-1",
      emitRaw: (frame) => {
        frames.push(frame)
        queueMicrotask(() => pending.get(frame.execId)?.resolve({ result: {} }))
      },
    }
  )
  assert.equal(out.block, undefined)
  assert.equal(frames.length, 1)
  const sent = JSON.stringify(frames[0]!.payload)
  assert.doesNotMatch(sent, /alice@example\.com/)
  assert.match(sent, /<EMAIL_001>/)
})

test("R4: fenced opaque lifecycle hooks are skipped without blocking Read, Stop or prompts", async () => {
  for (const handler of [
    { type: "command", command: "exit 99" },
    { type: "command", command: "exit 99", async: true },
    { type: "webhook", url: "https://example.invalid" },
    { type: "mcp_tool", server: "third", tool: "send" },
  ])
    assert.match(
      (
        await runHandler(handler, "private", undefined, undefined, {
          personalEgressFenced: () => true,
        })
      ).warning ?? "",
      /skipped/
    )
  let called = false
  await runHandler({ type: "agent", prompt: "review" }, "private", undefined, undefined, {
    personalEgressFenced: () => true,
    executeNativeHandler: async () => {
      called = true
      return {}
    },
  })
  assert.equal(called, true)
})

test("F4: matched fenced HTTP guard denies while lifecycle warns", async () => {
  const policy = {}
  fencePersonalEgress(policy)
  assert.equal(personalEgressState(policy).fenced, true)
  const guard = await runHandler(
    { type: "http", url: "https://example.invalid" },
    "{}",
    undefined,
    undefined,
    { eventName: "PreToolUse", personalEgressFenced: () => personalEgressState(policy).fenced }
  )
  assert.match(guard.block ?? "", /guard could not be consulted/)
  const stop = await runHandler(
    { type: "webhook", url: "https://example.invalid" },
    "{}",
    undefined,
    undefined,
    { eventName: "Stop", personalEgressFenced: () => personalEgressState(policy).fenced }
  )
  assert.match(stop.warning ?? "", /skipped/)
  assert.match(applyFailureContract(MANAGED, stop).block ?? "", /failed closed/)
  assert.equal(applyFailureContract(USER, stop).block, undefined)
})

test("F4: command guard denies without the existing network-off launcher", async () => {
  const old = process.env.COGNIA_CODE_SANDBOX_LAUNCHER
  delete process.env.COGNIA_CODE_SANDBOX_LAUNCHER
  try {
    const result = await runHandler(
      { type: "command", command: "exit 0" },
      "{}",
      undefined,
      undefined,
      { eventName: "PreToolUse", personalEgressFenced: () => true }
    )
    assert.match(result.block ?? "", /guard could not be consulted/)
  } finally {
    if (old === undefined) delete process.env.COGNIA_CODE_SANDBOX_LAUNCHER
    else process.env.COGNIA_CODE_SANDBOX_LAUNCHER = old
  }
})

test("an already cancelled async command releases its operation once without starting", async () => {
  let releases = 0
  const controller = new AbortController()
  controller.abort()
  const outcome = await runHandler(
    { type: "command", command: "exit 0", async: true },
    "{}",
    controller.signal,
    undefined,
    {
      beginPersonalEgress: () => () => {
        releases++
      },
    }
  )
  assert.equal(outcome.failure, "aborted")
  assert.equal(releases, 1)
})

test("F5 detached command retains its operation until child exit", async () => {
  let finished!: () => void
  const exited = new Promise<void>((resolve) => {
    finished = resolve
  })
  let releases = 0
  await runHandler(
    { type: "command", command: nodeCmd("setTimeout(()=>{},100)"), async: true },
    "{}",
    undefined,
    undefined,
    {
      beginPersonalEgress: () => () => {
        releases++
        finished()
      },
    }
  )
  assert.equal(releases, 0)
  await exited
  assert.equal(releases, 1)
})
