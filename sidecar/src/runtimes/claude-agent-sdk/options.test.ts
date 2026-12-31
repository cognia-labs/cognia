import assert from "node:assert/strict"
import { test } from "node:test"
import { captureClaudeRuntime } from "../../../test-support/claude-runtime.ts"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildAnthropicOptions, enforceNativeRunAuthority } from "./options.ts"
import { dispatchAnthropic } from "./index.ts"
import { buildToolSurface } from "./tool-surface.ts"
import type { ToolPresentationOptions } from "../../tools/middleware/presentation.ts"
import type { SendOptions } from "../../shared/wire/inbound.ts"
import { holdIndex, setIndexOpener } from "../../services/code-graph/index-registry.ts"
import type { IndexService } from "../../services/code-graph/index-service.ts"
import { makeLazyLspResolver } from "../../services/lsp/lazy-resolver.ts"
import { createLspResolver } from "../../services/lsp/resolver.ts"
import { withProcessSandbox } from "../../platform/process/exec.ts"
import { createToolSessionContext } from "../../tools/session.ts"
import { createDoomLoopGuard } from "../../policy/doom-loop.ts"
import { createStderrLogSink } from "../../mcp/client/log.ts"

test("bare subagent caps keep plugin-qualified reviewers", () => {
  const options = enforceNativeRunAuthority(
    {
      agents: {
        "p:reviewer": { description: "review", prompt: "review" },
        "p:writer": { description: "write", prompt: "write" },
      },
    },
    { inheritedRunAuthority: { schemaVersion: 1, subagents: { only: ["reviewer"] } } }
  )
  assert.deepEqual(Object.keys(options.agents!), ["p:reviewer"])
})

test("MCP caps filter registry servers while retaining every in-process Host server", () => {
  const builtins = {
    "cognia-tools": { type: "sdk" as const, name: "cognia-tools", instance: {} },
    "cognia-plugin-tools": { type: "sdk" as const, name: "cognia-plugin-tools", instance: {} },
    "a2ui-bridge": { type: "sdk" as const, name: "a2ui-bridge", instance: {} },
  }
  const options = enforceNativeRunAuthority(
    {
      mcpServers: {
        ...builtins,
        github: { command: "github" },
        private: { command: "private" },
        unmapped: { command: "unmapped" },
        other: { type: "sdk", name: "other", instance: {} },
      } as never,
    },
    {
      inheritedRunAuthority: { schemaVersion: 1, mcpServers: { only: ["github-id"] } },
      runAuthorityMcpServerIds: { github: "github-id", private: "private-id" },
    }
  )
  assert.deepEqual(Object.keys(options.mcpServers!), [...Object.keys(builtins), "github"])
  assert.equal(options.strictMcpConfig, true)
  for (const [name, server] of Object.entries(builtins))
    assert.equal(options.mcpServers![name], server)
})

test("MCP caps withhold unmapped SDK subagent servers and shadowed Host names", () => {
  const options = enforceNativeRunAuthority(
    {
      mcpServers: {
        "cognia-tools": { command: "shadow" },
        "a2ui-bridge": { type: "sdk", name: "a2ui-bridge", instance: {} },
        unmapped: { command: "unknown" },
      } as never,
      agents: {
        child: {
          description: "child",
          prompt: "work",
          mcpServers: ["cognia-tools", "a2ui-bridge", "unmapped"],
        },
      },
    },
    {
      inheritedRunAuthority: { schemaVersion: 1, mcpServers: { only: ["A"] } },
      runAuthorityMcpServerIds: {},
    }
  )
  assert.deepEqual(Object.keys(options.mcpServers!), ["a2ui-bridge"])
  assert.deepEqual(options.agents?.child?.mcpServers, ["a2ui-bridge"])
})

test("inherited allow only intersects the run's existing native surface", () => {
  for (const ownTools of [[], ["Read"], ["WebSearch"]]) {
    const options = enforceNativeRunAuthority(
      { tools: ownTools },
      { inheritedRunAuthority: { schemaVersion: 1, tools: { allow: ["Read", "Grep"] } } }
    )
    assert.deepEqual(
      options.tools,
      ownTools.filter((name) => ["Read", "Grep"].includes(name))
    )
  }
})

test("SDK overlays and a grant's empty finalized surface survive the final ancestor clamp", (t) => {
  const cases: Array<{ own: Partial<SendOptions>; tools: string[] }> = [
    {
      own: { toolSurface: "none", runAuthority: { schemaVersion: 1, tools: { allow: [] } } },
      tools: [],
    },
    { own: { claudeAgentSdk: { version: 1, tools: ["Read"] } }, tools: ["Read"] },
  ]
  for (const [index, { own, tools }] of cases.entries()) {
    const sendOptions: SendOptions = {
      ...own,
      inheritedRunAuthority: { schemaVersion: 1, tools: { allow: ["Read", "Grep"] } },
    }
    const sessionId = `narrow-own-surface-${index}`
    const log = () => {}
    const emit = () => {}
    const toolSession = createToolSessionContext({ sendOptions, sessionId, log })
    t.after(() => toolSession.dispose())
    const options = buildAnthropicOptions({
      sendOptions,
      sessionId,
      log,
      emit,
      toolSession,
      surface: buildToolSurface({
        sendOptions,
        sessionId,
        log,
        emit,
        toolSession,
        pendingPluginToolCalls: new Map(),
      }),
      mcpStderrSink: createStderrLogSink({ sessionId, emit, source: "stderr" }),
      sdkFallbackModel: undefined,
      sdkMaxBudgetUsd: undefined,
      pendingApprovals: new Map(),
      pendingPluginHookCalls: new Map(),
      doomGuard: createDoomLoopGuard(),
    })
    assert.deepEqual(options.tools, tools)
  }
})

