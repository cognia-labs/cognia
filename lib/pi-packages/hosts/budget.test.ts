import { estimateFallbackTokens } from "@/lib/ai/tokens/fallback-estimator"

import { PI_PACKAGE_CATALOG } from "../catalog"
import {
  computeAgentHostsBudget,
  estimateHostPackageTokens,
  isHostPackageMeasurable,
} from "./budget"
import { EMPTY_CONTRIBUTIONS, hostPackageKey, type AgentHost, type HostPackage } from "./types"

function pkg(
  host: AgentHost,
  id: string,
  extra: Partial<Omit<HostPackage, "contributes">> & {
    contributes?: Partial<HostPackage["contributes"]>
  } = {}
): HostPackage {
  const { contributes, ...rest } = extra
  return {
    host,
    key: hostPackageKey(host, "user", id),
    id,
    name: id,
    version: null,
    scope: "user",
    enabled: true,
    source: { kind: "marketplace", spec: id, marketplace: null },
    path: `/installs/${id}`,
    contributes: { ...EMPTY_CONTRIBUTIONS, ...contributes },
    contextChars: 0,
    contextText: "",
    ...rest,
  }
}

describe("estimateHostPackageTokens", () => {
  it("uses the shared tokenizer and scales a truncated sample", () => {
    const text = "Review pull requests and summarize the diff."
    expect(estimateHostPackageTokens({ contextText: text, contextChars: text.length })).toBe(
      estimateFallbackTokens(text)
    )
    const scaled = estimateHostPackageTokens({ contextText: text, contextChars: text.length * 4 })
    expect(scaled).toBe(Math.ceil(estimateFallbackTokens(text) * 4))
    expect(estimateHostPackageTokens({ contextText: "", contextChars: 10 })).toBe(0)
    expect(estimateHostPackageTokens({ contextText: "x", contextChars: 0 })).toBe(0)
  })

  it("never measures OpenCode code plugins or packages without a directory", () => {
    expect(isHostPackageMeasurable({ host: "opencode", path: "/p.ts" })).toBe(false)
    expect(isHostPackageMeasurable({ host: "codex", path: null })).toBe(false)
    expect(isHostPackageMeasurable({ host: "codex", path: "/p" })).toBe(true)
  })
})

describe("computeAgentHostsBudget", () => {
  it("sums active packages per host and reports unmeasured and spawning ones", () => {
    const budget = computeAgentHostsBudget([
      pkg("claude-code", "review", {
        contributes: { commands: ["review", "fix"], mcpServers: ["gh"], agents: ["reviewer"] },
        contextText: "Review a PR",
        contextChars: 11,
      }),
      pkg("claude-code", "off", { enabled: false, contributes: { commands: ["x"] } }),
      pkg("gemini-cli", "gcp", {
        contributes: { tools: ["deploy"], hooks: ["BeforeTool"], skills: ["s"] },
      }),
      pkg("opencode", "wakatime", {
        path: null,
        source: { kind: "npm", spec: "w", marketplace: null },
      }),
      // Pi packages are priced from the catalog, not their folded shape.
      pkg("pi", "ignored", { contributes: { tools: ["t"] } }),
    ])
    const byHost = Object.fromEntries(budget.hosts.map((h) => [h.host, h]))
    expect(budget.hosts.map((h) => h.host)).toEqual([
      "pi",
      "claude-code",
      "codex",
      "gemini-cli",
      "opencode",
      "cursor",
    ])
    expect(byHost["claude-code"]).toMatchObject({
      commandCount: 2,
      mcpServerCount: 1,
      agentCount: 1,
      spawningPackages: ["review"],
      unmeasured: [],
    })
    expect(byHost["claude-code"].estimatedTokens).toBeGreaterThan(0)
    expect(byHost["claude-code"].rows.map((r) => r.name)).toEqual(["review"])
    expect(byHost["gemini-cli"]).toMatchObject({ toolCount: 1, hookCount: 1, skillCount: 1 })
    expect(byHost.opencode.unmeasured).toEqual(["wakatime"])
    expect(byHost.pi.toolCount).toBe(0)
    expect(budget.total.commandCount).toBe(2)
    expect(budget.total.toolCount).toBe(1)
  })

  it("prices Pi from the curated catalog and keeps unknown specs visible", () => {
    const known = PI_PACKAGE_CATALOG.find((entry) => entry.toolCount > 0)!
    const budget = computeAgentHostsBudget([], [known.spec, "npm:not-in-catalog@1.0.0"])
    const pi = budget.hosts[0]
    expect(pi.toolCount).toBe(known.toolCount)
    expect(pi.estimatedTokens).toBe(known.staticTokens)
    expect(pi.unmeasured).toEqual(["npm:not-in-catalog@1.0.0"])
    expect(pi.rows[0]).toMatchObject({ host: "pi", name: known.id, measured: true })
  })

  it("rates a host's tool surface with the Pi advisory scale", () => {
    const tools = Array.from({ length: 45 }, (_, i) => `t${i}`)
    const budget = computeAgentHostsBudget([pkg("codex", "big", { contributes: { tools } })])
    expect(budget.hosts.find((h) => h.host === "codex")!.level).toBe("over")
    expect(budget.hosts.find((h) => h.host === "cursor")!.level).toBe("ok")
  })
})
