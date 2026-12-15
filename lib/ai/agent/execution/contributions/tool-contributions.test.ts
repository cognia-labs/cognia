const mockEgressTaint = jest.fn(async (..._args: unknown[]) => ({
  verified: true,
  marks: [] as unknown[],
}))
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  readRunPersonalTaint: (...args: unknown[]) => mockEgressTaint(...args),
}))
import type {
  ModuleToolFamily,
  ModuleToolsEntry,
  ToolCallContext,
  ToolSurfaceContext,
} from "@/lib/modules/manifest-types"
import {
  __resetContributedToolsForTests,
  collectContributedTools,
  contributedToolPluginId,
  findContributedTool,
  isHostOwnedReadTool,
  rulesetForTools,
  runContributedTool,
  toolSurfaceHost,
  toolOwnerBeforePlugin,
} from "./tool-contributions"
import {
  __resetContextSessionStateForTests,
  replaceContextSessionState,
} from "@/lib/ai/agent/execution/contributions/context-session-state"

const ctx: ToolSurfaceContext = {
  session: null,
  agent: null,
  settings: null,
  activeGoal: null,
  prompts: { snapshot: null, context: {} },
  host: "desktop",
  activeProject: null,
}

const schema = { type: "object", properties: {} }
const tool = (name: string) => ({ name, description: `${name} does a thing`, jsonSchema: schema })

function family(overrides: Partial<ModuleToolFamily> = {}): ModuleToolFamily {
  return { surface: () => null, run: async () => ({ ok: true }), ...overrides }
}

function entry(
  module: string,
  declare: ModuleToolsEntry["declare"],
  toolFamily: ModuleToolFamily | (() => Promise<never>),
  stage: ModuleToolsEntry["stage"] = "stable"
): ModuleToolsEntry {
  return {
    module,
    stage,
    declare,
    load:
      typeof toolFamily === "function"
        ? (toolFamily as () => Promise<never>)
        : async () => ({ toolFamily }),
  }
}

const crate = (toolFamily: ModuleToolFamily | (() => Promise<never>)) =>
  entry(
    "crate",
    {
      crate_list: { consent: "allow", effect: "read" },
      crate_tidy: { consent: "ask", effect: "write" },
      crate_send: { consent: "per-call", effect: "outbound" },
    },
    toolFamily
  )