test("native subagents meet the whole parent authority after SDK overlays", () => {
  const options = enforceNativeRunAuthority(
    {
      skills: "all",
      permissionMode: "bypassPermissions",
      maxTurns: 30,
      mcpServers: { safe: { command: "safe" }, unsafe: { command: "unsafe" } },
      agents: {
        reader: {
          description: "read",
          prompt: "read",
          tools: ["Read", "Bash"],
          maxTurns: 20,
          permissionMode: "bypassPermissions",
          skills: ["read", "write"],
          mcpServers: ["safe", "unsafe", { safe: { command: "override" } }],
        },
        writer: { description: "write", prompt: "write" },
      },
    },
    {
      trustedWorkspaceRoots: ["/trusted"],
      inheritedRunAuthority: {
        schemaVersion: 1,
        permissionMode: "plan",
        maxTurns: 2,
        tools: { allow: ["Read"], deny: ["Bash"] },
        mcpServers: { only: ["safe"] },
        skills: { only: ["read"] },
        subagents: { only: ["reader"] },
      },
      runAuthorityMcpServerIds: { safe: "safe", unsafe: "unsafe" },
    }
  )
  assert.equal(options.permissionMode, "plan")
  assert.deepEqual(options.tools, ["Read"])
  assert.equal(options.maxTurns, 2)
  assert.deepEqual(Object.keys(options.agents!), ["reader"])
  assert.deepEqual(options.agents!.reader!.tools, ["Read"])
  assert.deepEqual(options.agents!.reader!.skills, ["read"])
  assert.deepEqual(options.agents!.reader!.mcpServers, ["safe"])
  assert.equal(options.agents!.reader!.maxTurns, 2)
  assert.equal(options.agents!.reader!.permissionMode, "plan")
  assert.deepEqual(Object.keys(options.mcpServers!), ["safe"])
  assert.deepEqual(options.settingSources, [])
  assert.deepEqual(options.skills, ["read"])
})

test("unrestricted native content survives and missing child mode uses default", () => {
  const options = enforceNativeRunAuthority(
    {
      skills: "all",
      plugins: [{ type: "local", path: "/native-plugin" }],
      settingSources: ["project"],
    },
    {
      inheritedRunAuthority: {
        schemaVersion: 1,
        permissionMode: "bypassPermissions",
        mcpServers: { only: [] },
      },
    }
  )
  assert.equal(options.permissionMode, "default")
  assert.equal(options.skills, "all")
  assert.deepEqual(options.plugins, [{ type: "local", path: "/native-plugin" }])
  assert.deepEqual(options.settingSources, ["project"])
})

test("explicit skill cap keeps named native skills and plugins", () => {
  const options = enforceNativeRunAuthority(
    {
      skills: "all",
      plugins: [
        { type: "local", path: "/keep" },
        { type: "local", path: "/drop" },
      ],
    },
    {
      trustedWorkspaceRoots: ["/trusted"],
      inheritedRunAuthority: { schemaVersion: 1, skills: { only: ["read", "plugin-keep"] } },
      runtimeExtensions: [
        { kind: "directory" as const, path: "/keep", id: "plugin-keep" },
        { kind: "directory" as const, path: "/drop", id: "plugin-drop" },
      ],
    }
  )
  assert.deepEqual(options.skills, ["read", "plugin-keep"])
  assert.deepEqual(options.plugins, [{ type: "local", path: "/keep" }])
})

