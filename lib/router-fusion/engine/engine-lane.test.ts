import {
  CLAUDE_CODE_LANE_PROVIDER,
  codexLaneProvider,
  engineAliasRefs,
  engineBillingOf,
  engineOfDeployment,
  engineTurnPrompt,
  isEngineRef,
  underlyingProviderOf,
  underlyingRefOf,
  type EngineLane,
} from "./engine-lane"

const CLAUDE: EngineLane = { kind: "claude-code", subscription: true }
const CODEX: EngineLane = {
  kind: "codex",
  agentId: "codex main",
  defaultModel: "gpt-5.1-codex",
  subscription: true,
}

describe("engine deployment ids", () => {
  it("names Claude Code and Codex roles by their lane and parses them back", () => {
    expect(engineOfDeployment("claude-code::sonnet")).toEqual({
      kind: "claude-code",
      modelId: "sonnet",
    })
    const codex = `${codexLaneProvider("codex main")}::gpt-5.1-codex`
    expect(codex).toBe("cognia:external-agent:codex%20main::gpt-5.1-codex")
    expect(engineOfDeployment(codex)).toEqual({
      kind: "codex",
      agentId: "codex main",
      modelId: "gpt-5.1-codex",
    })
    expect(engineOfDeployment("anthropic::claude-sonnet-5")).toBeNull()
    expect(engineOfDeployment("claude-code::")).toBeNull()
    expect(engineOfDeployment("cognia:external-agent:%E0%A4%A::m")).toBeNull()
    expect(isEngineRef({ providerId: CLAUDE_CODE_LANE_PROVIDER, modelId: "opus" })).toBe(true)
    expect(isEngineRef({ providerId: "openai", modelId: "gpt-5" })).toBe(false)
  })

  it("judges data and health by the provider behind the lane", () => {
    expect(underlyingProviderOf("claude-code")).toBe("anthropic")
    expect(underlyingProviderOf(codexLaneProvider("c1"))).toBe("openai")
    expect(underlyingProviderOf("deepseek")).toBe("deepseek")
    expect(underlyingRefOf({ providerId: "claude-code", modelId: "opus" })).toEqual({
      providerId: "anthropic",
      modelId: "opus",
    })
  })
})

describe("engineAliasRefs", () => {
  const SONNET = { providerId: "anthropic", modelId: "claude-sonnet-5" }
  const GPT = { providerId: "openai", modelId: "gpt-5" }

  it("puts a Claude Code twin of every Anthropic model first and keeps the keys as fallbacks", () => {
    expect(engineAliasRefs(CLAUDE, "balanced", [GPT, SONNET])).toEqual([
      { providerId: "claude-code", modelId: "claude-sonnet-5" },
      GPT,
      SONNET,
    ])
  })

  it("falls back to Claude Code's own tier when the alias names no Anthropic model", () => {
    expect(engineAliasRefs(CLAUDE, "fast", [GPT])).toEqual([
      { providerId: "claude-code", modelId: "haiku" },
      GPT,
    ])
    expect(engineAliasRefs(CLAUDE, "powerful", [])).toEqual([
      { providerId: "claude-code", modelId: "opus" },
    ])
    // An alias with no tier of its own offers only what the engine resolved.
    expect(engineAliasRefs(CLAUDE, "my-alias", [GPT])).toEqual([GPT])
  })

  it("twins OpenAI models for Codex, else the configuration's own model", () => {
    const provider = codexLaneProvider("codex main")
    expect(engineAliasRefs(CODEX, "powerful", [SONNET, GPT])).toEqual([
      { providerId: provider, modelId: "gpt-5" },
      SONNET,
      GPT,
    ])
    expect(engineAliasRefs(CODEX, "fast", [SONNET])).toEqual([
      { providerId: provider, modelId: "gpt-5.1-codex" },
      SONNET,
    ])
    expect(engineAliasRefs({ ...CODEX, defaultModel: null }, "fast", [SONNET])).toEqual([SONNET])
  })

  it("seats an OpenAI model on a Claude Code thread's Codex peer, in the alias's order", () => {
    const peer: EngineLane = {
      kind: "claude-code",
      subscription: true,
      codexPeer: { agentId: "cx", subscription: false },
    }
    expect(engineAliasRefs(peer, "balanced", [GPT, SONNET])).toEqual([
      { providerId: codexLaneProvider("cx"), modelId: "gpt-5" },
      { providerId: "claude-code", modelId: "claude-sonnet-5" },
      GPT,
      SONNET,
    ])
    // With no peer the same alias stays on Claude Code.
    expect(engineAliasRefs(CLAUDE, "balanced", [GPT])[0]).toEqual({
      providerId: "claude-code",
      modelId: "sonnet",
    })
  })

  it("never lists one deployment twice", () => {
    const twin = { providerId: "claude-code", modelId: "claude-sonnet-5" }
    expect(engineAliasRefs(CLAUDE, "balanced", [twin, SONNET, SONNET])).toEqual([twin, SONNET])
  })
})

describe("engineBillingOf", () => {
  it("bills each engine deployment on the account that runs it", () => {
    const peer: EngineLane = {
      kind: "claude-code",
      subscription: true,
      codexPeer: { agentId: "cx", subscription: false },
    }
    const claude = { providerId: "claude-code", modelId: "opus" }
    const codex = { providerId: codexLaneProvider("cx"), modelId: "gpt-5" }
    expect(engineBillingOf(peer, claude)).toEqual({ lane: "claude-agent-sdk", subscription: true })
    expect(engineBillingOf(peer, codex)).toEqual({ lane: "codex", subscription: false })
    expect(engineBillingOf(CLAUDE, codex)).toEqual({ lane: "codex", subscription: false })
    expect(engineBillingOf(CODEX, codex)).toEqual({ lane: "codex", subscription: true })
  })
})

describe("engineTurnPrompt", () => {
  it("sends a first attempt's user message as is, under the role's system text", () => {
    expect(
      engineTurnPrompt([
        { role: "system", content: "You are the judge." },
        { role: "system", content: " Be brief. " },
        { role: "user", content: "Review these answers." },
      ])
    ).toEqual({ systemPrompt: "You are the judge.\n\nBe brief.", prompt: "Review these answers." })
  })

  it("sends a repair round as a labelled transcript", () => {
    const { prompt } = engineTurnPrompt([
      { role: "system", content: "s" },
      { role: "user", content: "Answer." },
      { role: "assistant", content: "{bad json" },
      { role: "user", content: "Return valid JSON." },
    ])
    expect(prompt).toBe(
      "<user>\nAnswer.\n</user>\n\n<assistant>\n{bad json\n</assistant>\n\n<user>\nReturn valid JSON.\n</user>"
    )
  })
})
