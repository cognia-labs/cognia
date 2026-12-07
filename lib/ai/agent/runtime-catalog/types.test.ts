import { readFileSync } from "node:fs"
import { join } from "node:path"

import {
  builtinEngineOf,
  builtinRuntimeRef,
  claudeCodeServesNatively,
  compactionControlsFor,
  defaultEngineForProvider,
  findRuntimeByKey,
  isSameRuntimeRef,
  runtimeRefKey,
  type AgentRuntimeDescriptor,
  type AgentRuntimeRef,
} from "./types"

describe("runtimeRefKey", () => {
  it("names each lane and each builtin engine distinctly", () => {
    expect(runtimeRefKey(builtinRuntimeRef("claude-agent-sdk"))).toBe("builtin:claude-agent-sdk")
    expect(runtimeRefKey(builtinRuntimeRef("ai-sdk"))).toBe("builtin:ai-sdk")
    expect(runtimeRefKey({ kind: "external", agentId: "a1" })).toBe("external:a1")
    expect(
      runtimeRefKey({ kind: "host", configId: "eac_1", revision: "r2", lifecycleGeneration: 3 })
    ).toBe("host:eac_1")
  })

  it("is lossy for a host ref, so nothing can rebuild one by parsing", () => {
    const a = { kind: "host", configId: "eac_1", revision: "r1", lifecycleGeneration: 1 } as const
    const b = { kind: "host", configId: "eac_1", revision: "r9", lifecycleGeneration: 4 } as const
    expect(runtimeRefKey(a)).toBe(runtimeRefKey(b))
  })
})

describe("isSameRuntimeRef", () => {
  it("compares the lane and the target, not the revision stamp", () => {
    expect(
      isSameRuntimeRef(builtinRuntimeRef("ai-sdk"), { kind: "builtin", engine: "ai-sdk" })
    ).toBe(true)
    expect(
      isSameRuntimeRef({ kind: "external", agentId: "a1" }, { kind: "external", agentId: "a2" })
    ).toBe(false)
    expect(
      isSameRuntimeRef(
        { kind: "host", configId: "eac_1", revision: "r1", lifecycleGeneration: 1 },
        { kind: "host", configId: "eac_1", revision: "r2", lifecycleGeneration: 2 }
      )
    ).toBe(true)
  })

  it("treats the two builtin engines as different lanes", () => {
    expect(
      isSameRuntimeRef(builtinRuntimeRef("claude-agent-sdk"), builtinRuntimeRef("ai-sdk"))
    ).toBe(false)
  })
})

describe("builtinEngineOf", () => {
  it("names the sidecar engines and nothing else", () => {
    expect(builtinEngineOf("claude-agent-sdk")).toBe("claude-agent-sdk")
    expect(builtinEngineOf("ai-sdk")).toBe("ai-sdk")
    expect(builtinEngineOf("external")).toBeUndefined()
    expect(builtinEngineOf("vscode-chat")).toBeUndefined()
    expect(builtinEngineOf(undefined)).toBeUndefined()
  })
})

describe("compactionControlsFor", () => {
  it("gives the Cognia loop every setting, Claude Code the threshold, others none", () => {
    expect(compactionControlsFor(builtinRuntimeRef("ai-sdk"))).toBe("all")
    expect(compactionControlsFor(builtinRuntimeRef("claude-agent-sdk"))).toBe("threshold")
    expect(compactionControlsFor({ kind: "external", agentId: "codex" })).toBe("none")
    const host: AgentRuntimeRef = {
      kind: "host",
      configId: "c1",
      revision: "r1",
      lifecycleGeneration: 1,
    }
    expect(compactionControlsFor(host)).toBe("none")
    // No engine chosen: the thread picks it, possibly the loop.
    expect(compactionControlsFor(undefined)).toBe("all")
    expect(compactionControlsFor({ kind: "builtin" })).toBe("all")
  })
})

describe("defaultEngineForProvider", () => {
  it("gives Claude Code the provider it serves natively, and the undefined default", () => {
    expect(defaultEngineForProvider("anthropic")).toBe("claude-agent-sdk")
    expect(defaultEngineForProvider(undefined)).toBe("claude-agent-sdk")
    expect(claudeCodeServesNatively(undefined)).toBe(true)
  })

  it("gives every other provider id, relay ids included, the Cognia loop", () => {
    // `family: "anthropic-native"` is never compatibility evidence (ADR-0090
    // R5): relay ids behave like any other provider id.
    for (const provider of [
      "openai",
      "google",
      "openrouter",
      "glm-anthropic",
      "kimi-anthropic",
      "deepseek-anthropic",
      "custom-abc123",
    ]) {
      expect(defaultEngineForProvider(provider)).toBe("ai-sdk")
      expect(claudeCodeServesNatively(provider)).toBe(false)
    }
  })

  it("contains no provider-name special case", () => {
    const source = readFileSync(join(__dirname, "types.ts"), "utf8")
    const code = source
      .split("\n")
      .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"))
      .join("\n")
      .toLowerCase()
    for (const vendor of ["glm", "kimi", "zhipu", "moonshot", "minimax", "deepseek"]) {
      expect(code).not.toContain(vendor)
    }
  })
})

describe("findRuntimeByKey", () => {
  const rows: AgentRuntimeDescriptor[] = [
    {
      ref: builtinRuntimeRef("claude-agent-sdk"),
      key: "builtin:claude-agent-sdk",
      group: "builtin",
    },
    { ref: { kind: "external", agentId: "a1" }, key: "external:a1", group: "external" },
  ]

  it("resolves a row and answers undefined for an unknown key", () => {
    expect(findRuntimeByKey(rows, "external:a1")?.group).toBe("external")
    expect(findRuntimeByKey(rows, "builtin:claude-agent-sdk")?.group).toBe("builtin")
    expect(findRuntimeByKey(rows, "external:gone")).toBeUndefined()
  })
})