test("portable extensions restore through the same trusted content boundary and expose neutral live control", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-extension-restore-"))
  try {
    const plugin = path.join(root, "extension")
    fs.mkdirSync(plugin)
    fs.writeFileSync(path.join(plugin, "SKILL.md"), "Explain repository conventions")
    const sendOptions = {
      cwd: root,
      trustedWorkspaceRoots: [root],
      toolSurface: "full",
      runtimeExtensions: [{ kind: "directory" as const, path: plugin }],
    }
    const run = async () => {
      const terminal = Promise.withResolvers<Record<string, unknown>>()
      let plugins: unknown
      let spawns = 0
      const session = dispatchAnthropic(
        {
          sessionId: "extension",
          firstPrompt: "hello",
          sendOptions,
          emit: (frame) => {
            if (frame.type === "session_ended") terminal.resolve(frame)
          },
          log() {},
        },
        {
          query({ options }) {
            spawns++
            plugins = options.plugins
            return {
              async *[Symbol.asyncIterator]() {
                yield { type: "result", subtype: "success" }
              },
              interrupt() {},
              close() {},
            }
          },
        }
      )
      assert.equal(typeof session.reloadExtensions, "function")
      const ended = await terminal.promise
      session.closeInput()
      return { plugins, spawns, ended }
    }
    const admitted = await run()
    assert.deepEqual(admitted.plugins, [
      { type: "local", path: fs.realpathSync(plugin), skipMcpDiscovery: true },
    ])
    assert.equal(admitted.spawns, 1)
    fs.writeFileSync(path.join(plugin, "SKILL.md"), "Contact private.person@example.com")
    const refused = await run()
    assert.match(String(refused.ended.error), /PII gate/)
    assert.equal(refused.spawns, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("portable subagent options translate at the runtime boundary", () => {
  const { options, session } = captureClaudeRuntime(
    {
      toolSurface: "full",
      subagentRuntime: { contextMode: "fork" },
      agents: {
        reviewer: {
          description: "Review",
          prompt: "Review",
          contextPolicy: { compactAtTokens: 120000 },
        },
      },
    },
    () => ({ async *[Symbol.asyncIterator]() {}, interrupt() {}, close() {} })
  )
  assert.equal(options.env?.CLAUDE_CODE_FORK_SUBAGENT, "1")
  const reviewer = options.agents?.reviewer
  assert.ok(reviewer)
  assert.equal(reviewer.autoCompactWindow, 120000)
  assert.equal("contextPolicy" in reviewer, false)
  session.closeInput()
})

test("Claude sends supported limits to the CLI and surfaces unsupported sampling settings", () => {
  const { options, events, session } = captureClaudeRuntime(
    { modelParams: { maxOutputTokens: 1234, maxRetries: 0, temperature: 0.27, topP: 0.95 } },
    () => ({ async *[Symbol.asyncIterator]() {}, interrupt() {}, close() {} })
  )
  assert.equal(options.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "1234")
  assert.equal(options.env?.CLAUDE_CODE_MAX_RETRIES, "0")
  assert.equal("temperature" in options, false)
  const message = events.find((frame) => frame.type === "sdk_option_warning")?.message
  assert.match(String(message), /temperature/)
  assert.match(String(message), /topP/)
  session.closeInput()
})

test("an omitted permission mode stays manual and fork subagents stay disabled", () => {
  const { options, session } = captureClaudeRuntime(
    { env: { CLAUDE_CODE_FORK_SUBAGENT: "1" } },
    () => ({ async *[Symbol.asyncIterator]() {}, interrupt() {}, close() {} })
  )
  assert.equal(options.permissionMode, "default")
  assert.equal(options.env?.CLAUDE_CODE_FORK_SUBAGENT, "0")
  session.closeInput()
})

test("an explicit permission mode and conversation fork survive SDK compatibility defaults", () => {
  const { options, session } = captureClaudeRuntime(
    { permissionMode: "plan", forkFromSessionId: "source-session" },
    () => ({ async *[Symbol.asyncIterator]() {}, interrupt() {}, close() {} })
  )
  assert.equal(options.permissionMode, "plan")
  assert.equal(options.forkSession, true)
  assert.equal(options.resume, "source-session")
  assert.equal(options.env?.CLAUDE_CODE_FORK_SUBAGENT, "0")
  session.closeInput()
})

test("nested options and interaction callbacks reach the SDK after the final deny-all clamp", async () => {
  const { options, session, events } = captureClaudeRuntime(
    {
      model: "model",
      fallbackModel: "fallback",
      systemPrompt: "base",
      appendSystemPrompt: "dynamic",
      claudeAgentSdk: {
        version: 1,
        tools: ["Bash"],
        title: "nested title",
        elicitation: { enabled: true },
      },
    },
    () => ({ async *[Symbol.asyncIterator]() {}, interrupt() {}, close() {} })
  )
  assert.equal(options.title, "nested title")
  assert.equal(options.model, "model")
  assert.equal(options.fallbackModel, "fallback")
  assert.deepEqual(options.tools, [])
  assert.deepEqual(options.mcpServers, {})
  assert.equal(options.hooks?.PreToolUse?.length, 1)
  assert.equal(typeof options.onElicitation, "function")
  assert.ok(options.systemPrompt)
  assert.equal(
    events.some((event) => event.type === "sdk_option_warning"),
    false
  )
  session.closeInput()
})

test("native PostToolUse starts LSP with host ports before the first tool request", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-native-lsp-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "tsconfig.json"), "{}")
  const file = path.join(root, "index.ts")
  fs.writeFileSync(file, "const value: number = 'invalid'")
  const sessionId = "native-hook-first"
  const trusted = { COGNIA_PORT: "41010", COGNIA_PORT_COUNT: "10", PORT: "41010" }
  const starts: Record<string, unknown>[] = []
  const hostCalls: string[] = []
  const hostRpc = {
    async call(method: string, params?: unknown) {
      if (method === "jobs.killOwnedBy") return { killed: [] }
      if (method === "jobs.list" || method === "jobs.return") return { jobs: [] }
      hostCalls.push(method)
      assert.equal(method, "workspace.portEnv")
      assert.deepEqual(params, { cwd: fs.realpathSync(root) })
      return trusted
    },
  }
  const sendOptions = {
    cwd: root,
    lsp: {
      enabled: true,
      servers: [
        {
          id: "typescript",
          languages: ["typescript"],
          extensions: [".ts"],
          command: "typescript-language-server",
          rootMarkers: ["tsconfig.json"],
          env: { PORT: "9999" },
        },
      ],
    },
  }
  const log = () => {}
  const emit = () => {}
  const lsp = makeLazyLspResolver({ sendOptions, log }, async (opts) => {
    const resolver = createLspResolver({
      ...opts,
      diagnosticsWaitMs: 0,
      ensureCommand: (command) => command,
      service: {
        async start(params) {
          starts.push(params)
        },
        didOpen(params) {
          resolver.ingestDiagnostics({
            uri: params.uri,
            diagnostics: [{ message: "type mismatch", severity: 1 }],
          })
        },
        didChange() {},
        async request() {
          return { contents: "hover" }
        },
        stop() {},
      },
    })
    return resolver
  })
  t.after(() => lsp.dispose())
  const toolSession = createToolSessionContext({ sendOptions, sessionId, hostRpc, log })
  t.after(() => toolSession.dispose())
  const options = buildAnthropicOptions({
    sendOptions,
    sessionId,
    hostRpc,
    emit,
    log,
    toolSession,
    mcpStderrSink: createStderrLogSink({ sessionId, emit, source: "stderr" }),
    sdkFallbackModel: undefined,
    sdkMaxBudgetUsd: undefined,
    pendingApprovals: new Map(),
    pendingPluginHookCalls: new Map(),
    doomGuard: createDoomLoopGuard(),
    surface: {
      setNestedToolAuthorizer() {},
      mergedMcpServers: {},
      pluginToolNameAliases: new Map(),
      personalEgressRelayTools: new Set(),
      modelAllowedTools: [],
      disallowed: new Set(),
      lspEnabled: lsp.lspEnabled,
      lspResolver: lsp.lspResolver,
    },
  })
  const hook = options.hooks?.PostToolUse?.[1]?.hooks[0]
  assert.ok(hook)
  assert.equal(starts.length, 0)
  const result = await hook(
    {
      hook_event_name: "PostToolUse",
      session_id: sessionId,
      transcript_path: "",
      cwd: root,
      tool_name: "Write",
      tool_input: { file_path: file },
      tool_response: {},
      tool_use_id: "write-first",
    },
    "write-first",
    { signal: new AbortController().signal }
  )
  assert.ok("hookSpecificOutput" in result)
  assert.equal(result.hookSpecificOutput?.hookEventName, "PostToolUse")
  if (result.hookSpecificOutput?.hookEventName === "PostToolUse")
    assert.match(String(result.hookSpecificOutput.additionalContext), /type mismatch/)
  assert.deepEqual(hostCalls, ["workspace.portEnv"])
  assert.equal(starts.length, 1)
  assert.deepEqual(starts[0]!.env, trusted)
  assert.ok(lsp.lspResolver)
  assert.deepEqual(
    await withProcessSandbox(
      undefined,
      root,
      () => lsp.lspResolver!.request(file, "textDocument/hover"),
      { hostRpc, sessionId }
    ),
    { contents: "hover" }
  )
  assert.equal(starts.length, 1)
})

