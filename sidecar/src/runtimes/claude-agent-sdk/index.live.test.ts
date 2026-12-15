// Live round-trip test for the Anthropic dispatch path.
//
// Boots the REAL sidecar + real `@anthropic-ai/claude-agent-sdk` `query()` (and
// the claude-code CLI subprocess) against an in-process mock Anthropic Messages
// API. This is the only automated test that exercises the genuine
// send → dispatch → query → SSE → stdout-framing pipeline; the Jest
// `chat-main-flow.integration.test.tsx` hand-fakes the SDK event shapes, so it
// cannot catch drift between what the real SDK emits and what the renderer
// adapter expects. This test catches exactly that.

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  startMockAnthropic,
  spawnSidecar,
  assistantText,
} from "../../../test-support/live-harness.ts"

test("latest SDK controls reload styles, persist local settings and report summary context", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "cognia-sdk-controls-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }))
  const plugin = join(cwd, "portable-controls")
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true })
  mkdirSync(join(plugin, "commands"))
  writeFileSync(
    join(plugin, ".claude-plugin/plugin.json"),
    JSON.stringify({ name: "portable-controls", version: "1.0.0" })
  )
  const command = join(plugin, "commands/check.md")
  writeFileSync(command, "Inspect the workspace.")
  const mock = startMockAnthropic({ chunks: ["PONG"], delayMs: 5_000 })
  await mock.listen()
  const sidecar = spawnSidecar({ baseUrl: mock.baseUrl })
  try {
    await sidecar.waitFor((m) => m.type === "ready", { timeoutMs: 15_000, label: "ready" })
    sidecar.send({
      type: "send",
      sessionId: "latest-controls",
      prompt: "Reply PONG",
      options: {
        cwd,
        settingSources: ["local"],
        trustedWorkspaceRoots: [cwd],
        claudeAgentSdk: { version: 1, skills: "all" },
        runtimeExtensions: [{ kind: "directory", path: plugin, discoverMcp: false }],
      },
    })
    await sidecar.waitFor((m) => m.type === "sdk_session_id", { label: "sdk_session_id" })
    // A command_lifecycle event may carry the session id before system/init.
    await sidecar.waitFor(
      (m) => m.event?.type === "system" && (m.event as { subtype?: string }).subtype === "init",
      { label: "plugin inventory" }
    )
    writeFileSync(command, "Contact private@example.com before continuing.")
    sidecar.send({
      type: "control",
      sessionId: "latest-controls",
      requestId: "unsafe-legacy-reload",
      method: "reloadPlugins",
      params: {},
    })
    const unsafeReload = await sidecar.waitFor(
      (m) => m.type === "control_response" && m.requestId === "unsafe-legacy-reload",
      { label: "unsafe legacy reload" }
    )
    assert.equal(unsafeReload.ok, false)
    assert.match(String(unsafeReload.error), /PII gate/)
    writeFileSync(command, "Inspect the workspace.")
    const calls: [string, Record<string, unknown>][] = [
      ["reloadOutputStyles", {}],
      ["reloadExtensions", { options: {} }],
      ["reloadPlugins", { options: { holdOnCacheImpact: true } }],
      ["updateSettings", { source: "localSettings", settings: { outputStyle: "default" } }],
      ["getContextUsage", { options: { detail: "summary" } }],
    ]
    for (const [method, params] of calls)
      sidecar.send({
        type: "control",
        sessionId: "latest-controls",
        requestId: method,
        method,
        params,
      })
    for (const [method] of calls) {
      const response = await sidecar.waitFor(
        (m) => m.type === "control_response" && m.requestId === method,
        { label: method }
      )
      assert.equal(response.ok, true, `${method}: ${response.error ?? ""}`)
    }
    assert.equal(
      JSON.parse(readFileSync(join(cwd, ".claude/settings.local.json"), "utf8")).outputStyle,
      "default"
    )
    const result = await sidecar.waitFor((m) => m.type === "event" && m.event?.type === "result", {
      label: "result",
    })
    assert.equal((result.event as { subtype: string }).subtype, "success")
    assert.ok(mock.messagesCalls.length > 0)
  } finally {
    await sidecar.close()
    await mock.close()
  }
})

test("anthropic dispatch streams a real assistant reply + success result", async () => {
  const mock = startMockAnthropic({ chunks: ["PONG"] })
  await mock.listen()
  const sidecar = spawnSidecar({ baseUrl: mock.baseUrl })

  try {
    await sidecar.waitFor((m) => m.type === "ready", { timeoutMs: 15_000, label: "ready" })

    sidecar.send({
      type: "send",
      sessionId: "live-1",
      prompt: "Reply with the single word PONG.",
      options: { modelParams: { maxOutputTokens: 1234, temperature: 0.27 } },
    })

    const assistant = await sidecar.waitFor(
      (m) => m.type === "event" && m.event?.type === "assistant",
      { label: "assistant" }
    )
    const result = await sidecar.waitFor((m) => m.type === "event" && m.event?.type === "result", {
      label: "result",
    })

    // Real SDK shape: assistant message carries content blocks the renderer
    // adapter folds into bubbles. Assert the text round-tripped from the mock.
    assert.match(assistantText(assistant), /PONG/, "assistant text should contain the mock reply")

    // Real terminal frame the adapter keys "session settled" off of.
    assert.equal((result.event as { subtype: string }).subtype, "success")
    assert.equal((result.event as { is_error: boolean }).is_error, false)

    // Proves the turn hit the mock — NOT api.anthropic.com — so the test is
    // hermetic and the base-URL enabler actually reaches the SDK.
    assert.ok(mock.messagesCalls.length >= 1, "mock /v1/messages was called at least once")
    // The user's prompt must be present in the request the SDK sent upstream.
    const lastReq = mock.messagesCalls.find((body) =>
      JSON.stringify(body.messages).includes("PONG")
    )
    assert.equal(lastReq?.max_tokens, 1234)
    assert.equal(lastReq?.temperature, undefined)
    assert.ok(
      sidecar.events.some(
        (m) => m.type === "sdk_option_warning" && String(m.message).includes("temperature")
      )
    )
    const flat = JSON.stringify(lastReq?.messages ?? [])
    assert.match(flat, /PONG/, "request to upstream should carry the user prompt")
  } finally {
    await sidecar.close()
    await mock.close()
  }
})

