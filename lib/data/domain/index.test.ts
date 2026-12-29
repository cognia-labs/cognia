/** @jest-environment jsdom */
// Coverage for the per-domain export/import surface. We seed each domain's
// table, build an export, then apply it back into a fresh DB and confirm the
// rows are restored.

import Dexie from "dexie"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  applyDomainImport,
  buildDomainExport,
  defaultDomainFileName,
  detectDomainFile,
  getDomain,
  projectDomainPayload,
  serializeDomainFile,
  DOMAIN_TRANSFERS,
} from "./index"
import { DOMAIN_SNAPSHOT_MODULES } from "@/lib/data/snapshots/registry"
import type { BackupPayloadV3 } from "@/lib/data/types"
import { getDb } from "@/lib/db/schema"
import type { AppSettings } from "@cognia/agent-config-types"

// Not the version in package.json, so a writer with a number of its own fails.
jest.mock("@/lib/app-version", () => ({
  ...jest.requireActual<typeof import("@/lib/app-version")>("@/lib/app-version"),
  APP_VERSION: "9.8.7",
}))

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  // Wipe seeded built-ins so we test on our own fixtures.
  const db = getDb()
  await Promise.all([
    db.skills.clear(),
    db.skillResources.clear(),
    db.characters.clear(),
    db.teams.clear(),
  ])
})

describe("DOMAIN_TRANSFERS", () => {
  it("exposes a spec for every advertised domain", () => {
    const keys = DOMAIN_TRANSFERS.map((d) => d.key).sort()
    expect(keys).toEqual(
      [
        // Dexie-backed domains
        "a2ui",
        "canvas",
        "characters",
        "chatTemplates",
        "mcpServers",
        "plugins",
        "promptPresets",
        "scheduledTasks",
        "settingsTheme",
        "skills",
        "teams",
        // Zustand-persist (localStorage) snapshot-backed domains
        "a2uiSurfaces",
        "agentRuntime",
        "agentTeamsLayout",
        "artifacts",
        "canvasComments",
        "canvasKeybindings",
        "canvasSettings",
        "customModes",
        "customThemes",
        "documentTemplates",
        "externalAgents",
        "schedulerPrefs",
      ].sort()
    )
  })

  it("getDomain returns undefined for unknown keys", () => {
    expect(getDomain("does-not-exist" as never)).toBeUndefined()
  })

  it("every spec's labelKey resolves under settings.data.domain in en.json", () => {
    // DomainRow renders `settings.data.domain.<labelKey>.title/.body`; a
    // labelKey without messages throws MISSING_MESSAGE at runtime. Snapshot
    // modules carry their own labelKey for the *snapshots* namespace, so this
    // guards against leaking it into the domain namespace.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const enMessages = require("@/i18n/messages/en.json") as {
      settings: { data: { domain: Record<string, unknown> } }
    }
    const domainMessages = enMessages.settings.data.domain
    const missing = DOMAIN_TRANSFERS.filter((spec) => {
      const entry = domainMessages[spec.labelKey] as Record<string, string> | undefined
      return !entry?.title || !entry?.body
    }).map((spec) => spec.labelKey)
    expect(missing).toEqual([])
  })
})

// ============================================================================
// §A-5 — runtime domain transfer overlay (plugin contributions)
// ============================================================================