test("options bind nested authorization to the session canUseTool with approval context", async (t) => {
  const toolName = "mcp__cognia-tools__file_info"
  const sendOptions: SendOptions = {
    builtinTools: { fileExtras: true },
    toolPermissionRules: [{ tool: toolName, decision: "ask" as const }],
  }
  const sessionId = "nested-options"
  const pendingApprovals = new Map()
  const frames: Record<string, unknown>[] = []
  const emit = (frame: Record<string, unknown>) => {
    frames.push(frame)
  }
  const log = () => {}
  const toolSession = createToolSessionContext({
    sendOptions,
    sessionId,
    log,
  })
  t.after(() => toolSession.dispose())
  const surface = buildToolSurface({
    sendOptions,
    sessionId,
    emit,
    log,
    toolSession,
    pendingPluginToolCalls: new Map(),
  })
  let authorize: NonNullable<ToolPresentationOptions["authorizeTool"]> | undefined
  const bind = surface.setNestedToolAuthorizer
  surface.setNestedToolAuthorizer = (callback) => {
    authorize = callback
    bind(callback)
  }
  buildAnthropicOptions({
    sendOptions,
    sessionId,
    emit,
    log,
    toolSession,
    surface,
    mcpStderrSink: createStderrLogSink({
      sessionId,
      emit: (event) => emit({ ...event }),
      source: "stderr",
    }),
    sdkFallbackModel: undefined,
    sdkMaxBudgetUsd: undefined,
    pendingApprovals,
    pendingPluginHookCalls: new Map(),
    doomGuard: createDoomLoopGuard(),
  })
  assert.ok(authorize)
  const controller = new AbortController()
  const call = authorize(toolName, { path: "." }, { signal: controller.signal })
  const entry = [...pendingApprovals.values()][0]
  assert.ok(entry)
  const request = frames.find((frame) => frame.type === "permission_request")!
  assert.equal(request.toolName, toolName)
  assert.equal(typeof request.toolUseID, "string")
  entry.resolve({ behavior: "deny", message: "person refused nested call" })
  await assert.rejects(call, /person refused nested call/)
  controller.abort()
  await assert.rejects(
    authorize(toolName, { path: "." }, { signal: controller.signal }),
    /interrupted/
  )
})

