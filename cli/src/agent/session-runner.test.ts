/**
 * @jest-environment node
 */
// Pass-through: lets a test read what each turn publishes to its subagents.
jest.mock("./turn-dispatch", () => {
  const actual = jest.requireActual("./turn-dispatch")
  return {
    ...actual,
    registerTurnSubagentContext: jest.fn(actual.registerTurnSubagentContext),
  }
})
jest.mock("./configured-plugin-tool-handle", () => ({
  makeConfiguredCliPluginToolHandle: jest.fn(() => jest.fn(async () => ({ result: "ok" }))),
}))
jest.mock("@/lib/db/skills", () => {
  const actual = jest.requireActual<typeof import("@/lib/db/skills")>("@/lib/db/skills")
  return { ...actual, listSkillsByIds: jest.fn(actual.listSkillsByIds) }
})

jest.mock("../plugin/plugin-tool-dispatch", () => ({
  subscribePluginToolDispatch: jest.fn(async () => () => undefined),
}))
// Session lifecycle tests inject tool manifests/options separately. Starting
// the real plugin servers here leaks their process handles across test cases.
jest.mock("../plugin/plugin-runtime", () => ({
  ensurePluginRuntime: jest.fn(async () => undefined),
}))
jest.mock("./personal-history", () => {
  const actual = jest.requireActual("./personal-history")
  return { ...actual, prepareCliPersonalHistory: jest.fn(actual.prepareCliPersonalHistory) }
})

import {
  applyTurnTrace,
  createAgentSession,
  withCliAutoApprovedTools,
  withCliDisabledMcpTools,
  CLI_AUTO_APPROVED_TOOLS,
  type AttachmentSummary,
} from "./session-runner"
import type { SendOptions } from "@cognia/agent-config-types"
import {
  personalVisibilityDigest,
  withholdForReaders,
} from "@cognia/plugin-contract/types/execution/personal-visibility"
import type { PrincipalRefV1 } from "@cognia/plugin-contract/types/execution/acting-identity"
import { createPermissionGate } from "./permission-gate"
import {
  appendTranscript,
  createTransientTranscriptFs,
  readTranscript,
  sessionTranscriptPath,
  type TranscriptFs,
} from "./transcript"
import fs from "node:fs"
import { PassThrough } from "node:stream"
import os from "node:os"
import path from "node:path"
import { prepareCliPersonalHistory } from "./personal-history"
import { cutTranscript } from "./transcript-cut"
import { DEFAULT_RESOLVED_CONFIG, type ResolvedConfig } from "../config/schema"
import { DEFAULT_BUILTIN_TOOLS } from "@cognia/agent-config-types"
import type { SidecarBootstrap } from "../runtime/bootstrap"
import { acquireCliSidecar, type SidecarLeaseOptions } from "../runtime/shared-sidecar"
import { StdioTransport } from "../runtime/stdio-transport"
import {
  RunAndCaptureError,
  type RunAndCaptureResult,
} from "@/lib/ai/agent/execution/capture-types"
import type { AgentEventEnvelope } from "@cognia/agent-config-types/agent-execution"
import { getCliSubagentContext } from "./subagent-dispatch"
import { DISPATCH_AGENT_TOOL_NAME } from "@/lib/ai/agent/execution/delegation/dispatch-agent-tool"
import type { AgentSummary } from "./discover-agents"
import { CliDbSnapshotError } from "../db/bootstrap"
import { readToolHostStatus } from "./tool-host/status"
import { loadSkillResourceForSession } from "@/lib/skills/runtime-loader"

const subagent = (id: string): AgentSummary => ({
  id,
  name: id,
  description: `${id} agent`,
  def: { id, name: id, description: `${id} agent`, prompt: `p-${id}` },
})

const HOME = "/home/u/.cognia"

function cfg(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    ...DEFAULT_RESOLVED_CONFIG,
    builtinTools: { ...DEFAULT_BUILTIN_TOOLS },
    providers: { anthropic: { apiKey: "sk" } },
    cwd: "/work",
    model: "claude-x",
    ...overrides,
  }
}

function memFs() {
  const files = new Map<string, string>()
  const fsx: TranscriptFs = {
    append: (p, line) => files.set(p, (files.get(p) ?? "") + line),
    read: (p) => (files.has(p) ? files.get(p)! : null),
    mkdirp: () => undefined,
  }
  return { fsx, files }
}

function result(text: string): RunAndCaptureResult {
  return { text, messageId: "m", a2uiSurfaces: {}, a2uiSurfaceOrder: [] }
}

describe("withCliAutoApprovedTools", () => {
  it("auto-approves the full read-only surface but never mutating/side-effecting tools", () => {
    const out = withCliAutoApprovedTools({} as SendOptions)
    for (const t of CLI_AUTO_APPROVED_TOOLS) {
      expect(out.suppressApprovalForTools).toContain(t)
    }
    // Derived from the risk model, so it spans every category's read-only tools,
    // not just the core four.
    for (const t of [
      "mcp__cognia-tools__ls",
      "mcp__cognia-tools__read",
      "mcp__cognia-tools__grep",
      "mcp__cognia-tools__glob",
      "mcp__cognia-tools__git_status",
      "mcp__cognia-tools__git_diff",
      "mcp__cognia-tools__lsp_hover",
      "mcp__cognia-tools__list_processes",
      "mcp__cognia-tools__file_info",
      "mcp__cognia-tools__TodoWrite",
      "mcp__cognia-tools__terminal_repl_read",
    ]) {
      expect(out.suppressApprovalForTools).toContain(t)
    }
    // Mutating / side-effecting tools (requiresApproval: true) must NOT be here.
    for (const t of [
      "mcp__cognia-tools__write",
      "mcp__cognia-tools__edit",
      "mcp__cognia-tools__multi_edit",
      "mcp__cognia-tools__bash",
      "mcp__cognia-tools__file_move",
      "mcp__cognia-tools__directory_delete",
      "mcp__cognia-tools__start_process",
      "mcp__cognia-tools__shell_execute_advanced",
      "mcp__cognia-tools__terminal_repl_spawn",
    ]) {
      expect(out.suppressApprovalForTools).not.toContain(t)
    }
  })

  it("preserves and de-dupes any pre-existing suppressions", () => {
    const out = withCliAutoApprovedTools({
      suppressApprovalForTools: ["custom_tool", "mcp__cognia-tools__ls"],
    } as SendOptions)
    expect(out.suppressApprovalForTools).toContain("custom_tool")
    expect(out.suppressApprovalForTools!.filter((t) => t === "mcp__cognia-tools__ls")).toHaveLength(
      1
    )
  })

  it("keeps persisted grants out of cached runtime options", () => {
    const out = withCliAutoApprovedTools({} as SendOptions, ["mcp__cognia-tools__bash"])
    // Static read-only defaults remain cached.
    expect(out.suppressApprovalForTools).toContain("mcp__cognia-tools__ls")
    // Mutable persisted grants are checked at each request.
    expect(out.suppressApprovalForTools).not.toContain("mcp__cognia-tools__bash")
  })
})

describe("withCliDisabledMcpTools", () => {
  it("returns the options untouched when no tools are disabled", () => {
    const opts = { disallowedTools: ["existing"] } as SendOptions
    expect(withCliDisabledMcpTools(opts, [])).toBe(opts)
  })

  it("unions disabled MCP tools into disallowedTools, de-duping and preserving", () => {
    const out = withCliDisabledMcpTools({ disallowedTools: ["existing"] } as SendOptions, [
      "mcp__github__create_issue",
      "existing",
    ])
    expect(out.disallowedTools).toContain("existing")
    expect(out.disallowedTools).toContain("mcp__github__create_issue")
    expect(out.disallowedTools!.filter((t) => t === "existing")).toHaveLength(1)
  })

  it("starts a disallowedTools list when the resolver set none", () => {
    const out = withCliDisabledMcpTools({} as SendOptions, ["mcp__brave__search"])
    expect(out.disallowedTools).toEqual(["mcp__brave__search"])
  })
})

