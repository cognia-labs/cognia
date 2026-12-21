import {
  CODEX_HOOK_EVENTS,
  HOOK_CAPABILITY_CONTRACT_VERSION,
  knownHookRuntimeCapabilities,
  resolveHookRuntimeCapabilities,
} from "./runtime-capabilities"
import MANIFEST from "@/protocol/agent-capabilities.json"
import CODEX_TABLE from "@/hooks/codex-hook-events.json"

describe("hook runtime capabilities", () => {
  it("lists Codex's native events from the shared table (F08)", () => {
    const withCognia = CODEX_TABLE.events
      .map((entry) => entry.cognia)
      .filter((event): event is string => event !== null)
    expect([...CODEX_HOOK_EVENTS]).toEqual(withCognia)
    expect(CODEX_TABLE.events).toHaveLength(14)
  })

  it("publishes a versioned Claude contract with all native handler kinds", () => {
    const capabilities = knownHookRuntimeCapabilities("claude")

    expect(capabilities.contractVersion).toBe(HOOK_CAPABILITY_CONTRACT_VERSION)
    expect(capabilities.events).toHaveLength(35)
    // `plugin` runs an installed plugin's own hook handler through the
    // renderer round-trip. Sidecar-only, which is why the codex/opencode
    // manifests below do not carry it.
    expect(capabilities.handlerTypes).toEqual([
      "command",
      "http",
      "mcp_tool",
      "prompt",
      "agent",
      "plugin",
    ])
    expect(capabilities.executionOwner).toBe("sdk")
  })

  it("takes the Claude rail's events from the capability table, not its own list", () => {
    const row = (
      MANIFEST as unknown as {
        hookEntryPoints: Record<string, { events: Record<string, { effects: string[] }> }>
      }
    ).hookEntryPoints["claude-agent-sdk"]!
    const firing = Object.entries(row.events)
      .filter(([, cell]) => cell.effects.length > 0)
      .map(([event]) => event)
    expect([...knownHookRuntimeCapabilities("claude").events].sort()).toEqual(firing.sort())
  })

  it("publishes the twelve events and command/mcp_tool handlers proven by the current Codex runtime", () => {
    const capabilities = knownHookRuntimeCapabilities("codex")

    expect(capabilities.events).toEqual(CODEX_HOOK_EVENTS)
    expect(capabilities.events).toHaveLength(12)
    expect(capabilities.handlerTypes).toEqual(["command", "mcp_tool"])
  })

  it("intersects a runtime probe with the safe provider manifest", () => {
    const capabilities = resolveHookRuntimeCapabilities("codex", {
      runtimeVersion: "0.145.0",
      events: ["SessionStart", "SessionEnd", "Setup"],
      handlerTypes: ["command", "http"],
    })

    expect(capabilities.events).toEqual(["SessionStart", "SessionEnd"])
    expect(capabilities.handlerTypes).toEqual(["command"])
    expect(capabilities.probed).toBe(true)
    expect(capabilities.degraded).toBe(true)
    expect(capabilities.runtimeVersion).toBe("0.145.0")
  })

  it("publishes OpenCode's host-bridged hook events from the capability manifest", () => {
    const capabilities = knownHookRuntimeCapabilities("opencode")
    expect(capabilities.executionOwner).toBe("host")
    expect(capabilities.degraded).toBe(false)
    expect(capabilities.events).toContain("PreToolUse")
    expect(capabilities.events).toContain("PostToolUse")
    expect(capabilities.events).toContain("PermissionRequest")
    expect(capabilities.handlerTypes).toEqual(["command"])
  })

  it("degrades an unknown runtime to no executable capabilities", () => {
    expect(knownHookRuntimeCapabilities("unknown")).toMatchObject({
      events: [],
      handlerTypes: [],
      degraded: true,
      executionOwner: "none",
    })
  })
})
