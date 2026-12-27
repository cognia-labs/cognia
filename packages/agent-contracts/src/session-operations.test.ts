import {
  isExplicitlyUnsupportedCapabilityError,
  resolveCommandCompactionCapability,
  resolveProviderUndoCapability,
  resolveSessionOperationCapabilities,
  type ExternalAgentNativeCompactionRoute,
  requestedRuntimeCapabilities,
  runtimeFeatureValidationError,
  runtimeFeaturePolicyKey,
  runtimeSurfaceDigest,
  stableAppendSystemPrompt,
} from "./session-operations"

describe("portable runtime feature intent", () => {
  it.each([
    { toolSearchEnabled: "yes" },
    { toolSearchEnabled: true, alwaysLoadTools: 7 },
    { alwaysLoadServers: [null] },
    { alwaysLoadTools: [" "] },
  ])("rejects invalid discovery wire input before retention hashing", (invalid) => {
    expect(runtimeFeatureValidationError(invalid as never)).toBe("invalid_tool_search_policy")
  })
  it("invalidates discovery changes but ignores ordering,duplicates and disabled residency", () => {
    const base = {
      toolSearchEnabled: true,
      alwaysLoadTools: ["write", "read"],
      alwaysLoadServers: ["local"],
    }
    expect(runtimeFeaturePolicyKey(base)).not.toBe(runtimeFeaturePolicyKey({}))
    expect(runtimeFeaturePolicyKey(base)).toBe(
      runtimeFeaturePolicyKey({ ...base, alwaysLoadTools: ["read", "write", "read"] })
    )
    expect(runtimeFeaturePolicyKey(base)).not.toBe(
      runtimeFeaturePolicyKey({ ...base, alwaysLoadTools: ["write"] })
    )
    expect(runtimeFeaturePolicyKey(base)).not.toBe(
      runtimeFeaturePolicyKey({ ...base, alwaysLoadServers: [] })
    )
    expect(
      runtimeFeaturePolicyKey({ toolSearchEnabled: false, alwaysLoadTools: ["write"] })
    ).toBeUndefined()
  })
  it("uses a stable retention key for policy semantics and preserves default compatibility", () => {
    expect(runtimeFeaturePolicyKey({})).toBeUndefined()
    expect(
      runtimeFeaturePolicyKey({ subagentRuntime: { contextMode: "isolated" } })
    ).toBeUndefined()
    const a = {
      toolPermissionRules: [
        { tool: "mcp__notes__write", decision: "ask" as const },
        { tool: "mcp__notes__delete", decision: "deny" as const },
      ],
    }
    expect(runtimeFeaturePolicyKey(a)).toBe(
      runtimeFeaturePolicyKey({ toolPermissionRules: [...a.toolPermissionRules].reverse() })
    )
    expect(runtimeFeaturePolicyKey(a)).not.toBe(
      runtimeFeaturePolicyKey({
        toolPermissionRules: [{ tool: "mcp__notes__write", decision: "deny" }],
      })
    )
    expect(
      runtimeFeatureValidationError({
        runtimeExtensions: [{ kind: "directory", path: "relative" }],
      })
    ).toBe("invalid_runtime_extensions")
  })

  it("requires support only for explicitly requested features", () => {
    expect(requestedRuntimeCapabilities({ subagentRuntime: { contextMode: "isolated" } })).toEqual(
      []
    )
    expect(
      requestedRuntimeCapabilities({
        subagentRuntime: { contextMode: "fork" },
        agents: { child: { contextPolicy: { compactAtTokens: 1000 } } },
        toolPermissionRules: [{ tool: "mcp__notes__write", decision: "ask" }],
      })
    ).toEqual(["subagents.context-fork", "subagents.auto-compaction", "tools.permission-policy"])
  })
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an invalid compaction window %s",
    (compactAtTokens) => {
      expect(
        runtimeFeatureValidationError({ agents: { child: { contextPolicy: { compactAtTokens } } } })
      ).toBe("invalid_subagent_compaction_window")
    }
  )
  it("accepts positive windows and refuses malformed policy envelopes", () => {
    expect(
      runtimeFeatureValidationError({
        agents: { child: { contextPolicy: { compactAtTokens: 1 } } },
      })
    ).toBeNull()
    expect(
      runtimeFeatureValidationError({ toolPermissionRules: [{ tool: "", decision: "ask" }] })
    ).toBe("invalid_tool_permission_rules")
    expect(runtimeFeatureValidationError({ agents: { child: null } } as never)).toBe(
      "invalid_subagent_compaction_window"
    )
  })

  it("refreshes the reader surface only when its effective budget changes", () => {
    const digest = (maxToolResultTokens: number) =>
      runtimeSurfaceDigest({ compaction: { maxToolResultTokens } })
    expect(digest(0)).toBe(runtimeSurfaceDigest({}))
    expect(digest(200)).not.toBe(digest(0))
    expect(digest(200)).not.toBe(digest(300))
    expect(runtimeSurfaceDigest({ compaction: { enabled: false, maxToolResultTokens: 200 } })).toBe(
      digest(0)
    )
  })

  it("computes a secret-free runtimeSurfaceDigest covering structural surface drift only", () => {
    expect(runtimeSurfaceDigest({})).toBeUndefined()
    expect(
      runtimeSurfaceDigest({ execution: { composition: { toolPresentation: "native" } } })
    ).toBeUndefined()
    expect(stableAppendSystemPrompt("STATIC\n\nDYN_1", "DYN_1")).toBe("STATIC")
    expect(stableAppendSystemPrompt("DYN_ONLY", "DYN_ONLY")).toBeUndefined()

    const base = {
      systemPrompt: "Base prompt",
      appendSystemPrompt: "Stable section\n\nMemory turn 1",
      dynamicSystemPrompt: "Memory turn 1",
      builtinTools: { coreFiles: true, git: false },
      allowedTools: ["Read", "Grep"],
      disallowedTools: ["Bash"],
      pluginTools: [
        { name: "load_skill", description: "Load skill", jsonSchema: { type: "object" } },
      ],
      mcpServers: {
        docs: {
          type: "http",
          url: "https://mcp.example",
          headers: { Authorization: "Bearer super-secret-token" },
        },
      },
    }
    const baseDigest = runtimeSurfaceDigest(base)
    for (const options of [
      { engineMode: "minimal" },
      { contextPruneEnabled: true },
      { bashMaxTimeoutMs: 3600000 },
      { compaction: { trigger: "overflow-only" } },
    ])
      expect(runtimeSurfaceDigest({ ...base, ...options })).not.toBe(baseDigest)
    expect(baseDigest).toMatch(/^surface-v1:[0-9a-f]{64}$/)
    expect(baseDigest).not.toContain("super-secret-token")
    expect(baseDigest).not.toContain("Base prompt")

    // Changing only per-turn dynamicSystemPrompt keeps the digest identical.
    expect(
      runtimeSurfaceDigest({
        ...base,
        appendSystemPrompt: "Stable section\n\nMemory turn 2",
        dynamicSystemPrompt: "Memory turn 2",
      })
    ).toBe(baseDigest)
    // Order-insensitive sets stay identical.
    expect(
      runtimeSurfaceDigest({
        ...base,
        allowedTools: ["Grep", "Read", "Read"],
      })
    ).toBe(baseDigest)

    // Any structural change alters the digest.
    expect(runtimeSurfaceDigest({ ...base, systemPrompt: "Changed prompt" })).not.toBe(baseDigest)
    expect(
      runtimeSurfaceDigest({ ...base, appendSystemPrompt: "Changed stable\n\nMemory turn 1" })
    ).not.toBe(baseDigest)
    expect(
      runtimeSurfaceDigest({ ...base, disallowedTools: ["Bash", "mcp__docs__delete"] })
    ).not.toBe(baseDigest)
    expect(
      runtimeSurfaceDigest({
        ...base,
        pluginTools: [
          { name: "load_skill", description: "Updated", jsonSchema: { type: "object" } },
        ],
      })
    ).not.toBe(baseDigest)
    expect(
      runtimeSurfaceDigest({
        ...base,
        execution: { composition: { toolPresentation: "code" } },
      })
    ).not.toBe(baseDigest)
    expect(
      runtimeSurfaceDigest({ ...base, builtinTools: { coreFiles: true, git: true } })
    ).not.toBe(baseDigest)
  })

  // The digest read `disallowedToolPatterns`, a name no send option carries,
  // so a retained session kept its old MCP deny globs after they changed.
  it("changes when only the MCP tool deny patterns change", () => {
    const options = {
      allowedTools: ["Read"],
      disallowedMcpToolPatterns: { docs: ["delete_*"] },
    }
    const digest = runtimeSurfaceDigest(options)
    expect(
      runtimeSurfaceDigest({
        ...options,
        disallowedMcpToolPatterns: { docs: ["delete_*", "drop_*"] },
      })
    ).not.toBe(digest)
    expect(runtimeSurfaceDigest({ ...options, disallowedMcpToolPatterns: undefined })).not.toBe(
      digest
    )
    expect(
      runtimeSurfaceDigest({
        ...options,
        disallowedMcpToolPatterns: { docs: ["delete_*", "delete_*"] },
      })
    ).toBe(digest)
  })

  it("changes digest when sandbox, confinement, hooks, LSP, env or provider credentials change (SC02/SC04)", () => {
    const base = {
      sandboxRuntimeRef: "ref-1",
      aiSdkSandboxTier: "os",
      confinement: { enabled: true, roots: ["/ws"] },
      additionalDirectories: ["/extra"],
      hooks: { preToolUse: [] },
      lsp: { enabled: true },
      env: { FOO: "1" },
      providerCredentials: { apiKey: "sk-old", baseURL: "https://api.example.com" },
    }
    const baseDigest = runtimeSurfaceDigest(base)
    expect(baseDigest).toBeDefined()
    expect(runtimeSurfaceDigest({ ...base, sandboxRuntimeRef: "ref-2" })).not.toBe(baseDigest)
    expect(runtimeSurfaceDigest({ ...base, remoteExecutionContext: { generation: 2 } })).not.toBe(
      runtimeSurfaceDigest({ ...base, remoteExecutionContext: { generation: 1 } })
    )
    expect(runtimeSurfaceDigest({ ...base, mcpSandboxNetwork: "off" })).not.toBe(
      runtimeSurfaceDigest({ ...base, mcpSandboxNetwork: "on" })
    )
    expect(runtimeSurfaceDigest({ ...base, aiSdkSandboxTier: "container" })).not.toBe(baseDigest)
    expect(
      runtimeSurfaceDigest({
        ...base,
        confinement: { enabled: true, roots: ["/ws"], readableRoots: ["/ws/src"] },
      })
    ).not.toBe(baseDigest)
    expect(runtimeSurfaceDigest({ ...base, env: { FOO: "2" } })).not.toBe(baseDigest)
    expect(
      runtimeSurfaceDigest({
        ...base,
        providerCredentials: { apiKey: "sk-rotated", baseURL: "https://api.example.com" },
      })
    ).not.toBe(baseDigest)
    // Digest never embeds raw secrets.
    expect(baseDigest).not.toContain("sk-old")
  })
})