describe("createAgentSession", () => {
  it("prepares a cold child transport once without sending or creating parent history", async () => {
    const shutdown = jest.fn(async () => {})
    const bootstrap = jest.fn(async () => ({ transport: {}, shutdown }) as never)
    const capture = jest.fn(async () => result("ok"))
    const transcript = memFs()
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      bootstrap,
      capture,
      transcriptFs: transcript.fsx,
      loadPluginRuntime: async () => undefined,
      ensureDb: async () => undefined,
      resolveSkillIds: () => [],
      primePromptOverrides: async () => ({}),
      resolveOptions: async () => ({ provider: "anthropic", model: "m" }) as never,
    })
    try {
      await session.prepareForSubagent!()
      await session.prepareForSubagent!()
      expect(bootstrap).toHaveBeenCalledTimes(1)
      expect(capture).not.toHaveBeenCalled()
      expect(transcript.files.size).toBe(0)
      expect(session.isLive!()).toBe(false)
      await session.send("first main turn", { gate: createPermissionGate({ yes: true }) })
      expect(bootstrap).toHaveBeenCalledTimes(1)
      expect(session.isLive!()).toBe(true)
    } finally {
      await session.close()
    }
    expect(shutdown).toHaveBeenCalledTimes(1)
  })
  it.each([false, true])(
    "coalesces cold preparations and owns shutdown when closed during bootstrap: %s",
    async (closeDuringBootstrap) => {
      let finish!: (value: SidecarBootstrap) => void
      const pending = new Promise<SidecarBootstrap>((resolve) => {
        finish = resolve
      })
      const shutdown = jest.fn(async () => {})
      const bootstrap = jest.fn(() => pending)
      const transcript = memFs()
      const capture = jest.fn(async () => result("ok"))
      const session = createAgentSession({
        config: cfg(),
        home: HOME,
        bootstrap,
        capture,
        transcriptFs: transcript.fsx,
        loadPluginRuntime: async () => undefined,
        ensureDb: async () => undefined,
        resolveSkillIds: () => [],
        primePromptOverrides: async () => ({}),
        resolveOptions: async () => ({ provider: "anthropic", model: "m" }) as never,
      })
      const prepared = Promise.allSettled([
        session.prepareForSubagent!(),
        session.prepareForSubagent!(),
      ])
      while (bootstrap.mock.calls.length === 0)
        await new Promise((resolve) => setImmediate(resolve))
      const closed = closeDuringBootstrap ? session.close() : undefined
      finish({ transport: {} as never, shutdown })
      try {
        const outcomes = await prepared
        expect(outcomes.map((outcome) => outcome.status)).toEqual(
          closeDuringBootstrap ? ["rejected", "rejected"] : ["fulfilled", "fulfilled"]
        )
        expect(bootstrap).toHaveBeenCalledTimes(1)
        expect(capture).not.toHaveBeenCalled()
        expect(transcript.files.size).toBe(0)
        expect(session.isLive!()).toBe(false)
        if (closed) {
          await closed
          await expect(session.prepareForSubagent!()).rejects.toThrow("closed")
        }
      } finally {
        await session.close()
      }
      expect(shutdown).toHaveBeenCalledTimes(1)
    }
  )
  it("a turn that runs out of time leaves the start at once, and closing ends it (P01)", async () => {
    let startSignal: AbortSignal | undefined
    const stopped = jest.fn()
    const bootstrap = jest.fn(
      (_cwd: string, options?: { signal?: AbortSignal }) =>
        new Promise<never>((_, reject) => {
          startSignal = options!.signal
          startSignal!.addEventListener("abort", () => {
            stopped()
            reject(startSignal!.reason)
          })
        })
    )
    const capture = jest.fn(async () => result("ok"))
    const transcript = memFs()
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      bootstrap: bootstrap as never,
      capture,
      transcriptFs: transcript.fsx,
      loadPluginRuntime: async () => undefined,
      ensureDb: async () => undefined,
      resolveSkillIds: () => [],
      primePromptOverrides: async () => ({}),
      resolveOptions: async () => ({ provider: "anthropic", model: "m" }) as never,
    })
    const turn = new AbortController()
    const sent = session.send("hi", {
      gate: createPermissionGate({ yes: true }),
      signal: turn.signal,
    })
    while (bootstrap.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve))
    turn.abort("the turn exceeded its wall-clock deadline")
    await expect(sent).rejects.toMatchObject({ code: "aborted" })
    // The next turn may still want this start; only closing the session ends it.
    expect(stopped).not.toHaveBeenCalled()
    await session.close()
    expect(stopped).toHaveBeenCalledTimes(1)
    expect(capture).not.toHaveBeenCalled()
    expect(transcript.files.size).toBe(0)
  })

  it("does not wait for the plugin runtime of a turn that ran out of time (P01)", async () => {
    const bootstrap = jest.fn()
    const resolveOptions = jest.fn()
    let pluginsReady!: () => void
    const session = createAgentSession({
      config: { ...cfg(), pluginTools: true },
      home: HOME,
      bootstrap: bootstrap as never,
      transcriptFs: memFs().fsx,
      loadPluginRuntime: () => new Promise<void>((resolve) => (pluginsReady = resolve)),
      resolveOptions,
    })
    const turn = new AbortController()
    const sent = session.send("hi", {
      gate: createPermissionGate({ yes: true }),
      signal: turn.signal,
    })
    turn.abort()
    await expect(sent).rejects.toMatchObject({ code: "aborted" })
    await session.close()
    // The runtime belongs to the process. When it does arrive, the closed
    // session builds nothing on it.
    pluginsReady()
    await new Promise((resolve) => setImmediate(resolve))
    expect(resolveOptions).not.toHaveBeenCalled()
    expect(bootstrap).not.toHaveBeenCalled()
  })

  it("starts nothing for a turn that is already cancelled", async () => {
    const loadPluginRuntime = jest.fn(async () => undefined)
    const session = createAgentSession({
      config: { ...cfg(), pluginTools: true },
      home: HOME,
      transcriptFs: memFs().fsx,
      loadPluginRuntime,
    })
    await expect(
      session.send("hi", {
        gate: createPermissionGate({ yes: true }),
        signal: AbortSignal.abort(),
      })
    ).rejects.toMatchObject({ code: "aborted" })
    expect(loadPluginRuntime).not.toHaveBeenCalled()
    await session.close()
  })

  it("binds the default plugin-tool executor to this session's resolved search config", async () => {
    const { makeConfiguredCliPluginToolHandle } = jest.requireMock(
      "./configured-plugin-tool-handle"
    ) as { makeConfiguredCliPluginToolHandle: jest.Mock }
    makeConfiguredCliPluginToolHandle.mockClear()
    const config = cfg({
      search: {
        defaultProvider: "brave",
        providers: { brave: { apiKey: "search-key" } },
      },
    })
    const session = createAgentSession({
      config,
      sessionId: "s_search_config",
      home: HOME,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture: jest.fn(async () => result("ok")),
      transcriptFs: memFs().fsx,
    })

    await session.send("search", { gate: createPermissionGate({ yes: true }) })

    expect(makeConfiguredCliPluginToolHandle).toHaveBeenCalledWith(config, undefined, true)
    expect(readToolHostStatus("s_search_config")?.builtin?.phase).toBe("ready")
    await session.close()
    expect(readToolHostStatus("s_search_config")).toBeUndefined()
  })

  it("cancels host tools waiting behind approvals without executing their bodies", async () => {
    const { subscribePluginToolDispatch } = await import("../plugin/plugin-tool-dispatch")
    const { makeConfiguredCliPluginToolHandle } = await import("./configured-plugin-tool-handle")
    const controller = new AbortController()
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
      resolveOptions: async () => ({ provider: "anthropic", model: "m" }) as never,
      capture: (async (_id: string, _content: unknown, options: SendOptions) => {
        const handle = jest.mocked(subscribePluginToolDispatch).mock.calls.at(-1)?.[0]?.handle
        const pending = handle!({
          type: "plugin_tool_exec",
          sessionId: session.sessionId,
          turnId: options.turnId,
          toolUseId: "tool1",
          name: "web_fetch",
          args: {},
        })
        controller.abort()
        await expect(pending).resolves.toMatchObject({
          error: expect.stringContaining("cancelled"),
        })
        return result("cancelled")
      }) as never,
    })
    await session.send("hi", {
      gate: createPermissionGate({ yes: true }),
      signal: controller.signal,
      awaitApprovals: () => new Promise(() => {}),
    })
    const execute = jest.mocked(makeConfiguredCliPluginToolHandle).mock.results.at(-1)?.value
    expect(execute).not.toHaveBeenCalled()
    await session.close()
  })

  it("waits for an accepted child host call to persist before shutting down the sidecar", async () => {
    const { subscribePluginToolDispatch } = await import("../plugin/plugin-tool-dispatch")
    const { makeConfiguredCliPluginToolHandle } = await import("./configured-plugin-tool-handle")
    let finish!: () => void
    const pendingWrite = new Promise<void>((resolve) => {
      finish = resolve
    })
    const execute = jest.fn(async () => {
      await pendingWrite
      return { result: "journal saved" }
    })
    jest.mocked(makeConfiguredCliPluginToolHandle).mockReturnValueOnce(execute as never)
    const shutdown = jest.fn(async () => {})
    let hostCall!: Promise<unknown>
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: async () => ({ transport: {}, shutdown }) as never,
      resolveOptions: async () => ({ provider: "anthropic", model: "m" }) as never,
      capture: (async (_id: string, _content: unknown, options: SendOptions) => {
        const handle = jest.mocked(subscribePluginToolDispatch).mock.calls.at(-1)![0]!.handle!
        hostCall = handle({
          type: "plugin_tool_exec",
          sessionId: session.sessionId,
          turnId: options.turnId,
          toolUseId: "child",
          name: "dispatch_agent",
          args: {},
        })
        await new Promise((resolve) => setImmediate(resolve))
        return result("parent interrupted")
      }) as never,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    expect(execute).toHaveBeenCalledTimes(1)
    const closing = session.close()
    await Promise.resolve()
    expect(shutdown).not.toHaveBeenCalled()
    finish()
    await Promise.all([closing, hostCall])
    expect(shutdown).toHaveBeenCalledTimes(1)
  })

  it("stamps a typed turn human and never carries that origin into a later turn", async () => {
    const seen: unknown[] = []
    const shutdown = jest.fn().mockResolvedValue(undefined)
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: async () => ({ transport: {}, shutdown }) as never,
      resolveOptions: async () => ({ provider: "anthropic", model: "m" }) as never,
      capture: (async (_id: string, _content: unknown, options: SendOptions) => {
        seen.push((options as { messageOrigin?: unknown }).messageOrigin)
        return result("ok")
      }) as never,
    })
    const gate = createPermissionGate({ yes: true })
    await session.send("typed", { gate, messageOrigin: { kind: "human" } })
    expect(session.lastTurnId).toBe(`${session.sessionId}:t0`)
    // The reused SendOptions must not hand the automated turn the human origin.
    await session.send("automated", { gate })
    expect(seen).toEqual([{ kind: "human" }, undefined])
    await session.close()
  })

  it("shuts down failed relay startup and retries before dispatching a prompt", async () => {
    const shutdown = jest.fn().mockResolvedValue(undefined)
    const bootstrap = jest.fn().mockResolvedValue({ transport: {}, shutdown })
    const subscribePluginTools = jest
      .fn()
      .mockRejectedValueOnce(new Error("relay disconnected"))
      .mockResolvedValue(() => undefined)
    const capture = jest.fn(async () => result("ok"))
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      bootstrap,
      subscribePluginTools,
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture,
      transcriptFs: memFs().fsx,
    })
    await expect(
      session.send("first", { gate: createPermissionGate({ yes: true }) })
    ).rejects.toMatchObject({ code: "plugin_relay_unavailable" })
    expect(shutdown).toHaveBeenCalledTimes(1)
    expect(session.isLive?.()).toBe(false)
    expect(capture).not.toHaveBeenCalled()
    await session.send("retry", { gate: createPermissionGate({ yes: true }) })
    expect(bootstrap).toHaveBeenCalledTimes(2)
    expect(subscribePluginTools).toHaveBeenCalledTimes(2)
    expect(capture).toHaveBeenCalledTimes(1)
    await session.close()
  })

  it("binds headless run diagnostics to the send, strips URL secrets and rejects a mismatch before capture", async () => {
    const capture = jest.fn(async (_sessionId, _content, _options, cap) => {
      cap.onCanonicalEvent?.({
        kind: "diagnostic",
        runtime: "ai-sdk",
        payload: { type: "system", subtype: "context_pruned", prunedCount: 3 },
      })
      return result("hello")
    })
    const session = createAgentSession({
      config: cfg({ engine: "ai-sdk", engineMode: "minimal" }),
      sessionId: "s_endpoint",
      home: HOME,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () =>
        ({
          model: "actual-model",
          provider: "openai",
          engineMode: "minimal",
          execution: { runtimeAdapter: "ai-sdk", capabilities: { effective: [] } },
          providerCredentials: {
            baseURL: "https://user:pass@api.example.org/v1/?secret=x#ignored",
          },
        }) as unknown as SendOptions,
      capture: capture as never,
      transcriptFs: memFs().fsx,
    })
    const onRuntime = jest.fn()
    const onPrune = jest.fn()
    const opts = {
      gate: createPermissionGate({ yes: true }),
      onEnvelope: jest.fn(),
      onRuntime,
      onPrune,
    }
    try {
      await expect(
        session.send("no", { ...opts, expectedEndpoint: "https://different.example.org" })
      ).rejects.toThrow(/endpoint/)
      expect(capture).not.toHaveBeenCalled()
      await expect(session.send("no", { ...opts, requireTrustedWorkspace: true })).rejects.toThrow(
        /trusted workspace/
      )
      expect(capture).not.toHaveBeenCalled()
      await session.send("ok", { ...opts, expectedEndpoint: "https://api.example.org/v1" })
      expect(onRuntime).toHaveBeenCalledWith(
        expect.objectContaining({
          engine: "ai-sdk",
          engineMode: "minimal",
          model: "actual-model",
          provider: "openai",
          endpoint: "https://api.example.org/v1",
        })
      )
      expect(onPrune).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(onRuntime.mock.calls)).not.toMatch(/secret|pass@/)
      expect(capture).toHaveBeenCalledTimes(1)
    } finally {
      await session.close()
    }
  })

  it("prefers canonical envelopes and never double-applies the legacy callback", async () => {
    const capture = jest.fn(async (_sessionId, _content, _options, cap) => {
      cap?.onCanonicalEvent?.({ kind: "lifecycle", phase: "started" })
      cap?.onCanonicalEvent?.({
        kind: "tool-progress",
        toolCallId: "c1",
        toolName: "Read",
        elapsedMs: 2000,
      })
      cap?.onCanonicalEvent?.({ kind: "text-delta", delta: "hello" })
      return result("hello")
    })
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_envelope",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture: capture as never,
      transcriptFs: memFs().fsx,
    })
    const envelopes: AgentEventEnvelope[] = []
    const legacy = jest.fn()

    await session.send("hi", {
      gate: createPermissionGate({ yes: true }),
      onEnvelope: (envelope) => envelopes.push(envelope),
      onEvent: legacy,
    })

    expect(envelopes.map((item) => item.event)).toEqual([
      { kind: "lifecycle", phase: "started" },
      { kind: "tool-progress", toolCallId: "c1", toolName: "Read", elapsedMs: 2000 },
      { kind: "text-delta", delta: "hello" },
    ])
    expect(legacy).not.toHaveBeenCalled()
  })

  it("emits captured A2UI surfaces through the canonical content-part stream", async () => {
    const capture = jest.fn(async () => ({
      ...result(""),
      a2uiSurfaceOrder: ["surface-1"],
      a2uiSurfaces: {
        "surface-1": {
          rootId: "root",
          components: { root: { component: "Text", text: "Hello" } },
          dataModel: { qty: 2, total: 4 },
          computed: { "/total": { op: "multiply", args: [{ path: "/qty" }, 2] } },
        },
      },
    }))
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_a2ui",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture: capture as never,
      transcriptFs: memFs().fsx,
    })
    const envelopes: AgentEventEnvelope[] = []
    await session.send("hi", {
      gate: createPermissionGate({ yes: true }),
      onEnvelope: (envelope) => envelopes.push(envelope),
    })
    expect(envelopes.at(-1)?.event).toMatchObject({
      kind: "content-part",
      partId: "a2ui:surface-1",
      operation: "upsert",
      part: {
        type: "a2ui",
        surfaceId: "surface-1",
        source: "mcp-bridge",
        // Headless and SDK clients get the declarations with their values
        // applied, so they can recompute as the TUI overlay does (ADR-0240).
        payload: {
          dataModel: { qty: 2, total: 4 },
          computed: { "/total": { op: "multiply", args: [{ path: "/qty" }, 2] } },
        },
      },
    })
  })

  it("auto-approves read-only tools in the options handed to capture", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_allow",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture,
      transcriptFs: memFs().fsx,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    expect(sendOptions.suppressApprovalForTools).toContain("mcp__cognia-tools__ls")
  })

  it("forwards the config's streamIdleTimeoutMs to capture's idle watchdog", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg({ streamIdleTimeoutMs: 30_000 }),
      sessionId: "s_idle",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture,
      transcriptFs: memFs().fsx,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const capOptions = capture.mock.calls[0][3] as { idleTimeoutMs?: number }
    expect(capOptions.idleTimeoutMs).toBe(30_000)
  })

  it("marks the build context interactive so the live turn keeps partials (idle-watchdog feed)", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const resolveOptions = jest
      .fn()
      .mockResolvedValue({ model: "m", provider: "anthropic" } as never)
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_interactive",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions,
      capture,
      transcriptFs: memFs().fsx,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const ctx = resolveOptions.mock.calls[0][0] as { interactive?: boolean }
    expect(ctx.interactive).toBe(true)
  })

  it("injects the config's aiSdkMaxSteps into the sendOptions handed to capture", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg({ aiSdkMaxSteps: 128 }),
      sessionId: "s_steps",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      // resolveOptions does not set aiSdkMaxSteps, so the config value fills it in.
      resolveOptions: async () => ({ model: "m", provider: "opencode-go" }) as never,
      capture,
      transcriptFs: memFs().fsx,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    expect(sendOptions.aiSdkMaxSteps).toBe(128)
  })

  it("gives both engines the lowest turn limit, per turn", async () => {
    const limits: Array<number | undefined> = []
    const capture = jest.fn(async (_id: string, _prompt: unknown, options: SendOptions) => {
      limits.push(options.maxTurns)
      return result("ok")
    })
    const gate = createPermissionGate({ yes: true })
    for (const provider of ["anthropic", "opencode-go"]) {
      const session = createAgentSession({
        // A stored step cap must not outrank what was typed for this launch.
        config: cfg({ aiSdkMaxSteps: 128, maxTurns: 10 }),
        sessionId: `s_turns_${provider}`,
        home: HOME,
        now: () => 1000,
        bootstrap: jest
          .fn()
          .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
        // An agent mode's own limit: it may tighten the launch's, never widen it.
        resolveOptions: async () => ({ model: "m", provider, maxTurns: 40 }) as never,
        capture: capture as never,
        transcriptFs: memFs().fsx,
      })
      await session.send("one", { gate, maxTurns: 3 })
      await session.send("two", { gate })
      await session.close()
    }
    expect(limits).toEqual([3, 10, 3, 10])
  })

  it("starts fresh on a handed-over transcript whose prompt carries the history", async () => {
    const { fsx } = memFs()
    appendTranscript(HOME, "s_import", { role: "user", content: "earlier q" }, fsx)
    appendTranscript(HOME, "s_import", { role: "assistant", content: "earlier a" }, fsx)
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const base = {
      config: cfg({ provider: "deepseek" }),
      sessionId: "s_import",
      home: HOME,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "deepseek" }) as never,
      capture,
      transcriptFs: fsx,
    }
    const gate = createPermissionGate({ yes: true })
    // Without the flag the same file is a damaged native session, and stays refused.
    const native = createAgentSession(base)
    await expect(native.send("next", { gate })).rejects.toThrow(/no compatible durable/)
    await native.close()

    const session = createAgentSession({ ...base, historyInPrompt: true })
    await session.send("[earlier q / earlier a] next", { gate, canonicalPrompt: "next" })
    expect((capture.mock.calls[0][2] as SendOptions).initialConversation).toBeUndefined()
    const stored = readTranscript(HOME, "s_import", fsx).map((entry) => entry.content)
    expect(stored).toEqual(["earlier q", "earlier a", "next", "ok"])
    await session.close()
  })

  it("forwards one host deadline for verification without resetting it at capture", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg({ verificationRuntime: { enabled: true } } as Partial<ResolvedConfig>),
      sessionId: "s_verification_budget",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "deepseek" }) as never,
      capture,
      transcriptFs: memFs().fsx,
    })
    await session.send("verify the complete task", {
      gate: createPermissionGate({ yes: true }),
      timeoutMs: 360_000,
      startedAtEpochMs: 1000,
      deadlineEpochMs: 361_000,
    } as Parameters<typeof session.send>[1])
    const options = capture.mock.calls[0][2] as SendOptions & { verificationBudget?: unknown }
    expect(options.verificationBudget).toMatchObject({
      startedAtEpochMs: 1000,
      deadlineEpochMs: 361_000,
    })
  })

  it("injects the config's toolExecutionTimeoutMs into the sendOptions handed to capture", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg({ toolExecutionTimeoutMs: 45_000 }),
      sessionId: "s_tooltimeout",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      // resolveOptions omits toolExecutionTimeoutMs, so the config value fills it in.
      resolveOptions: async () => ({ model: "m", provider: "opencode-go" }) as never,
      capture,
      transcriptFs: memFs().fsx,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    expect(sendOptions.toolExecutionTimeoutMs).toBe(45_000)
  })

  it("injects a definition output schema through the native SDK output format", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const schema = { type: "object", properties: { summary: { type: "string" } } }
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_structured",
      home: HOME,
      outputSchema: schema,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture,
      transcriptFs: memFs().fsx,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    expect((capture.mock.calls[0][2] as SendOptions).claudeAgentSdk?.outputFormat).toEqual({
      type: "json_schema",
      schema,
    })
  })

  it("passes multimodal content (from buildContent) to capture, not the raw string", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const blocks = [
      { type: "text", text: "look @a.png" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
    ]
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_img",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture,
      transcriptFs: memFs().fsx,
      buildContent: () => ({
        content: blocks as never,
        imageCount: 1,
        documentCount: 0,
        injectedFiles: [],
        ocr: [],
        failed: [],
        skipped: [],
      }),
    })
    await session.send("look @a.png", { gate: createPermissionGate({ yes: true }) })
    expect(capture.mock.calls[0][1]).toBe(blocks)
  })

  it("awaits an async buildContent and sends a native PDF document block", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const blocks = [
      { type: "text", text: "read @spec.pdf" },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "PDF" } },
    ]
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_pdf",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "claude-opus-4-5", provider: "anthropic" }) as never,
      capture,
      transcriptFs: memFs().fsx,
      buildContent: async () => ({
        content: blocks as never,
        imageCount: 0,
        documentCount: 1,
        injectedFiles: [],
        ocr: [],
        failed: [],
        skipped: [],
      }),
    })
    await session.send("read @spec.pdf", { gate: createPermissionGate({ yes: true }) })
    const sent = capture.mock.calls[0][1] as Array<{ type: string }>
    expect(sent.some((b) => b.type === "document")).toBe(true)
  })

  it("reports an attachment summary, and stays silent when there is nothing to report", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const mkSession = (
      buildContent: NonNullable<Parameters<typeof createAgentSession>[0]["buildContent"]>,
      sessionId: string
    ) =>
      createAgentSession({
        config: cfg(),
        sessionId,
        home: HOME,
        now: () => 1000,
        bootstrap: jest
          .fn()
          .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
        resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
        capture,
        transcriptFs: memFs().fsx,
        buildContent,
      })

    const withNews = mkSession(
      async (prompt) => ({
        content: `${prompt}\n\n<file path="a.md">\nx\n</file>`,
        imageCount: 0,
        documentCount: 0,
        injectedFiles: ["a.md"],
        ocr: [],
        failed: ["b.zip"],
        skipped: ["b.zip"],
      }),
      "s_attach1"
    )
    const got: AttachmentSummary[] = []
    await withNews.send("see @a.md @b.zip", {
      gate: createPermissionGate({ yes: true }),
      onAttachments: (s) => got.push(s),
    })
    expect(got).toHaveLength(1)
    expect(got[0].injectedFiles).toEqual(["a.md"])
    expect(got[0].failed).toEqual(["b.zip"])

    const noNews = mkSession(
      async (prompt) => ({
        content: prompt,
        imageCount: 0,
        documentCount: 0,
        injectedFiles: [],
        ocr: [],
        failed: [],
        skipped: [],
      }),
      "s_attach2"
    )
    const got2: AttachmentSummary[] = []
    await noNews.send("hi", {
      gate: createPermissionGate({ yes: true }),
      onAttachments: (s) => got2.push(s),
    })
    expect(got2).toHaveLength(0)
  })

  it("rechecks persisted grants on the same live session after revocation", async () => {
    const grants = new Set(["mcp__cognia-tools__bash"])
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_allow2",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      resolveApprovedTools: () => grants,
      capture,
      transcriptFs: memFs().fsx,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    expect(sendOptions.suppressApprovalForTools).not.toContain("mcp__cognia-tools__bash")
    const request = {
      requestId: "request",
      toolName: "mcp__cognia-tools__bash",
      input: { command: "custom-program --dangerous" },
    }
    expect(await capture.mock.calls[0][3].onPermissionRequest(request)).toEqual({
      decision: "allow",
    })
    grants.clear()
    await session.send("follow up", { gate: createPermissionGate({ yes: false }) })
    expect((await capture.mock.calls[1][3].onPermissionRequest(request)).decision).toBe("deny")
  })

  it("never answers a per-call ask from a remembered approval, and plans outbound asks as attended", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_percall",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      resolveApprovedTools: () => new Set(["mcp__cognia-plugin-tools__im_broadcast"]),
      capture,
      transcriptFs: memFs().fsx,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: false }) })
    const captureOptions = capture.mock.calls[0][3]
    expect(captureOptions.outboundPolicy).toEqual({ unattended: false })
    const request = {
      requestId: "request",
      toolName: "mcp__cognia-plugin-tools__im_broadcast",
      input: { conversationKeys: ["lark:bot-a:oc_1"] },
    }
    expect(await captureOptions.onPermissionRequest(request)).toEqual({ decision: "allow" })
    expect(
      (await captureOptions.onPermissionRequest({ ...request, requiresPerCallApproval: true }))
        .decision
    ).toBe("deny")
    expect(
      (await captureOptions.onPermissionRequest({ ...request, requiresHumanApproval: true }))
        .decision
    ).toBe("deny")
  })

  it("threads the resolved agent mode into the build context (and folds its permission)", async () => {
    const resolveOptions = jest.fn().mockResolvedValue({ model: "m", provider: "anthropic" })
    const planMode = {
      id: "plan",
      type: "plan",
      name: "Plan",
      description: "",
      icon: "ClipboardList",
      systemPrompt: "PLAN MODE",
      permissionMode: "plan",
    }
    const session = createAgentSession({
      config: cfg(), // permissionMode default → mode's "plan" should apply
      home: HOME,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions,
      capture: jest.fn(async () => result("ok")),
      transcriptFs: memFs().fsx,
      resolveAgentMode: async () => planMode as never,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const ctx = resolveOptions.mock.calls[0][0] as {
      agentMode?: { id?: string } | null
      session?: { permissionMode?: string }
    }
    expect(ctx.agentMode?.id).toBe("plan")
    // The mode's permission ruleset folds onto the session when the user hasn't
    // explicitly chosen one (so picking Plan actually makes the agent read-only).
    expect(ctx.session?.permissionMode).toBe("plan")
  })

  describe("shared process session ownership", () => {
    function sharedRunner() {
      const processes: Array<{
        crash: () => void
        shutdown: jest.Mock
        writes: unknown[]
      }> = []
      const start = async () => {
        let onExit: (code: number | null) => void = () => {}
        const writes: unknown[] = []
        const transport = new StdioTransport({
          stdin: { write: (frame) => void writes.push(JSON.parse(frame)) },
          stdout: new PassThrough(),
          onExit: (cb) => {
            onExit = cb
          },
        })
        const shutdown = jest.fn(async () => onExit(0))
        processes.push({ crash: () => onExit(1), shutdown, writes })
        return { transport, shutdown }
      }
      const bootstrap = (cwd: string, options?: SidecarLeaseOptions) =>
        acquireCliSidecar(cwd, options, start)
      const transcriptFs = createTransientTranscriptFs()
      const snapshot = [
        { role: "user", content: "first" },
        { role: "assistant", content: "reply" },
      ]
      const dispatched: SendOptions[] = []
      const open = () =>
        createAgentSession({
          config: cfg({ provider: "openai" }),
          sessionId: "shared-runner",
          home: HOME,
          transcriptFs,
          bootstrap,
          resolveOptions: async () => ({ provider: "openai", model: "m" }),
          capture: async (_id, _content, options) => {
            dispatched.push({ ...options })
            return { ...result("reply"), conversationSnapshot: snapshot }
          },
        })
      return { open, bootstrap, processes, dispatched, snapshot, transcriptFs }
    }

    it("closes the retained runtime before reusing an id after a rewind to zero", async () => {
      const { open, bootstrap, processes, dispatched, transcriptFs } = sharedRunner()
      const peer = await bootstrap("/other")
      let session = open()
      const gate = createPermissionGate({ yes: true })
      try {
        await session.send("first", { gate })
        await session.close()
        expect(processes[0]!.writes).toContainEqual(
          expect.objectContaining({ type: "close", sessionId: "shared-runner" })
        )
        expect(processes[0]!.shutdown).not.toHaveBeenCalled()
        expect(cutTranscript(HOME, "shared-runner", 0, transcriptFs).ok).toBe(true)
        session = open()
        await session.send("edited", { gate })
        expect(dispatched[1]!.initialConversation).toBeUndefined()
      } finally {
        await session.close()
        await peer.shutdown()
      }
    })

    it("does not close a replacement session when releasing an expired lease", async () => {
      const { open, bootstrap, processes } = sharedRunner()
      const session = open()
      await session.send("first", { gate: createPermissionGate({ yes: true }) })
      processes[0]!.crash()
      const peer = await bootstrap("/other")
      try {
        await session.close()
        expect(processes[1]!.writes).toEqual([])
        expect(processes[1]!.shutdown).not.toHaveBeenCalled()
      } finally {
        await peer.shutdown()
      }
    })

    it("reacquires a crashed process and seeds its replacement exactly once", async () => {
      const { open, bootstrap, processes, dispatched, snapshot } = sharedRunner()
      const session = open()
      const gate = createPermissionGate({ yes: true })
      try {
        await session.send("first", { gate })
        processes[0]!.crash()
        const peer = await bootstrap("/other")
        try {
          expect(session.isLive!()).toBe(false)
          await session.send("again", { gate })
          expect(dispatched[1]!.initialConversation).toEqual(snapshot)
        } finally {
          await peer.shutdown()
        }
        expect(processes[1]!.shutdown).not.toHaveBeenCalled()
        await session.send("more", { gate })
        expect(dispatched[2]!.initialConversation).toBeUndefined()
        expect(processes).toHaveLength(2)
      } finally {
        await session.close()
      }
      expect(processes[1]!.shutdown).toHaveBeenCalledTimes(1)
    })
  })

  it("bootstraps once and reuses options + session across sends", async () => {
    const shutdown = jest.fn().mockResolvedValue(undefined)
    const boot = { transport: {} as never, shutdown } as unknown as SidecarBootstrap
    const bootstrap = jest.fn().mockResolvedValue(boot)
    const resolveOptions = jest.fn().mockResolvedValue({ model: "claude-x", provider: "anthropic" })
    const capture = jest
      .fn()
      .mockResolvedValueOnce(result("first"))
      .mockResolvedValueOnce(result("second"))

    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_persist",
      home: HOME,
      now: () => 1000,
      bootstrap,
      resolveOptions,
      capture,
      transcriptFs: memFs().fsx,
    })

    const r1 = await session.send("hello", { gate: createPermissionGate({ yes: true }) })
    const r2 = await session.send("again", { gate: createPermissionGate({ yes: true }) })

    expect(r1.text).toBe("first")
    expect(r2.text).toBe("second")
    // bootstrap + resolveOptions happen exactly once across both turns.
    expect(bootstrap).toHaveBeenCalledTimes(1)
    expect(resolveOptions).toHaveBeenCalledTimes(1)
    // both turns reuse the same session id.
    expect(capture.mock.calls[0][0]).toBe("s_persist")
    expect(capture.mock.calls[1][0]).toBe("s_persist")
  })

  it("appends user + assistant turns to the transcript", async () => {
    const m = memFs()
    const boot = { transport: {} as never, shutdown: jest.fn() } as unknown as SidecarBootstrap
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s1",
      home: HOME,
      now: () => 1,
      bootstrap: async () => boot,
      resolveOptions: async () => ({ provider: "anthropic" }) as never,
      capture: async () => result("ok"),
      transcriptFs: m.fsx,
    })
    await session.send("q1", { gate: createPermissionGate({ yes: true }) })
    const entries = readTranscript(HOME, "s1", m.fsx)
    expect(entries.map((e) => e.role)).toEqual(["user", "assistant"])
  })

  it("close shuts down the sidecar and blocks further sends", async () => {
    const shutdown = jest.fn().mockResolvedValue(undefined)
    const boot = { transport: {} as never, shutdown } as unknown as SidecarBootstrap
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s1",
      home: HOME,
      bootstrap: async () => boot,
      resolveOptions: async () => ({}) as never,
      capture: async () => result("x"),
      transcriptFs: memFs().fsx,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    await session.close()
    await session.close() // idempotent
    expect(shutdown).toHaveBeenCalledTimes(1)
    await expect(
      session.send("more", { gate: createPermissionGate({ yes: true }) })
    ).rejects.toThrow(/closed/)
  })

  it("never bootstraps if no send happens", async () => {
    const bootstrap = jest.fn()
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      bootstrap,
      transcriptFs: memFs().fsx,
    })
    await session.close()
    expect(bootstrap).not.toHaveBeenCalled()
  })

  it("mints a session id when none is given", () => {
    const session = createAgentSession({ config: cfg(), home: HOME, transcriptFs: memFs().fsx })
    expect(session.sessionId).toMatch(/^s_/)
  })

  it("hydrates the plugin runtime before options and subscribes after bootstrap when pluginTools is on", async () => {
    const order: string[] = []
    const unsub = jest.fn().mockResolvedValue(undefined)
    const boot = {
      transport: {} as never,
      shutdown: jest.fn().mockResolvedValue(undefined),
    } as unknown as SidecarBootstrap
    const session = createAgentSession({
      config: { ...cfg(), pluginTools: true },
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn(async () => {
        order.push("bootstrap")
        return boot
      }),
      resolveOptions: jest.fn(async () => {
        order.push("resolveOptions")
        return { model: "claude-x", provider: "anthropic" } as SendOptions
      }),
      capture: jest.fn(async () => result("ok")),
      loadPluginRuntime: jest.fn(async () => {
        order.push("loadPluginRuntime")
        return { ok: true }
      }),
      subscribePluginTools: jest.fn(async () => {
        order.push("subscribe")
        return unsub
      }),
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    // Plugin runtime hydrates BEFORE options (so the manifest is populated) and
    // the executor subscribes only AFTER the transport is live.
    expect(order).toEqual(["loadPluginRuntime", "resolveOptions", "bootstrap", "subscribe"])
    await session.close()
    expect(unsub).toHaveBeenCalledTimes(1)
  })

  it("hydrates the plugin runtime when devPlugins is on even without pluginTools", async () => {
    const loadPluginRuntime = jest.fn(async () => ({ ok: true }))
    const session = createAgentSession({
      config: { ...cfg(), devPlugins: true }, // pluginTools off; dev implies the runtime
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: jest.fn().mockResolvedValue({ model: "claude-x", provider: "anthropic" }),
      capture: jest.fn(async () => result("ok")),
      loadPluginRuntime,
      subscribePluginTools: jest.fn().mockResolvedValue(() => {}),
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    expect(loadPluginRuntime).toHaveBeenCalledTimes(1)
    await session.close()
  })

  it("opens the CLI-local db before resolving options when skills are enabled", async () => {
    // Regression: skills carried over in the `/skill` state file make the
    // build-options pipeline read `listEnabledSkillsByIds` from Dexie via
    // `getDb()`, which throws "getDb() called on the server" unless the db (and
    // its window/IndexedDB shims) is open first. The send path must open it.
    const order: string[] = []
    const ensureDb = jest.fn(async () => {
      order.push("ensureDb")
    })
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      resolveSkillIds: () => ["skill-a"],
      ensureDb,
      // Prompt-center bootstrap is covered separately; isolate skill DB ordering.
      primePromptOverrides: async () => ({}),
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: jest.fn(async () => {
        order.push("resolveOptions")
        return { model: "claude-x", provider: "anthropic" } as SendOptions
      }),
      capture: jest.fn(async () => result("ok")),
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    expect(ensureDb).toHaveBeenCalledTimes(1)
    // The db must be open BEFORE options resolve (which reads the skill rows).
    expect(order).toEqual(["ensureDb", "resolveOptions"])
    await session.close()
  })

  it("opens the CLI-local db once for contextual built-in enablement in plain chat", async () => {
    const ensureDb = jest.fn()
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      resolveSkillIds: () => [],
      ensureDb,
      // Prompt-center bootstrap is covered separately; isolate skill DB ordering.
      primePromptOverrides: async () => ({}),
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: jest.fn().mockResolvedValue({ model: "claude-x", provider: "anthropic" }),
      capture: jest.fn(async () => result("ok")),
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    expect(ensureDb).toHaveBeenCalledTimes(1)
    await session.close()
  })

  it("degrades to no skills (no crash) when opening the CLI-local db fails", async () => {
    // Hardening: a failed db open must NOT crash the turn. Options resolve
    // without skills so chat still works.
    const ensureDb = jest.fn().mockRejectedValue(new Error("snapshot corrupt"))
    const resolveOptions = jest.fn(
      async (..._args: unknown[]) => ({ provider: "anthropic" }) as SendOptions
    )
    const onDatabaseError = jest.fn()
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      resolveSkillIds: () => ["skill-a"],
      ensureDb,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions,
      capture: jest.fn(async () => result("ok")),
    })
    const r = await session.send("hi", {
      gate: createPermissionGate({ yes: true }),
      onDatabaseError,
    })
    expect(r.text).toBe("ok")
    expect(onDatabaseError).not.toHaveBeenCalled()
    // Options resolved with NO skills (the failing db forced a degrade).
    const ctx = resolveOptions.mock.calls[0][0] as { ephemeralSkillIds?: string[] }
    expect(ctx.ephemeralSkillIds ?? []).toEqual([])
  })

  it("reports an unsafe snapshot and still runs without skills", async () => {
    const error = new CliDbSnapshotError(
      "Database snapshot is corrupt (invalid JSON). It was preserved at /home/u/.cognia/db.json.corrupt-1; no data was overwritten.",
      "/home/u/.cognia/db.json",
      "/home/u/.cognia/db.json.corrupt-1"
    )
    const resolveOptions = jest.fn(
      async (..._args: unknown[]) => ({ provider: "anthropic" }) as SendOptions
    )
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      resolveSkillIds: () => ["skill-a"],
      ensureDb: async () => {
        throw error
      },
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions,
      capture: jest.fn(async () => result("ok")),
    })
    const onDatabaseError = jest.fn()

    const r = await session.send("hi", {
      gate: createPermissionGate({ yes: true }),
      onDatabaseError,
    })

    expect(r.text).toBe("ok")
    expect(onDatabaseError).toHaveBeenCalledWith(error)
    const ctx = resolveOptions.mock.calls[0][0] as { ephemeralSkillIds?: string[] }
    expect(ctx.ephemeralSkillIds ?? []).toEqual([])
  })

  it("announces the active skills once, with the resolved ids", async () => {
    const onActiveSkills = jest.fn()
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      resolveSkillIds: () => ["builtin:web-search"],
      ensureDb: jest.fn(async () => undefined),
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ provider: "anthropic" }) as SendOptions,
      capture: jest.fn(async () => result("ok")),
    })
    await session.send("one", { gate: createPermissionGate({ yes: true }), onActiveSkills })
    await session.send("two", { gate: createPermissionGate({ yes: true }), onActiveSkills })
    // Announced exactly once across both turns, with the enabled ids.
    expect(onActiveSkills).toHaveBeenCalledTimes(1)
    expect(onActiveSkills).toHaveBeenCalledWith(["builtin:web-search"])
  })

  it("never announces skills for plain (skill-less) chat", async () => {
    const onActiveSkills = jest.fn()
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      resolveSkillIds: () => [],
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ provider: "anthropic" }) as SendOptions,
      capture: jest.fn(async () => result("ok")),
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }), onActiveSkills })
    expect(onActiveSkills).not.toHaveBeenCalled()
  })

  it("re-announces skills after invalidateOptions (e.g. a /skill toggle)", async () => {
    const onActiveSkills = jest.fn()
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      resolveSkillIds: () => ["builtin:a"],
      ensureDb: jest.fn(async () => undefined),
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ provider: "anthropic" }) as SendOptions,
      capture: jest.fn(async () => result("ok")),
    })
    await session.send("one", { gate: createPermissionGate({ yes: true }), onActiveSkills })
    session.invalidateOptions?.()
    await session.send("two", { gate: createPermissionGate({ yes: true }), onActiveSkills })
    expect(onActiveSkills).toHaveBeenCalledTimes(2)
  })

  it("preserves Anthropic resumeSessionId across invalidateOptions and rehydrates AI SDK on surface drift (F11)", async () => {
    const anthropicSeen: Array<string | undefined> = []
    const anthropicClose = jest.fn(async () => {})
    let version = 1
    const anthropicSession = createAgentSession({
      config: cfg({ provider: "anthropic" }),
      home: HOME,
      sessionId: "s-invalidate-anthropic",
      transcriptFs: memFs().fsx,
      resolveSkillIds: () => (version === 1 ? ["builtin:a"] : ["builtin:b"]),
      ensureDb: jest.fn(async () => undefined),
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      closeSession: anthropicClose,
      resolveOptions: async () =>
        ({
          provider: "anthropic",
          model: "claude-x",
          appendSystemPrompt: `surface-v${version}`,
        }) as SendOptions,
      capture: jest.fn(async (_id, _prompt, opts?: SendOptions) => {
        anthropicSeen.push(opts?.resumeSessionId)
        return { ...result("ok"), sdkSessionId: "native-sdk-1" }
      }),
    })
    await anthropicSession.send("one", { gate: createPermissionGate({ yes: true }) })
    version = 2
    anthropicSession.invalidateOptions?.()
    await anthropicSession.send("two", { gate: createPermissionGate({ yes: true }) })
    await anthropicSession.close()
    expect(anthropicSeen).toEqual([undefined, "native-sdk-1"])
    expect(anthropicClose).toHaveBeenCalledWith("s-invalidate-anthropic")

    const aiSdkClose = jest.fn(async () => {})
    const aiSdkHistoryLengths: number[] = []
    let aiVersion = 1
    const aiSdkSession = createAgentSession({
      config: cfg({ provider: "openai", providers: { openai: { apiKey: "sk-oai" } } }),
      home: HOME,
      sessionId: "s-invalidate-aisdk",
      transcriptFs: memFs().fsx,
      resolveSkillIds: () => [],
      ensureDb: jest.fn(async () => undefined),
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      closeSession: aiSdkClose,
      resolveOptions: async () =>
        ({
          provider: "openai",
          model: "gpt-5.4",
          appendSystemPrompt: `oai-v${aiVersion}`,
        }) as SendOptions,
      capture: jest.fn(async (_id, _prompt, opts?: SendOptions) => {
        aiSdkHistoryLengths.push(opts?.initialConversation?.length ?? 0)
        return {
          ...result(`reply-${aiVersion}`),
          conversationSnapshot: [
            { role: "user", content: "turn one" },
            { role: "assistant", content: `reply-${aiVersion}` },
          ],
        }
      }),
    })
    await aiSdkSession.send("turn one", { gate: createPermissionGate({ yes: true }) })
    aiVersion = 2
    aiSdkSession.invalidateOptions?.()
    await aiSdkSession.send("turn two", { gate: createPermissionGate({ yes: true }) })
    await aiSdkSession.close()
    expect(aiSdkClose).toHaveBeenCalledWith("s-invalidate-aisdk")
    expect(aiSdkHistoryLengths[0]).toBe(0)
    expect(aiSdkHistoryLengths[1]).toBeGreaterThanOrEqual(2)
  })

  it("loads the sandbox tool runtime even with pluginTools off and subscribes the relay", async () => {
    const loadPluginRuntime = jest.fn()
    const subscribePluginTools = jest.fn().mockResolvedValue(() => {})
    const session = createAgentSession({
      config: cfg(), // pluginTools undefined → off; webTools default on
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: jest.fn().mockResolvedValue({ model: "claude-x", provider: "anthropic" }),
      capture: jest.fn(async () => result("ok")),
      loadPluginRuntime,
      subscribePluginTools,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    // CLI sandbox tools need the host runtime even when user plugins are off.
    expect(loadPluginRuntime).toHaveBeenCalledTimes(1)
    // The executor also keeps web_search / web_fetch connected.
    expect(subscribePluginTools).toHaveBeenCalledTimes(1)
  })

  it("subscribes the executor exactly once when both plugin and web tools are on", async () => {
    const subscribePluginTools = jest.fn().mockResolvedValue(() => {})
    const session = createAgentSession({
      config: cfg({ pluginTools: true }),
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: jest.fn().mockResolvedValue({ model: "claude-x", provider: "anthropic" }),
      capture: jest.fn(async () => result("ok")),
      loadPluginRuntime: jest.fn().mockResolvedValue(undefined),
      subscribePluginTools,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    await session.send("again", { gate: createPermissionGate({ yes: true }) })
    expect(subscribePluginTools).toHaveBeenCalledTimes(1)
  })

  it("subscribes the executor even when plugin and web tools are off (ask_user is always advertised)", async () => {
    // `resolveSendOptions` always appends the `ask_user` elicitation tool (with
    // the relay timeout disabled). If the executor weren't subscribed, an
    // `ask_user` call would have no handler and the turn would hang forever — so
    // the subscription must be unconditional, not gated on plugin/web tools.
    const subscribePluginTools = jest.fn().mockResolvedValue(() => {})
    const session = createAgentSession({
      config: cfg({ webTools: false }), // pluginTools off (default) + webTools off
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: jest.fn().mockResolvedValue({ model: "claude-x", provider: "anthropic" }),
      capture: jest.fn(async () => result("ok")),
      subscribePluginTools,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    expect(subscribePluginTools).toHaveBeenCalledTimes(1)
  })

  it("surfaces the dispatch_agent (Task) tool on the ai-sdk channel and subscribes the executor", async () => {
    const subscribePluginTools = jest.fn().mockResolvedValue(() => {})
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg({ webTools: false }), // plugin + web tools off — dispatch_agent still rides the same wire
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "opencode-go" }) as never,
      capture,
      subscribePluginTools,
      resolveAgents: async () => [subagent("reviewer")],
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    expect(sendOptions.pluginTools?.some((t) => t.name === DISPATCH_AGENT_TOOL_NAME)).toBe(true)
    expect(subscribePluginTools).toHaveBeenCalledTimes(1)
  })

  it("surfaces dispatch_agent on the Anthropic channel when the SDK-native agents list is empty", async () => {
    // The CLI's own plugin dispatch tool is the single dispatch path on BOTH
    // channels (it round-trips to `runCliSubagent`), so it is always advertised —
    // here with an empty `options.agents`, the simplest case.
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg(), // provider anthropic
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture,
      resolveAgents: async () => [subagent("reviewer")],
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    expect(sendOptions.pluginTools?.some((t) => t.name === DISPATCH_AGENT_TOOL_NAME)).toBe(true)
  })

  it("surfaces dispatch_agent AND drops the desktop-populated SDK-native agents map", async () => {
    // Regression guard: `resolveSendOptions` now populates `options.agents` in
    // direct chat with the desktop's subagents, which target a Dexie executor the
    // CLI lacks AND on the ai-sdk channel never become a dispatch tool. The CLI
    // must (a) still advertise its own plugin dispatch tool — the single working
    // dispatch path — and (b) drop the desktop agent map so the Anthropic channel
    // does not surface a second, non-functional native Task tool.
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () =>
        ({ model: "m", provider: "anthropic", agents: { reviewer: {} } }) as never,
      capture,
      resolveAgents: async () => [subagent("reviewer")],
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    expect(sendOptions.pluginTools?.some((t) => t.name === DISPATCH_AGENT_TOOL_NAME)).toBe(true)
    expect(sendOptions.agents).toBeUndefined()
  })

  it("does not surface dispatch_agent when there are no discovered subagents", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg({ provider: "opencode-go" }),
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "opencode-go" }) as never,
      capture,
      resolveAgents: async () => [],
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    expect(sendOptions.pluginTools?.some((t) => t.name === DISPATCH_AGENT_TOOL_NAME)).toBeFalsy()
  })

  it("surfaces dispatch_agent via the DEFAULT factory (built-in general-purpose) with zero agent files on disk", async () => {
    // No `resolveAgents` injected → the real default factory runs against cwd /
    // home dirs that don't exist on disk, so file discovery is empty. The
    // built-in general-purpose subagent must still surface the tool so a fresh
    // project can autonomously dispatch without any `.cognia/agents/*.md`.
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg({ provider: "opencode-go" }),
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "opencode-go" }) as never,
      capture,
      // resolveAgents intentionally NOT injected — exercise the real default.
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    const dispatchTool = sendOptions.pluginTools?.find((t) => t.name === DISPATCH_AGENT_TOOL_NAME)
    expect(dispatchTool).toBeDefined()
    // The built-in is targetable: its id is in the subagentId enum.
    const enumIds =
      (dispatchTool?.jsonSchema as { properties?: { subagentId?: { enum?: string[] } } })
        ?.properties?.subagentId?.enum ?? []
    expect(enumIds).toContain("general-purpose")
  })

  it("keeps the built-in general-purpose subagent when agent discovery throws", async () => {
    // `resolveAgents` rejecting (corrupt `.cognia/agents` dir, fs error) must not
    // strand the model with no dispatch tool — the fallback re-applies the
    // built-ins so dispatch stays available.
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg({ provider: "opencode-go" }),
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "opencode-go" }) as never,
      capture,
      resolveAgents: async () => {
        throw new Error("discovery blew up")
      },
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    const dispatchTool = sendOptions.pluginTools?.find((t) => t.name === DISPATCH_AGENT_TOOL_NAME)
    expect(dispatchTool).toBeDefined()
    const enumIds =
      (dispatchTool?.jsonSchema as { properties?: { subagentId?: { enum?: string[] } } })
        ?.properties?.subagentId?.enum ?? []
    expect(enumIds).toContain("general-purpose")
  })

  it("publishes the dispatch context for the turn and clears it afterwards", async () => {
    const awaitApprovals = jest.fn(async () => {})
    let ctxDuringTurn: ReturnType<typeof getCliSubagentContext>
    const resolveSubagentOptions = jest.fn(async () => ({ provider: "anthropic" }) as never)
    const resolveSubagentGate = jest.fn(() => createPermissionGate({ yes: true }))
    const session = createAgentSession({
      allowUserInteraction: false,
      config: cfg({ provider: "opencode-go" }),
      sessionId: "s_ctx",
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "opencode-go" }) as never,
      resolveSubagentOptions,
      resolveSubagentGate,
      capture: async () => {
        ctxDuringTurn = getCliSubagentContext("s_ctx")
        return result("ok")
      },
      resolveAgents: async () => [subagent("reviewer")],
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }), awaitApprovals })
    expect(ctxDuringTurn?.agents.map((a) => a.id)).toEqual(["reviewer"])
    expect(ctxDuringTurn?.resolveSubagentOptions).toBe(resolveSubagentOptions)
    expect(ctxDuringTurn?.resolveSubagentGate).toBe(resolveSubagentGate)
    expect(ctxDuringTurn?.awaitApprovals).toBe(awaitApprovals)
    expect(ctxDuringTurn?.allowUserInteraction).toBe(false)
    expect(getCliSubagentContext("s_ctx")).toBeUndefined()
  })

  it("surfaces the load_skill tool in name mode when skills are enabled", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg(), // skillLoadMode defaults to "name"
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture,
      resolveSkillIds: () => ["skill_x"],
      ensureDb: async () => undefined,
      resolveLoadableSkills: async () => [{ id: "skill_x", name: "Skill X", description: "d" }],
      resolveAgents: async () => [],
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    expect(sendOptions.pluginTools?.some((t) => t.name === "load_skill")).toBe(true)
  })

  it("keeps injected workflow resources in the current turn scope and releases them afterwards", async () => {
    const scope = {
      sessionId: "workflow:wf_resources",
      turnId: "workflow:wf_resources:t0",
      attemptId: "workflow:wf_resources:t0:a0",
    }
    const resourceDeps = {
      listResources: async () => [
        {
          id: "resource",
          skillId: "builtin-workflow-authoring",
          path: "references/node-types.md",
          kind: "reference" as const,
          name: "Node types",
          content: "node reference",
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      recordUsage: async () => undefined,
    }
    const capture = jest.fn(async () => {
      await expect(
        loadSkillResourceForSession(
          scope,
          "builtin:workflow-authoring",
          "references/node-types.md",
          0,
          100,
          resourceDeps
        )
      ).resolves.toMatchObject({ ok: true, content: "node reference" })
      await expect(
        loadSkillResourceForSession(
          scope,
          "builtin:ocr",
          "references/node-types.md",
          0,
          100,
          resourceDeps
        )
      ).resolves.toMatchObject({ ok: false, code: "out_of_scope" })
      await expect(
        loadSkillResourceForSession(
          { ...scope, attemptId: "old" },
          "builtin:workflow-authoring",
          "references/node-types.md",
          0,
          100,
          resourceDeps
        )
      ).resolves.toMatchObject({ ok: false, code: "stale_context" })
      return result("ok")
    })
    const session = createAgentSession({
      config: cfg(),
      sessionId: scope.sessionId,
      sessionKind: "workflow-editor",
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({ transport: {}, shutdown: jest.fn() }),
      resolveOptions: async (ctx) => {
        ctx.onResolvedSkillLoadScope?.({
          allowedSkillIds: ["builtin:workflow-authoring"],
          deliveredSkillIds: [],
          allowDisabledSkillIds: [],
        })
        return { model: "m", provider: "openai" } as SendOptions
      },
      capture,
      resolveSkillIds: () => [],
      ensureDb: async () => undefined,
      resolveAgents: async () => [],
      loadPluginRuntime: async () => undefined,
    })
    await session.send("Read the workflow reference", { gate: createPermissionGate({ yes: true }) })
    expect(capture).toHaveBeenCalledTimes(1)
    await expect(
      loadSkillResourceForSession(
        scope,
        "builtin:workflow-authoring",
        "references/node-types.md",
        0,
        100,
        resourceDeps
      )
    ).resolves.toMatchObject({ ok: false, code: "missing_context" })
    await session.close()
  })

  it("does NOT surface load_skill in full mode", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg({ skillLoadMode: "full" }),
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture,
      resolveSkillIds: () => ["skill_x"],
      ensureDb: async () => undefined,
      resolveAgents: async () => [],
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    expect(sendOptions.pluginTools?.some((t) => t.name === "load_skill")).toBeFalsy()
  })

  // "No skills" means no USER skills and nothing the built-in contextual
  // catalog can deliver. The two are separate sources, and this used to assert
  // only the first while running against the machine's real skill database, so
  // it failed the moment a built-in became deliverable on a stock provider.
  it("does NOT surface load_skill when nothing at all is loadable (name mode)", async () => {
    // hatch-pet is available even without web or plugin tools. Explicitly
    // disable it to exercise a truly empty catalog on a fresh installation.
    const db = await import("@/lib/db/skills")
    jest.mocked(db.listSkillsByIds).mockResolvedValueOnce([
      {
        id: "skill_builtin_hatch_pet",
        name: "hatch-pet",
        status: "disabled",
        content: "",
        createdAt: 0,
        updatedAt: 0,
      },
    ])
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      // No native web or plugin tools for the other contextual skills.
      resolveOptions: async () => ({ model: "m", provider: "openai" }) as never,
      capture,
      resolveSkillIds: () => [],
      ensureDb: async () => undefined,
      resolveAgents: async () => [],
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    expect(sendOptions.pluginTools?.some((t) => t.name === "load_skill")).toBeFalsy()
  })

  it("surfaces load_skill for a contextual built-in even with no user skills", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn().mockResolvedValue({
        transport: {} as never,
        shutdown: jest.fn().mockResolvedValue(undefined),
      } as unknown as SidecarBootstrap),
      // Anthropic carries web search and fetch natively, so the research-web
      // built-in is deliverable and the model needs a way to pull its body.
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture,
      resolveSkillIds: () => [],
      ensureDb: async () => undefined,
      resolveAgents: async () => [],
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    const sendOptions = capture.mock.calls[0][2] as SendOptions
    expect(sendOptions.pluginTools?.some((t) => t.name === "load_skill")).toBe(true)
  })
})