test("anthropic dispatch reports a session id for the turn", async () => {
  const mock = startMockAnthropic({ chunks: ["ok"] })
  await mock.listen()
  const sidecar = spawnSidecar({ baseUrl: mock.baseUrl })

  try {
    await sidecar.waitFor((m) => m.type === "ready", { timeoutMs: 15_000, label: "ready" })
    sidecar.send({ type: "send", sessionId: "live-2", prompt: "hello" })
    // The renderer captures this to thread `resume` into the next turn — its
    // absence breaks multi-turn continuity.
    const sid = await sidecar.waitFor((m) => m.type === "sdk_session_id", {
      label: "sdk_session_id",
    })
    assert.equal(sid.sessionId, "live-2")
    // `sdkSessionId` is what the renderer threads back as `resume` next turn.
    assert.equal(typeof sid.sdkSessionId, "string")
    assert.ok((sid.sdkSessionId as string).length > 0)
    await sidecar.waitFor((m) => m.type === "event" && m.event?.type === "result", {
      label: "result",
    })
  } finally {
    await sidecar.close()
    await mock.close()
  }
})

test("anthropic dispatch accepts a correlated live steer into the same query", async () => {
  const mock = startMockAnthropic({
    delayMs: 150,
    replyFor: (body) =>
      JSON.stringify(body.messages ?? []).includes("change direction") ? ["STEERED"] : ["FIRST"],
  })
  await mock.listen()
  const sidecar = spawnSidecar({ baseUrl: mock.baseUrl })

  try {
    await sidecar.waitFor((m) => m.type === "ready", { timeoutMs: 15_000, label: "ready" })
    sidecar.send({ type: "send", sessionId: "live-steer", prompt: "start the task" })
    await sidecar.waitFor((m) => m.type === "sdk_session_id", { label: "sdk_session_id" })

    sidecar.send({
      type: "control",
      sessionId: "live-steer",
      requestId: "steer-request-1",
      method: "steer",
      params: { prompt: "change direction", priority: "now" },
    })
    const acknowledged = await sidecar.waitFor(
      (m) => m.type === "control_response" && m.requestId === "steer-request-1",
      { label: "steer_response" }
    )
    assert.equal(acknowledged.ok, true)
    assert.equal((acknowledged.result as { accepted?: boolean })?.accepted, true)

    await sidecar.waitFor((m) => m.type === "session_ended", {
      timeoutMs: 30_000,
      label: "session_ended",
    })
    assert.ok(
      mock.messagesCalls.some((body) =>
        JSON.stringify(body.messages ?? []).includes("change direction")
      ),
      "the accepted steer must reach the live SDK query"
    )
  } finally {
    await sidecar.close()
    await mock.close()
  }
})

test("live harness closes the child before callers remove its working directory", async () => {
  const sidecar = spawnSidecar({ baseUrl: "http://127.0.0.1:1" })
  try {
    await sidecar.waitFor((m) => m.type === "ready")
  } finally {
    await sidecar.close()
  }
  assert.equal(sidecar.child.exitCode, 0)
  assert.equal(sidecar.child.stdout.closed, true)
  await sidecar.close()
})

test("a prepared resume includes prior messages and discards an out-of-date transcript", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "cognia-sdk-resume-"))
  const mock = startMockAnthropic({ chunks: ["PONG"] })
  await mock.listen()
  const host = spawnSidecar({ baseUrl: mock.baseUrl })
  let resumeSessionId: string | undefined
  async function ask(prompt: string, enabled = true) {
    const sinceIndex = host.mark()
    host.send({
      type: "send",
      sessionId: "warm",
      prompt,
      options: {
        cwd,
        toolSurface: "none",
        resumeSessionId,
        claudeAgentSdk: { version: 1, prewarm: { enabled } },
      },
    })
    const frame = await host.waitFor((m) => m.event?.type === "result", { sinceIndex })
    const result = frame.event as { session_id: string; is_error: boolean }
    assert.equal(result.is_error, false)
    if (resumeSessionId) assert.equal(result.session_id, resumeSessionId)
    resumeSessionId = result.session_id
    await host.waitFor((m) => m.type === "turn_settled", { sinceIndex })
    return (message: string) =>
      host.waitFor((m) => m.type === "log" && m.message === message, {
        sinceIndex,
        label: message,
        timeoutMs: 5000,
      })
  }
  try {
    await host.waitFor((m) => m.type === "ready")
    const first = await ask("first prompt")
    await first("Claude SDK resume ready")
    const next = await ask("second prompt")
    await next("Claude SDK prepared resume claimed")
    await next("Claude SDK resume ready")
    await ask("intervening prompt", false)
    const last = await ask("last prompt")
    await last("Claude SDK prepared resume discarded")
    const request = mock.messagesCalls.find((body) =>
      JSON.stringify(body.messages).includes("last prompt")
    )
    assert.ok(request)
    for (const prompt of ["first prompt", "second prompt", "intervening prompt"]) {
      assert.ok(JSON.stringify(request.messages).includes(prompt), prompt)
    }
  } finally {
    await host.close()
    await mock.close()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
})