beforeEach(() => {
  __resetContributedToolsForTests()
  __resetContextSessionStateForTests()
  jest.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe("tool ownership before plugins", () => {
  it("reserves non-fallback declarations and leaves fallback names to plugins", () => {
    const entries = [
      entry(
        "owner",
        {
          owned: { consent: "allow", effect: "read" },
          fallback: { consent: "allow", effect: "read", precedence: "fallback" },
          web_search: { consent: "allow", effect: "read", precedence: "fallback" },
        },
        family()
      ),
    ]
    expect(toolOwnerBeforePlugin("owned", entries)).toBe("cognia-owner-builtin")
    expect(toolOwnerBeforePlugin("fallback", entries)).toBeUndefined()
    expect(toolOwnerBeforePlugin("web_search", entries)).toBe("cognia-web-builtin")
    expect(toolOwnerBeforePlugin("unclaimed", entries)).toBeUndefined()
    expect(toolOwnerBeforePlugin("toString", entries)).toBeUndefined()
    entries[0].declare.web_search.precedence = undefined
    expect(toolOwnerBeforePlugin("web_search", entries)).toBe("cognia-owner-builtin")
  })

  it("counts only a Host-owned read as one a marked run may call", () => {
    const entries = [
      crate(family()),
      entry(
        "lab",
        {
          lab_read: { consent: "allow", effect: "read" },
          lab_fallback: { consent: "allow", effect: "read", precedence: "fallback" },
        },
        family(),
        "experimental"
      ),
    ]
    expect(isHostOwnedReadTool("crate_list", entries)).toBe(true)
    expect(isHostOwnedReadTool("crate_tidy", entries)).toBe(false)
    expect(isHostOwnedReadTool("crate_send", entries)).toBe(false)
    // A fallback name belongs to a plugin first, an experimental module's is
    // never routed to it, and a prefixed name is not the module's.
    expect(isHostOwnedReadTool("lab_fallback", entries)).toBe(false)
    expect(isHostOwnedReadTool("lab_read", entries)).toBe(false)
    expect(isHostOwnedReadTool("mcp__cognia-plugin-tools__crate_list", entries)).toBe(false)
    expect(isHostOwnedReadTool("attachment_read", entries)).toBe(true)
    expect(isHostOwnedReadTool("send_session_message", entries)).toBe(false)
    expect(isHostOwnedReadTool("web_fetch", entries)).toBe(false)
    expect(isHostOwnedReadTool("unclaimed", entries)).toBe(false)
  })

  it("matches the existing host manifest names and owner ids", async () => {
    const { buildWebBuiltinManifestEntries } = await import("@/lib/web/agent-tools")
    const { buildAskUserManifestEntry } = await import("@/lib/ai/agent/execution/ask-user-tool")
    const { buildDispatchAgentManifestEntry, TASK_TOOL_NAME, DISPATCH_AGENT_PLUGIN_ID } =
      await import("@/lib/ai/agent/execution/delegation/dispatch-agent-tool")
    const { buildSkillManifestEntries } = await import("@/lib/skills/agent-tools")
    const { buildSessionPeerManifestEntries } = await import("@/lib/chat/session-peer-agent-tools")
    const { buildAttachmentManifestEntries } = await import("@/lib/chat/attachments/agent-tools")
    const { buildWorkingSetManifestEntries } = await import("@/lib/chat/working-set-agent-tool")
    const manifests = [
      ...buildWebBuiltinManifestEntries(),
      buildAskUserManifestEntry(),
      buildDispatchAgentManifestEntry([]),
      { name: TASK_TOOL_NAME, pluginId: DISPATCH_AGENT_PLUGIN_ID },
      ...buildSkillManifestEntries(),
      ...buildSessionPeerManifestEntries(),
      ...buildAttachmentManifestEntries(),
      ...buildWorkingSetManifestEntries(),
    ]
    for (const tool of manifests) expect(toolOwnerBeforePlugin(tool.name, [])).toBe(tool.pluginId)
  })
})

describe("collectContributedTools", () => {
  it("does not start slow imports excluded by host, session, project, A2UI or settings", async () => {
    const load = jest.fn(() => new Promise<never>(() => {}))
    const conditions: ModuleToolsEntry["when"][] = [
      { hosts: ["cli"] },
      { requires: ["session"] },
      { requires: ["project"] },
      { requires: ["a2ui"] },
      { selfInvoke: "pet" },
    ]
    const entries = conditions.map((when, i) => ({ ...entry(`slow${i}`, {}, load), when }))
    const surface = jest.fn(() => ({ tools: [tool("crate_list")] }))
    entries.push({
      ...crate(family({ surface })),
      when: { hosts: ["desktop"], requires: ["nonIm"] },
    })
    const result = await collectContributedTools(ctx, entries, 20)
    expect(load).not.toHaveBeenCalled()
    expect(result.skipped).toEqual([])
    expect(result.tools.map((t) => t.name)).toEqual(["crate_list"])
  })

  it("rechecks scene requirements on every turn before loading an opted-in family", async () => {
    const surface = jest.fn(() => ({ tools: [tool("crate_list")] }))
    const familyEntry: ModuleToolsEntry = {
      ...crate(family({ surface })),
      when: { requires: ["session", "project", "nonIm", "a2ui"], selfInvoke: "pet" },
    }
    const enabled = {
      ...ctx,
      session: { id: "s" },
      activeProject: { id: "p" },
      a2ui: true,
      settings: { selfInvokeTools: { pet: true } },
    } as ToolSurfaceContext
    const im = {
      ...enabled,
      session: { id: "s", platformBinding: { adapterId: "a" } },
    } as ToolSurfaceContext
    expect((await collectContributedTools(enabled, [familyEntry])).tools).toHaveLength(1)
    expect((await collectContributedTools(im, [familyEntry])).tools).toHaveLength(0)
    expect(surface).toHaveBeenCalledTimes(1)
  })

  it("signals outstanding work at the deadline and skips surfaces that finish importing late", async () => {
    const late = jest.fn(() => null)
    let finish!: () => void
    const loading = new Promise<{ toolFamily: ModuleToolFamily }>((resolve) => {
      finish = () => resolve({ toolFamily: family({ surface: late }) })
    })
    let signal: AbortSignal | undefined
    const running = crate(
      family({
        surface: (ctx) => {
          signal = ctx.signal
          return new Promise<never>(() => {})
        },
      })
    )
    const result = await collectContributedTools(
      ctx,
      [{ ...entry("loading", {}, family()), load: () => loading }, running],
      10
    )
    finish()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(late).not.toHaveBeenCalled()
    expect(signal?.aborted).toBe(true)
    expect(result.skipped.map(({ module }) => module)).toEqual(["loading", "crate"])
  })

  it("offers what a family surfaces, with the tier derived from those tools alone", async () => {
    const surface = jest.fn(() => ({
      tools: [tool("crate_list"), tool("crate_send")],
      instructions: "  Use the crate tools for crates.  ",
    }))
    const result = await collectContributedTools(ctx, [crate(family({ surface }))])
    expect(surface).toHaveBeenCalledWith({
      ...ctx,
      signal: expect.any(AbortSignal),
      sessionState: expect.any(Function),
    })
    expect(result.skipped).toEqual([])
    expect(result.tools).toEqual([
      { ...tool("crate_list"), pluginId: "cognia-crate-builtin" },
      { ...tool("crate_send"), pluginId: "cognia-crate-builtin", requiresApproval: true },
    ])
    // crate_tidy is declared but not offered, so it has no tier entry.
    expect(result.ruleset).toEqual({
      crate_list: "allow",
      "mcp__cognia-plugin-tools__crate_list": "allow",
      crate_send: "ask",
      "mcp__cognia-plugin-tools__crate_send": "ask",
    })
    expect(result.instructions).toEqual(["Use the crate tools for crates."])
  })

  it("passes the optional wire fields through", async () => {
    const surface = () => ({
      tools: [
        { ...tool("crate_tidy"), timeoutMs: 5000, pathParams: ["dir"], access: "write" as const },
      ],
    })
    const { tools } = await collectContributedTools(ctx, [crate(family({ surface }))])
    expect(tools[0]).toMatchObject({ timeoutMs: 5000, pathParams: ["dir"], access: "write" })
  })

  it("offers nothing, and no tier, for a family that answers null or an empty list", async () => {
    for (const surface of [() => null, () => ({ tools: [], instructions: "unused" })]) {
      __resetContributedToolsForTests()
      const result = await collectContributedTools(ctx, [crate(family({ surface }))])
      expect(result).toEqual({ tools: [], ruleset: {}, instructions: [], skipped: [] })
    }
  })

  it("orders families by their registry order and keeps a healthy one when another fails", async () => {
    const result = await collectContributedTools(ctx, [
      entry(
        "alpha",
        { alpha_a: { consent: "allow", effect: "read" } },
        family({
          surface: () => ({ tools: [tool("alpha_a")] }),
        })
      ),
      entry(
        "beta",
        { beta_b: { consent: "allow", effect: "read" } },
        family({
          surface: () => {
            throw new Error("boom")
          },
        })
      ),
      crate(family({ surface: () => ({ tools: [tool("crate_list")] }) })),
    ])
    expect(result.tools.map((t) => t.name)).toEqual(["alpha_a", "crate_list"])
    expect(result.skipped).toEqual([{ module: "beta", error: new Error("boom") }])
  })

  it("refuses a whole family that offers an undeclared tool, a duplicate or a malformed entry", async () => {
    const offers = [
      [tool("crate_list"), tool("crate_unknown")],
      [tool("crate_list"), tool("crate_list")],
      [{ ...tool("crate_list"), description: " " }],
      [{ ...tool("crate_list"), jsonSchema: [] as never }],
    ]
    for (const tools of offers) {
      __resetContributedToolsForTests()
      const result = await collectContributedTools(ctx, [
        crate(family({ surface: () => ({ tools }) })),
      ])
      expect(result.tools).toEqual([])
      expect(result.ruleset).toEqual({})
      expect(result.skipped).toHaveLength(1)
    }
  })

  it("refuses a family offering a tool another module already offered", async () => {
    const result = await collectContributedTools(ctx, [
      entry(
        "alpha",
        { crate_list: { consent: "allow", effect: "read" } },
        family({
          surface: () => ({ tools: [tool("crate_list")] }),
        })
      ),
      crate(family({ surface: () => ({ tools: [tool("crate_list")] }) })),
    ])
    expect(result.tools.map((t) => t.pluginId)).toEqual(["cognia-alpha-builtin"])
    expect(String(result.skipped[0].error)).toContain("already offered by another module")
  })

  it("skips a family whose file does not load or exports no usable family, and retries the load", async () => {
    const load = jest
      .fn<Promise<{ toolFamily: ModuleToolFamily }>, []>()
      .mockRejectedValueOnce(new Error("chunk"))
      .mockResolvedValue({
        toolFamily: family({ surface: () => ({ tools: [tool("crate_list")] }) }),
      })
    const flaky: ModuleToolsEntry = { ...crate(family()), load }
    const first = await collectContributedTools(ctx, [flaky])
    expect(first.tools).toEqual([])
    expect(first.skipped).toEqual([{ module: "crate", error: new Error("chunk") }])
    const second = await collectContributedTools(ctx, [flaky])
    expect(second.tools).toHaveLength(1)

    __resetContributedToolsForTests()
    const broken: ModuleToolsEntry = {
      ...crate(family()),
      load: async () => ({ toolFamily: { surface: () => null } as never }),
    }
    const result = await collectContributedTools(ctx, [broken])
    expect(String(result.skipped[0].error)).toContain("toolFamily.run is not a function")
  })

  it("holds every family to one deadline", async () => {
    const result = await collectContributedTools(
      ctx,
      [crate(family({ surface: () => new Promise(() => {}) }))],
      10
    )
    expect(String(result.skipped[0].error)).toContain("no answer within 10 ms")
  })

  it("lets a family's surface read only its own module's context session state", async () => {
    replaceContextSessionState(
      "s1",
      new Map<string, unknown>([
        ["crate.scope", { ids: ["a"] }],
        ["other.scope", { ids: ["b"] }],
      ])
    )
    let seen: unknown[] = []
    const surface = jest.fn((surfaceCtx: ToolSurfaceContext) => {
      seen = [surfaceCtx.sessionState?.("scope"), surfaceCtx.sessionState?.("missing")]
      return null
    })
    const session = { id: "s1" } as ToolSurfaceContext["session"]
    await collectContributedTools({ ...ctx, session }, [crate(family({ surface }))])
    expect(seen).toEqual([{ ids: ["a"] }, undefined])
    await collectContributedTools(ctx, [crate(family({ surface }))])
    expect(seen).toEqual([undefined, undefined])
  })

  it("asks nothing of an experimental module", async () => {
    const load = jest.fn()
    const result = await collectContributedTools(ctx, [
      { module: "lab", stage: "experimental", declare: {}, load },
    ])
    expect(result).toEqual({ tools: [], ruleset: {}, instructions: [], skipped: [] })
    expect(load).not.toHaveBeenCalled()
  })
})

describe("dispatch", () => {
  const call: ToolCallContext = {
    sessionId: "s1",
    toolUseId: "u1",
    executionRunId: "run-1",
    outboundAuthorization: { kind: "tool-call", sessionId: "s1", toolUseId: "u1" },
  }

  it("finds a declared tool by its bare name, never by the prefixed one or for an experimental module", () => {
    const entries = [
      crate(family()),
      entry("lab", { lab_x: { consent: "allow", effect: "read" } }, family(), "experimental"),
    ]
    expect(findContributedTool("crate_send", entries)).toMatchObject({
      module: "crate",
      declaration: { consent: "per-call" },
    })
    expect(findContributedTool("mcp__cognia-plugin-tools__crate_send", entries)).toBeUndefined()
    expect(findContributedTool("lab_x", entries)).toBeUndefined()
    expect(findContributedTool("other", entries)).toBeUndefined()
  })

  it("runs the call through the declaring family, loading it once", async () => {
    const run = jest.fn(async () => ({ ok: true, listed: 3 }))
    const load = jest.fn(async () => ({ toolFamily: family({ run }) }))
    const entries: ModuleToolsEntry[] = [{ ...crate(family()), load }]
    const found = findContributedTool("crate_list", entries)!
    await expect(runContributedTool(found, { limit: 3 }, call)).resolves.toEqual({
      ok: true,
      listed: 3,
    })
    await runContributedTool(found, {}, call)
    expect(run).toHaveBeenCalledWith("crate_list", { limit: 3 }, expect.objectContaining(call))
    expect(load).toHaveBeenCalledTimes(1)
  })

  it("lets a call read only its own module's context session state", async () => {
    replaceContextSessionState(
      "s1",
      new Map<string, unknown>([
        ["crate.scope", { ids: ["a"] }],
        ["other.scope", { ids: ["b"] }],
      ])
    )
    let seen: unknown[] = []
    const run = jest.fn(async (_name: string, _args: unknown, ctx: ToolCallContext) => {
      seen = [ctx.sessionState?.("scope"), ctx.sessionState?.("missing")]
      return { ok: true }
    })
    const found = findContributedTool("crate_list", [crate(family({ run }))])!
    await runContributedTool(found, {}, call)
    expect(seen).toEqual([{ ids: ["a"] }, undefined])
  })
})

describe("helpers", () => {
  it("names the plugin id and derives verdicts for both spellings", () => {
    expect(contributedToolPluginId("filespace")).toBe("cognia-filespace-builtin")
    expect(
      rulesetForTools([{ name: "x_tidy", declaration: { consent: "ask", effect: "write" } }])
    ).toEqual({ x_tidy: "ask", "mcp__cognia-plugin-tools__x_tidy": "ask" })
    // `"default"` writes no rule: the run's own approval decides.
    expect(
      rulesetForTools([{ name: "x_peek", declaration: { consent: "default", effect: "read" } }])
    ).toEqual({})
  })

  it("reads the host from the platform markers", () => {
    expect(toolSurfaceHost()).toBe("web")
    ;(globalThis as Record<string, unknown>).__COGNIA_CLI__ = true
    expect(toolSurfaceHost()).toBe("cli")
    delete (globalThis as Record<string, unknown>).__COGNIA_CLI__
    ;(globalThis as Record<string, unknown>).__COGNIA_HEADLESS__ = true
    expect(toolSurfaceHost()).toBe("brain")
    ;(globalThis as Record<string, unknown>).__COGNIA_CLI__ = true
    try {
      expect(toolSurfaceHost()).toBe("brain")
    } finally {
      delete (globalThis as Record<string, unknown>).__COGNIA_CLI__
      delete (globalThis as Record<string, unknown>).__COGNIA_HEADLESS__
    }
  })
})

it.each(["create_plan", "update_plan"])("reserves %s for the plan runtime", (name) => {
  expect(toolOwnerBeforePlugin(name)).toBe("cognia-plan")
  expect(isHostOwnedReadTool(name)).toBe(false)
})