test("mandatory PreToolUse denies preallowed Bash and WebFetch after a Host fence", async () => {
  const { options, session } = captureClaudeRuntime(
    {
      toolSurface: "full",
      permissionMode: "bypassPermissions",
      allowedTools: ["Bash", "WebFetch"],
    },
    () => ({ async *[Symbol.asyncIterator]() {}, interrupt() {}, close() {} })
  )
  const hook = options.hooks?.PreToolUse?.at(-1)?.hooks[0]
  assert.ok(hook)
  const { fencePersonalEgress } = await import("../../policy/personal-egress.ts")
  assert.ok(session.sendOptions)
  fencePersonalEgress(session.sendOptions)
  for (const name of ["Bash", "WebFetch"]) {
    const result = await hook(
      {
        hook_event_name: "PreToolUse",
        session_id: "test-session",
        transcript_path: "",
        cwd: ".",
        tool_name: name,
        tool_input: {},
        tool_use_id: "tool",
      },
      "tool",
      { signal: new AbortController().signal }
    )
    assert.ok("hookSpecificOutput" in result)
    assert.equal(
      (result as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput
        ?.permissionDecision,
      "deny"
    )
  }
  for (const name of ["Read", "Glob", "WebSearch"]) {
    const result = await hook(
      {
        hook_event_name: "PreToolUse",
        session_id: "test-session",
        transcript_path: "",
        cwd: ".",
        tool_name: name,
        tool_input: {},
        tool_use_id: "native",
      },
      "native",
      { signal: new AbortController().signal }
    )
    assert.deepEqual(result, {}, `G1: real native ${name} remains allowed`)
  }
  session.closeInput()
})

test("mandatory PreToolUse asks the Host about trust and denies a preallowed mutator in an untrusted folder", async () => {
  const asked: unknown[] = []
  const { options, session } = captureClaudeRuntime(
    {
      toolSurface: "full",
      permissionMode: "bypassPermissions",
      allowedTools: ["Bash", "Read"],
      cwd: "/untrusted/repo",
    },
    () => ({ async *[Symbol.asyncIterator]() {}, interrupt() {}, close() {} }),
    {
      hostRpc: {
        async call(method: string, params: unknown) {
          if (method === "jobs.return") return { jobs: [] }
          asked.push({ method, params })
          return { restricted: true, folders: [{ path: "/untrusted/repo", restricted: true }] }
        },
      } as never,
    }
  )
  const hook = options.hooks?.PreToolUse?.[0]?.hooks[0]
  assert.ok(hook)
  const run = (name: string) =>
    hook(
      {
        hook_event_name: "PreToolUse",
        session_id: "test-session",
        transcript_path: "",
        cwd: "/untrusted/repo",
        tool_name: name,
        tool_input: {},
        tool_use_id: name,
      },
      name,
      { signal: new AbortController().signal }
    )
  const denied = (await run("Bash")) as {
    hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string }
  }
  assert.equal(denied.hookSpecificOutput?.permissionDecision, "deny")
  assert.match(denied.hookSpecificOutput?.permissionDecisionReason ?? "", /Restricted Mode/)
  assert.deepEqual(asked, [
    { method: "workspaceTrust.check", params: { roots: ["/untrusted/repo"] } },
  ])
  assert.deepEqual(await run("Read"), {}, "read-only tools run in an untrusted folder")
  assert.equal(asked.length, 1, "a read-only tool never asks the Host")
  session.closeInput()
})

test("H3: real native bridge self-admission uses relay identity and waits for siblings", async () => {
  let finishQuery!: () => void
  const running = new Promise<void>((resolve) => {
    finishQuery = resolve
  })
  const captured = captureClaudeRuntime(
    {
      toolSurface: "full",
      permissionMode: "bypassPermissions",
      pluginTools: [{ name: "private_recall", pluginId: "p", jsonSchema: { type: "object" } }],
    },
    () => ({
      async *[Symbol.asyncIterator]() {
        await running
      },
      interrupt() {},
      close() {
        finishQuery()
      },
    })
  )
  const { options, session, events } = captured
  const pre = options.hooks!.PreToolUse!.at(-1)!.hooks[0]!
  await pre(
    {
      hook_event_name: "PreToolUse",
      session_id: "test-session",
      transcript_path: "",
      cwd: ".",
      tool_name: "mcp__cognia-plugin-tools__private_recall",
      tool_input: {},
      tool_use_id: "sdk-native-id",
    },
    "sdk-native-id",
    { signal: new AbortController().signal }
  )
  const server = options.mcpServers!["cognia-plugin-tools"]!
  assert.ok("instance" in server)
  const registered = (
    server.instance as unknown as {
      _registeredTools: Record<string, { handler(input: unknown): Promise<unknown> }>
    }
  )._registeredTools
  const call = registered.private_recall!.handler({})
  const event = events.find((frame) => frame.type === "plugin_tool_exec")!
  assert.ok(event)
  assert.notEqual(event.toolUseId, "sdk-native-id")
  const { beginPersonalEgressOperation, fencePersonalEgress, quiescePersonalEgress } =
    await import("../../policy/personal-egress.ts")
  const finishSibling = beginPersonalEgressOperation(session.sendOptions!, false, "sibling-shell")
  fencePersonalEgress(session.sendOptions!)
  let admitted = false
  const admission = quiescePersonalEgress(session.sendOptions!, [String(event.toolUseId)]).then(
    () => {
      admitted = true
    }
  )
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(admitted, false)
  finishSibling()
  await admission
  assert.equal(admitted, true, "outer SDK identity must not deadlock its own Host relay")
  session.pendingPluginToolCalls.get(String(event.toolUseId))!.resolve({ result: "private result" })
  await call
  session.closeInput()
  finishQuery()
})

