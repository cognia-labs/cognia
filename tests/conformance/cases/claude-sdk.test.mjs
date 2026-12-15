// Direct leg against the installed SDK and CLI. Keep the wire, transcript and
// upstream assertions here, separate from the scenario registry's identity.
import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createConformanceServer } from "../anthropic-server/server.mjs"
import { toolUseFrames } from "../anthropic-server/sse.mjs"
import { SCENARIOS } from "../anthropic-server/scenarios/index.mjs"
import { spawnSidecar } from "../harness/sidecar-process.mjs"

async function fixture(t, id) {
  const cwd = mkdtempSync(join(tmpdir(), "cognia-sdk-conformance-"))
  const scenario = SCENARIOS[id]()
  if (id === "sdk-structured-session") {
    scenario.steps.unshift({
      matches: ({ body }) =>
        body.stream &&
        JSON.stringify(body.messages).includes("CHECKPOINT_WRITE") &&
        !JSON.stringify(body.messages).includes("tool_result"),
      respond: ({ hit }) => ({
        sseFrames: toolUseFrames({
          messageId: `msg_checkpoint_${hit}`,
          model: "claude-opus-4-8",
          tools: [
            {
              id: "toolu_checkpoint",
              name: "Write",
              inputJson: JSON.stringify({
                file_path: join(cwd, "created.txt"),
                content: "changed",
              }),
            },
          ],
        }),
      }),
    })
  }
  const release = Promise.withResolvers()
  for (const step of scenario.steps) {
    const respond = step.respond
    step.respond = (ctx) => {
      const plan = respond(ctx)
      if (JSON.stringify(ctx.body.messages).includes("WAIT_FOR_CONTROLS"))
        plan.waitFor = release.promise
      return plan
    }
  }
  const { server, baseUrl } = await createConformanceServer(scenario)
  const host = spawnSidecar({ baseUrl })
  t.after(async () => {
    release.resolve()
    await host.close()
    await server.close()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
  })
  await host.waitFor((m) => m.type === "ready")
  function send(sessionId, options, prompt = id) {
    const sinceIndex = host.mark()
    host.send({
      type: "send",
      sessionId,
      prompt,
      options: { cwd, model: "claude-opus-4-8", maxTurns: 4, ...options },
    })
    return async (predicate) => host.waitFor(predicate, { sinceIndex, label: sessionId })
  }
  async function control(method, params = {}) {
    const sinceIndex = host.mark()
    host.send({ type: "control", sessionId: id, requestId: method, method, params })
    const response = await host.waitFor(
      (m) => m.type === "control_response" && m.requestId === method,
      { label: method, sinceIndex }
    )
    assert.equal(response.ok, true, `${method}: ${response.error ?? ""}`)
    return response.result
  }
  return { host, cwd, send, control, server, release: release.resolve }
}

async function trustFixtureWorkspace(wait, host, cwd) {
  const trust = await wait((m) => m.type === "host_rpc" && m.method === "workspaceTrust.check")
  assert.deepEqual(trust.params.roots, [cwd])
  host.send({
    type: "host_rpc_result",
    rpcId: trust.rpcId,
    ok: true,
    result: { restricted: false, folders: [{ path: cwd, restricted: false }] },
  })
}

const result = (m) => m.event?.type === "result"

test("sdk-structured-session returns the schema value and mirrors the transcript to the Host", async (t) => {
  const id = "sdk-structured-session"
  const { host, send } = await fixture(t, id)
  let cursor = host.mark()
  const wait = send(id, {
    claudeAgentSdk: {
      version: 1,
      outputFormat: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: { result: { type: "integer" } },
          required: ["result"],
          additionalProperties: false,
        },
      },
      sessionStore: { backend: "host-sqlite", flush: "eager" },
    },
  })
  // Stand in for the Rust host only at its storage boundary.
  const entries = []
  while (true) {
    const frame = await host.waitFor(() => true, { sinceIndex: cursor++, label: "mirror frame" })
    if (frame.type === "turn_settled") break
    if (frame.type !== "host_rpc") continue
    assert.ok(
      ["sessionStore.append", "sessionStore.readSummary", "sessionStore.writeSummary"].includes(
        frame.method
      ),
      frame.method
    )
    const batch = frame.params.entries ?? []
    if (frame.method === "sessionStore.append") entries.push(...batch)
    host.send({
      type: "host_rpc_result",
      rpcId: frame.rpcId,
      ok: true,
      result: { ok: true, inserted: batch.length },
    })
  }
  const { event } = await wait(result)
  assert.equal(event.is_error, false)
  assert.deepEqual(event.structured_output, { result: 7 })
  assert.match(JSON.stringify(entries), /sdk-structured-session/)
  assert.match(JSON.stringify(entries), /StructuredOutput/)
})