describe("createAgentSession.setPermissionMode", () => {
  it.each(["minimal", "enhanced"] as const)(
    "rehydrates AI SDK %s across acknowledged plan boundaries only",
    async (engineMode) => {
      const closeSession = jest.fn(async () => {})
      const setSessionMode = jest
        .fn()
        .mockResolvedValueOnce("acceptEdits")
        .mockRejectedValueOnce(new Error("switch refused"))
        .mockResolvedValueOnce("acceptEdits")
        .mockResolvedValueOnce("plan")
      const resolved: Array<SendOptions["permissionMode"]> = []
      const history: Array<{ role: string; content: string }> = []
      const restored: Array<SendOptions["initialConversation"]> = []
      const session = createAgentSession({
        config: cfg({
          provider: "openai",
          engine: "ai-sdk",
          engineMode,
          permissionMode: "plan",
        }),
        sessionId: "s_plan_" + engineMode,
        home: HOME,
        transcriptFs: memFs().fsx,
        bootstrap: jest.fn().mockResolvedValue({ transport: {}, shutdown: jest.fn() }),
        resolveAgents: async () => [],
        resolveOptions: async (ctx) => {
          const permissionMode = ctx.session?.permissionMode
          resolved.push(permissionMode)
          // Keep the rest of the payload identical. The sidecar itself filters
          // tools and connects MCP servers according to the initial plan state.
          return {
            provider: "openai",
            model: "m",
            engineMode,
            permissionMode,
            execution: { runtimeAdapter: "ai-sdk", capabilities: { effective: [] } },
          } as unknown as SendOptions
        },
        capture: async (_id, prompt, options) => {
          restored.push(options?.initialConversation)
          if (history.length === 0) {
            // A plan approval can arrive before the turn saves its snapshot.
            await expect(session.setPermissionMode!("acceptEdits")).resolves.toBe("acceptEdits")
            expect(closeSession).not.toHaveBeenCalled()
          }
          history.push(
            { role: "user", content: String(prompt) },
            { role: "assistant", content: "reply" }
          )
          return { ...result("reply"), conversationSnapshot: [...history] }
        },
        closeSession,
        setSessionMode,
      })
      const gate = createPermissionGate({ yes: true })
      try {
        await session.send("one", { gate })
        await session.send("two", { gate })
        expect(resolved).toEqual(["plan", "acceptEdits"])
        expect(restored[1]).toEqual(history.slice(0, 2))
        await expect(session.setPermissionMode!("plan")).rejects.toThrow("switch refused")
        await expect(session.setPermissionMode!("plan")).resolves.toBe("acceptEdits")
        await session.send("three", { gate })
        expect(resolved).toHaveLength(2)
        expect(restored[2]).toBeUndefined()
        expect(closeSession).toHaveBeenCalledTimes(1)
        // A control receipt can race the async pre-dispatch history read.
        let switching: Promise<SendOptions["permissionMode"] | null> | undefined
        await session.send("pending", {
          gate,
          onRuntime: () => {
            switching = session.setPermissionMode!("plan")
          },
        })
        await expect(switching).resolves.toBe("plan")
        closeSession.mockRejectedValueOnce(new Error("executor busy"))
        await expect(session.send("four", { gate })).rejects.toThrow("executor busy")
        expect(restored).toHaveLength(4)
        await session.send("four", { gate })
        expect(resolved).toEqual(["plan", "acceptEdits", "plan"])
        expect(restored[4]).toEqual(history.slice(0, 8))
        expect(closeSession).toHaveBeenCalledTimes(3)
      } finally {
        await session.close()
      }
    }
  )

  it("no-ops before the sidecar has spawned (no control message, no throw)", async () => {
    const setSessionMode = jest.fn().mockResolvedValue("plan")
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_mode",
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest.fn(),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture: jest.fn(async () => result("ok")),
      setSessionMode,
    })
    await expect(session.setPermissionMode!("plan")).resolves.toBe("plan")
    expect(setSessionMode).not.toHaveBeenCalled()
  })

  it("sends the control message on a live session without respawning", async () => {
    const setSessionMode = jest.fn().mockResolvedValue("acceptEdits")
    const bootstrap = jest
      .fn()
      .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap)
    const capture = jest.fn(async (..._args: unknown[]) => result("ok"))
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_mode_live",
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap,
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture,
      setSessionMode,
    })
    // Spawn the sidecar with the first turn.
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    expect(bootstrap).toHaveBeenCalledTimes(1)

    await expect(session.setPermissionMode!("acceptEdits")).resolves.toBe("acceptEdits")
    expect(setSessionMode).toHaveBeenCalledWith("s_mode_live", "acceptEdits")

    // A follow-up turn reuses the same sidecar (no respawn) and the cached
    // options now carry the live mode.
    await session.send("again", { gate: createPermissionGate({ yes: true }) })
    expect(bootstrap).toHaveBeenCalledTimes(1)
    const followUpOptions = capture.mock.calls[1][2] as SendOptions
    expect(followUpOptions.permissionMode).toBe("acceptEdits")
  })

  it("keeps the mode the runtime put in force, not the one asked for", async () => {
    const setSessionMode = jest.fn().mockResolvedValue("default")
    const capture = jest.fn(async (..._args: unknown[]) => result("ok"))
    const session = createAgentSession({
      config: cfg(),
      sessionId: "s_mode_substituted",
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () => ({ model: "m", provider: "anthropic" }) as never,
      capture,
      setSessionMode,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    await expect(session.setPermissionMode!("bypassPermissions")).resolves.toBe("default")
    await session.send("again", { gate: createPermissionGate({ yes: true }) })
    expect((capture.mock.calls[1][2] as SendOptions).permissionMode).toBe("default")
  })
})