describe("dynamic domain transfer overlay", () => {
  // Using `require` so we don't pollute the top-level imports; this section
  // is the only one that exercises the overlay surface.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const overlay = require("./index") as typeof import("./index")

  afterEach(() => {
    overlay.__resetDynamicDomainsForTesting()
  })

  it("registerDomainTransfer makes a plugin-contributed key resolvable", () => {
    expect(overlay.getDomain("plug-domain" as never)).toBeUndefined()
    overlay.registerDomainTransfer(
      {
        key: "plug-domain" as never,
        labelKey: "plug",
        contents: { sections: [] },
        read: async () => ({}),
        defaultStrategy: "skip",
      },
      { pluginId: "p1" }
    )
    expect(overlay.getDomain("plug-domain" as never)?.labelKey).toBe("plug")
  })

  it("static DOMAIN_TRANSFERS wins when a plugin tries to shadow a builtin key", () => {
    overlay.registerDomainTransfer(
      {
        key: "skills",
        labelKey: "shadowed",
        contents: { sections: [] },
        read: async () => ({}),
        defaultStrategy: "skip",
      },
      { pluginId: "evil" }
    )
    // Builtin spec still wins.
    const resolved = overlay.getDomain("skills")
    expect(resolved?.labelKey).toBe("skills")
  })

  it("getAllDomainTransfers includes plugin contributions in addition to builtins", () => {
    const before = overlay.getAllDomainTransfers().length
    overlay.registerDomainTransfer(
      {
        key: "plug-extra" as never,
        labelKey: "x",
        contents: { sections: [] },
        read: async () => ({}),
        defaultStrategy: "skip",
      },
      { pluginId: "p" }
    )
    expect(overlay.getAllDomainTransfers().length).toBe(before + 1)
  })

  it("unregisterDomainTransfersByPlugin removes only that plugin's specs", () => {
    overlay.registerDomainTransfer(
      {
        key: "a" as never,
        labelKey: "a",
        contents: { sections: [] },
        read: async () => ({}),
        defaultStrategy: "skip",
      },
      { pluginId: "p1" }
    )
    overlay.registerDomainTransfer(
      {
        key: "b" as never,
        labelKey: "b",
        contents: { sections: [] },
        read: async () => ({}),
        defaultStrategy: "skip",
      },
      { pluginId: "p1" }
    )
    overlay.registerDomainTransfer(
      {
        key: "c" as never,
        labelKey: "c",
        contents: { sections: [] },
        read: async () => ({}),
        defaultStrategy: "skip",
      },
      { pluginId: "p2" }
    )

    const removed = overlay.unregisterDomainTransfersByPlugin("p1")
    expect(removed).toBe(2)
    expect(overlay.getDomain("a" as never)).toBeUndefined()
    expect(overlay.getDomain("b" as never)).toBeUndefined()
    expect(overlay.getDomain("c" as never)).toBeDefined()
  })
})

describe("DOMAIN_TRANSFERS — snapshot-backed domains", () => {
  beforeEach(() => {
    if (typeof localStorage !== "undefined") localStorage.clear()
  })

  it("externalAgents export wraps the persist payload as localStorageSnapshots", async () => {
    localStorage.setItem(
      "cognia-external-agents",
      JSON.stringify({ state: { agents: { foo: 1 } }, version: 5 })
    )
    const file = await buildDomainExport("externalAgents")
    const snap = file.payload.localStorageSnapshots?.["cognia-external-agents"]
    expect(snap?.raw.state).toEqual({ agents: { foo: 1 } })
  })

  it("snapshot domain returns empty payload when storage is empty", async () => {
    const file = await buildDomainExport("customThemes")
    expect(file.appVersion).toBe("9.8.7")
    expect(file.payload.localStorageSnapshots).toBeUndefined()
  })
})

describe("buildDomainExport — skills", () => {
  it("includes user skills + their resources but skips built-ins", async () => {
    const db = getDb()
    await db.skills.put({
      id: "s-built",
      name: "B",
      content: "x",
      isBuiltIn: true,
      createdAt: 1,
      updatedAt: 1,
    })
    await db.skills.put({
      id: "s-user",
      name: "U",
      content: "y",
      isBuiltIn: false,
      createdAt: 2,
      updatedAt: 2,
    })
    await db.skillResources.put({
      id: "r-1",
      skillId: "s-user",
      kind: "reference",
      name: "ref",
      path: "ref/1",
      content: "z",
      createdAt: 1,
      updatedAt: 1,
    })
    await db.skillResources.put({
      id: "r-builtin",
      skillId: "s-built",
      kind: "reference",
      name: "ref2",
      path: "ref/2",
      content: "z",
      createdAt: 1,
      updatedAt: 1,
    })

    const file = await buildDomainExport("skills")
    expect(file.payload.skills?.map((s) => s.id)).toEqual(["s-user"])
    expect(file.payload.skillResources?.map((r) => r.id)).toEqual(["r-1"])
  })
})