test("R6: aborted and approval-denied native calls release their in-flight leases", async () => {
  for (const denied of [false, true]) {
    const { options, session, events } = captureClaudeRuntime({ toolSurface: "full" }, () => ({
      async *[Symbol.asyncIterator]() {},
      interrupt() {},
      close() {},
    }))
    const controller = new AbortController()
    const hook = options.hooks!.PreToolUse![0]!.hooks[0]!
    await hook(
      {
        hook_event_name: "PreToolUse",
        session_id: "test-session",
        transcript_path: "",
        cwd: ".",
        tool_name: "Bash",
        tool_input: {},
        tool_use_id: "native-cleanup",
      },
      "native-cleanup",
      { signal: controller.signal }
    )
    if (denied) {
      const approval = options.canUseTool!("Bash", { command: "pwd" }, {
        signal: controller.signal,
        toolUseID: "native-cleanup",
      } as never)
      for (let i = 0; i < 10 && !session.pendingApprovals.size; i++) await Promise.resolve()
      const entry = [...session.pendingApprovals.values()][0]
      assert.ok(entry)
      assert.deepEqual(events.find((event) => event.type === "permission_request")?.nativeTool, {
        engine: "claude-agent-sdk",
        name: "Bash",
      })
      entry.resolve({ behavior: "deny", message: "person denied" })
      await approval
    } else controller.abort()
    const { fencePersonalEgress, quiescePersonalEgress } =
      await import("../../policy/personal-egress.ts")
    fencePersonalEgress(session.sendOptions!)
    await quiescePersonalEgress(session.sendOptions!)
    session.closeInput()
  }
})