describe("createAgentSession — twin grounding", () => {
  const applied = { systemPrompt: "SP-FULL", stable: "TWIN-STABLE", dynamic: "TWIN-DYN" }
  const twinOk = {
    ok: true as const,
    applied,
    degraded: false,
    sources: [],
    styleSampleCount: 0,
  }

  function twinSession(opts: {
    fetchTwin: jest.Mock
    capture: jest.Mock
    twin?: { enabled?: boolean; characterId?: string }
  }) {
    return createAgentSession({
      config: cfg({ twin: opts.twin ?? { enabled: true, characterId: "char-1" } }),
      sessionId: "s_twin",
      home: HOME,
      now: () => 1000,
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn() } as unknown as SidecarBootstrap),
      resolveOptions: async () =>
        ({ model: "m", provider: "anthropic", systemPrompt: "BASE" }) as never,
      capture: opts.capture,
      transcriptFs: memFs().fsx,
      fetchTwin: opts.fetchTwin as never,
    })
  }

  it("appends the stable segment once and prepends the dynamic block per turn", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const fetchTwin = jest.fn().mockResolvedValue(twinOk)
    const session = twinSession({ fetchTwin, capture })
    const gate = createPermissionGate({ yes: true })

    await session.send("first question", { gate })
    await session.send("second question", { gate })

    expect(fetchTwin).toHaveBeenCalledTimes(2)
    expect(fetchTwin.mock.calls[0][0]).toMatchObject({
      characterId: "char-1",
      message: "first question",
      sessionId: "s_twin",
    })
    // Stable segment lands in the cached system prompt exactly once.
    const optionsArg = capture.mock.calls[0][2] as SendOptions
    expect(optionsArg.systemPrompt).toBe("BASE\n\nTWIN-STABLE")
    const optionsArg2 = capture.mock.calls[1][2] as SendOptions
    expect(optionsArg2.systemPrompt).toBe("BASE\n\nTWIN-STABLE")
    // Dynamic block rides each turn's user content.
    expect(capture.mock.calls[0][1]).toBe(
      "<twin-context>\nTWIN-DYN\n</twin-context>\n\nfirst question"
    )
    expect(capture.mock.calls[1][1]).toBe(
      "<twin-context>\nTWIN-DYN\n</twin-context>\n\nsecond question"
    )
  })

  it("notices once per session when the desktop is unreachable and stays ungrounded", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const fetchTwin = jest.fn().mockResolvedValue(null)
    const session = twinSession({ fetchTwin, capture })
    const gate = createPermissionGate({ yes: true })
    const notices: string[] = []

    await session.send("q1", { gate, onTwinNotice: (m) => notices.push(m) })
    await session.send("q2", { gate, onTwinNotice: (m) => notices.push(m) })

    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatch(/not reachable/i)
    // No twin material anywhere.
    expect((capture.mock.calls[0][2] as SendOptions).systemPrompt).toBe("BASE")
    expect(capture.mock.calls[0][1]).toBe("q1")
  })

  it("never fetches when twin grounding is disabled or unconfigured", async () => {
    const capture = jest.fn().mockResolvedValue(result("ok"))
    const fetchTwin = jest.fn()
    const session = twinSession({ fetchTwin, capture, twin: { enabled: true } })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    expect(fetchTwin).not.toHaveBeenCalled()
  })
})