it("exports linked tables as they were at one moment", async () => {
  const db = getDb()
  const store = (revision: number) =>
    db.transaction("rw", [db.skills, db.skillResources], async () => {
      await db.skills.put({
        id: "s",
        name: `revision ${revision}`,
        isBuiltIn: false,
        createdAt: 1,
        updatedAt: revision,
      } as never)
      await db.skillResources.put({
        id: "r",
        skillId: "s",
        path: "notes.md",
        content: `revision ${revision}`,
        createdAt: 1,
        updatedAt: revision,
      } as never)
    })
  await store(1)
  let edit: Promise<unknown> | undefined
  const editOnce = (row: unknown) => {
    edit ??= Dexie.ignoreTransaction(() => store(2))
    return row
  }
  db.skills.hook("reading", editOnce)
  try {
    const { payload } = await buildDomainExport("skills")
    expect(edit).toBeDefined()
    expect(payload.skills).toMatchObject([{ name: "revision 1" }])
    expect(payload.skillResources).toMatchObject([{ content: "revision 1" }])
  } finally {
    db.skills.hook("reading").unsubscribe(editOnce)
  }
  await edit
  expect(await db.skillResources.get("r")).toMatchObject({ content: "revision 2" })
})

it("exports canvas comments from the shared comment table, and no other resource's", async () => {
  const db = getDb()
  const comment = (id: string, resourceKind: string) => ({
    id,
    resourceKind,
    resourceId: "doc",
    resourceTitle: "Doc",
    content: id,
    anchor: { kind: "resource" },
    createdAt: 1,
  })
  await db
    .table("contextComments")
    .bulkPut([comment("on-canvas", "canvas-document"), comment("on-file", "project-file")])
  const { payload } = await buildDomainExport("canvas")
  expect(payload.canvasComments).toMatchObject([{ id: "on-canvas", documentId: "doc" }])
})

describe("detectDomainFile", () => {
  it("matches the version + domain + payload triple", async () => {
    const file = await buildDomainExport("promptPresets")
    expect(detectDomainFile(file)).toBe(true)
    expect(detectDomainFile({})).toBe(false)
    expect(detectDomainFile({ version: "wrong", domain: "x", payload: {} })).toBe(false)
  })
})

describe("buildDomainExport — promptPresets", () => {
  it("excludes built-in presets from the export payload", async () => {
    const db = getDb()
    await db.promptPresets.put({
      id: "preset_builtin_test",
      name: "Built-in",
      content: "x",
      isBuiltIn: true,
      createdAt: 1,
      updatedAt: 1,
    })
    await db.promptPresets.put({
      id: "p_user",
      name: "Mine",
      content: "y",
      isBuiltIn: false,
      createdAt: 2,
      updatedAt: 2,
    })
    const file = await buildDomainExport("promptPresets")
    expect(file.payload.promptPresets?.map((p) => p.id)).toEqual(["p_user"])
  })

  it("preserves every extended preset field across a round-trip", async () => {
    const db = getDb()
    await db.promptPresets.put({
      id: "p_rich",
      name: "Rich",
      content: "you are…",
      description: "desc",
      icon: "⭐",
      color: "oklch(0.7 0.15 250)",
      category: "coding",
      model: "claude-x",
      permissionMode: "plan",
      effort: "high",
      allowedTools: ["Bash", "Read"],
      disallowedTools: ["WebSearch"],
      mcpServerIds: ["m1"],
      skillIds: ["s1"],
      agentModeId: "code-gen",
      workingDir: "/proj",
      isFavorite: true,
      sortOrder: 3,
      usageCount: 7,
      lastUsedAt: 100,
      createdAt: 1,
      updatedAt: 2,
    })
    const file = await buildDomainExport("promptPresets")
    await db.promptPresets.clear()
    await applyDomainImport(file, "skip")
    const fetched = await db.promptPresets.get("p_rich")
    expect(fetched).toMatchObject({
      id: "p_rich",
      name: "Rich",
      description: "desc",
      icon: "⭐",
      color: "oklch(0.7 0.15 250)",
      category: "coding",
      model: "claude-x",
      permissionMode: "plan",
      effort: "high",
      allowedTools: ["Bash", "Read"],
      disallowedTools: ["WebSearch"],
      mcpServerIds: ["m1"],
      skillIds: ["s1"],
      agentModeId: "code-gen",
      workingDir: "/proj",
      isFavorite: true,
      sortOrder: 3,
    })
  })
})

