import type { InstalledRuntime } from "@/lib/ai/agent/external/config/installed-runtimes"

import type { PiPackagesSnapshot } from "../host"
import type { AgentExtensionInventoryResult } from "./bridge"
import {
  buildAgentHostCenter,
  collectHostPackages,
  HOST_INVENTORY_COVERAGE,
  loadAgentHostCenter,
  piHostPackages,
  resolvePiSnapshot,
  summarizeAgentHosts,
} from "./summary"
import { READ_ONLY_AGENT_HOSTS, type HostExtensionInventory } from "./types"

function snapshot(overrides: Partial<PiPackagesSnapshot> = {}): PiPackagesSnapshot {
  return {
    user: {
      packages: [
        "npm:@narumitw/pi-statusline@0.49.6",
        { source: "npm:pi-atelier@0.8.1", autoload: false },
      ],
      unparseable: false,
      missing: false,
      warnings: ["unknown field"],
    },
    project: { packages: [], unparseable: false, missing: true, warnings: [] },
    cli: { available: true, version: "0.84.1" },
    projectCwd: null,
    userBaseDir: "/h/.pi/agent",
    ...overrides,
  }
}

function host(id: HostExtensionInventory["host"], extra: Partial<HostExtensionInventory> = {}) {
  return {
    host: id,
    status: "not-installed" as const,
    error: null,
    manifestKind: "kind",
    configPaths: [],
    packages: [],
    warnings: [],
    ...extra,
  }
}

const inventory: AgentExtensionInventoryResult = {
  ok: true,
  inventory: {
    hosts: READ_ONLY_AGENT_HOSTS.map((id) =>
      id === "claude-code"
        ? host(id, {
            status: "ok",
            packages: [
              {
                id: "review@acme",
                name: "review",
                version: "1.0.0",
                description: null,
                scope: "user",
                enabled: false,
                source: { kind: "marketplace", spec: "review@acme", marketplace: null },
                path: "/c/review",
                contributes: {
                  commands: ["review"],
                  hooks: [],
                  mcpServers: ["github"],
                  skills: [],
                  agents: [],
                  tools: [],
                },
                contextChars: 6,
                contextText: "review",
              },
            ],
          })
        : id === "codex"
          ? host(id, { status: "unparseable", error: "config.toml: bad" })
          : host(id)
    ),
  },
}

const runtimes: InstalledRuntime[] = [
  {
    runtimeId: "codex-app-server",
    command: "codex",
    resolution: "installed",
    executablePath: "/bin/codex",
    version: "0.130.0",
    detail: null,
  },
  {
    runtimeId: "gemini-cli",
    command: "gemini",
    resolution: "package-runner",
    executablePath: null,
    version: null,
    detail: null,
  },
]

describe("summarizeAgentHosts", () => {
  it("summarizes Pi from its snapshot and the rest from the inventory", () => {
    const snap = snapshot()
    const summaries = summarizeAgentHosts({
      inventory,
      pi: { snapshot: snap, resolved: resolvePiSnapshot(snap) },
      runtimes,
    })
    expect(summaries.map((s) => s.host)).toEqual([
      "pi",
      "claude-code",
      "codex",
      "gemini-cli",
      "opencode",
      "cursor",
    ])
    expect(summaries[0]).toMatchObject({
      detected: true,
      status: "ok",
      version: "0.84.1",
      packageCount: 2,
      activePackageCount: 1,
      managed: true,
      warnings: ["unknown field"],
    })
    expect(summaries[1]).toMatchObject({
      detected: true,
      status: "ok",
      version: null,
      packageCount: 1,
      activePackageCount: 0,
      managed: false,
    })
    expect(summaries[2]).toMatchObject({
      status: "unparseable",
      error: "config.toml: bad",
      version: "0.130.0",
      detected: true,
    })
    // A package-runner launch has no version to report.
    expect(summaries[3]).toMatchObject({ status: "not-installed", version: null, detected: false })
    expect(HOST_INVENTORY_COVERAGE.cursor).toBe("local-only")
  })

  it("degrades per source: off the desktop, a failed call, a failed Pi read", () => {
    const web = summarizeAgentHosts({
      inventory: { ok: false, reason: "desktop-required" },
      pi: null,
      piError: "not on desktop",
      runtimes: null,
    })
    expect(web[0]).toMatchObject({ status: "failed", error: "not on desktop", managed: true })
    expect(web.slice(1).every((s) => s.status === "desktop-required" && s.error === null)).toBe(
      true
    )
    const failed = summarizeAgentHosts({
      inventory: { ok: false, reason: "failed", error: "ipc" },
      pi: { snapshot: snapshot({ cli: { available: false } }), resolved: [] },
      runtimes: null,
    })
    expect(failed[1]).toMatchObject({ status: "failed", error: "ipc" })
    expect(failed[0]).toMatchObject({ detected: true, version: null })
    const broken = summarizeAgentHosts({
      inventory,
      pi: {
        snapshot: snapshot({
          user: { packages: [], unparseable: true, missing: false, warnings: [] },
          cli: { available: false },
        }),
        resolved: [],
      },
      runtimes: null,
    })
    expect(broken[0].status).toBe("unparseable")
    const absent = summarizeAgentHosts({
      inventory,
      pi: {
        snapshot: snapshot({
          user: { packages: [], unparseable: false, missing: true, warnings: [] },
          cli: { available: false },
        }),
        resolved: [],
      },
      runtimes: null,
    })
    expect(absent[0]).toMatchObject({ status: "not-installed", detected: false })
  })
})

