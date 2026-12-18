import { PLUGIN_ECOSYSTEMS } from "@/lib/plugin/convert/delivery"

import {
  AGENT_HOSTS,
  EMPTY_CONTRIBUTIONS,
  READ_ONLY_AGENT_HOSTS,
  hostPackageKey,
  isHostPackageActive,
  toHostPackage,
  type AgentExtensionPackage,
} from "./types"

describe("agent host types", () => {
  it("lists six hosts, Pi first, all of them conversion ecosystems", () => {
    expect(AGENT_HOSTS).toEqual(["pi", "claude-code", "codex", "gemini-cli", "opencode", "cursor"])
    expect(READ_ONLY_AGENT_HOSTS).toEqual([
      "claude-code",
      "codex",
      "gemini-cli",
      "opencode",
      "cursor",
    ])
    for (const host of AGENT_HOSTS) expect(PLUGIN_ECOSYSTEMS).toContain(host)
  })

  it("folds an inventory package into the shared shape with a unique key", () => {
    const pkg: AgentExtensionPackage = {
      id: "review@acme",
      name: "review",
      version: "1.0.0",
      description: null,
      scope: "project",
      enabled: false,
      source: { kind: "marketplace", spec: "review@acme", marketplace: null },
      path: "/p",
      contributes: { ...EMPTY_CONTRIBUTIONS, commands: ["review"] },
      contextChars: 4,
      contextText: "text",
    }
    const folded = toHostPackage("claude-code", pkg)
    expect(folded.key).toBe("claude-code:project:review@acme")
    expect(folded.key).toBe(hostPackageKey("claude-code", "project", "review@acme"))
    expect(folded).toMatchObject({ host: "claude-code", contextChars: 4, enabled: false })
  })

  it("treats unknown enablement as active", () => {
    expect(isHostPackageActive({ enabled: null })).toBe(true)
    expect(isHostPackageActive({ enabled: true })).toBe(true)
    expect(isHostPackageActive({ enabled: false })).toBe(false)
    expect(Object.isFrozen(EMPTY_CONTRIBUTIONS)).toBe(true)
  })
})
