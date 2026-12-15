import { resolveTurnComposition, toolSurfaceFromNames } from "./resolve-turn-composition"
import { builtInPresetCatalog } from "./preset-catalog"

const presets = builtInPresetCatalog()

describe("toolSurfaceFromNames", () => {
  it("preserves order and records an explicit null schema", () => {
    expect(toolSurfaceFromNames(["read", "grep"])).toEqual([
      { name: "read", schema: null, visibility: "native" },
      { name: "grep", schema: null, visibility: "native" },
    ])
  })

  it("carries the requested visibility", () => {
    expect(toolSurfaceFromNames(["run_code"], "code")[0].visibility).toBe("code")
  })
})

describe("resolveTurnComposition", () => {
  it("resolves the selection and stamps a digest", async () => {
    const resolved = await resolveTurnComposition({
      presets,
      selection: { presetId: "standard" },
      supportedToolPresentations: ["native"],
    })
    expect(resolved.presetId).toBe("standard")
    expect(resolved.compositionDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it("gives two different prompts two different digests", async () => {
    const base = {
      presets,
      selection: { presetId: "standard" },
      supportedToolPresentations: ["native" as const],
    }
    const a = await resolveTurnComposition({ ...base, prompt: { systemPrompt: "one" } })
    const b = await resolveTurnComposition({ ...base, prompt: { systemPrompt: "two" } })
    expect(a.promptDigest).not.toBe(b.promptDigest)
    expect(a.compositionDigest).not.toBe(b.compositionDigest)
  })

  // F1: the send used to digest `systemPrompt ?? appendSystemPrompt`, so with a
  // base present an appended Plan / goal / output-style section never reached
  // the identity even though the runtime sent it.
  it("changes the prompt digest when only the appended sections change", async () => {
    const base = {
      presets,
      selection: { presetId: "standard" },
      supportedToolPresentations: ["native" as const],
    }
    const plain = await resolveTurnComposition({
      ...base,
      prompt: { systemPrompt: "base", appendSystemPrompt: "plan mode" },
    })
    const goal = await resolveTurnComposition({
      ...base,
      prompt: { systemPrompt: "base", appendSystemPrompt: "goal section" },
    })
    expect(plain.promptDigest).not.toBe(goal.promptDigest)
    expect(plain.compositionDigest).not.toBe(goal.compositionDigest)
  })

  it("changes the prompt digest when only the SDK overlay prompt changes", async () => {
    const base = {
      presets,
      selection: { presetId: "standard" },
      supportedToolPresentations: ["native" as const],
    }
    const a = await resolveTurnComposition({
      ...base,
      prompt: { systemPrompt: "base", sdkSystemPrompt: { type: "custom", prompt: "one" } },
    })
    const b = await resolveTurnComposition({
      ...base,
      prompt: { systemPrompt: "base", sdkSystemPrompt: { type: "custom", prompt: "two" } },
    })
    expect(a.promptDigest).not.toBe(b.promptDigest)
  })

  // Tool order is part of the request identity: providers are order-sensitive.
  it("gives two tool orderings two different digests", async () => {
    const base = {
      presets,
      selection: { presetId: "standard" },
      supportedToolPresentations: ["native" as const],
    }
    const a = await resolveTurnComposition({
      ...base,
      tools: toolSurfaceFromNames(["read", "grep"]),
    })
    const b = await resolveTurnComposition({
      ...base,
      tools: toolSurfaceFromNames(["grep", "read"]),
    })
    expect(a.toolDigest).not.toBe(b.toolDigest)
  })

  it("is deterministic for identical inputs", async () => {
    const input = {
      presets,
      selection: { presetId: "standard" },
      supportedToolPresentations: ["native" as const],
      prompt: { systemPrompt: "same", appendSystemPrompt: "tail" },
      tools: toolSurfaceFromNames(["read"]),
    }
    const a = await resolveTurnComposition(input)
    const b = await resolveTurnComposition(input)
    expect(a.compositionDigest).toBe(b.compositionDigest)
  })

  // The fail-closed rule reaching the wire: an unsandboxed host resolves a
  // `code` selection down to `native` before the sidecar ever sees it.
  it("degrades a code selection to native when the host cannot sandbox", async () => {
    const resolved = await resolveTurnComposition({
      presets,
      selection: { presetId: "standard", toolPresentation: "code" },
      supportedToolPresentations: ["native"],
    })
    expect(resolved.toolPresentation).toBe("native")
    expect(resolved.warnings.length).toBeGreaterThan(0)
  })

  it("keeps a code selection when the host supports it", async () => {
    const resolved = await resolveTurnComposition({
      presets,
      selection: { presetId: "standard", toolPresentation: "code" },
      supportedToolPresentations: ["native", "code"],
    })
    expect(resolved.toolPresentation).toBe("code")
  })

  // CM-01: the send path used to resolve without the Host's answer, so every
  // Code / Both selection reached the sidecar as `native`.
  it("asks the Host for a code selection and keeps it when the Host can sandbox", async () => {
    const host = jest.fn().mockResolvedValue(["native", "code", "both"])
    const resolved = await resolveTurnComposition({
      presets,
      selection: { presetId: "standard", toolPresentation: "both" },
      supportedToolPresentations: host,
    })
    expect(host).toHaveBeenCalledTimes(1)
    expect(resolved.toolPresentation).toBe("both")
    expect(resolved.warnings).toEqual([])
  })

  it("degrades with a warning when the Host it asked cannot sandbox", async () => {
    const resolved = await resolveTurnComposition({
      presets,
      selection: { presetId: "standard", toolPresentation: "code" },
      supportedToolPresentations: async () => ["native"],
    })
    expect(resolved.toolPresentation).toBe("native")
    expect(resolved.warnings).toContainEqual({
      reason: "presentation-unavailable",
      requested: "code",
      applied: "native",
    })
  })

  it("never asks the Host for a native turn", async () => {
    const host = jest.fn()
    const resolved = await resolveTurnComposition({
      presets,
      selection: { presetId: "standard" },
      supportedToolPresentations: host,
    })
    expect(host).not.toHaveBeenCalled()
    expect(resolved.toolPresentation).toBe("native")
  })

  // The CLI's agent definitions pass no Host: its sidecar never gets a launcher.
  it("offers native only when no Host answer is given", async () => {
    const resolved = await resolveTurnComposition({
      presets,
      selection: { presetId: "standard", toolPresentation: "code" },
    })
    expect(resolved.toolPresentation).toBe("native")
  })

  it("never lets a child widen past the parent's authority", async () => {
    const resolved = await resolveTurnComposition({
      presets,
      selection: { presetId: "standard", authority: "bypassPermissions" },
      ceiling: "plan",
      supportedToolPresentations: ["native"],
    })
    expect(resolved.authority).toBe("plan")
  })

  it("pairs the execution fingerprint onto the composition", async () => {
    const resolved = await resolveTurnComposition({
      presets,
      selection: { presetId: "standard" },
      supportedToolPresentations: ["native"],
      executionFingerprint: "fp_abc",
    })
    expect(resolved.executionFingerprint).toBe("fp_abc")
  })

  it("falls back to Standard with default authority for an unknown preset", async () => {
    const resolved = await resolveTurnComposition({
      presets,
      selection: { presetId: "no-such-preset" },
      supportedToolPresentations: ["native"],
    })
    expect(resolved.authority).toBe("default")
    expect(resolved.warnings.length).toBeGreaterThan(0)
  })
})

it("applies the surface's executable orchestrations to the resolved identity", async () => {
  const result = await resolveTurnComposition({
    presets,
    selection: { presetId: "standard", orchestration: "workflow" },
    supportedOrchestrations: ["direct"],
  })
  expect(result.orchestration).toBe("direct")
  expect(result.warnings).toContainEqual({
    reason: "orchestration-unavailable",
    requested: "workflow",
    applied: "direct",
  })
})

it("uses the effective presentation in tool identity, including code fallback", async () => {
  const base = { presets, selection: { presetId: "code" } }
  const native = await resolveTurnComposition(base)
  const code = await resolveTurnComposition({ ...base, supportedToolPresentations: ["code"] })
  expect(native.toolDigest).not.toEqual(code.toolDigest)
})

it("hashes each tool schema once even when the Host offers Code", async () => {
  const read = jest.fn(() => "object")
  const resolved = await resolveTurnComposition({
    presets,
    selection: { presetId: "code" },
    supportedToolPresentations: ["native", "code"],
    tools: [
      {
        name: "lookup",
        schema: {
          get type() {
            return read()
          },
        },
        visibility: "native",
      },
    ],
  })
  expect(resolved.toolPresentation).toBe("code")
  expect(read).toHaveBeenCalledTimes(1)
})