describe("host packages", () => {
  it("folds Pi packages and appends the inventory's", () => {
    const resolved = resolvePiSnapshot(snapshot())
    const pi = piHostPackages(resolved)
    expect(pi[0]).toMatchObject({
      host: "pi",
      name: "@narumitw/pi-statusline",
      version: "0.49.6",
      enabled: true,
      source: { kind: "npm", spec: "npm:@narumitw/pi-statusline@0.49.6" },
    })
    expect(pi[1].enabled).toBe(false)
    const all = collectHostPackages(inventory, resolved)
    expect(all.map((p) => p.key)).toEqual([pi[0].key, pi[1].key, "claude-code:user:review@acme"])
    expect(collectHostPackages({ ok: false, reason: "desktop-required" }, [])).toEqual([])
  })
})

describe("loadAgentHostCenter", () => {
  it("reads every source once and builds summaries, budget and conflicts", async () => {
    const readInventory = jest.fn(async () => inventory)
    const loadPi = jest.fn(async () => snapshot())
    const center = await loadAgentHostCenter("/proj", {
      readInventory,
      loadPi,
      detectRuntimes: async () => runtimes,
    })
    expect(readInventory).toHaveBeenCalledWith("/proj")
    expect(loadPi).toHaveBeenCalledWith("/proj")
    expect(center.summaries).toHaveLength(6)
    expect(center.packages).toHaveLength(3)
    // The disabled Claude Code package costs nothing.
    expect(center.budget.hosts[1].commandCount).toBe(0)
    expect(center.conflicts.groups).toEqual([])
    expect(center.pi?.cli.version).toBe("0.84.1")
  })

  it("survives a failed Pi read and a failed runtime probe", async () => {
    const center = await loadAgentHostCenter(null, {
      readInventory: async () => inventory,
      loadPi: async () => {
        throw new Error("pi unreadable")
      },
      detectRuntimes: async () => {
        throw new Error("no host")
      },
    })
    expect(center.summaries[0]).toMatchObject({ status: "failed", error: "pi unreadable" })
    expect(center.summaries[2].version).toBeNull()
    expect(center.pi).toBeNull()
    expect(center.packages).toHaveLength(1)
  })
})

describe("buildAgentHostCenter", () => {
  it("builds the model from a Pi snapshot already held, without reading anything", () => {
    const center = buildAgentHostCenter({ inventory, pi: snapshot(), runtimes: null })
    expect(center.summaries.map((summary) => summary.host)).toEqual([
      "pi",
      "claude-code",
      "codex",
      "gemini-cli",
      "opencode",
      "cursor",
    ])
    expect(center.summaries[0]).toMatchObject({ status: "ok", packageCount: 2, managed: true })
    expect(center.packages).toHaveLength(3)
    expect(center.pi?.userBaseDir).toBe("/h/.pi/agent")
  })

  it("marks Pi failed with the read error when there is no snapshot", () => {
    const center = buildAgentHostCenter({
      inventory: { ok: false, reason: "desktop-required" },
      pi: null,
      piError: "boom",
      runtimes: null,
    })
    expect(center.summaries[0]).toMatchObject({ status: "failed", error: "boom" })
    expect(center.summaries[1]).toMatchObject({ status: "desktop-required", detected: false })
    expect(center.packages).toEqual([])
  })
})
