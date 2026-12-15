import type { SendOptions } from "@cognia/agent-config-types"
import {
  CLAUDE_CODE_INSTRUCTION_FILE,
  applyClaudeCodeEngineMode,
  claudeCodeEngineMode,
  claudeCodeSettingSources,
  cwdIsTrusted,
  sdkPromptIdentity,
} from "./engine-mode-options"

describe("claudeCodeEngineMode", () => {
  const thread = { kind: "direct" as const }

  it("runs a main Claude Code thread in its own pick, else the engine default, else enhanced", () => {
    const run = (engineMode?: "enhanced" | "pure", preference?: "enhanced" | "pure") =>
      claudeCodeEngineMode({
        runtime: "claude-agent-sdk",
        session: { ...thread, engineMode },
        settings: { claudeCodeRuntime: { engineMode: preference } },
        otherSurface: false,
      })
    expect(run("pure", "enhanced")).toBe("pure")
    expect(run(undefined, "pure")).toBe("pure")
    expect(run()).toBe("enhanced")
  })

  it("applies the Claude default to AI SDK overrides", () => {
    expect(
      claudeCodeEngineMode({
        runtime: "claude-agent-sdk",
        session: { ...thread, engineMode: "minimal" },
        settings: { claudeCodeRuntime: { engineMode: "pure" } },
        otherSurface: false,
      })
    ).toBe("pure")
    expect(sdkPromptIdentity({ engineMode: "minimal" })).toBeUndefined()
  })

  it("treats a thread with no kind as a main thread", () => {
    expect(
      claudeCodeEngineMode({
        runtime: "claude-agent-sdk",
        session: undefined,
        settings: undefined,
        otherSurface: false,
      })
    ).toBe("enhanced")
  })

  it("keeps Cognia's own prompt off the SDK rail and on every other surface", () => {
    const base = { session: thread, settings: undefined, otherSurface: false }
    expect(claudeCodeEngineMode({ ...base, runtime: "ai-sdk" })).toBeUndefined()
    expect(claudeCodeEngineMode({ ...base, runtime: "external" })).toBeUndefined()
    expect(
      claudeCodeEngineMode({ ...base, runtime: "claude-agent-sdk", otherSurface: true })
    ).toBeUndefined()
    for (const kind of ["team", "workflow-editor", "subagent", "resource-workbench"] as const) {
      expect(
        claudeCodeEngineMode({ ...base, runtime: "claude-agent-sdk", session: { kind } })
      ).toBeUndefined()
    }
  })
})

describe("settings layers", () => {
  it("asks for the project's layers only in a trusted cwd, and the user's only when pure", () => {
    expect(claudeCodeSettingSources("enhanced", true)).toEqual(["project", "local"])
    expect(claudeCodeSettingSources("enhanced", false)).toEqual([])
    expect(claudeCodeSettingSources("pure", true)).toEqual(["user", "project", "local"])
    expect(claudeCodeSettingSources("pure", false)).toEqual(["user"])
  })

  it("trusts a cwd at or under a trusted root", () => {
    expect(cwdIsTrusted("/repo", ["/repo"])).toBe(true)
    expect(cwdIsTrusted("/repo/packages/app", ["/other", "/repo"])).toBe(true)
    expect(cwdIsTrusted("/repository", ["/repo"])).toBe(false)
    expect(cwdIsTrusted(undefined, ["/repo"])).toBe(false)
    expect(cwdIsTrusted("/repo", undefined)).toBe(false)
  })

  it("names the instruction file Claude Code reads itself", () => {
    expect(CLAUDE_CODE_INSTRUCTION_FILE).toBe("CLAUDE.md")
  })
})

describe("applyClaudeCodeEngineMode", () => {
  const assembled = (): SendOptions => ({
    systemPrompt: "## Memory\n\nPrefers pnpm.",
    appendSystemPrompt: "## Goal\n\nShip it.\n\n## Retrieved\n\nchunk",
    dynamicSystemPrompt: "## Retrieved\n\nchunk",
    agents: { "workflow-planner": { description: "plans", prompt: "plan" } },
    agent: "workflow-planner",
    mcpServers: { mine: { type: "http", url: "https://example.test/mcp" } },
    pluginTools: [],
  })

  it("marks an enhanced turn and leaves Cognia's prompt for the sidecar to append", () => {
    const opts = assembled()
    applyClaudeCodeEngineMode(opts, "enhanced")
    expect(opts).toEqual({ ...assembled(), engineMode: "enhanced" })
  })

  it("sends none of Cognia's prompt, subagents, servers or plugin tools when pure", () => {
    const opts = assembled()
    applyClaudeCodeEngineMode(opts, "pure")
    expect(opts).toEqual({ engineMode: "pure", mcpServers: {} })
  })
})

describe("sdkPromptIdentity", () => {
  it("names the preset an engine mode runs on", () => {
    expect(sdkPromptIdentity({ engineMode: "enhanced" })).toEqual({
      type: "preset",
      preset: "claude_code",
      engineMode: "enhanced",
    })
    expect(sdkPromptIdentity({ engineMode: "pure" })).toMatchObject({ engineMode: "pure" })
  })

  it("prefers the caller's own SDK prompt and is absent without either", () => {
    expect(
      sdkPromptIdentity({
        engineMode: "enhanced",
        claudeAgentSdk: { version: 1, systemPrompt: "Release bot" },
      })
    ).toBe("Release bot")
    expect(sdkPromptIdentity({})).toBeUndefined()
  })
})