describe("external-agent session capabilities", () => {
  it.each([true, false])(
    "allows native providers to advertise focus support (%s)",
    (supportsFocus) => {
      const route: ExternalAgentNativeCompactionRoute = { kind: "native", supportsFocus }
      expect(route.supportsFocus).toBe(supportsFocus)
    }
  )

  it("recognizes only advertised compact and compress commands", () => {
    const capability = resolveCommandCompactionCapability([
      { name: "/summarize", description: "Summarize" },
      { name: "compress-fast", description: "Prune without a model" },
      { name: "/compress", description: "Compress context", input: { hint: "focus" } },
      { name: "compact", description: "Compact context" },
    ])

    expect(capability).toEqual({
      status: "supported",
      routes: [
        {
          kind: "command",
          command: "compress",
          supportsFocus: true,
        },
      ],
    })
  })

  it("reports unsupported when no compaction command is advertised", () => {
    expect(
      resolveCommandCompactionCapability([{ name: "handoff", description: "Start a handoff" }])
    ).toEqual({ status: "unsupported", routes: [] })
  })

  it("exposes provider undo only for an exact advertised undo command", () => {
    expect(
      resolveProviderUndoCapability([
        { name: "/undo", description: "Undo the provider's last change" },
      ])
    ).toEqual({
      status: "supported",
      command: "undo",
    })
    expect(
      resolveProviderUndoCapability([{ name: "undo-last", description: "Not the same command" }])
    ).toEqual({ status: "unsupported" })
  })

  it("allows fallback only for explicit unsupported-operation errors", () => {
    expect(isExplicitlyUnsupportedCapabilityError({ status: 404 })).toBe(false)
    expect(
      isExplicitlyUnsupportedCapabilityError({
        status: 404,
        message: "Unsupported endpoint",
      })
    ).toBe(true)
    expect(isExplicitlyUnsupportedCapabilityError({ code: -32601 })).toBe(true)
    expect(isExplicitlyUnsupportedCapabilityError({ code: "CAPABILITY_UNAVAILABLE" })).toBe(true)
    expect(isExplicitlyUnsupportedCapabilityError(new Error("Method not found"))).toBe(true)
    expect(isExplicitlyUnsupportedCapabilityError(new Error("Request timed out"))).toBe(false)
    expect(isExplicitlyUnsupportedCapabilityError(new Error("Provider model not found"))).toBe(
      false
    )
    expect(
      isExplicitlyUnsupportedCapabilityError({
        status: 404,
        code: "MODEL_NOT_FOUND",
        message: "Provider model not found",
      })
    ).toBe(false)
    expect(isExplicitlyUnsupportedCapabilityError({ status: 401, message: "Unauthorized" })).toBe(
      false
    )
    expect(isExplicitlyUnsupportedCapabilityError(new Error("Context overflow"))).toBe(false)
  })
})

