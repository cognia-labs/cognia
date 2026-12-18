import { detectHostConflicts, hostConflictsFor } from "./conflicts"
import { piHostPackages } from "./summary"
import { EMPTY_CONTRIBUTIONS, hostPackageKey, type AgentHost, type HostPackage } from "./types"

function pkg(
  host: AgentHost,
  id: string,
  contributes: Partial<HostPackage["contributes"]>,
  extra: Partial<HostPackage> = {}
): HostPackage {
  return {
    host,
    key: hostPackageKey(host, "user", id),
    id,
    name: id,
    version: null,
    scope: "user",
    enabled: true,
    source: { kind: "marketplace", spec: id, marketplace: null },
    path: null,
    contributes: { ...EMPTY_CONTRIBUTIONS, ...contributes },
    contextChars: 0,
    contextText: "",
    ...extra,
  }
}

describe("detectHostConflicts", () => {
  it("finds same-host hook and name clashes and cross-host duplicates", () => {
    const graph = detectHostConflicts([
      pkg("claude-code", "a", {
        hooks: ["PreToolUse"],
        mcpServers: ["github"],
        commands: ["Review"],
      }),
      pkg("claude-code", "b", { hooks: ["PreToolUse", "Stop"], commands: ["review"] }),
      pkg("codex", "c", { hooks: ["PreToolUse"], mcpServers: ["github"], agents: ["planner"] }),
      pkg("gemini-cli", "d", { agents: ["Planner"] }),
      pkg("cursor", "off", { mcpServers: ["github"] }, { enabled: false }),
    ])
    expect(graph.groups).toEqual([
      {
        kind: "agent",
        label: "planner",
        scope: "cross-host",
        members: ["codex:user:c", "gemini-cli:user:d"],
      },
      {
        kind: "command",
        label: "Review",
        scope: "same-host",
        members: ["claude-code:user:a", "claude-code:user:b"],
      },
      {
        kind: "hook-event",
        label: "PreToolUse",
        scope: "same-host",
        members: ["claude-code:user:a", "claude-code:user:b"],
      },
      {
        kind: "mcp-server",
        label: "github",
        scope: "cross-host",
        members: ["claude-code:user:a", "codex:user:c"],
      },
    ])
    expect(graph.edges.map((e) => e.id)).toContain(
      "mcp-server:github:claude-code:user:a->codex:user:c"
    )
    // The disabled Cursor package takes part in nothing.
    expect(graph.nodes.map((n) => n.key)).toEqual([
      "claude-code:user:a",
      "claude-code:user:b",
      "codex:user:c",
      "gemini-cli:user:d",
    ])
    expect(hostConflictsFor(graph, "codex:user:c").map((g) => g.kind)).toEqual([
      "agent",
      "mcp-server",
    ])
  })

  it("maps Pi's curated overlap groups onto the folded Pi packages", () => {
    const specs = ["npm:@narumitw/pi-statusline@0.49.6", "npm:pi-atelier@0.8.1"]
    const pi = piHostPackages(
      specs.map((spec) => ({
        pkg: spec,
        scope: "user" as const,
        identity: spec.replace(/@[^@/]+$/, ""),
        isDelta: false,
      }))
    )
    const graph = detectHostConflicts(pi, specs)
    expect(graph.groups).toHaveLength(1)
    expect(graph.groups[0]).toMatchObject({
      kind: "overlap-group",
      label: "footer",
      scope: "same-host",
    })
    expect(graph.groups[0].members).toHaveLength(2)
    expect(graph.edges).toHaveLength(1)
  })

  it("returns an empty graph when nothing overlaps", () => {
    const graph = detectHostConflicts([
      pkg("codex", "x", { commands: ["one"] }),
      pkg("codex", "y", { commands: ["two"], hooks: [" "] }),
    ])
    expect(graph).toEqual({ nodes: [], edges: [], groups: [] })
  })
})