test("sdk-structured-session can inspect a stored turn and compact that same native session", async (t) => {
  const id = "sdk-structured-session"
  const { send, host, cwd } = await fixture(t, id)
  const first = send(id, { toolSurface: "none" }, "remember the previous instruction")
  const { event } = await first(result)
  assert.equal(event.is_error, false)
  await first((m) => m.type === "turn_settled")
  host.send({
    type: "session_api",
    requestId: "messages",
    method: "getSessionMessages",
    params: { sessionId: event.session_id, dir: cwd, limit: 1, offset: 0 },
  })
  const page = await first((m) => m.type === "session_api_response" && m.requestId === "messages")
  assert.equal(page.ok, true, page.error)
  assert.equal(page.result.length, 1)
  assert.match(JSON.stringify(page.result[0].message.content), /remember the previous instruction/)
  const command = send(id, { toolSurface: "none", resumeSessionId: event.session_id }, "/compact")
  await command((m) => m.event?.subtype === "compact_boundary")
  const { event: compacted } = await command(result)
  assert.equal(compacted.session_id, event.session_id)
  assert.equal(compacted.is_error, false)
})

test("sdk-structured-session replays a checkpoint UUID accepted by rewind dry run", async (t) => {
  const id = "sdk-structured-session"
  const { send, control, release } = await fixture(t, id)
  const wait = send(
    id,
    { claudeAgentSdk: { version: 1, enableFileCheckpointing: true } },
    "WAIT_FOR_CONTROLS"
  )
  const { event: user } = await wait(
    (m) => m.event?.type === "user" && m.event.message?.content === "WAIT_FOR_CONTROLS"
  )
  assert.ok(user.uuid)
  const dryRun = await control("rewindFiles", {
    userMessageId: user.uuid,
    options: { dryRun: true },
  })
  assert.equal(dryRun.canRewind, true)
  assert.deepEqual(dryRun.filesChanged, [])
  release()
  assert.equal((await wait(result)).event.is_error, false)
})

test("sdk-structured-session previews and rewinds a file written before retirement", async (t) => {
  const id = "sdk-structured-session"
  const { host, cwd, send, control, server } = await fixture(t, id)
  const wait = send(
    id,
    {
      claudeAgentSdk: { version: 1, enableFileCheckpointing: true },
      permissionMode: "acceptEdits",
      allowedTools: ["Write"],
    },
    "CHECKPOINT_WRITE"
  )
  const { event: user } = await wait((m) => m.event?.type === "user" && m.event.isReplay)
  await trustFixtureWorkspace(wait, host, cwd)
  await wait((m) => m.type === "turn_settled")
  const path = join(cwd, "created.txt")
  assert.equal(readFileSync(path, "utf8"), "changed")
  const calls = server.hits.length
  const preview = await control("rewindFiles", {
    userMessageId: user.uuid,
    options: { dryRun: true },
  })
  assert.equal(preview.canRewind, true)
  assert.ok(preview.filesChanged.some((file) => file.endsWith("created.txt")))
  assert.equal(readFileSync(path, "utf8"), "changed")
  const restored = await control("rewindFiles", {
    userMessageId: user.uuid,
    options: { dryRun: false },
  })
  assert.equal(restored.canRewind, true)
  assert.equal(existsSync(path), false)
  // Starting the CLI may check the endpoint. Neither operation needs a model call.
  assert.deepEqual(
    server.hits
      .slice(calls)
      .filter((hit) => !hit.probe)
      .map((hit) => hit.path),
    []
  )
})

test("sdk-input-extension runs the configured user prompt hook", async (t) => {
  const id = "sdk-input-extension"
  const { host, cwd, send } = await fixture(t, id)
  const wait = send(id, {
    hooks: {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: `node -e "require('fs').writeFileSync('hook-marker.txt','hooked')"`,
            },
          ],
        },
      ],
    },
  })
  await trustFixtureWorkspace(wait, host, cwd)
  assert.equal((await wait(result)).event.is_error, false)
  assert.equal(readFileSync(join(cwd, "hook-marker.txt"), "utf8"), "hooked")
})