describe("applyDomainImport — round-trip", () => {
  it("restores prompt presets after a full wipe", async () => {
    const db = getDb()
    await db.promptPresets.put({
      id: "p1",
      name: "preset",
      content: "hi",
      createdAt: 1,
      updatedAt: 1,
    })
    const file = await buildDomainExport("promptPresets")
    await db.promptPresets.clear()

    await applyDomainImport(file, "skip")
    const rows = await db.promptPresets.toArray()
    expect(rows.map((r) => r.id)).toEqual(["p1"])
  })

  it("respects the merge strategy on collision", async () => {
    const db = getDb()
    await db.promptPresets.put({
      id: "p1",
      name: "local",
      content: "L",
      createdAt: 1,
      updatedAt: 1,
    })
    const file = await buildDomainExport("promptPresets")
    // Mutate the in-memory file to differ from local
    file.payload.promptPresets![0].name = "remote"

    const skip = await applyDomainImport(file, "skip")
    expect(skip.skipped.promptPresets).toBe(1)
    expect((await db.promptPresets.get("p1"))?.name).toBe("local")

    const over = await applyDomainImport(file, "overwrite")
    expect(over.overwritten.promptPresets).toBe(1)
    expect((await db.promptPresets.get("p1"))?.name).toBe("remote")
  })
})

describe("settingsTheme — projection", () => {
  it("only carries the appearance fields, never the API key", async () => {
    const db = getDb()
    await db.settings.put({
      id: "singleton",
      alwaysAllowTools: ["Read"],
      builtinTools: {
        fileExtras: true,
        git: true,
        process: false,
        environment: true,
        shellAdvanced: false,
      },
      apiKey: "sk-secret",
      theme: "dark",
      fontScale: "lg",
      language: "en",
      reduceMotion: true,
    })
    const file = await buildDomainExport("settingsTheme")
    expect(file.payload.settings?.theme).toBe("dark")
    expect(file.payload.settings?.fontScale).toBe("lg")
    expect(file.payload.settings?.apiKey).toBeUndefined()
  })
})

describe("domain projection", () => {
  const tools = {
    fileExtras: true,
    git: true,
    process: false,
    environment: true,
    shellAdvanced: false,
  }
  const themeFile = (payload: Record<string, unknown>) => ({
    version: "cognia-domain-1.0" as const,
    domain: "settingsTheme" as const,
    exportedAt: "2026-12-23T00:00:00.000Z",
    appVersion: "0.1.0",
    payload: payload as BackupPayloadV3,
  })

  it("exports no tool permission or tool switch with a theme", async () => {
    await getDb().settings.put({
      id: "singleton",
      alwaysAllowTools: ["Bash"],
      builtinTools: tools,
      theme: "dark",
      defaultModel: "m",
      defaultProvider: "p",
    } as AppSettings)
    const file = await buildDomainExport("settingsTheme")
    expect(file.payload).toEqual({ settings: { id: "singleton", theme: "dark" } })
  })

  it("imports only the theme fields and keeps every other setting", async () => {
    const db = getDb()
    const local = {
      id: "singleton",
      alwaysAllowTools: ["Read"],
      builtinTools: tools,
      theme: "light",
      defaultModel: "local-model",
      defaultProvider: "local-provider",
      telemetryEnabled: true,
    } as unknown as AppSettings
    await db.settings.put(local)
    const summary = await applyDomainImport(
      themeFile({
        settings: {
          id: "singleton",
          theme: "dark",
          reduceMotion: true,
          alwaysAllowTools: ["Bash"],
          builtinTools: { ...tools, process: true },
          defaultModel: "foreign-model",
          telemetryEnabled: false,
        },
        characters: [{ id: "smuggled", name: "x" }],
        localStorageSnapshots: {
          "cognia-external-agents": { key: "cognia-external-agents", raw: { state: {} } },
        },
      }),
      "overwrite"
    )
    expect(await db.settings.get("singleton")).toEqual({
      ...local,
      theme: "dark",
      reduceMotion: true,
    })
    expect(await db.characters.get("smuggled")).toBeUndefined()
    expect(localStorage.getItem("cognia-external-agents")).toBeNull()
    expect(summary.overwritten).toEqual({ settings: 1 })
    expect(summary.added).toEqual({})
  })

  it("starts a settings row from the theme fields alone", async () => {
    const db = getDb()
    await db.settings.clear()
    await applyDomainImport(themeFile({ settings: { theme: "dark" } }), "overwrite")
    expect(await db.settings.get("singleton")).toEqual({ id: "singleton", theme: "dark" })
  })

  it.each(DOMAIN_TRANSFERS.map((spec) => [spec.key, spec] as const))(
    "%s owns every section it exports and nothing else",
    async (key, spec) => {
      const everything = Object.fromEntries(
        [
          "characters",
          "skills",
          "skillResources",
          "teams",
          "mcpServers",
          "promptPresets",
          "chatTemplates",
          "documentTemplates",
          "scheduledTasks",
          "plugins",
          "artifacts",
          "canvasDocuments",
          "a2uiApps",
          "memories",
          "sessions",
          "workspaceApprovals",
        ].map((section) => [section, [{ id: "row" }]])
      ) as BackupPayloadV3
      const projected = projectDomainPayload(key, {
        ...everything,
        settings: { id: "singleton", theme: "dark", apiKey: "sk-secret" } as AppSettings,
        localStorageSnapshots: Object.fromEntries(
          DOMAIN_SNAPSHOT_MODULES.map((module) => [
            module.key,
            { key: module.key, raw: { state: {}, version: 0 } },
          ])
        ) as never,
      })
      const owned = new Set<string>(spec.contents.sections)
      expect(Object.keys(projected).filter((section) => !owned.has(section))).toEqual([])
      expect(projected.settings).toEqual(
        key === "settingsTheme" ? { id: "singleton", theme: "dark" } : undefined
      )
      expect(Object.keys(projected.localStorageSnapshots ?? {})).toEqual(
        spec.contents.snapshotKeys ?? []
      )
      // A section `read` returns but `contents` forgets would vanish from every file.
      expect(
        Object.entries(await spec.read(getDb())).filter(
          ([section, value]) => value !== undefined && !owned.has(section)
        )
      ).toEqual([])
    }
  )

  it("refuses to write once the database it was chosen for is gone", async () => {
    const target = {
      databaseName: "earlier",
      databaseEpoch: 0,
      isActive: () => false,
      assertActive: () => {
        throw new Error("scope changed")
      },
    }
    await expect(
      applyDomainImport(themeFile({ settings: { theme: "dark" } }), "overwrite", {
        expectedScope: target,
      })
    ).rejects.toThrow("scope changed")
  })
})