describe("createAgentSession — liveness and defaults", () => {
  it("queues a mode on an idle Claude Query and applies it on resume", async () => {
    const setSessionMode = jest.fn()
    const capture = jest.fn(async (..._args: unknown[]) => result("ok"))
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      transcriptFs: memFs().fsx,
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as SidecarBootstrap,
      resolveOptions: async () =>
        ({
          provider: "custom",
          model: "m",
          execution: {
            runtimeAdapter: "claude-agent-sdk",
            capabilities: { effective: [] },
            identity: {},
          },
        }) as never,
      capture,
      setSessionMode,
      resolveMcpServers: () => [],
      resolveSkillIds: () => [],
      ensureDb: async () => undefined,
      loadPluginRuntime: async () => undefined,
      subscribePluginTools: async () => () => undefined,
      resolveAgents: async () => [],
      resolveAgentMode: async () => null,
    })
    const gate = createPermissionGate({ yes: true })
    await session.send("hi", { gate })
    expect(session.isLive?.()).toBe(false)
    await session.setPermissionMode!("plan")
    expect(setSessionMode).not.toHaveBeenCalled()
    await session.send("again", { gate })
    expect((capture.mock.calls[1][2] as SendOptions).permissionMode).toBe("plan")
    await session.close()
  })

  it("reports liveness only between the first send and close", async () => {
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as SidecarBootstrap,
      resolveOptions: async () => ({}) as SendOptions,
      capture: async () => result("ok"),
      transcriptFs: memFs().fsx,
      resolveMcpServers: () => [],
      resolveSkillIds: () => [],
      ensureDb: async () => undefined,
      loadPluginRuntime: async () => undefined,
      subscribePluginTools: async () => () => undefined,
      resolveAgents: async () => [],
      resolveAgentMode: async () => null,
    })
    expect(session.isLive?.()).toBe(false)
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    expect(session.isLive?.()).toBe(true)
    await session.close()
    expect(session.isLive?.()).toBe(false)
  })

  it("tolerates a plugin-executor detach that throws on close", async () => {
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as SidecarBootstrap,
      resolveOptions: async () => ({}) as SendOptions,
      capture: async () => result("ok"),
      transcriptFs: memFs().fsx,
      resolveMcpServers: () => [],
      resolveSkillIds: () => [],
      ensureDb: async () => undefined,
      loadPluginRuntime: async () => undefined,
      subscribePluginTools: async () => () => {
        throw new Error("already detached")
      },
      resolveAgents: async () => [],
      resolveAgentMode: async () => null,
    })
    await session.send("hi", { gate: createPermissionGate({ yes: true }) })
    await expect(session.close()).resolves.toBeUndefined()
  })
})

