/**
 * @jest-environment node
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import type { McpServer, SendOptions } from "@cognia/agent-config-types"
import { DEFAULT_BUILTIN_TOOLS } from "@cognia/agent-config-types"

import { createCliContextAssembler, prependTextBlock, twinContextBlock } from "./session-context"
import { DEFAULT_RESOLVED_CONFIG, type ResolvedConfig } from "../config/schema"
import { configureCliLogging } from "../config/cli-logging"
import { CliDbSnapshotError, ensureCliDb } from "../db/bootstrap"
import type { AgentSummary } from "./discover-agents"
import {
  buildDispatchAgentManifestEntry,
  DISPATCH_AGENT_TOOL_NAME,
  TASK_TOOL_NAME,
} from "@/lib/ai/agent/execution/delegation/dispatch-agent-tool"
import { LOAD_SKILL_RESOURCE_TOOL_NAME, LOAD_SKILL_TOOL_NAME } from "./skill-load-tool"
import type { BuiltAttachmentContent } from "./attachments/build"
import type { TwinContextResult } from "../twin/context-client"

jest.mock("@/lib/db/skills", () => {
  const actual = jest.requireActual<typeof import("@/lib/db/skills")>("@/lib/db/skills")
  return { ...actual, listSkillsByIds: jest.fn(actual.listSkillsByIds) }
})

const mockEnsurePluginRuntime = jest.fn(async (_deps?: { scope?: string }) => ({
  ok: true,
  toolCount: 0,
}))
jest.mock("../plugin/plugin-runtime", () => ({
  ...jest.requireActual("../plugin/plugin-runtime"),
  ensurePluginRuntime: (deps?: { scope?: string }) => mockEnsurePluginRuntime(deps),
}))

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

const subagent = (id: string): AgentSummary => ({
  id,
  name: id,
  description: `${id} agent`,
  def: { id, name: id, description: `${id} agent`, prompt: `p-${id}` },
})

/** A minimal successful twin response. */
const twin = (applied: { stable?: string; dynamic?: string }): TwinContextResult => ({
  ok: true,
  applied: { systemPrompt: applied.stable ?? "", ...applied },
  degraded: false,
  sources: [],
  styleSampleCount: 0,
})

const emptyContent = (prompt: string): BuiltAttachmentContent => ({
  content: prompt,
  imageCount: 0,
  documentCount: 0,
  injectedFiles: [],
  ocr: [],
  failed: [],
  skipped: [],
})

/** Assembler with every disk/network seam stubbed. */
function makeAssembler(
  overrides: Partial<Parameters<typeof createCliContextAssembler>[0]> = {},
  config = cfg()
) {
  return createCliContextAssembler({
    config,
    sessionId: "s1",
    home: HOME,
    now: () => 1_700_000_000_000,
    resolveOptions: async () => ({ systemPrompt: "sys", model: "claude-x" }) as SendOptions,
    buildContent: (prompt) => emptyContent(prompt),
    resolveMcpServers: () => [],
    resolveSkillIds: () => [],
    resolveLoadableSkills: async () => [],
    resolveDisabledMcpTools: () => new Set<string>(),
    ensureDb: async () => undefined,
    resolveApprovedTools: () => new Set<string>(),
    loadPluginRuntime: async () => undefined,
    resolveAgents: async () => [],
    resolveAgentMode: async () => null,
    fetchTwin: async () => null,
    primePromptOverrides: async () => ({}),
    ...overrides,
  })
}

it("does not call the twin bridge in minimal and re-resolves after a mode change", async () => {
  const fetchTwin = jest.fn(async () => twin({ stable: "persona", dynamic: "recall" }))
  const config = cfg({
    engine: "ai-sdk",
    engineMode: "minimal",
    twin: { enabled: true, characterId: "twin" },
  })
  const assembler = makeAssembler(
    { fetchTwin, resolveOptions: async (ctx) => ({ engineMode: ctx.session?.engineMode }) },
    config
  )
  const first = await assembler.resolveSession()
  expect(first.sendOptions.engineMode).toBe("minimal")
  const turn = await assembler.resolveTurn("hi", first)
  expect(turn.dynamicTwinContext).toBeUndefined()
  expect(fetchTwin).not.toHaveBeenCalled()
  assembler.invalidate({ engineMode: "enhanced" })
  const second = await assembler.resolveSession()
  expect(second.sendOptions.engineMode).toBe("enhanced")
  expect((await assembler.resolveTurn("hello", second)).dynamicTwinContext).toBe("recall")
})

