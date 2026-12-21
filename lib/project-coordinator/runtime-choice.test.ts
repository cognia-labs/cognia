import {
  formatRuntimeRefLabel,
  listAvailableThreadRuntimes,
  parseRuntimeChoiceKey,
  resolveRoleSessionSeed,
  resolveThreadRuntimeSpec,
  runtimeChoiceKey,
  validateCoordinatorRuntimeRef,
} from "./runtime-choice"

const EXTERNALS = [
  { agentId: "codex", name: "Codex CLI", protocol: "codex-app-server" },
  { agentId: "claude-code", name: "Claude Code", protocol: "acp" },
]

describe("runtime-choice", () => {
  it("lists builtins plus enabled external runtimes stably", () => {
    const runtimes = listAvailableThreadRuntimes(EXTERNALS)
    expect(runtimes.map((r) => r.key)).toEqual([
      "builtin:claude-agent-sdk",
      "builtin:ai-sdk",
      "external:claude-code",
      "external:codex",
    ])
  })

  it("round-trips select keys and formats labels", () => {
    expect(parseRuntimeChoiceKey("default")).toBeUndefined()
    expect(parseRuntimeChoiceKey("builtin:ai-sdk")).toEqual({ kind: "builtin", engine: "ai-sdk" })
    expect(parseRuntimeChoiceKey("external:codex")).toEqual({ kind: "external", agentId: "codex" })
    expect(runtimeChoiceKey({ kind: "external", agentId: "codex" })).toBe("external:codex")
    expect(formatRuntimeRefLabel({ kind: "external", agentId: "codex" }, EXTERNALS)).toBe(
      "Codex CLI"
    )
    expect(formatRuntimeRefLabel({ kind: "builtin", engine: "ai-sdk" }, EXTERNALS)).toBe("ai-sdk")
  })

  it("resolves builtin aliases, external ids, external names, and rejects unknown/ambiguous specs", () => {
    expect(resolveThreadRuntimeSpec("builtin", EXTERNALS, "ai-sdk")).toEqual({
      ok: true,
      ref: { kind: "builtin", engine: "ai-sdk" },
      label: "Cognia (AI SDK)",
    })
    expect(resolveThreadRuntimeSpec("codex", EXTERNALS)).toEqual({
      ok: true,
      ref: { kind: "external", agentId: "codex" },
      label: "Codex CLI",
    })
    expect(resolveThreadRuntimeSpec("external:claude-code", EXTERNALS)).toEqual({
      ok: true,
      ref: { kind: "external", agentId: "claude-code" },
      label: "Claude Code",
    })
    expect(resolveThreadRuntimeSpec("Claude Code", EXTERNALS)).toEqual({
      ok: true,
      ref: { kind: "external", agentId: "claude-code" },
      label: "Claude Code",
    })

    const missing = resolveThreadRuntimeSpec("nonexistent", EXTERNALS)
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.error).toContain("external:codex")
      expect(missing.error).toContain("builtin:claude-agent-sdk")
    }

    const ambiguous = resolveThreadRuntimeSpec("Worker", [
      { agentId: "w1", name: "Worker" },
      { agentId: "w2", name: "Worker" },
    ])
    expect(ambiguous.ok).toBe(false)
    if (!ambiguous.ok) expect(ambiguous.error).toContain("external:w1")
  })

  it("prevents hybrid builtin/external session seeds", () => {
    // External override must NOT carry builtin providerOverride or builtin modelId.
    expect(
      resolveRoleSessionSeed(
        { modelId: "claude-sonnet-4-6", providerId: "anthropic", effort: "high" },
        { kind: "external", agentId: "codex" }
      )
    ).toEqual({
      runtimeRef: { kind: "external", agentId: "codex" },
      effort: "high",
    })

    // Builtin provider+model without runtimeRef pins a builtin lane instead of inheriting external.
    expect(
      resolveRoleSessionSeed(
        { modelId: "claude-sonnet-4-6", providerId: "anthropic", effort: "low" },
        undefined,
        "claude-agent-sdk"
      )
    ).toEqual({
      runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
      model: "claude-sonnet-4-6",
      providerOverride: "anthropic",
      effort: "low",
    })

    // Configured external runtime drops stale builtin providerOverride even if stored.
    expect(
      resolveRoleSessionSeed(
        {
          runtimeRef: { kind: "external", agentId: "claude-code" },
          providerId: "anthropic",
          modelId: "claude-sonnet-4-6",
        },
        undefined
      )
    ).toEqual({
      runtimeRef: { kind: "external", agentId: "claude-code" },
      model: "claude-sonnet-4-6",
    })

    // Switching from configured external runtime to builtin override ignores external modelId.
    expect(
      resolveRoleSessionSeed(
        { runtimeRef: { kind: "external", agentId: "codex" }, modelId: "o3", effort: "medium" },
        { kind: "builtin", engine: "ai-sdk" }
      )
    ).toEqual({
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
      effort: "medium",
    })
  })

  it("validates coordinator runtime refs and rejects disabled external or remote host refs", () => {
    expect(validateCoordinatorRuntimeRef({ kind: "builtin", engine: "ai-sdk" }, EXTERNALS)).toEqual(
      {
        ok: true,
        ref: { kind: "builtin", engine: "ai-sdk" },
      }
    )
    expect(
      validateCoordinatorRuntimeRef({ kind: "external", agentId: "codex" }, EXTERNALS)
    ).toEqual({
      ok: true,
      ref: { kind: "external", agentId: "codex" },
    })
    expect(
      validateCoordinatorRuntimeRef({ kind: "external", agentId: "disabled-agent" }, EXTERNALS)
    ).toEqual({
      ok: false,
      error: expect.stringContaining("not available or disabled"),
    })
    expect(
      validateCoordinatorRuntimeRef(
        { kind: "host", configId: "h1", revision: "r1", lifecycleGeneration: 1 },
        EXTERNALS
      )
    ).toEqual({
      ok: false,
      error: expect.stringContaining("Remote host runtime configurations"),
    })
  })
})