describe("buildDomainExport — plugins", () => {
  it("excludes builtin plugins and orphan permission/job/analytics rows", async () => {
    const db = getDb()
    await db.plugins.bulkPut([
      {
        id: "plg-builtin",
        name: "Built-in",
        version: "1.0.0",
        status: "loaded",
        source: "builtin",
        type: "frontend",
        enabled: true,
        capabilities: [],
        path: "builtin://x",
        manifest: { id: "plg-builtin" },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "plg-user",
        name: "User",
        version: "1.0.0",
        status: "loaded",
        source: "local",
        type: "frontend",
        enabled: true,
        capabilities: ["tools"],
        path: "/local/x",
        manifest: { id: "plg-user" },
        createdAt: 2,
        updatedAt: 2,
      },
    ])
    await db.pluginPermissions.bulkPut([
      { pluginId: "plg-user", permission: "clipboard:read", decision: "allow", grantedAt: 1 },
      { pluginId: "plg-builtin", permission: "shell:execute", decision: "allow", grantedAt: 1 },
    ])
    await db.pluginAnalytics.bulkPut([
      { pluginId: "plg-user", key: "tool", count: 1, lastEventAt: 1 },
      { pluginId: "plg-builtin", key: "tool", count: 1, lastEventAt: 1 },
    ])
    const file = await buildDomainExport("plugins")
    expect(file.payload.plugins).toHaveLength(1)
    expect((file.payload.plugins?.[0] as { id: string }).id).toBe("plg-user")
    expect(file.payload.pluginPermissions).toHaveLength(1)
    expect(file.payload.pluginAnalytics).toHaveLength(1)
  })
})

describe("filename helpers", () => {
  it("defaultDomainFileName produces a date-stamped json filename", () => {
    expect(defaultDomainFileName("skills", new Date("2024-04-15T00:00:00Z"))).toMatch(
      /^cognia-skills-\d{4}-\d{2}-\d{2}\.json$/
    )
  })

  it("serializeDomainFile produces parseable pretty-printed JSON", async () => {
    const file = await buildDomainExport("mcpServers")
    const json = serializeDomainFile(file)
    expect(json).toContain("\n  ")
    expect(JSON.parse(json)).toEqual(file)
  })
})