describe("durable runtime history", () => {
  it.each(["anthropic", "deepseek"])(
    "upgrades public %s history without a saved digest and preserves its runtime resume",
    async (provider) => {
      const fs = createTransientTranscriptFs()
      const snapshot = [{ role: "assistant", content: "public original answer" }]
      appendTranscript(
        HOME,
        "public-upgrade",
        {
          role: "assistant",
          content: "public original answer",
          meta: {
            runtimeHistory: {
              version: 1,
              runtime: provider === "anthropic" ? "claude-agent-sdk" : "ai-sdk",
              provider,
              sdkSessionId: "existing-native",
              messages: snapshot,
            },
          },
        },
        fs,
        1
      )
      const dispatched: SendOptions[] = []
      const session = createAgentSession({
        config: cfg({ provider }),
        home: HOME,
        sessionId: "public-upgrade",
        transcriptFs: fs,
        resolveOptions: async () => ({ provider, model: "m" }),
        bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
        capture: (async (_id: string, _content: unknown, options: SendOptions) => {
          dispatched.push({ ...options })
          return {
            ...result("continued"),
            sdkSessionId: "existing-native",
            conversationSnapshot: snapshot,
          }
        }) as never,
      })
      try {
        await session.prepareForSubagent!()
        const saved = readTranscript(HOME, "public-upgrade", fs)[0]?.meta?.runtimeHistory as Record<
          string,
          unknown
        >
        expect(saved.personalVisibilityDigest).toBe(personalVisibilityDigest([], []))
        expect(saved.sdkSessionId).toBe("existing-native")
        await session.send("continue", { gate: createPermissionGate({ yes: true }) })
        if (provider === "anthropic") expect(dispatched[0].resumeSessionId).toBe("existing-native")
        else expect(dispatched[0].initialConversation).toEqual(snapshot)
        expect(dispatched[0].personalVisibilityHasWithheld).toBe(false)
      } finally {
        await session.close()
      }
    }
  )

  it("keeps the CLI engine and persists the owner-only identity when readers loosen before a control", async () => {
    const originalPrepare = jest.requireActual("./personal-history")
      .prepareCliPersonalHistory as typeof prepareCliPersonalHistory
    let readers: PrincipalRefV1[] = [
      { kind: "local-person" },
      { kind: "platform", platform: "slack", adapterId: "a", remoteUserId: "other" },
    ]
    jest.mocked(prepareCliPersonalHistory).mockImplementation(async (...args) => {
      const history = await originalPrepare(...args)
      const messages = history.entries.map((entry, index) => ({
        ...entry,
        id: entry.id ?? `cli:${index}:${entry.ts}`,
        createdAt: entry.ts,
      }))
      return { ...withholdForReaders(messages, readers), entries: history.entries }
    })
    const fs = createTransientTranscriptFs()
    appendTranscript(
      HOME,
      "owner-returns",
      {
        role: "assistant",
        content: "OWNER_CANONICAL_ANSWER",
        metadata: {
          personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
        },
        meta: {
          runtimeHistory: {
            version: 1,
            runtime: "claude-agent-sdk",
            provider: "anthropic",
            sdkSessionId: "filtered-native",
            personalVisibilityDigest: personalVisibilityDigest(readers, ["cli:0:1"]),
          },
        },
      },
      fs,
      1
    )
    const closeSession = jest.fn(async () => undefined)
    const dispatched: SendOptions[] = []
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      sessionId: "owner-returns",
      transcriptFs: fs,
      closeSession,
      resolveOptions: async () => ({ provider: "anthropic", model: "m" }),
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
      capture: (async (_id: string, _content: unknown, options: SendOptions) => {
        dispatched.push({ ...options })
        return { ...result("public reply"), sdkSessionId: "filtered-native" }
      }) as never,
    })
    try {
      await session.send("joint turn", { gate: createPermissionGate({ yes: true }) })
      readers = [{ kind: "local-person" }]
      await expect(session.assertPersonalControlVisibility!()).resolves.toBeUndefined()
      expect(closeSession).not.toHaveBeenCalled()
      const saved = readTranscript(HOME, "owner-returns", fs).at(-1)?.meta
        ?.runtimeHistory as Record<string, unknown>
      expect(saved.personalVisibilityDigest).toBe(personalVisibilityDigest(readers, []))
      expect(saved.sdkSessionId).toBe("filtered-native")
      await session.send("owner continues", { gate: createPermissionGate({ yes: true }) })
      expect(dispatched[1].resumeSessionId).toBe("filtered-native")
      expect(dispatched[1].initialConversation).toBeUndefined()
      expect(dispatched[1].personalVisibilityHasWithheld).toBe(false)
    } finally {
      jest.mocked(prepareCliPersonalHistory).mockImplementation(originalPrepare)
      await session.close()
    }
  })

  it("closes and rebuilds opaque CLI memory when canonical marks tighten before a control", async () => {
    const { fsx } = memFs()
    const closeSession = jest.fn(async () => undefined)
    const sent: SendOptions[] = []
    const session = createAgentSession({
      config: cfg(),
      sessionId: "control-visibility",
      home: HOME,
      transcriptFs: fsx,
      resolveOptions: async () => ({ provider: "anthropic", model: "m" }),
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
      closeSession,
      capture: (async (_id: string, _content: unknown, options: SendOptions) => {
        sent.push({ ...options })
        return { ...result("public reply"), sdkSessionId: "old-native-memory" }
      }) as never,
    })
    await expect(session.assertPersonalControlVisibility!()).rejects.toThrow(
      "personal_visibility_changed"
    )
    await session.send("first", { gate: createPermissionGate({ yes: true }) })
    await expect(session.assertPersonalControlVisibility!()).resolves.toBeUndefined()
    appendTranscript(
      HOME,
      "control-visibility",
      {
        role: "assistant",
        content: "PRIVATE_TOOL_HISTORY",
        metadata: {
          personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
        },
      },
      fsx,
      3
    )
    await expect(session.assertPersonalControlVisibility!()).rejects.toThrow(
      "personal_visibility_changed"
    )
    expect(closeSession).toHaveBeenCalledWith("control-visibility")
    await session.send("repeat", { gate: createPermissionGate({ yes: true }) })
    expect(sent[1].resumeSessionId).toBeUndefined()
    expect(JSON.stringify(sent[1])).toContain("[Withheld: personal content of Host owner]")
    expect(JSON.stringify(sent[1])).not.toContain("PRIVATE_TOOL_HISTORY")
    await session.close()
  })

  it.each(["anthropic", "deepseek"])(
    "rebuilds %s from filtered canonical history when the saved visibility digest differs",
    async (provider) => {
      const { fsx } = memFs()
      appendTranscript(
        HOME,
        "private-restore",
        {
          role: "assistant",
          content: "OWNER_PRIVATE_ANSWER",
          metadata: {
            personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
          },
          meta: {
            runtimeHistory: {
              version: 1,
              runtime: provider === "anthropic" ? "claude-agent-sdk" : "ai-sdk",
              provider,
              sdkSessionId: "STALE_NATIVE",
              personalVisibilityDigest: "old-reader-set",
              messages: [{ role: "assistant", content: "SNAPSHOT_PRIVATE_TOOL_RESULT" }],
            },
          },
        },
        fsx,
        1
      )
      let dispatched: SendOptions | undefined
      const session = createAgentSession({
        config: cfg({ provider }),
        sessionId: "private-restore",
        home: HOME,
        transcriptFs: fsx,
        resolveOptions: async () => ({ provider, model: "m" }),
        bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
        capture: (async (_id: string, _content: unknown, options: SendOptions) => {
          dispatched = { ...options }
          return { ...result("continued"), sdkSessionId: "new-native" }
        }) as never,
      })
      await session.send("repeat the answer", { gate: createPermissionGate({ yes: true }) })
      expect(dispatched?.resumeSessionId).toBeUndefined()
      expect(JSON.stringify(dispatched)).not.toContain("PRIVATE_")
      const context =
        provider === "anthropic" ? dispatched?.appendSystemPrompt : dispatched?.initialConversation
      expect(JSON.stringify(context)).toContain("[Withheld:")
      expect(typeof dispatched?.personalVisibilityDigest).toBe("string")
      const saved = readTranscript(HOME, "private-restore", fsx).at(-1)?.meta
        ?.runtimeHistory as Record<string, unknown>
      expect(saved.personalVisibilityDigest).toBe(dispatched?.personalVisibilityDigest)
      await session.close()
    }
  )

  it.each(["anthropic", "deepseek"])(
    "restores %s history on a fresh CLI process",
    async (provider) => {
      const { fsx } = memFs()
      const conversationSnapshot = [
        { role: "user", content: "ORIGINAL_REQUEST" },
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: "c1", toolName: "read", input: { path: "a.ts" } },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "c1",
              toolName: "read",
              output: { type: "text", value: "original file" },
            },
          ],
        },
        {
          role: "assistant",
          content: "fixed",
          providerOptions: { fixture: { reasoningId: "saved-reasoning" } },
        },
      ]
      const capture = jest.fn(async () => ({
        ...result("fixed"),
        sdkSessionId: provider === "anthropic" ? "sdk-original" : undefined,
        conversationSnapshot: provider === "anthropic" ? undefined : conversationSnapshot,
      }))
      const options = {
        provider,
        model: "m",
        cwd: "/original",
        ...(provider === "anthropic"
          ? {
              claudeAgentSdk: {
                version: 1 as const,
                persistSession: true,
                sessionStore: { backend: "host-sqlite" as const },
              },
            }
          : {}),
      }
      const params = {
        config: cfg({ provider }),
        home: HOME,
        sessionId: "restore",
        transcriptFs: fsx,
        bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
        resolveOptions: async () => ({ ...options }) as never,
        capture: capture as never,
      }
      const first = createAgentSession(params)
      await first.send("ORIGINAL_REQUEST", { gate: createPermissionGate({ yes: true }) })
      await first.close()
      // The session reuses one options object across turns, so record what
      // each turn was dispatched with at the moment it was dispatched.
      const dispatched: SendOptions[] = []
      const nextCapture = jest.fn(async (_id: string, _content: unknown, opts: SendOptions) => {
        dispatched.push({ ...opts })
        return { ...result("continued"), conversationSnapshot }
      })
      const onResolvedExecutionSpec = jest.fn()
      const next = createAgentSession({
        ...params,
        onResolvedExecutionSpec,
        resolveOptions: async (ctx) => {
          ctx.onResolvedExecutionSpec?.({ runtimeAdapter: "claude-agent-sdk" } as never)
          return {
            provider,
            model: "m",
            cwd: "/changed",
            ...(provider === "anthropic"
              ? { claudeAgentSdk: { version: 1 as const, enableFileCheckpointing: true } }
              : {}),
          }
        },
        capture: nextCapture as never,
      })
      await next.send("FOLLOWUP_REQUEST", { gate: createPermissionGate({ yes: true }) })
      // The CLI owns this history; the app's Dexie transcript preparation
      // would otherwise replace it with an empty one on every turn.
      expect((nextCapture.mock.calls as unknown[][])[0][3]).toMatchObject({
        transcriptRuntime: "host-owned",
      })
      const sent = dispatched[0]!
      if (provider === "anthropic") {
        expect(sent.resumeSessionId).toBe("sdk-original")
        expect(sent.claudeAgentSdk?.enableFileCheckpointing).toBeUndefined()
        expect(onResolvedExecutionSpec).toHaveBeenCalledWith(
          expect.objectContaining({ runtimeAdapter: "claude-agent-sdk" }),
          false
        )
        expect(sent.cwd).toBe("/changed")
        expect(sent.claudeAgentSdk?.sessionStore).toEqual({
          backend: "host-sqlite",
          workspace: "/original",
        })
      } else expect(sent.initialConversation).toEqual(conversationSnapshot)
      // A later live turn continues the sidecar session instead of restarting
      // it from the saved snapshot, which would drop FOLLOWUP_REQUEST.
      await next.send("SECOND_FOLLOWUP", { gate: createPermissionGate({ yes: true }) })
      expect(dispatched[1]!.initialConversation).toBeUndefined()
      await next.close()
    }
  )
})