test("sdk-runtime-management exposes the admitted plugin, project skill, agent and dynamic controls", async (t) => {
  const id = "sdk-runtime-management"
  const { cwd, send, control, release } = await fixture(t, id)
  const plugin = join(cwd, "plugin")
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true })
  writeFileSync(
    join(plugin, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "fixture", version: "1.0.0" })
  )
  mkdirSync(join(plugin, "commands"))
  writeFileSync(join(plugin, "commands", "review.md"), "Review the change.")
  const skill = join(cwd, ".claude", "skills", "skeptic")
  mkdirSync(skill, { recursive: true })
  writeFileSync(
    join(skill, "SKILL.md"),
    "---\nname: skeptic\ndescription: check assumptions\n---\nReview assumptions."
  )
  const wait = send(
    id,
    {
      trustedWorkspaceRoots: [cwd],
      claudeAgentSdk: { version: 1, skills: "all" },
      runtimeExtensions: [{ kind: "directory", path: plugin }],
      subagentRuntime: { contextMode: "fork" },
      toolPermissionRules: [{ tool: "mcp__notes__write", decision: "deny" }],
      agents: {
        critic: {
          description: "review",
          prompt: "Review assumptions.",
          contextPolicy: { compactAtTokens: 120000 },
        },
      },
    },
    "WAIT_FOR_CONTROLS"
  )
  const { event: init } = await wait((m) => m.event?.subtype === "init")
  assert.ok(init.skills.includes("skeptic"))
  assert.ok(init.plugins.some((p) => p.name === "fixture"))
  assert.ok((await control("supportedCommands")).some((cmd) => cmd.name === "fixture:review"))
  assert.ok((await control("supportedAgents")).some((agent) => agent.name === "critic"))
  assert.equal((await control("reloadExtensions")).disposition, "applied")
  assert.equal(await control("backgroundTasks"), true)
  const dynamic = await control("setMcpServers", { servers: {} })
  assert.deepEqual(dynamic.errors, {})
  assert.ok(dynamic.removed.includes("a2ui-bridge"))
  release()
  assert.equal((await wait(result)).event.is_error, false)
})

test("sdk-host-lifecycle claims a real parked CLI and records a child model span", async (t) => {
  const id = "sdk-host-lifecycle"
  const { send } = await fixture(t, id)
  const traceparent = "00-11111111111111111111111111111111-2222222222222222-01"
  const options = {
    toolSurface: "none",
    claudeAgentSdk: { version: 1, prewarm: { enabled: true } },
    traceparent,
  }
  const first = send(id, options)
  const before = await first(result)
  assert.equal(before.event.is_error, false)
  await first((m) => m.type === "turn_settled")
  await first((m) => m.type === "log" && m.message === "Claude SDK prewarm ready")
  const second = send("next", options)
  const after = await second(result)
  assert.equal(after.event.is_error, false)
  assert.notEqual(after.event.session_id, before.event.session_id)
  await second((m) => m.type === "log" && m.message === "Claude SDK prewarm claim confirmed")
  const child = await second((m) => m.type === "agent_trace_span" && m.name === "gen_ai.chat")
  assert.equal(child.traceparent, traceparent)
  assert.equal(child.sessionId, "next")
})

test("sdk-runtime-management rejects each request exceeding the frozen capabilities", async (t) => {
  const { send } = await fixture(t, "sdk-runtime-management")
  for (const [capability, option] of Object.entries({
    "subagents.context-fork": { subagentRuntime: { contextMode: "fork" } },
    "subagents.auto-compaction": {
      agents: {
        critic: {
          description: "Review",
          prompt: "Review assumptions",
          contextPolicy: { compactAtTokens: 120000 },
        },
      },
    },
    "tools.permission-policy": {
      toolPermissionRules: [{ tool: "mcp__notes__write", decision: "deny" }],
    },
  })) {
    const wait = send(capability, {
      ...option,
      execution: {
        runtimeAdapter: "claude-agent-sdk",
        hostRef: "conformance",
        route: { kind: "direct" },
        capabilities: { effective: [] },
      },
    })
    const error = await wait((m) => m.type === "capability_error" || m.type === "executor_started")
    assert.equal(error.type, "capability_error")
    assert.equal(error.capability, capability)
  }
})