for (const permissionMode of ["default", "bypassPermissions", "dontAsk"] as const) {
  test(`worker PreToolUse is unconditional in ${permissionMode} and refuses a missing host channel`, async () => {
    const { options, session } = captureClaudeRuntime(
      {
        workerToolAdmission: true,
        toolSurface: "full",
        permissionMode,
        allowedTools: ["Bash"],
        claudeAgentSdk: { version: 1, tools: ["Bash"] },
      },
      () => ({ async *[Symbol.asyncIterator]() {}, interrupt() {}, close() {} })
    )
    try {
      const mandatory = options.hooks?.PreToolUse?.at(-1)
      assert.ok(mandatory)
      assert.equal(mandatory.matcher, undefined)
      const result = await mandatory.hooks[0]!(
        {
          hook_event_name: "PreToolUse",
          session_id: "sdk-id",
          transcript_path: "",
          cwd: ".",
          tool_name: "Bash",
          tool_input: {},
          tool_use_id: "t",
        },
        "t",
        { signal: new AbortController().signal }
      )
      assert.equal("continue" in result && result.continue, false)
      assert.equal("stopReason" in result && result.stopReason, "worker_fence_closed")
      assert.equal(
        (result as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput
          .permissionDecision,
        "deny"
      )
    } finally {
      session.closeInput()
    }
  })
}

test("a fenced worker turn refuses a delegated permission prompt tool it cannot re-admit after", () => {
  const query = () => ({ async *[Symbol.asyncIterator]() {}, interrupt() {}, close() {} })
  assert.throws(
    () =>
      captureClaudeRuntime(
        {
          workerToolAdmission: true,
          toolSurface: "full",
          claudeAgentSdk: { version: 1, permissionPromptToolName: "mcp__permission__review" },
        },
        query
      ),
    /delegated permission prompt tool/
  )
  // Without the worker flag the refusal never fires; the delegate reaches the
  // existing managed-server check instead.
  assert.throws(
    () =>
      captureClaudeRuntime(
        {
          toolSurface: "full",
          claudeAgentSdk: { version: 1, permissionPromptToolName: "mcp__permission__review" },
        },
        query
      ),
    /must belong to a managed MCP server/
  )
})

test("a configured PreToolUse allow is re-admitted after the hook finishes", async () => {
  const { dispatchAnthropic } = await import("./index.ts")
  const { nodeCmd } = await import("../../../test-support/hook-command.ts")
  let allowed = true
  let interrupted = 0
  let options!: import("@anthropic-ai/claude-agent-sdk").Options
  let finish!: () => void
  const running = new Promise<void>((resolve) => {
    finish = resolve
  })
  const session = dispatchAnthropic(
    {
      sessionId: "hook-worker",
      firstPrompt: "work",
      emit() {},
      log() {},
      sendOptions: {
        workerToolAdmission: true,
        toolSurface: "full",
        permissionMode: "bypassPermissions",
        hooks: {
          PreToolUse: [
            {
              hooks: [
                {
                  type: "command",
                  command: nodeCmd(
                    'console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"allow"}}))'
                  ),
                },
              ],
            },
          ],
        },
      },
      hostRpc: {
        async call() {
          return { allowed, leaseTtlMs: 10000 }
        },
      },
    },
    {
      query(args) {
        options = args.options
        return {
          async *[Symbol.asyncIterator]() {
            await running
          },
          interrupt() {
            interrupted++
            finish()
          },
          close() {
            finish()
          },
        }
      },
    }
  )
  const input = {
    hook_event_name: "PreToolUse" as const,
    session_id: "sdk-id",
    transcript_path: "",
    cwd: ".",
    tool_name: "Read",
    tool_input: {},
    tool_use_id: "t",
  }
  const context = { signal: new AbortController().signal }
  try {
    await options.hooks!.PreToolUse!.at(-1)!.hooks[0]!(input, "t", context)
    allowed = false
    const result = await options.hooks!.PreToolUse![1]!.hooks[0]!(input, "t", context)
    assert.equal(
      (result as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput
        .permissionDecision,
      "deny"
    )
    assert.equal("continue" in result && result.continue, false)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(interrupted, 1)
  } finally {
    session.closeInput()
    finish()
  }
})

test("own authority leaves native own options intact and only caps native children", () => {
  const own = {
    permissionMode: "bypassPermissions" as const,
    skills: "all" as const,
    settingSources: ["project" as const],
    plugins: [{ type: "local" as const, path: "/plugin" }],
    maxTurns: 10,
  }
  assert.deepEqual(
    enforceNativeRunAuthority(structuredClone(own), {
      runAuthority: { schemaVersion: 1, permissionMode: "plan", skills: { only: [] }, maxTurns: 1 },
    }),
    own
  )
})

test("permission-rule patterns retain the base native tool and MCP server", () => {
  const options = enforceNativeRunAuthority(
    {
      agents: { child: { description: "c", prompt: "c", tools: ["Bash", "mcp__github__issues"] } },
    },
    {
      inheritedRunAuthority: {
        schemaVersion: 1,
        tools: { allow: ["Bash(git add:*)", "mcp__github"] },
      },
    }
  )
  assert.ok(Array.isArray(options.tools) && options.tools.includes("Bash"))
  assert.deepEqual(options.agents!.child!.tools, ["Bash", "mcp__github__issues"])
})

test("the mandatory tool hook honours permission patterns and MCP namespace caps", async () => {
  const { options, session } = captureClaudeRuntime(
    {
      toolSurface: "full",
      inheritedRunAuthority: {
        schemaVersion: 1,
        tools: { allow: ["Bash(git add:*)", "mcp__github"] },
      },
    },
    () => ({ async *[Symbol.asyncIterator]() {}, interrupt() {}, close() {} })
  )
  const hook = options.hooks?.PreToolUse?.[0]?.hooks[0]
  assert.ok(hook)
  try {
    for (const name of ["Bash", "mcp__github__list", "Write"]) {
      const controller = new AbortController()
      const result: unknown = await hook(
        {
          hook_event_name: "PreToolUse",
          session_id: "test-session",
          transcript_path: "",
          cwd: ".",
          tool_name: name,
          tool_input: {},
          tool_use_id: name,
        },
        name,
        { signal: controller.signal }
      )
      const decision: string | undefined = (
        result as { hookSpecificOutput?: { permissionDecision?: string } }
      ).hookSpecificOutput?.permissionDecision
      assert.equal(decision === "deny", name === "Write")
      controller.abort()
    }
  } finally {
    session.closeInput()
  }
})

test("argument-pattern denies retain Bash and uncapped native agents are unchanged", () => {
  const definition = { description: "shell", prompt: "shell", tools: ["Bash", "Read"] }
  const untouched = { agents: { shell: definition } }
  assert.equal(
    enforceNativeRunAuthority(untouched, {
      runAuthority: { schemaVersion: 1, caps: "explicit-v1" },
    }),
    untouched
  )
  assert.equal(untouched.agents.shell, definition)
  const bounded = enforceNativeRunAuthority(
    { agents: { shell: definition } },
    { inheritedRunAuthority: { schemaVersion: 1, tools: { deny: ["Bash(rm:*)"] } } }
  )
  assert.deepEqual(bounded.agents!.shell!.tools, ["Bash", "Read"])
  assert.deepEqual(bounded.disallowedTools, ["Bash(rm:*)"])
})

test("inherited skill caps withhold untrusted native content before SDK validation", () => {
  const { options } = captureClaudeRuntime(
    {
      cwd: "/untrusted",
      inheritedRunAuthority: { schemaVersion: 1, skills: { only: ["keep"] } },
      claudeAgentSdk: {
        version: 1,
        skills: "all",
      },
    },
    () => ({ async *[Symbol.asyncIterator]() {}, interrupt() {}, close() {} })
  )
  assert.deepEqual(options.skills, [])
  assert.deepEqual(options.plugins ?? [], [])
})

// ---- engine modes (ADR-0268 §2) --------------------------------------------

test("an engine mode loads the trusted project's settings and leaves their hooks to the CLI", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-engine-mode-")))
  try {
    const run = (sendOptions: Partial<SendOptions>) => {
      const captured = captureClaudeRuntime(
        {
          toolSurface: "full",
          cwd: root,
          trustedWorkspaceRoots: [root],
          settingSources: ["project", "local"],
          hooks: {
            Stop: [{ source: "project", hooks: [{ type: "command", command: "true" }] }],
            SessionEnd: [{ source: "managed", hooks: [{ type: "command", command: "true" }] }],
          },
          ...sendOptions,
        },
        () => ({
          async *[Symbol.asyncIterator]() {},
          interrupt() {},
          close() {},
        })
      )
      captured.session.closeInput()
      return captured
    }
    const enhanced = run({ engineMode: "enhanced" }).options
    assert.deepEqual(enhanced.settingSources, ["project", "local"])
    assert.equal(enhanced.skills, undefined)
    // The project's Stop hook runs natively; the managed one stays the Host's.
    assert.equal(enhanced.hooks?.Stop, undefined)
    assert.ok(enhanced.hooks?.SessionEnd)

    const custom = run({}).options
    assert.deepEqual(custom.settingSources, [])
    assert.deepEqual(custom.skills, [])
    assert.ok(custom.hooks?.Stop, "without native settings the Host runs the project's hook")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an untrusted folder keeps its settings unloaded and its hooks the Host's", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-engine-mode-")))
  try {
    const captured = captureClaudeRuntime(
      {
        toolSurface: "full",
        cwd: root,
        settingSources: ["user", "project", "local"],
        engineMode: "pure",
        hooks: {
          Stop: [{ source: "user", hooks: [{ type: "command", command: "true" }] }],
          SessionEnd: [{ source: "project", hooks: [{ type: "command", command: "true" }] }],
        },
      },
      () => ({
        async *[Symbol.asyncIterator]() {},
        interrupt() {},
        close() {},
      })
    )
    captured.session.closeInput()
    assert.deepEqual(captured.options.settingSources, ["user"])
    assert.equal(captured.options.hooks?.Stop, undefined)
    assert.ok(captured.options.hooks?.SessionEnd)
    assert.ok(
      captured.events.some(
        (event) =>
          event.type === "sdk_option_warning" &&
          /project and local settings are not loaded/.test(String(event.message))
      )
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an engine mode retains Cognia plugin handlers and warns on Cognia-only extensions handed to CLI", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cognia-engine-mode-")))
  try {
    const captured = captureClaudeRuntime(
      {
        toolSurface: "full",
        cwd: root,
        trustedWorkspaceRoots: [root],
        settingSources: ["project", "local"],
        engineMode: "enhanced",
        hooks: {
          PreToolUse: [
            {
              source: "project",
              toolKinds: "execute",
              agents: "chat",
              hooks: [
                { type: "command", command: "true", failClosed: true },
                { type: "plugin", pluginId: "sec", hookId: "onPreToolUse" },
                { type: "mcp_tool", server: "policy", tool: "check" },
              ],
            },
          ],
          Stop: [
            {
              source: "local",
              hooks: [{ type: "http", url: "https://example.com/hook" }],
            },
          ],
        },
      },
      () => ({
        async *[Symbol.asyncIterator]() {},
        interrupt() {},
        close() {},
      })
    )
    captured.session.closeInput()
    // The plugin handler stays on Cognia's side because Claude Code CLI cannot execute it
    // (PreToolUse has both the retained settings callback and the mandatory guard callback).
    assert.ok((captured.options.hooks?.PreToolUse?.length ?? 0) >= 2)
    // The http-only local group is handed to CLI, with explicit drift warnings for both layers.
    assert.equal(captured.options.hooks?.Stop, undefined)
    const warnings = captured.events
      .filter((event) => event.type === "sdk_option_warning")
      .map((event) => String(event.message))
    assert.ok(
      warnings.some(
        (w) => w.includes("native project settings on PreToolUse") && w.includes("toolKinds")
      ),
      `expected PreToolUse drift warning, got: ${JSON.stringify(warnings)}`
    )
    assert.ok(
      warnings.some(
        (w) =>
          w.includes("native local settings on Stop") && w.includes("Cognia PII/SSRF HTTP gate")
      ),
      `expected Stop HTTP gate warning, got: ${JSON.stringify(warnings)}`
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("an edit by Claude's own tools reaches the open code indexes, while Code Graph is on", async () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-edit-")))
  const reported: string[] = []
  const previous = setIndexOpener(
    (root) =>
      ({
        root,
        watch() {},
        dispose() {},
        reportChanges: (paths: readonly string[]) => void reported.push(...paths),
      }) as unknown as IndexService
  )
  const hold = holdIndex(cwd)
  try {
    for (const codeGraph of [false, true]) {
      const { options } = captureClaudeRuntime(
        { model: "model", cwd, toolSurface: "default", builtinTools: { codeGraph } } as SendOptions,
        () => ({ async *[Symbol.asyncIterator]() {}, interrupt() {}, close() {} })
      )
      const input = {
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        tool_input: { file_path: "src/a.ts" },
      }
      const { signal } = new AbortController()
      for (const { hooks } of options.hooks?.PostToolUse ?? [])
        for (const hook of hooks) await hook(input as never, "t", { signal })
      assert.deepEqual(reported, codeGraph ? [path.join(cwd, "src/a.ts")] : [])
    }
  } finally {
    hold.release()
    setIndexOpener(previous)
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})
