import { resolveCollaborationCapability } from "./collab-capability"

describe("resolveCollaborationCapability", () => {
  it("enables Advisor and Plan-Execute independently on Cognia's AI SDK loop", () => {
    const both = resolveCollaborationCapability("providers", { enabled: true })
    expect(both).toMatchObject({
      lane: "providers",
      advisorAvailable: true,
      planExecuteAvailable: true,
      shadowRoutingEnabled: false,
      requiresRunAuthority: false,
      blockReason: null,
      limits: { maxConsultations: 3, maxExecutorStepsPerSegment: 15, maxReplanCycles: 3 },
    })

    // One-click rollback of Plan-Execute leaves Advisor active and unaffected.
    const advisorOnly = resolveCollaborationCapability("providers", {
      enabled: true,
      collaboration: {
        advisorEnabled: true,
        planExecuteEnabled: false,
        maxConsultations: 2,
      },
    })
    expect(advisorOnly.advisorAvailable).toBe(true)
    expect(advisorOnly.planExecuteAvailable).toBe(false)
    expect(advisorOnly.blockReason).toBeNull()
    expect(advisorOnly.limits.maxConsultations).toBe(2)
  })

  it("fails closed on external engines (Claude Code / Codex) until verified with run-authority", () => {
    const unverifiedClaude = resolveCollaborationCapability("claude-code", { enabled: true })
    expect(unverifiedClaude.advisorAvailable).toBe(false)
    expect(unverifiedClaude.planExecuteAvailable).toBe(false)
    expect(unverifiedClaude.requiresRunAuthority).toBe(true)
    expect(unverifiedClaude.blockReason).toBe("EXTERNAL_ENGINE_UNVERIFIED")

    // Verifying Claude Code enables only Claude Code while Codex stays fail-closed.
    const verifiedClaudeSettings = {
      enabled: true,
      collaboration: {
        externalEnginesVerified: { claudeCode: true, codex: false },
      },
    }
    // Even if verified in settings, stay fail-closed until the adapter is supported (UI == send path).
    const verifiedNoAdapter = resolveCollaborationCapability("claude-code", verifiedClaudeSettings)
    expect(verifiedNoAdapter.advisorAvailable).toBe(false)
    expect(verifiedNoAdapter.blockReason).toBe("EXTERNAL_ENGINE_ADAPTER_UNAVAILABLE")

    // With BOTH real-account verification and adapter support, Claude Code unlocks while Codex stays fail-closed.
    const verifiedClaude = resolveCollaborationCapability("claude-code", verifiedClaudeSettings, {
      externalEngineAdapterSupported: true,
    })
    expect(verifiedClaude.advisorAvailable).toBe(true)
    expect(verifiedClaude.planExecuteAvailable).toBe(true)
    expect(verifiedClaude.requiresRunAuthority).toBe(true)
    expect(verifiedClaude.blockReason).toBeNull()

    const stillBlockedCodex = resolveCollaborationCapability("codex", verifiedClaudeSettings, {
      externalEngineAdapterSupported: true,
    })
    expect(stillBlockedCodex.advisorAvailable).toBe(false)
    expect(stillBlockedCodex.blockReason).toBe("EXTERNAL_ENGINE_UNVERIFIED")
  })

  it("blocks unsupported runtimes cleanly", () => {
    const unsupported = resolveCollaborationCapability(null, { enabled: true })
    expect(unsupported.advisorAvailable).toBe(false)
    expect(unsupported.planExecuteAvailable).toBe(false)
    expect(unsupported.blockReason).toBe("UNSUPPORTED_RUNTIME")
  })
})