describe("session operation discovery", () => {
  it("never advertises a missing implementation, even when a provider declares support", () => {
    const capabilities = resolveSessionOperationCapabilities(
      {},
      {
        inputQueue: "supported",
        forkAtEntry: "supported",
      }
    )
    expect(Object.values(capabilities).every((status) => status === "unsupported")).toBe(true)
  })

  it("does not equate whole-session forks with forks at an entry", () => {
    const adapter = { forkSession: async () => {}, enqueueSessionInput: async () => {} }
    expect(resolveSessionOperationCapabilities(adapter)).toMatchObject({
      forkAtEntry: "unsupported",
      inputQueue: "supported",
      shell: "unsupported",
    })
    expect(
      resolveSessionOperationCapabilities(adapter, { forkAtEntry: "supported" })
    ).toMatchObject({
      forkAtEntry: "supported",
    })
  })

  it("honors provider negotiation failures rather than method presence alone", () => {
    expect(
      resolveSessionOperationCapabilities(
        { getSessionTree: async () => {} },
        {
          tree: "unknown",
        }
      ).tree
    ).toBe("unknown")
    expect(
      resolveSessionOperationCapabilities(
        { getSessionTree: async () => {} },
        {
          tree: "unsupported",
        }
      ).tree
    ).toBe("unsupported")
  })
})

it("requires explicit background turn support as well as a native event subscription", () => {
  const adapter = { subscribeSessionEvents: () => () => {} }
  expect(resolveSessionOperationCapabilities(adapter).backgroundTurns).toBe("unsupported")
  expect(
    resolveSessionOperationCapabilities(adapter, { backgroundTurns: "supported" }).backgroundTurns
  ).toBe("supported")
  expect(
    resolveSessionOperationCapabilities({}, { backgroundTurns: "supported" }).backgroundTurns
  ).toBe("unsupported")
})
it("invalidates retained tools when content protection changes and validates wire policy", () => {
  expect(runtimeFeaturePolicyKey({ contentSafety: { injectionProtection: true } })).toBe(
    runtimeFeaturePolicyKey({})
  )
  expect(runtimeFeaturePolicyKey({ contentSafety: { injectionProtection: false } })).not.toBe(
    runtimeFeaturePolicyKey({})
  )
  expect(
    runtimeFeatureValidationError({ contentSafety: { injectionProtection: "false" } } as never)
  ).toBe("invalid_content_safety_policy")
})
