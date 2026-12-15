import type { SendOptions } from "@cognia/agent-config-types"
import {
  aiSdkEngineMode,
  applyAiSdkEngineMode,
  resolveAiSdkMinimalSurface,
  runtimeTokenRates,
} from "./ai-sdk-engine-mode"

const pluginEntry = (name: string, pluginId = "cognia-sandboxed-tools") => ({
  name,
  pluginId,
  description: name,
  jsonSchema: {},
})
const plugins = ["sandbox_bash", "sandbox_text_editor", "sandbox_edit", "sandbox_write"].map(
  (name) => pluginEntry(name)
)
const ask = pluginEntry("ask_user", "cognia-ask-user")
const local = { interactive: true, scratch: false, readOnly: false, sandboxed: false }
const sandbox = { ...local, sandboxed: true }
const surface = (options: SendOptions, input = local) => resolveAiSdkMinimalSurface(options, input)

describe("AI SDK direct turns", () => {
  it("isolates mode defaults from other lanes, surfaces and absent sessions", () => {
    const turn = {
      runtime: "ai-sdk",
      session: { kind: "direct" as const },
      otherSurface: false,
      settings: { aiSdkRuntime: { engineMode: "minimal" as const } },
    }
    expect(aiSdkEngineMode(turn)).toBe("minimal")
    expect(aiSdkEngineMode({ ...turn, session: { ...turn.session, engineMode: "enhanced" } })).toBe(
      "enhanced"
    )
    expect(aiSdkEngineMode({ ...turn, session: { ...turn.session, engineMode: "pure" } })).toBe(
      "minimal"
    )
    expect(
      aiSdkEngineMode({
        ...turn,
        session: { ...turn.session, engineMode: "minimal" },
        settings: { aiSdkRuntime: { minimalDisabled: true } },
      })
    ).toBe("enhanced")
    expect(aiSdkEngineMode({ ...turn, runtime: "claude-agent-sdk" })).toBeUndefined()
    expect(aiSdkEngineMode({ ...turn, otherSurface: true })).toBeUndefined()
    expect(aiSdkEngineMode({ ...turn, session: null })).toBeUndefined()
    expect(aiSdkEngineMode({ ...turn, session: { kind: "team" } })).toBeUndefined()
  })

  it("projects bare tool preferences without granting any capability", () => {
    const opts: SendOptions = { pluginTools: [ask] }
    expect(surface(opts)).toEqual(["bash", "read", "edit", "write", "ask_user", "prune_context"])
    expect(surface(opts, { ...local, interactive: false })).not.toContain("ask_user")
    expect(
      surface({ ...opts, builtinTools: { coreFiles: false } as SendOptions["builtinTools"] })
    ).toEqual(["ask_user", "prune_context"])
    expect(surface({ ...opts, toolSurface: "none" })).toEqual([])
    expect(surface({ ...opts, allowedTools: [] })).toEqual([])
    expect(surface({ ...opts, allowedTools: ["Read", "Bash"] })).toEqual(["bash", "read"])
    expect(surface({ ...opts, disallowedTools: ["Bash"] })).not.toContain("bash")
    expect(
      surface({
        ...opts,
        allowedTools: ["mcp__cognia-tools__read", "mcp__cognia-plugin-tools__ask_user", "edit"],
        disallowedTools: ["mcp__cognia-tools__edit"],
      })
    ).toEqual(["read", "ask_user"])
    expect(opts).toEqual({ pluginTools: [ask] })
  })

  it("prefers real sandbox replacements and keeps OS-wrapped bash and read", () => {
    expect(surface({ pluginTools: plugins }, sandbox)).toEqual([
      ...plugins.map((p) => p.name),
      "prune_context",
    ])
    expect(
      surface(
        { pluginTools: plugins, builtinProcessSandbox: {} as SendOptions["builtinProcessSandbox"] },
        sandbox
      )
    ).toEqual(["bash", "read", "sandbox_edit", "sandbox_write", "prune_context"])
    expect(surface({ pluginTools: [pluginEntry("sandbox_bash", "foreign")] }, sandbox)).toEqual([
      "prune_context",
    ])
    expect(surface({ pluginTools: plugins }, { ...sandbox, scratch: true })).toEqual([
      ...plugins.map((p) => p.name),
      "prune_context",
    ])
  })

  it("promotes read-only discovery without leaking host reads into scratch", () => {
    expect(surface({ permissionMode: "plan", pluginTools: [ask] })).toEqual([
      "read",
      "grep",
      "glob",
      "ask_user",
      "prune_context",
    ])
    expect(surface({}, { ...local, readOnly: true })).toEqual([
      "read",
      "grep",
      "glob",
      "prune_context",
    ])
    expect(
      surface({ permissionMode: "plan", pluginTools: plugins }, { ...sandbox, scratch: true })
    ).toEqual(["sandbox_text_editor", "prune_context"])
  })

  it("converts complete USD rates including zeros and hides incomplete or invalid prices", () => {
    expect(runtimeTokenRates(null)).toBeUndefined()
    expect(runtimeTokenRates({ promptPer1M: 0 })).toBeUndefined()
    expect(runtimeTokenRates({ promptPer1M: 1, completionPer1M: Number.NaN })).toBeUndefined()
    expect(
      runtimeTokenRates({
        promptPer1M: 1,
        completionPer1M: 3,
        cachedInputPer1M: 0,
        cacheCreationPer1M: 2,
      })
    ).toEqual({
      inputUsd: 0.000001,
      outputUsd: 0.000003,
      cachedInputUsd: 0,
      cacheWriteUsd: 0.000002,
    })
  })

  it.each([
    ["minimal", undefined, 3_600_000],
    ["minimal", Number.NaN, 3_600_000],
    ["enhanced", undefined, 600_000],
    ["minimal", 100, 1000],
    ["minimal", 123456789, 86_400_000],
  ] as const)("clamps %s timeout %s to %d", async (mode, bashMaxTimeoutMs, expected) => {
    const opts: SendOptions = {}
    await applyAiSdkEngineMode(opts, mode, {
      providerId: "unknown",
      settings: { aiSdkRuntime: { bashMaxTimeoutMs } },
    })
    expect(opts.bashMaxTimeoutMs).toBe(expected)
    expect(opts.runtimeMeter?.pricingPerToken).toBeUndefined()
  })
})
