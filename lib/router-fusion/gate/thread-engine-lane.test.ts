/** @jest-environment jsdom */
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"

import { codexPeerOf, fusionRoleLaneOf, threadEngineLane } from "./thread-engine-lane"

beforeEach(() => {
  useExternalAgentStore.setState({
    agents: {
      "codex-1": { id: "codex-1", protocol: "codex-app-server" },
      "codex-siwc": { id: "codex-siwc", protocol: "codex-siwc-app-server" },
      "gemini-1": { id: "gemini-1", protocol: "acp" },
    } as never,
  })
})

describe("fusionRoleLaneOf", () => {
  it("runs Cognia's loop on provider calls and Claude Code on itself", () => {
    expect(fusionRoleLaneOf({ kind: "builtin", engine: "ai-sdk" }, undefined)).toBe("providers")
    expect(fusionRoleLaneOf({ kind: "builtin", engine: "claude-agent-sdk" }, undefined)).toBe(
      "claude-code"
    )
  })

  it("takes the mode on a Codex configuration only", () => {
    expect(fusionRoleLaneOf({ kind: "external", agentId: "c" }, "codex-app-server")).toBe("codex")
    expect(fusionRoleLaneOf({ kind: "external", agentId: "c" }, "codex-siwc-app-server")).toBe(
      "codex"
    )
    expect(fusionRoleLaneOf({ kind: "external", agentId: "g" }, "acp")).toBeNull()
    expect(fusionRoleLaneOf({ kind: "external", agentId: "x" }, undefined)).toBeNull()
    expect(
      fusionRoleLaneOf(
        { kind: "host", configId: "cfg", revision: "r", lifecycleGeneration: 1 },
        "codex-app-server"
      )
    ).toBeNull()
  })
})

describe("codexPeerOf", () => {
  it("picks the first enabled Codex configuration", () => {
    expect(
      codexPeerOf({
        off: { id: "off", enabled: false, protocol: "codex-app-server" },
        acp: { id: "acp", enabled: true, protocol: "acp" },
        on: { id: "on", enabled: true, protocol: "codex-siwc-app-server" },
      })
    ).toBe("on")
    expect(codexPeerOf({})).toBeUndefined()
  })
})

describe("threadEngineLane", () => {
  it("names Claude Code for a thread on that engine and nothing for Cognia's loop", () => {
    expect(threadEngineLane({ engine: "claude-agent-sdk" })).toEqual({
      kind: "claude-code",
      codexPeerAgentId: "codex-1",
    })
    useExternalAgentStore.setState({ agents: {} })
    expect(threadEngineLane({ engine: "claude-agent-sdk" })).toEqual({ kind: "claude-code" })
    expect(threadEngineLane({ engine: "ai-sdk" })).toBeUndefined()
    expect(threadEngineLane({})).toBeUndefined()
  })

  it("names a Codex configuration with the model the thread runs", () => {
    expect(threadEngineLane({ externalAgentId: "codex-1", model: " gpt-5.1-codex " })).toEqual({
      kind: "codex",
      agentId: "codex-1",
      defaultModel: "gpt-5.1-codex",
    })
    expect(threadEngineLane({ externalAgentId: "codex-siwc", model: "" })).toEqual({
      kind: "codex",
      agentId: "codex-siwc",
      defaultModel: null,
    })
  })

  it("leaves every other external agent outside, even with a builtin engine named", () => {
    expect(threadEngineLane({ externalAgentId: "gemini-1", engine: "claude-agent-sdk" })).toBe(
      undefined
    )
    expect(threadEngineLane({ externalAgentId: "missing" })).toBeUndefined()
  })
})