describe("createCliContextAssembler — session context", () => {
  it("injects the HTTP policy together with its hook groups into the sidecar", async () => {
    const home = mkdtempSync(join(tmpdir(), "cli-hook-settings-"))
    try {
      const hook = { type: "http", url: "https://hooks.example/check" }
      const file = join(home, "config.json")
      writeFileSync(
        file,
        JSON.stringify({ allowedHttpHookUrls: [], hooks: { PreToolUse: [{ hooks: [hook] }] } })
      )
      const { sendOptions } = await makeAssembler({ home }).resolveSession()
      expect(sendOptions.allowedHttpHookUrls).toEqual([])
      expect(sendOptions.hooks?.PreToolUse).toContainEqual(
        expect.objectContaining({ origin: file, source: "user", hooks: [hook] })
      )
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("offers the pet creation skill only on matching turns and honors its stored status", async () => {
    const db = await import("@/lib/db/skills")
    const rows = jest.mocked(db.listSkillsByIds).mockResolvedValueOnce([])
    const assembler = makeAssembler({}, cfg({ skillLoadMode: "name" }))
    const session = await assembler.resolveSession()
    const create = await assembler.resolveTurn("帮我创建一只桌宠", session)
    expect(create.contextualSkillIds).toEqual(["skill_builtin_hatch_pet"])
    expect(create.content).toContain("hatch-pet")
    expect((await assembler.resolveTurn("feed my pet", session)).contextualSkillIds).toBeUndefined()
    rows.mockResolvedValueOnce([
      {
        id: "skill_builtin_hatch_pet",
        name: "hatch-pet",
        status: "disabled",
        content: "",
        createdAt: 0,
        updatedAt: 0,
      },
    ])
    assembler.invalidate()
    const disabled = await assembler.resolveSession()
    expect(
      (await assembler.resolveTurn("Use $hatch-pet", disabled)).contextualSkillIds
    ).toBeUndefined()
  })

  it("carries the resolver's injected resource scope without treating it as a user-selected skill", async () => {
    const scope = {
      allowedSkillIds: ["skill_builtin_workflow_authoring"],
      deliveredSkillIds: [],
      allowDisabledSkillIds: [],
    }
    const assembler = makeAssembler({
      sessionKind: "workflow-editor",
      resolveOptions: async (ctx) => {
        ctx.onResolvedSkillLoadScope?.(scope)
        return { model: "m", provider: "openai" } as SendOptions
      },
    })
    const session = await assembler.resolveSession()
    expect(session.skillLoadScope).toEqual(scope)
    expect(session.activeSkillIds).toEqual([])
  })

  it.each([true, false])(
    "scopes workflow resources at runtime under static loader schemas with an OCR catalog=%s",
    async (withCatalog) => {
      const assembler = makeAssembler({
        sessionKind: "workflow-editor",
        resolveSkillIds: () => (withCatalog ? ["skill_builtin_ocr_extraction"] : []),
        resolveLoadableSkills: async () =>
          withCatalog ? [{ id: "skill_builtin_ocr_extraction", name: "OCR" }] : [],
        resolveOptions: async (ctx) => {
          ctx.onResolvedSkillLoadScope?.({
            allowedSkillIds: [
              "skill_builtin_workflow_authoring",
              ...(withCatalog ? ["skill_builtin_ocr_extraction"] : []),
            ],
            deliveredSkillIds: [],
            allowDisabledSkillIds: [],
          })
          return { model: "m", provider: "openai" } as SendOptions
        },
      })
      const session = await assembler.resolveSession()
      expect(session.skillLoadScope?.allowedSkillIds).toEqual([
        "skill_builtin_workflow_authoring",
        ...(withCatalog ? ["skill_builtin_ocr_extraction"] : []),
      ])
      expect(session.activeSkillIds).toEqual(withCatalog ? ["skill_builtin_ocr_extraction"] : [])
      const tools = session.sendOptions.pluginTools ?? []
      const resource = tools.find((tool) => tool.name === LOAD_SKILL_RESOURCE_TOOL_NAME)
      expect(resource).toBeDefined()
      const resourceSchema = resource!.jsonSchema as {
        properties: { skill_id: { type: string; enum?: string[] } }
      }
      expect(resourceSchema.properties.skill_id.type).toBe("string")
      expect(resourceSchema.properties.skill_id.enum).toBeUndefined()
      const body = tools.find((tool) => tool.name === LOAD_SKILL_TOOL_NAME)
      if (withCatalog) {
        const bodySchema = body!.jsonSchema as typeof resourceSchema
        expect(bodySchema.properties.skill_id.type).toBe("string")
        expect(bodySchema.properties.skill_id.enum).toBeUndefined()
      } else {
        expect(body).toBeUndefined()
      }
    }
  )

  it("rejects failed plugin startup before resolving tools and allows a clean retry", async () => {
    let attempts = 0
    const resolveOptions = jest.fn(async () => ({ model: "claude-x" }) as SendOptions)
    const assembler = makeAssembler(
      {
        resolveOptions,
        loadPluginRuntime: async () =>
          ++attempts === 1
            ? { ok: false, toolCount: 0, error: "Cannot find package lib0" }
            : { ok: true, toolCount: 4 },
      },
      cfg({ pluginTools: true })
    )
    await expect(assembler.resolveSession()).rejects.toMatchObject({
      code: "plugin_runtime_unavailable",
      retryable: true,
      message: expect.stringContaining("Cannot find package lib0"),
    })
    expect(resolveOptions).not.toHaveBeenCalled()
    expect(assembler.peek()).toBeNull()
    await expect(assembler.resolveSession()).resolves.toBeDefined()
    expect(resolveOptions).toHaveBeenCalledTimes(1)
  })
  it("builds the next turn from updated settings without mutating the caller's config", async () => {
    const config = cfg({ systemPrompt: "first" })
    const assembler = makeAssembler(
      {
        resolveOptions: async (ctx) => ({ systemPrompt: ctx.session?.systemPrompt }) as SendOptions,
      },
      config
    )
    await assembler.resolveSession()
    assembler.invalidate({ systemPrompt: "changed", additionalRoots: ["/second"] })
    const next = await assembler.resolveSession()
    expect(next.sendOptions.systemPrompt).toContain("changed")
    expect(next.additionalDirectories).toEqual(["/second"])
    expect(config.systemPrompt).toBe("first")
  })

  it("resolves once and caches; invalidate forces a re-resolve", async () => {
    let calls = 0
    const assembler = makeAssembler({
      resolveOptions: async () => {
        calls += 1
        return { systemPrompt: `sys-${calls}` } as SendOptions
      },
    })
    const first = await assembler.resolveSession()
    expect(await assembler.resolveSession()).toBe(first)
    expect(calls).toBe(1)
    assembler.invalidate()
    const second = await assembler.resolveSession()
    expect(second).not.toBe(first)
    expect(calls).toBe(2)
  })

  it("dedupes concurrent first resolves so the plugin runtime hydrates once", async () => {
    let hydrations = 0
    const assembler = makeAssembler(
      { loadPluginRuntime: async () => void (hydrations += 1) },
      cfg({ pluginTools: true })
    )
    const [a, b] = await Promise.all([assembler.resolveSession(), assembler.resolveSession()])
    expect(a).toBe(b)
    expect(hydrations).toBe(1)
  })

  it("loads the plugin runtime for a sandboxed session even without pluginTools", async () => {
    // The four `sandbox_*` tools ARE plugin tools, and sandbox mode denies the
    // unsandboxed Bash / Edit / Write. Without the runtime the model reaches
    // the turn with no shell tool at all, and the OS-tier executor, which the
    // same bootstrap registers, is never installed either.
    let hydrations = 0
    const assembler = makeAssembler(
      { loadPluginRuntime: async () => void (hydrations += 1) },
      cfg({ sandbox: { enabled: true } })
    )
    await assembler.resolveSession()
    expect(hydrations).toBe(1)
  })

  it.each([
    ["a sandboxed session", { sandbox: { enabled: true } }, "sandbox"],
    ["--plugin-tools", { sandbox: { enabled: true }, pluginTools: true }, "all"],
    ["--dev-plugins", { devPlugins: true }, "all"],
  ] as const)("asks for as much of the runtime as %s needs (P03)", async (_name, config, scope) => {
    mockEnsurePluginRuntime.mockClear()
    const assembler = makeAssembler({ loadPluginRuntime: undefined }, cfg(config))
    await assembler.resolveSession()
    expect(mockEnsurePluginRuntime).toHaveBeenCalledTimes(1)
    expect(mockEnsurePluginRuntime.mock.calls[0]![0]).toMatchObject({ scope })
  })

  it("stops building at the next step once the session has closed (P01)", async () => {
    const lifetime = new AbortController()
    const resolveOptions = jest.fn()
    const primePromptOverrides = jest.fn(async () => {
      lifetime.abort(new Error("agent session is closed"))
      return {}
    })
    const assembler = makeAssembler({
      signal: lifetime.signal,
      primePromptOverrides,
      resolveOptions,
    })
    await expect(assembler.resolveSession()).rejects.toThrow("agent session is closed")
    expect(primePromptOverrides).toHaveBeenCalledTimes(1)
    expect(resolveOptions).not.toHaveBeenCalled()
  })

  it("does not load it for a sandbox block that only sets a ceiling", async () => {
    // A policy with `enabled` unset is a ceiling for Computer Use confinement,
    // not a request to swap the shell tools.
    let hydrations = 0
    const assembler = makeAssembler(
      { loadPluginRuntime: async () => void (hydrations += 1) },
      cfg({ sandbox: { policy: { network: "off" } } })
    )
    await assembler.resolveSession()
    expect(hydrations).toBe(0)
  })

  it("peek stays null until the first resolve", async () => {
    const assembler = makeAssembler()
    expect(assembler.peek()).toBeNull()
    const ctx = await assembler.resolveSession()
    expect(assembler.peek()).toBe(ctx)
    assembler.invalidate()
    expect(assembler.peek()).toBeNull()
  })

  it("unions the config disabledTools deny-list into disallowedTools with the /mcp overlay", async () => {
    const assembler = makeAssembler(
      {
        resolveOptions: async () =>
          ({ disallowedTools: ["from-resolver"] }) as unknown as SendOptions,
        resolveDisabledMcpTools: () => new Set(["mcp__github__push"]),
      },
      cfg({ disabledTools: ["bash", "mcp__github__push"] })
    )
    const ctx = await assembler.resolveSession()
    expect(ctx.sendOptions.disallowedTools).toEqual(["from-resolver", "mcp__github__push", "bash"])
  })

  it("leaves disallowedTools untouched when no overlay applies", async () => {
    const assembler = makeAssembler({
      resolveOptions: async () => ({ disallowedTools: ["from-resolver"] }) as SendOptions,
    })
    const ctx = await assembler.resolveSession()
    expect(ctx.sendOptions.disallowedTools).toEqual(["from-resolver"])
  })

  it("surfaces dispatch_agent and drops the desktop SDK-native agents map", async () => {
    const assembler = makeAssembler({
      resolveOptions: async () =>
        ({ systemPrompt: "sys", agents: { desktop: {} } }) as unknown as SendOptions,
      resolveAgents: async () => [subagent("explorer")],
    })
    const ctx = await assembler.resolveSession()
    expect(ctx.subagentToolEnabled).toBe(true)
    expect(ctx.sendOptions.pluginTools?.map((t) => t.name)).toContain(DISPATCH_AGENT_TOOL_NAME)
    expect((ctx.sendOptions as Record<string, unknown>).agents).toBeUndefined()
    expect(ctx.agents.map((a) => a.id)).toEqual(["explorer"])
  })

  it.each([{ ids: ["general-purpose"] }, { ids: [] }])(
    "replaces desktop dispatch schemas with exactly the available CLI agents (%j)",
    async ({ ids }) => {
      const desktop = buildDispatchAgentManifestEntry([subagent("desktop-only")])
      const other = { ...desktop, name: "unrelated" }
      const ctx = await makeAssembler({
        resolveAgents: async () => ids.map(subagent),
        resolveOptions: async () => ({
          model: "m",
          pluginTools: [desktop, other, { ...desktop, name: TASK_TOOL_NAME }],
        }),
      }).resolveSession()
      const expected = ids.length ? [buildDispatchAgentManifestEntry(ids.map(subagent))] : []
      expect(ctx.sendOptions.pluginTools).toEqual([other, ...expected])
      expect(ctx.subagentToolEnabled).toBe(ids.length > 0)
    }
  )

  it("advertises no dispatch tool when there are no dispatchable subagents", async () => {
    const ctx = await makeAssembler({ resolveAgents: async () => [] }).resolveSession()
    expect(ctx.subagentToolEnabled).toBe(false)
    expect(ctx.sendOptions.pluginTools?.map((t) => t.name) ?? []).not.toContain(
      DISPATCH_AGENT_TOOL_NAME
    )
  })

  it("adds load_skill only in name mode with at least one enabled skill", async () => {
    const nameMode = await makeAssembler(
      { resolveSkillIds: () => ["skill-a"] },
      cfg({ skillLoadMode: "name" })
    ).resolveSession()
    expect(nameMode.sendOptions.pluginTools?.map((t) => t.name)).toContain(LOAD_SKILL_TOOL_NAME)
    expect(nameMode.sendOptions.pluginTools?.map((t) => t.name)).toContain(
      LOAD_SKILL_RESOURCE_TOOL_NAME
    )
    expect(nameMode.activeSkillIds).toEqual(["skill-a"])

    const fullMode = await makeAssembler(
      { resolveSkillIds: () => ["skill-a"] },
      cfg({ skillLoadMode: "full" })
    ).resolveSession()
    expect(fullMode.sendOptions.pluginTools?.map((t) => t.name) ?? []).not.toContain(
      LOAD_SKILL_TOOL_NAME
    )
  })

  it("degrades to no skills — and records the snapshot error — when the db is unsafe", async () => {
    const err = new CliDbSnapshotError("corrupt", "/tmp/snapshot", "/tmp/preserved")
    const ctx = await makeAssembler({
      resolveSkillIds: () => ["skill-a"],
      ensureDb: async () => {
        throw err
      },
    }).resolveSession()
    expect(ctx.activeSkillIds).toEqual([])
    expect(ctx.databaseError).toBe(err)
  })

  it("keeps a transient db failure silent (no snapshot error surfaced)", async () => {
    const ctx = await makeAssembler({
      resolveSkillIds: () => ["skill-a"],
      ensureDb: async () => {
        throw new Error("locked")
      },
    }).resolveSession()
    expect(ctx.activeSkillIds).toEqual([])
    expect(ctx.databaseError).toBeNull()
  })

  it("opens the db once to resolve contextual built-in enablement for plain chat", async () => {
    let opened = 0
    await makeAssembler({ ensureDb: async () => void (opened += 1) }).resolveSession()
    expect(opened).toBe(1)
  })

  it("falls back to the built-in subagents when discovery throws", async () => {
    const ctx = await makeAssembler({
      resolveAgents: async () => {
        throw new Error("scan failed")
      },
    }).resolveSession()
    expect(ctx.agents.length).toBeGreaterThan(0)
    expect(ctx.subagentToolEnabled).toBe(true)
  })

  it("reports unsupported GUI fields once on headless mode startup", async () => {
    const home = mkdtempSync(join(tmpdir(), "cognia-agent-mode-"))
    const messages: string[] = []
    const restore = configureCliLogging({
      surface: "headless",
      env: {},
      sink: (line) => messages.push(line),
    })
    try {
      mkdirSync(join(home, "modes"))
      writeFileSync(
        join(home, "modes", "reviewer.json"),
        JSON.stringify({
          type: "custom-mode",
          mode: { name: "Reviewer", mcpTools: [{ serverId: "wiki", toolName: "read" }] },
        })
      )
      const assembler = makeAssembler(
        { home, resolveAgentMode: undefined },
        cfg({ agentMode: "reviewer" })
      )
      await assembler.resolveSession()
      await assembler.resolveSession()
      expect(messages.filter((line) => line.includes("Ignored GUI-only fields"))).toEqual([
        expect.stringContaining("mcpTools"),
      ])
    } finally {
      restore()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("does not dispatch plain chat when the configured mode disappeared", async () => {
    const resolveOptions = jest.fn()
    await expect(
      makeAssembler(
        { resolveAgentMode: undefined, resolveOptions },
        cfg({ agentMode: "missing-reviewer" })
      ).resolveSession()
    ).rejects.toThrow("missing-reviewer")
    expect(resolveOptions).not.toHaveBeenCalled()
  })

  it("keeps an unselected bad agent mode from breaking the turn", async () => {
    const ctx = await makeAssembler({
      resolveAgentMode: async () => {
        throw new Error("bad mode json")
      },
    }).resolveSession()
    expect(ctx.sendOptions.systemPrompt).toBe("sys")
  })

  it("exposes the resolved roots and a context version that tracks them", async () => {
    const a = await makeAssembler(
      {},
      cfg({ additionalRoots: ["/work/x", "/work/x"] })
    ).resolveSession()
    expect(a.additionalDirectories).toEqual(["/work/x"])
    const b = await makeAssembler({}, cfg({ additionalRoots: ["/work/y"] })).resolveSession()
    expect(b.contextVersion).not.toBe(a.contextVersion)
  })

  it("carries the resolved MCP rows so an external transport can read them", async () => {
    const rows = [{ name: "alpha", enabled: true } as unknown as McpServer]
    const ctx = await makeAssembler({ resolveMcpServers: () => rows }).resolveSession()
    expect(ctx.mcpServers).toBe(rows)
  })
})

describe("createCliContextAssembler — turn context", () => {
  it("reports attachments only when the prompt referenced something", async () => {
    const withRefs = makeAssembler({
      buildContent: async () => ({
        content: "hi",
        attachmentParts: [{ type: "file", mediaType: "text/plain", url: "", filename: "a.txt" }],
        imageCount: 1,
        documentCount: 0,
        injectedFiles: ["a.txt"],
        ocr: [],
        failed: [],
        skipped: [],
      }),
    })
    const session = await withRefs.resolveSession()
    expect((await withRefs.resolveTurn("hi @a.txt", session)).attachments).toEqual({
      imageCount: 1,
      documentCount: 0,
      injectedFiles: ["a.txt"],
      ocr: [],
      failed: [],
      skipped: [],
    })

    expect((await withRefs.resolveTurn("hi @a.txt", session)).attachmentParts).toEqual([
      { type: "file", mediaType: "text/plain", url: "", filename: "a.txt" },
    ])

    const plain = makeAssembler()
    const plainSession = await plain.resolveSession()
    expect((await plain.resolveTurn("hi", plainSession)).attachments).toBeNull()
  })

  it("emits the twin persona once and the dynamic recall every turn", async () => {
    const assembler = makeAssembler(
      {
        fetchTwin: async () => twin({ stable: "PERSONA", dynamic: "RECALL" }),
      },
      cfg({ twin: { enabled: true, characterId: "c1" } })
    )
    const session = await assembler.resolveSession()
    const first = await assembler.resolveTurn("one", session)
    expect(first.stableTwinContext).toBe("PERSONA")
    expect(first.dynamicTwinContext).toBe("RECALL")
    const second = await assembler.resolveTurn("two", session)
    expect(second.stableTwinContext).toBeUndefined()
    expect(second.dynamicTwinContext).toBe("RECALL")
  })

  it("re-emits the persona after invalidate (the rebuilt prompt lost it)", async () => {
    const assembler = makeAssembler(
      { fetchTwin: async () => twin({ stable: "PERSONA" }) },
      cfg({ twin: { enabled: true, characterId: "c1" } })
    )
    const session = await assembler.resolveSession()
    expect((await assembler.resolveTurn("one", session)).stableTwinContext).toBe("PERSONA")
    assembler.invalidate()
    const next = await assembler.resolveSession()
    expect((await assembler.resolveTurn("two", next)).stableTwinContext).toBe("PERSONA")
  })

  it("notices exactly once when the twin bridge is unreachable", async () => {
    const assembler = makeAssembler(
      { fetchTwin: async () => null },
      cfg({ twin: { enabled: true, characterId: "c1" } })
    )
    const session = await assembler.resolveSession()
    expect((await assembler.resolveTurn("one", session)).twinNotice).toMatch(/not reachable/)
    expect((await assembler.resolveTurn("two", session)).twinNotice).toBeUndefined()
  })

  it("never fetches the twin when grounding is off or unconfigured", async () => {
    let fetched = 0
    const off = makeAssembler({ fetchTwin: async () => void ++fetched as never })
    const session = await off.resolveSession()
    await off.resolveTurn("one", session)
    const unconfigured = makeAssembler(
      { fetchTwin: async () => void ++fetched as never },
      cfg({ twin: { enabled: true } })
    )
    await unconfigured.resolveTurn("one", await unconfigured.resolveSession())
    expect(fetched).toBe(0)
  })
})

describe("twin content helpers", () => {
  it("wraps recall in the shared envelope", () => {
    expect(twinContextBlock("R")).toBe("<twin-context>\nR\n</twin-context>")
  })

  it("prepends to a string prompt and to multimodal blocks alike", () => {
    expect(prependTextBlock("hi", "B")).toBe("B\n\nhi")
    expect(prependTextBlock([{ type: "image", source: {} }] as never, "B")).toEqual([
      { type: "text", text: "B" },
      { type: "image", source: {} },
    ])
  })

  it("returns the content untouched for an empty block", () => {
    expect(prependTextBlock("hi", "")).toBe("hi")
  })
})

describe("Prompt Center overrides (ADR-0236)", () => {
  it("primes overrides for the cwd and resolves slots against the workspace mounting it", async () => {
    const prime = jest.fn(async () => ({ workspaceId: "ws-1" }))
    let seen: { promptWorkspaceId?: string; systemPrompt?: string } = {}
    await makeAssembler({
      primePromptOverrides: prime,
      resolveOptions: async (ctx) => {
        seen = {
          promptWorkspaceId: ctx.promptWorkspaceId,
          systemPrompt: ctx.session?.systemPrompt,
        }
        return { systemPrompt: "sys", model: "claude-x" } as SendOptions
      },
    }).resolveSession()
    expect(prime).toHaveBeenCalledWith("/work")
    expect(seen.promptWorkspaceId).toBe("ws-1")
  })

  it("does not open the store for overrides after it was found unsafe", async () => {
    const prime = jest.fn(async () => ({}))
    await makeAssembler({
      primePromptOverrides: prime,
      resolveSkillIds: () => ["skill-a"],
      ensureDb: async () => {
        throw new CliDbSnapshotError("corrupt", "/home/u/.cognia/db.json", "/x.bak")
      },
    })
      .resolveSession()
      .catch(() => undefined)
    expect(prime).not.toHaveBeenCalled()
  })
})

describe("createCliContextAssembler — attachment sources", () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cli-attachment-"))
    writeFileSync(join(home, "notes.txt"), "attached text")
  })

  afterEach(async () => {
    const { disposeOpenCliDb } = await import("../db/bootstrap")
    await disposeOpenCliDb()
    const { __resetDbForTesting } = await import("@/lib/db/schema")
    __resetDbForTesting()
    rmSync(home, { recursive: true, force: true })
  })

  const attach = async () => {
    const assembler = makeAssembler(
      { home, buildContent: undefined, ensureDb: () => ensureCliDb({ home }) },
      cfg({ cwd: home })
    )
    const turn = await assembler.resolveTurn("read @notes.txt", await assembler.resolveSession())
    expect(turn.attachments?.injectedFiles).toEqual(["notes.txt"])
    const { listSessionAssets } = await import("@/lib/db/session-assets")
    const { getDb } = await import("@/lib/db/schema")
    return { assets: await listSessionAssets("s1"), sessions: await getDb().sessions.count() }
  }

  it("records a kept source when this process owns the store", async () => {
    const { assets, sessions } = await attach()
    expect(assets).toEqual([expect.objectContaining({ filename: "notes.txt", temporary: false })])
    expect(sessions).toBe(1)
  })

  it("marks the source temporary when another process owns the store", async () => {
    writeFileSync(
      join(home, "db.json.lock"),
      JSON.stringify({
        lockVersion: 1,
        pid: process.pid,
        host: hostname(),
        startedAt: new Date().toISOString(),
        token: "held-elsewhere",
        heartbeatAt: Date.now(),
        cliVersion: "9.9.9",
      })
    )
    const { assets, sessions } = await attach()
    expect(assets).toEqual([expect.objectContaining({ filename: "notes.txt", temporary: true })])
    expect(sessions).toBe(0)
  })
})