it("forks the native conversation where a rewind cut it, then continues the fork (R08)", async () => {
  const files = new Map<string, string>()
  const fsx: TranscriptFs = {
    append: (p, line) => files.set(p, (files.get(p) ?? "") + line),
    read: (p) => files.get(p) ?? null,
    mkdirp: () => undefined,
    write: (p, content) => files.set(p, content),
  }
  const gate = { gate: createPermissionGate({ yes: true }) }
  const params = {
    config: cfg({ provider: "anthropic" }),
    home: HOME,
    sessionId: "s-fork",
    transcriptFs: fsx,
    bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
    resolveOptions: async () => ({ provider: "anthropic", model: "claude-x" }) as SendOptions,
  }
  let entry = 0
  const first = createAgentSession({
    ...params,
    capture: (async () => {
      entry += 1
      return { ...result(`A${entry}`), sdkSessionId: "sdk-a", sdkEntryId: `entry-${entry}` }
    }) as never,
  })
  await first.send("Q1", gate)
  await first.send("Q2", gate)
  await first.close()
  const replies = () =>
    readTranscript(HOME, "s-fork", fsx, "stored")
      .filter((e) => e.role === "assistant")
      .map((e) => e.meta?.runtimeHistory as Record<string, unknown>)
  expect(replies().map((h) => h.sdkEntryId)).toEqual(["entry-1", "entry-2"])

  expect(cutTranscript(HOME, "s-fork", 1, fsx).ok).toBe(true)
  const dispatched: SendOptions[] = []
  const next = createAgentSession({
    ...params,
    capture: (async (_id: string, _content: unknown, opts: SendOptions) => {
      dispatched.push({
        ...opts,
        claudeAgentSdk: opts.claudeAgentSdk && { ...opts.claudeAgentSdk },
      })
      return { ...result("forked"), sdkSessionId: "sdk-fork", sdkEntryId: "entry-f" }
    }) as never,
  })
  // Options rebuilt (`/mcp`, `/skill`) before the first turn keep the fork.
  await next.prepareForSubagent?.()
  next.invalidateOptions?.()
  await next.send("Q2 edited", gate)
  expect(dispatched[0]).toMatchObject({ forkFromSessionId: "sdk-a" })
  expect(dispatched[0]!.resumeSessionId).toBeUndefined()
  expect(dispatched[0]!.claudeAgentSdk?.resumeSessionAt).toBe("entry-1")

  await next.send("Q3", gate)
  expect(dispatched[1]).toMatchObject({ resumeSessionId: "sdk-fork" })
  expect(dispatched[1]!.forkFromSessionId).toBeUndefined()
  expect(dispatched[1]!.claudeAgentSdk?.resumeSessionAt).toBeUndefined()
  await next.close()
  expect(replies().map((h) => [h.sdkSessionId, h.sdkEntryId, h.resumeAt])).toEqual([
    ["sdk-a", "entry-1", "entry-1"],
    ["sdk-fork", "entry-f", undefined],
    ["sdk-fork", "entry-f", undefined],
  ])
})

