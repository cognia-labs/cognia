import type {
  BuiltInSeed,
  BuiltInSeedPhase,
  HostModuleManifest,
  ModuleAcceptance,
  ModuleBuiltinSeedsEntry,
  ModuleHost,
  ModuleSettingsSection,
  ModuleSlashCommand,
  ModuleStage,
  ToolSurfaceContext,
  UiModuleManifest,
} from "./manifest-types"
import type { BackgroundRunsPort } from "@/types/modules/ports/background-runs"
import type { DocsProviderPort } from "@/types/modules/ports/docs-provider"

// A collection member is only ever loaded, never built, in these cases.
declare const docsMember: DocsProviderPort

// The schema is types only; these cases pin it through the typecheck, and the
// runtime assertions keep the suite honest about what each case builds.

describe("manifest-types", () => {
  it("keeps interactive chat explicit for tool discovery", () => {
    const turn: Pick<ToolSurfaceContext, "host" | "interactiveWindowTurn"> = { host: "desktop" }
    expect(turn.interactiveWindowTurn).toBeUndefined()
  })

  it("accepts a full host manifest", () => {
    const manifest: HostModuleManifest = {
      id: "pet",
      kind: "module",
      stage: "stable",
      owner: "@MaxQian888",
      acceptance: { evidence: "docs/evidence/pet.md", realSmoke: "passed:2026-11-05" },
      owns: ["lib/db/pet-models.ts"],
      dependsOn: ["chat"],
      api: ["lib/pet/api/status.ts"],
      provides: [
        { port: "background-runs", load: async () => ({ port: { settleWaiting: () => false } }) },
      ],
      requires: ["ocr?"],
      runtimes: [
        {
          name: "pet-proactive",
          criticality: "optional",
          boot: "knowledge-agents",
          adapters: {
            brain: { module: "./runtime/brain", hosts: ["brain", "person-brain"] },
            desktop: "./runtime/desktop",
          },
          absent: { mobile: "The phone has no pet window." },
        },
      ],
      settings: { keys: ["petSettings"] },
      tables: ["petModels"],
      tools: {
        when: { hosts: ["desktop"], selfInvoke: "pet" },
        declare: { pet_feed: { consent: "allow", effect: "write", cancellable: false } },
        load: async () => ({
          toolFamily: { surface: () => null, run: async () => ({ ok: true }) },
        }),
      },
      capabilityContributions: { load: async () => ({ contributions: [] }) },
      taskExecutors: { types: ["im-push"], load: async () => ({ taskExecutors: {} }) },
      builtinSkills: { load: async () => ({ builtInSkillFamilies: [] }) },
      pluginApi: {
        namespaces: ["pet"],
        bridges: ["pet"],
        load: async () => ({ pluginApi: { namespaces: {} } }),
      },
      workflowNodes: { load: async () => ({ workflowNodeKinds: [] }) },
      searchProviders: async () => ({ searchProviders: [] }),
      slashCommands: [
        {
          name: "pet",
          description: "Check on your pet.",
          category: "system",
          argumentHint: "<status | feed>",
          argumentOptions: ["status", "feed"],
          load: async () => ({ run: () => undefined }),
        },
      ],
      nav: [
        {
          id: "pet",
          route: "/pet",
          label: "pet.nav.label",
          aliases: "pet.nav.aliases",
          icon: "PawPrint",
          spotIcon: "pet",
          group: "feature",
          category: "agents",
          after: "goals",
          goMenuAfter: "goals",
          fullViewport: true,
          mobileShortcut: { after: "twin" },
        },
      ],
      prompts: async () => ({ prompts: [] }),
      flags: { proactiveChat: { default: false } },
      messages: "pet",
    }
    expect(manifest.tools?.when).toEqual({ hosts: ["desktop"], selfInvoke: "pet" })
    // Adapters are specifiers; the generator writes each host's lazy import.
    expect(manifest.runtimes?.[0]?.adapters.desktop).toBe("./runtime/desktop")
  })

  it("accepts a UI manifest", () => {
    const manifest: UiModuleManifest = {
      id: "pet",
      settingsSections: [
        {
          id: "pet",
          group: "appearance",
          icon: "PawPrint",
          label: "pet.settingsSection.label",
          description: "pet.settingsSection.description",
          after: "appearance",
          requires: ["keyring"],
          profiles: ["desktop"],
          layout: "fill",
          hostOperation: "pet_get",
          keywords: ["pet", "宠物"],
          load: async () => ({ default: () => null }),
        },
      ],
      effects: [{ name: "pet-window-title", load: async () => ({ default: () => null }) }],
    }
    expect(manifest.settingsSections).toHaveLength(1)
  })

  it("takes welcome starters as plain data in one of three contexts", () => {
    const manifest: UiModuleManifest = {
      id: "artifact",
      welcomeStarters: [
        {
          id: "tool",
          icon: "Wrench",
          title: "artifacts.welcomeStarters.tool.title",
          prompt: "artifacts.welcomeStarters.tool.prompt",
          context: "any",
          order: 35,
        },
        {
          id: "chart",
          icon: "ChartBar",
          title: "artifacts.welcomeStarters.chart.title",
          prompt: "artifacts.welcomeStarters.chart.prompt",
          // @ts-expect-error -- a starter fits workspace, general or any.
          context: "coding",
          order: 50,
        },
      ],
    }
    expect(manifest.welcomeStarters?.map((starter) => starter.id)).toEqual(["tool", "chart"])
  })

  it("loads a slash command's handler and a section's component, nothing else", () => {
    const command: ModuleSlashCommand = {
      name: "pet",
      description: "Check on your pet.",
      // @ts-expect-error -- `load` brings `{ run }`, not a bare function.
      load: async () => () => undefined,
    }
    const section: ModuleSettingsSection = {
      id: "pet",
      group: "appearance",
      icon: "PawPrint",
      label: "pet.settingsSection.label",
      description: "pet.settingsSection.description",
      // @ts-expect-error -- a host profile, not a capability.
      requires: ["desktop"],
      load: async () => ({ default: () => null }),
    }
    expect([command.name, section.id]).toEqual(["pet", "pet"])
  })

  it("keeps acceptance to pending or a dated pass", () => {
    const pending: ModuleAcceptance = { realSmoke: "pending" }
    const passed: ModuleAcceptance = { realSmoke: "passed:2026-11-05" }
    // @ts-expect-error -- a bare "passed" carries no date.
    const undated: ModuleAcceptance = { realSmoke: "passed" }
    expect([pending, passed, undated].map((a) => a.realSmoke)).toEqual([
      "pending",
      "passed:2026-11-05",
      "passed",
    ])
  })

  it("declares built-in seeds as a lazy file of phased, revisioned seeds", async () => {
    const templates: BuiltInSeed = {
      id: "templates",
      phase: "catalog",
      revision: () => "goals:a,b",
      run: async (db) => void db,
    }
    // A reconciliation ships no catalog, so it carries no revision.
    const sweep: BuiltInSeed = { id: "sweep", phase: "reconcile", run: async () => {} }
    // @ts-expect-error -- phases are a closed list.
    const late: BuiltInSeed = { id: "late", phase: "after-boot", run: async () => {} }
    const manifest: HostModuleManifest = {
      id: "goal",
      kind: "module",
      stage: "stable",
      builtinSeeds: { load: async () => ({ builtInSeeds: [templates, sweep] }) },
    }
    const entry: ModuleBuiltinSeedsEntry = {
      module: "goal",
      stage: "stable",
      load: manifest.builtinSeeds!.load,
    }
    const phases: BuiltInSeedPhase[] = ["catalog", "references", "reconcile"]
    const { builtInSeeds } = await entry.load()
    expect(builtInSeeds.map((seed) => seed.revision?.() ?? null)).toEqual(["goals:a,b", null])
    expect([late.id, phases]).toEqual(["late", ["catalog", "references", "reconcile"]])
  })

  it("names the hosts and stages the gate and generator use", () => {
    const hosts: ModuleHost[] = ["brain", "desktop", "mobile"]
    const stages: ModuleStage[] = ["kernel", "stable", "beta", "experimental", "deprecated"]
    expect(hosts).toHaveLength(3)
    expect(stages).toHaveLength(5)
  })

  it("binds a provision's file to the contract its port id names", () => {
    const runs: BackgroundRunsPort = { settleWaiting: () => false }
    const manifest: HostModuleManifest = {
      id: "background-tasks",
      kind: "module",
      stage: "stable",
      provides: [
        { port: "background-runs", load: async () => ({ port: runs }) },
        { port: "docs-provider", load: async () => ({ port: docsMember }) },
        // @ts-expect-error -- the id picks the contract, and 123 is no BackgroundRunsPort.
        { port: "background-runs", load: async () => ({ port: 123 }) },
        // @ts-expect-error -- a file of the same name declares no port without a PortMap entry.
        { port: "sample", load: async () => ({ port: runs }) },
      ],
    }
    expect(manifest.provides?.map((provision) => provision.port)).toEqual([
      "background-runs",
      "docs-provider",
      "background-runs",
      "sample",
    ])
  })
})