it("retains AI SDK snapshots when upgrading legacy visibility on real disk", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-resume-"))
  const messages = [
    { role: "user", content: "question" },
    { role: "assistant", content: "answer" },
  ]
  const sessionId = "legacy"
  appendTranscript(home, sessionId, {
    role: "assistant",
    content: "answer",
    meta: { runtimeHistory: { version: 1, runtime: "ai-sdk", provider: "deepseek", messages } },
  })
  const session = createAgentSession({
    config: cfg({ provider: "deepseek" }),
    home,
    sessionId,
    bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
    resolveOptions: async () => ({ provider: "deepseek", model: "m", cwd: "/w" }) as never,
    capture: (async () => result("ok")) as never,
  })
  try {
    await session.send("next", { gate: createPermissionGate({ yes: true }) })
    expect(readTranscript(home, sessionId)[0].meta?.runtimeHistory).toMatchObject({
      messages,
      personalVisibilityDigest: personalVisibilityDigest([], []),
    })
  } finally {
    await session.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

it("keeps the restored snapshot for a retry when the first resumed turn fails", async () => {
  const fsx = memFs().fsx
  const conversationSnapshot = [
    { role: "user", content: "ORIGINAL_REQUEST" },
    { role: "assistant", content: "fixed" },
  ]
  const params = {
    config: cfg({ provider: "deepseek" }),
    home: HOME,
    sessionId: "restore-retry",
    transcriptFs: fsx,
    bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
    resolveOptions: async () => ({ provider: "deepseek", model: "m", cwd: "/w" }) as never,
  }
  const first = createAgentSession({
    ...params,
    capture: (async () => ({ ...result("fixed"), conversationSnapshot })) as never,
  })
  await first.send("ORIGINAL_REQUEST", { gate: createPermissionGate({ yes: true }) })
  await first.close()
  const dispatched: SendOptions[] = []
  let calls = 0
  const next = createAgentSession({
    ...params,
    capture: (async (_id: string, _content: unknown, opts: SendOptions) => {
      dispatched.push({ ...opts })
      if (++calls === 1) throw new Error("provider down")
      return { ...result("continued"), conversationSnapshot }
    }) as never,
  })
  await expect(
    next.send("FOLLOWUP_REQUEST", { gate: createPermissionGate({ yes: true }) })
  ).rejects.toThrow("provider down")
  await next.send("FOLLOWUP_REQUEST", { gate: createPermissionGate({ yes: true }) })
  expect(dispatched[0]!.initialConversation).toEqual(conversationSnapshot)
  expect(dispatched[1]!.initialConversation).toEqual(conversationSnapshot)
  await next.close()
})

describe("incompatible durable history", () => {
  it.each([
    ["legacy", undefined],
    [
      "null content part",
      {
        version: 1,
        runtime: "ai-sdk",
        provider: "deepseek",
        messages: [{ role: "assistant", content: [null] }],
      },
    ],
    [
      "primitive content part",
      {
        version: 1,
        runtime: "ai-sdk",
        provider: "deepseek",
        messages: [{ role: "assistant", content: ["not a part"] }],
      },
    ],
    [
      "runtime changed",
      { version: 1, runtime: "claude-agent-sdk", provider: "anthropic", sdkSessionId: "native" },
    ],
    [
      "orphan result",
      {
        version: 1,
        runtime: "ai-sdk",
        provider: "deepseek",
        messages: [
          { role: "tool", content: [{ type: "tool-result", toolCallId: "orphan", output: "x" }] },
        ],
      },
    ],
    [
      "unfinished call",
      {
        version: 1,
        runtime: "ai-sdk",
        provider: "deepseek",
        messages: [
          { role: "assistant", content: [{ type: "tool-call", toolCallId: "unfinished" }] },
        ],
      },
    ],
  ])("rejects %s before booting or sending", async (_name, runtimeHistory) => {
    const { fsx } = memFs()
    appendTranscript(
      HOME,
      "bad-restore",
      { role: "assistant", content: "old", meta: { runtimeHistory } },
      fsx
    )
    const bootstrap = jest.fn()
    const capture = jest.fn()
    const session = createAgentSession({
      config: cfg({ provider: "deepseek" }),
      home: HOME,
      sessionId: "bad-restore",
      transcriptFs: fsx,
      resolveOptions: async () => ({ provider: "deepseek", model: "m" }) as never,
      bootstrap,
      capture,
    })
    await expect(
      session.send("next", { gate: createPermissionGate({ yes: true }) })
    ).rejects.toThrow(/Cannot resume this conversation.*Start a new session/)
    expect(bootstrap).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
    await session.close()
  })
})

it("resumes an AI SDK transcript after a failed turn from the last completed snapshot and says so", async () => {
  const { fsx } = memFs()
  const snapshot = [
    { role: "user", content: "old" },
    { role: "assistant", content: "previous" },
  ]
  appendTranscript(
    HOME,
    "incomplete",
    {
      role: "assistant",
      content: "previous",
      meta: {
        runtimeHistory: {
          version: 1,
          runtime: "ai-sdk",
          provider: "deepseek",
          messages: snapshot,
          personalVisibilityDigest: personalVisibilityDigest([], []),
        },
      },
    },
    fsx
  )
  appendTranscript(
    HOME,
    "incomplete",
    { role: "user", content: "failed request must not disappear" },
    fsx
  )
  const dispatched: SendOptions[] = []
  const notices: string[] = []
  const session = createAgentSession({
    config: cfg({ provider: "deepseek" }),
    home: HOME,
    sessionId: "incomplete",
    transcriptFs: fsx,
    bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
    resolveOptions: async () => ({ provider: "deepseek", model: "m" }) as never,
    capture: (async (_id: string, _content: unknown, opts: SendOptions) => {
      dispatched.push({ ...opts })
      return result("ok")
    }) as never,
  })
  await session.send("next", {
    gate: createPermissionGate({ yes: true }),
    onRestoreNotice: (message) => notices.push(message),
  })
  expect(dispatched[0]!.initialConversation).toEqual(snapshot)
  // The failed request is not silently dropped: the user is told it is not in
  // the model's context and can resend it.
  expect(notices).toEqual([
    "Resumed from the last completed turn: 1 earlier request after it did not finish and is not in the model's context. Send it again if you still need the answer.",
  ])
  await session.send("again", {
    gate: createPermissionGate({ yes: true }),
    onRestoreNotice: (message) => notices.push(message),
  })
  expect(notices).toHaveLength(1)
  await session.close()
})

it("asks the sidecar for pre-mutation file snapshots only when the host rewinds files", async () => {
  for (const fileCheckpoints of [true, false]) {
    const { fsx } = memFs()
    const dispatched: SendOptions[] = []
    const session = createAgentSession({
      config: cfg({ provider: "deepseek" }),
      home: HOME,
      sessionId: `checkpoints-${fileCheckpoints}`,
      transcriptFs: fsx,
      fileCheckpoints,
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
      resolveOptions: async () => ({ provider: "deepseek", model: "m" }) as never,
      capture: (async (_id: string, _content: unknown, opts: SendOptions) => {
        dispatched.push({ ...opts })
        return result("ok")
      }) as never,
    })
    await session.send("go", { gate: createPermissionGate({ yes: true }) })
    expect(dispatched[0]!.fileCheckpointFrames).toBe(fileCheckpoints ? true : undefined)
    await session.close()
  }
})

it("starts a transcript of only failed requests without history, and says so", async () => {
  const { fsx } = memFs()
  appendTranscript(HOME, "only-failed", { role: "user", content: "first try" }, fsx)
  appendTranscript(HOME, "only-failed", { role: "user", content: "second try" }, fsx)
  const dispatched: SendOptions[] = []
  const notices: string[] = []
  const session = createAgentSession({
    config: cfg({ provider: "deepseek" }),
    home: HOME,
    sessionId: "only-failed",
    transcriptFs: fsx,
    bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
    resolveOptions: async () => ({ provider: "deepseek", model: "m" }) as never,
    capture: (async (_id: string, _content: unknown, opts: SendOptions) => {
      dispatched.push({ ...opts })
      return result("ok")
    }) as never,
  })
  await session.send("third", {
    gate: createPermissionGate({ yes: true }),
    onRestoreNotice: (message) => notices.push(message),
  })
  expect(dispatched[0]!.initialConversation).toBeUndefined()
  expect(notices).toEqual([
    "Resumed without model history: 2 earlier requests never finished, so the model has not seen them. Send them again if you still need the answer.",
  ])
  await session.close()
})

describe("interrupted turns", () => {
  const interrupted = (partial: ConstructorParameters<typeof RunAndCaptureError>[2]) =>
    new RunAndCaptureError("aborted by signal", "aborted", partial)

  it("restores an interrupted delta from disk and refuses a broken chain before dispatch", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-delta-"))
    const sessionId = "restart"
    const params = {
      config: cfg({ provider: "deepseek" }),
      home,
      sessionId,
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
      resolveOptions: async () => ({ provider: "deepseek", model: "m" }) as never,
    }
    const saved = [
      { role: "user", content: "first" },
      { role: "assistant", content: "ok" },
    ]
    const interruptedSnapshot = [
      ...saved,
      { role: "user", content: "second" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "bash" }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", output: "ok" }] },
    ]
    const gate = createPermissionGate({ yes: true })
    let first = true
    let session = createAgentSession({
      ...params,
      capture: (async () => {
        if (first) {
          first = false
          return { ...result("ok"), conversationSnapshot: saved }
        }
        throw interrupted({
          partial: { text: "partial", conversationSnapshot: interruptedSnapshot },
        })
      }) as never,
    })
    try {
      await session.send("first", { gate })
      await expect(session.send("second", { gate })).rejects.toMatchObject({ code: "aborted" })
      await session.close()
      const file = sessionTranscriptPath(home, sessionId)
      const rows = fs.readFileSync(file, "utf8").trimEnd().split("\n")
      expect(JSON.parse(rows.at(-1)!)).toMatchObject({
        meta: {
          interrupted: true,
          runtimeHistory: { version: 2, addedMessages: interruptedSnapshot.slice(2) },
        },
      })
      let restored: unknown
      const capture = jest.fn(async (_id: string, _content: unknown, opts: SendOptions) => {
        restored = opts.initialConversation
        return result("ok")
      })
      session = createAgentSession({ ...params, capture: capture as never })
      await session.send("third", { gate })
      expect(restored).toEqual(interruptedSnapshot)
      await session.close()
      fs.writeFileSync(file, rows.slice(2).join("\n") + "\n")
      session = createAgentSession({ ...params, capture: capture as never })
      await expect(session.send("fourth", { gate })).rejects.toThrow(/checkpoint/)
      expect(capture).toHaveBeenCalledTimes(1)
    } finally {
      await session.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("saves the interrupted work so --continue resumes from it", async () => {
    const { fsx } = memFs()
    const snapshot = [
      { role: "user", content: "LONG_TASK" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "bash" }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", output: "ok" }] },
    ]
    const params = {
      config: cfg({ provider: "deepseek" }),
      home: HOME,
      sessionId: "interrupted",
      transcriptFs: fsx,
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
      resolveOptions: async () => ({ provider: "deepseek", model: "m" }) as never,
    }
    const first = createAgentSession({
      ...params,
      capture: (async () => {
        throw interrupted({ partial: { text: "half way", conversationSnapshot: snapshot } })
      }) as never,
    })
    await expect(
      first.send("LONG_TASK", { gate: createPermissionGate({ yes: true }) })
    ).rejects.toMatchObject({ code: "aborted" })
    await first.close()
    const saved = readTranscript(HOME, "interrupted", fsx)
    expect(saved.at(-1)).toMatchObject({
      role: "assistant",
      content: "half way",
      meta: {
        interrupted: true,
        runtimeHistory: { version: 1, runtime: "ai-sdk", provider: "deepseek", messages: snapshot },
      },
    })

    const dispatched: SendOptions[] = []
    const notices: string[] = []
    const next = createAgentSession({
      ...params,
      capture: (async (_id: string, _content: unknown, opts: SendOptions) => {
        dispatched.push({ ...opts })
        return result("continued")
      }) as never,
    })
    await next.send("keep going", {
      gate: createPermissionGate({ yes: true }),
      onRestoreNotice: (message) => notices.push(message),
    })
    expect(dispatched[0]!.initialConversation).toEqual(snapshot)
    // Nothing was left out of the model's context, so nothing to report.
    expect(notices).toEqual([])
    await next.close()
  })

  it.each([
    ["no snapshot", { text: "partial" }],
    [
      "an unresolved tool call",
      {
        text: "",
        conversationSnapshot: [
          { role: "user", content: "x" },
          { role: "assistant", content: [{ type: "tool-call", toolCallId: "open" }] },
        ],
      },
    ],
  ])("records nothing a restore would reject (%s)", async (_name, partial) => {
    const { fsx } = memFs()
    const session = createAgentSession({
      config: cfg({ provider: "deepseek" }),
      home: HOME,
      sessionId: "interrupted-unsaved",
      transcriptFs: fsx,
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
      resolveOptions: async () => ({ provider: "deepseek", model: "m" }) as never,
      capture: (async () => {
        throw interrupted({ partial })
      }) as never,
    })
    await expect(
      session.send("go", { gate: createPermissionGate({ yes: true }) })
    ).rejects.toMatchObject({ code: "aborted" })
    await session.close()
    expect(readTranscript(HOME, "interrupted-unsaved", fsx).map((e) => e.role)).toEqual(["user"])
  })

  it("keeps the native SDK session id of an interrupted Anthropic turn", async () => {
    const { fsx } = memFs()
    const session = createAgentSession({
      config: cfg({ provider: "anthropic" }),
      home: HOME,
      sessionId: "interrupted-native",
      transcriptFs: fsx,
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
      resolveOptions: async () => ({ provider: "anthropic", model: "m" }) as never,
      capture: (async () => {
        throw interrupted({ partial: { text: "", sdkSessionId: "native-1" } })
      }) as never,
    })
    await expect(
      session.send("go", { gate: createPermissionGate({ yes: true }) })
    ).rejects.toMatchObject({ code: "aborted" })
    await session.close()
    expect(readTranscript(HOME, "interrupted-native", fsx).at(-1)).toMatchObject({
      role: "assistant",
      meta: {
        interrupted: true,
        runtimeHistory: { runtime: "claude-agent-sdk", sdkSessionId: "native-1" },
      },
    })
  })
})

it.each([false, undefined])(
  "passes dialog availability %s to the existing guarded tool executor",
  async (allowUserInteraction) => {
    const { makeConfiguredCliPluginToolHandle } = await import("./configured-plugin-tool-handle")
    const handle = jest.mocked(makeConfiguredCliPluginToolHandle)
    handle.mockClear()
    const session = createAgentSession({
      config: cfg(),
      home: HOME,
      allowUserInteraction,
      transcriptFs: memFs().fsx,
      resolveSkillIds: () => [],
      ensureDb: async () => {},
      primePromptOverrides: async () => ({}),
      bootstrap: jest
        .fn()
        .mockResolvedValue({ transport: {}, shutdown: jest.fn().mockResolvedValue(undefined) }),
      resolveOptions: jest.fn().mockResolvedValue({ model: "claude-x", provider: "anthropic" }),
      capture: jest.fn(async () => result("ok")),
    })
    try {
      await session.send("hi", { gate: createPermissionGate({ yes: true }) })
      expect(handle).toHaveBeenCalledWith(
        expect.any(Object),
        undefined,
        allowUserInteraction !== false
      )
    } finally {
      await session.close()
    }
  }
)

it("binds the sidecar session to the runtime authority and stamps only fenced sends", async () => {
  const admit = jest.fn(() => ({ allowed: true, leaseTtlMs: 1000 }))
  const bootstrap = jest.fn(
    async (_cwd: string, _options?: import("../runtime/shared-sidecar").SidecarLeaseOptions) => ({
      transport: {} as never,
      shutdown: jest.fn(async () => {}),
    })
  )
  const closeSession = jest.fn(async () => {})
  const registerSpy = (jest.requireMock("./turn-dispatch") as typeof import("./turn-dispatch"))
    .registerTurnSubagentContext as jest.MockedFunction<
    typeof import("./turn-dispatch").registerTurnSubagentContext
  >
  registerSpy.mockClear()
  const stamps: unknown[] = []
  const capture = jest.fn(async (id: string, _content: unknown, options: SendOptions) => {
    expect(id).toBe("runtime-session")
    stamps.push(options.workerToolAdmission)
    return { ...result("ok"), sdkSessionId: "native-sdk-session" }
  })
  const session = createAgentSession({
    config: cfg(),
    sessionId: "runtime-session",
    home: HOME,
    admitWorkerTool: admit,
    bootstrap,
    closeSession,
    capture: capture as never,
    transcriptFs: memFs().fsx,
    resolveSkillIds: () => [],
    ensureDb: async () => {},
    primePromptOverrides: async () => ({}),
    resolveOptions: async () => ({ provider: "anthropic", model: "m" }) as never,
  })
  try {
    await session.send("generic", { gate: createPermissionGate({ yes: true }) })
    await session.send("worker", {
      gate: createPermissionGate({ yes: true }),
      workerToolAdmission: true,
    })
    await session.send("worker again", {
      gate: createPermissionGate({ yes: true }),
      workerToolAdmission: true,
    })
    expect(stamps).toEqual([undefined, true, true])
    // Subagents of a fenced turn are admitted against this root session.
    expect(registerSpy.mock.calls.map(([params]) => params.workerToolAdmissionSessionId)).toEqual([
      undefined,
      "runtime-session",
      "runtime-session",
    ])
    expect(closeSession).toHaveBeenCalledTimes(1)
    expect(closeSession).toHaveBeenCalledWith("runtime-session")
    expect(bootstrap.mock.calls[0]?.[1]?.workerToolAdmission).toEqual({
      sessionId: "runtime-session",
      admit,
    })
  } finally {
    await session.close()
  }
})

describe("applyTurnTrace", () => {
  it("stamps one turn's context onto the reused options and clears it for an untraced turn", () => {
    const options = { model: "m" } as SendOptions
    applyTurnTrace(options, {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      rootSpanId: "00f067aa0ba902b7",
    })
    expect(options).toMatchObject({
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    })
    // The next turn has no caller span: it must not inherit this one's parent.
    applyTurnTrace(options, undefined)
    expect(options).not.toHaveProperty("traceId")
    expect(options).not.toHaveProperty("spanId")
    expect(options).not.toHaveProperty("traceparent")
    expect(options.model).toBe("m")
  })
})

describe("incognito sessions (--no-session)", () => {
  const gate = () => ({ gate: createPermissionGate({ yes: true }) })
  const claudeOptions = (): SendOptions => ({
    provider: "anthropic",
    model: "claude-x",
    cwd: "/work",
    execution: {
      runtimeAdapter: "claude-agent-sdk",
      hostRef: "cli-host",
      capabilities: { effective: [] },
    } as never,
    claudeAgentSdk: { version: 1, enableFileCheckpointing: true, prewarm: { enabled: true } },
  })
  const memoryStore = { backend: "memory", workspace: "/work" }

  it("keeps the Claude Agent SDK conversation in the sidecar's memory store and deletes it on close", async () => {
    // A real, empty home: the default transcript store must stay in memory.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-incognito-runner-"))
    try {
      const dispatched: SendOptions[] = []
      let turn = 0
      const deleteSdkSession = jest.fn(async () => undefined)
      const closeSession = jest.fn(async () => undefined)
      const onResolvedExecutionSpec = jest.fn()
      const session = createAgentSession({
        config: cfg({ provider: "anthropic" }),
        home,
        sessionId: "incognito",
        incognito: true,
        bootstrap: async () =>
          ({ transport: {}, isCurrent: () => true, shutdown: async () => {} }) as never,
        resolveOptions: async (ctx) => {
          ctx.onResolvedExecutionSpec?.({ runtimeAdapter: "claude-agent-sdk" } as never)
          return claudeOptions()
        },
        onResolvedExecutionSpec,
        closeSession,
        deleteSdkSession,
        capture: (async (_id: string, _content: unknown, opts: SendOptions) => {
          dispatched.push(structuredClone(opts))
          turn += 1
          return { ...result(`A${turn}`), sdkSessionId: "11111111-1111-4111-8111-111111111111" }
        }) as never,
      })
      await session.send("Q1", gate())
      await session.send("Q2", gate())

      expect(dispatched[0]!.claudeAgentSdk).toEqual({
        version: 1,
        persistSession: true,
        sessionStore: memoryStore,
      })
      // Turn 2 resumes the same conversation from the memory store.
      expect(dispatched[1]!.resumeSessionId).toBe("11111111-1111-4111-8111-111111111111")
      expect(dispatched[1]!.claudeAgentSdk?.sessionStore).toEqual(memoryStore)
      // Native file checkpoints are SDK backups the store cannot hold.
      expect(onResolvedExecutionSpec).toHaveBeenCalledWith(
        expect.objectContaining({ runtimeAdapter: "claude-agent-sdk" }),
        false
      )
      expect(fs.readdirSync(home)).toEqual([])

      await session.close()
      expect(deleteSdkSession).toHaveBeenCalledTimes(1)
      expect(deleteSdkSession).toHaveBeenCalledWith(
        "11111111-1111-4111-8111-111111111111",
        expect.objectContaining({
          cwd: "/work",
          execution: expect.objectContaining({ hostRef: "cli-host" }),
          claudeAgentSdk: expect.objectContaining({ sessionStore: memoryStore }),
        })
      )
      expect(fs.readdirSync(home)).toEqual([])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("keeps the memory store when `/mcp` or `/skill` rebuilds the options mid-conversation", async () => {
    const dispatched: SendOptions[] = []
    const session = createAgentSession({
      config: cfg({ provider: "anthropic" }),
      home: HOME,
      sessionId: "incognito-rebuild",
      incognito: true,
      transcriptFs: memFs().fsx,
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
      resolveOptions: async () => claudeOptions(),
      deleteSdkSession: async () => undefined,
      capture: (async (_id: string, _content: unknown, opts: SendOptions) => {
        dispatched.push(structuredClone(opts))
        return { ...result("A"), sdkSessionId: "22222222-2222-4222-8222-222222222222" }
      }) as never,
    })
    await session.send("Q1", gate())
    session.invalidateOptions?.()
    await session.send("Q2", gate())
    expect(dispatched[1]!.claudeAgentSdk?.sessionStore).toEqual(memoryStore)
    expect(dispatched[1]!.resumeSessionId).toBe("22222222-2222-4222-8222-222222222222")
    await session.close()
  })

  it("adds no Claude SDK store to a session on Cognia's own loop", async () => {
    const dispatched: SendOptions[] = []
    const session = createAgentSession({
      config: cfg({ provider: "openai" }),
      home: HOME,
      sessionId: "incognito-ai-sdk",
      incognito: true,
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
      resolveOptions: async () => ({ provider: "openai", model: "gpt-x", cwd: "/work" }),
      capture: (async (_id: string, _content: unknown, opts: SendOptions) => {
        dispatched.push(structuredClone(opts))
        return result("A")
      }) as never,
    })
    await session.send("Q1", gate())
    expect(dispatched[0]!.claudeAgentSdk).toBeUndefined()
    await session.close()
  })

  it("never crosses a native conversation between memory and disk on restore", async () => {
    const capture = (async () => ({
      ...result("A"),
      sdkSessionId: "33333333-3333-4333-8333-333333333333",
    })) as never
    const base = {
      config: cfg({ provider: "anthropic" }),
      home: HOME,
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
      resolveOptions: async () => claudeOptions(),
      deleteSdkSession: async () => undefined,
      capture,
    }
    // An incognito transcript names the memory store; a normal session that
    // somehow read it must refuse instead of resuming a conversation that died
    // with its sidecar.
    const incognitoFs = memFs().fsx
    const incognito = createAgentSession({
      ...base,
      sessionId: "crossing",
      incognito: true,
      transcriptFs: incognitoFs,
    })
    await incognito.send("Q1", gate())
    await incognito.close()
    const normal = createAgentSession({ ...base, sessionId: "crossing", transcriptFs: incognitoFs })
    await expect(normal.send("Q2", gate())).rejects.toThrow(
      /kept in memory by an incognito session/
    )
    await normal.close()

    // And an incognito session must not append to a conversation on disk.
    const diskFs = memFs().fsx
    const persisted = createAgentSession({ ...base, sessionId: "disk", transcriptFs: diskFs })
    await persisted.send("Q1", gate())
    await persisted.close()
    const reopened = createAgentSession({
      ...base,
      sessionId: "disk",
      incognito: true,
      transcriptFs: diskFs,
    })
    await expect(reopened.send("Q2", gate())).rejects.toThrow(
      /cannot continue a native SDK conversation stored on disk/
    )
    await reopened.close()
  })

  it("persists canonicalPrompt in the user transcript row while sending the preprocessed prompt to the model", async () => {
    const { fsx } = memFs()
    let modelInput: unknown
    const session = createAgentSession({
      config: cfg({ provider: "deepseek" }),
      sessionId: "shell-canonical",
      home: HOME,
      transcriptFs: fsx,
      resolveOptions: async () => ({ provider: "deepseek", model: "m" }),
      bootstrap: async () => ({ transport: {}, shutdown: async () => {} }) as never,
      capture: (async (_id: string, content: unknown) => {
        modelInput = content
        return result("ok")
      }) as never,
    })
    await session.send(
      '<shell_output command="ls" exit="0">\na.txt\n</shell_output>\n\nImplement the project.',
      {
        gate: createPermissionGate({ yes: true }),
        canonicalPrompt: "Implement the project.",
      }
    )
    expect(modelInput).toBe(
      '<shell_output command="ls" exit="0">\na.txt\n</shell_output>\n\nImplement the project.'
    )
    const userRow = readTranscript(HOME, "shell-canonical", fsx).find((r) => r.role === "user")
    expect(userRow?.content).toBe("Implement the project.")
    await session.close()
  })
})
