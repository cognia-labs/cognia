/** @jest-environment jsdom */
// Verifies that applyBackupPackage applies the v3 payload to the local Dexie
// database under each merge strategy, respects built-ins, and handles the
// non-`id`-keyed tables (workspaceApprovals / sessionState / ttsProviderKeys).

import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { restoreVersion } from "@/lib/db/eval-dataset-versions"
import { applyBackupPackage, applyCollection } from "./apply-package"
import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { PartialBackupRestoreError } from "./restore-target"
import { restoreWallpaperAssets } from "./wallpaper-assets-backup"
import { emptySummary, type BackupPackageV3, type BackupPayloadV3 } from "./types"
import { buildBackupPackage } from "./build-package"
import type { AppSettings } from "@cognia/agent-config-types"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { recordTombstones } from "@/lib/db/tombstones"
import { readDexieDelta } from "@/lib/sync/desktop-sync-source"
import {
  __resetProviderSecretStoreForTesting,
  __setProviderSecretBackendForTesting,
} from "@/lib/settings/provider-secret-store"
import { resolveBuiltInSkillSessionBinding } from "@/lib/skills/built-in/context"
import { assertLarkActingIdentity } from "@/lib/auth-providers/feishu/cli/acting-identity"
import { ACCOUNT_SYNC_TABLES, type CoreTableName } from "@/lib/data-governance/table-catalog"

jest.mock("./wallpaper-assets-backup", () => ({
  ...jest.requireActual("./wallpaper-assets-backup"),
  restoreWallpaperAssets: jest.fn(async () => ({ restoredCount: 0 })),
}))

const mockFollowsHost = jest.fn(() => false)
jest.mock("@/lib/ai/routing/alias-authority", () => ({
  aliasesFollowHost: () => mockFollowsHost(),
}))

function pkg(payload: BackupPayloadV3): BackupPackageV3 {
  return {
    version: "3.0",
    manifest: {
      version: "3.0",
      schemaVersion: 3,
      traceId: "t",
      exportedAt: "2024-01-01T00:00:00.000Z",
      appVersion: "0.1.0",
      backend: "web-dexie",
      integrity: { algorithm: "SHA-256", checksum: "" },
    },
    payload,
  }
}

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(async () => {
  await dbFixture.restore()
  const db = getDb()
  // Wipe seeded built-ins so each test controls its own initial state.
  await Promise.all([
    db.characters.clear(),
    db.skills.clear(),
    db.teams.clear(),
    db.skillResources.clear(),
  ])
})

describe("applyBackupPackage — merge strategies", () => {
  it("skips orphaned Site versions and resources in old packages", async () => {
    const db = getDb()
    const summary = await applyBackupPackage(
      pkg({
        siteVersions: [{ id: "v", siteId: "missing", sequence: 1 } as never],
        siteResources: [{ id: "r", siteId: "missing" } as never],
      }),
      { includeSessions: false, includeApiKey: false, mergeStrategy: "overwrite" }
    )
    expect(summary.skipped).toMatchObject({ siteVersions: 1, siteResources: 1 })
    expect(await db.siteVersions.count()).toBe(0)
    expect(await db.siteResources.count()).toBe(0)
  })

  it("does not graft children onto a different Site with the same id under skip", async () => {
    const db = getDb()
    const local = {
      id: "s",
      projectId: "p",
      sourceRoot: "/repo",
      sourceSubpath: "local",
      executionTargetKey: "local",
    }
    await db.siteProjects.put(local as never)
    await applyBackupPackage(
      pkg({
        siteProjects: [{ ...local, sourceSubpath: "other" } as never],
        siteVersions: [{ id: "v", siteId: "s", sequence: 1 } as never],
        siteResources: [{ id: "r", siteId: "s" } as never],
      }),
      { includeSessions: false, includeApiKey: false, mergeStrategy: "skip" }
    )
    expect(await db.siteVersions.count()).toBe(0)
    expect(await db.siteResources.count()).toBe(0)
  })

  it("copies a site and its children when only the primary key collides", async () => {
    const db = getDb()
    const site = {
      id: "site",
      projectId: "p",
      sourceRoot: "/repo",
      sourceSubpath: "local",
      executionTargetKey: "local",
    }
    await db.siteProjects.put(site as never)
    await db.siteVersions.put({ id: "version", siteId: "site", sequence: 1 } as never)
    await applyBackupPackage(
      pkg({
        siteProjects: [{ ...site, sourceSubpath: "incoming" } as never],
        siteVersions: [{ id: "version", siteId: "site", sequence: 1 } as never],
        siteResources: [{ id: "resource", siteId: "site" } as never],
      }),
      { includeSessions: false, includeApiKey: false, mergeStrategy: "duplicate" }
    )
    const copy = (await db.siteProjects.toArray()).find((row) => row.id !== "site")!
    expect(copy.sourceSubpath).toBe("incoming")
    expect(await db.siteVersions.where("siteId").equals(copy.id).count()).toBe(1)
    expect(await db.siteResources.get("resource")).toMatchObject({ siteId: copy.id })
    expect(await db.siteProjects.get("site")).toMatchObject(site)
    expect(await db.siteVersions.get("version")).toMatchObject({ siteId: "site" })
  })

  it("overwrites a natural-key site in place to retain local version references", async () => {
    const db = getDb()
    const site = {
      id: "local",
      projectId: "p",
      sourceRoot: "/repo",
      sourceSubpath: "docs",
      executionTargetKey: "local",
    }
    await db.siteProjects.put(site as never)
    await db.siteVersions.put({ id: "old", siteId: "local", sequence: 1 } as never)
    const summary = await applyBackupPackage(
      pkg({
        siteProjects: [{ ...site, id: "incoming", name: "updated" } as never],
        siteVersions: [{ id: "incoming-version", siteId: "incoming", sequence: 2 } as never],
        siteResources: [{ id: "incoming-resource", siteId: "incoming" } as never],
      }),
      { includeSessions: false, includeApiKey: false, mergeStrategy: "overwrite" }
    )
    expect(summary.overwritten.siteProjects).toBe(1)
    expect(await db.siteProjects.toArray()).toMatchObject([{ id: "local", name: "updated" }])
    expect(await db.siteVersions.where("siteId").equals("local").count()).toBe(2)
    expect(await db.siteResources.get("incoming-resource")).toMatchObject({ siteId: "local" })
  })

  it("reactivates legacy snapshot-only cases independently on a duplicate dataset", async () => {
    const db = getDb()
    const dataset = {
      id: "ds",
      name: "Eval",
      version: 1,
      capability: "chat",
      createdAt: 1,
      updatedAt: 1,
    }
    const row = {
      id: "case",
      datasetId: "ds",
      input: "hello",
      capability: "chat",
      source: "handwritten" as const,
      createdAt: 1,
      updatedAt: 1,
    }
    const snapshot = {
      id: "v",
      datasetId: "ds",
      caseIds: [row.id],
      cases: [row],
      casesHash: "hash",
      createdAt: 1,
      version: 1,
    }
    await db.evalDatasets.put(dataset)
    await db.evalDatasetVersions.put(snapshot)
    await applyBackupPackage(pkg({ evalDatasets: [dataset], evalDatasetVersions: [snapshot] }), {
      includeSessions: false,
      includeApiKey: false,
      mergeStrategy: "duplicate",
    })
    const copy = (await db.evalDatasetVersions.toArray()).find((v) => v.id !== snapshot.id)!
    await restoreVersion(snapshot.id)
    await restoreVersion(copy.id)
    expect(await db.evalCases.get(row.id)).toMatchObject(row)
    expect(await db.evalCases.where("datasetId").equals(copy.datasetId).count()).toBe(1)
    expect(copy.caseIds).toEqual(copy.cases!.map((row) => row.id))
  })

  it("leaves out skill resources whose skill is missing or stays deleted (B07)", async () => {
    const db = getDb()
    const at = { createdAt: 1, updatedAt: 1 }
    const skill = (id: string) => ({ id, name: id, content: "", source: "custom", ...at })
    const resource = (id: string, skillId: string) => ({
      ...{ id, skillId, name: `${id}.md`, path: `${id}.md`, kind: "reference", ...at },
    })
    await db.skills.put(skill("local") as never)
    await db.syncFieldClocks.put({
      table: "skills",
      rowId: "deleted",
      fields: {},
      tombstone: 1,
    } as never)
    const summary = await applyBackupPackage(
      pkg({
        skills: [skill("imported"), skill("deleted")],
        skillResources: [
          resource("a", "imported"),
          resource("b", "local"),
          resource("c", "deleted"),
          resource("d", "missing"),
        ],
      } as never),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false }
    )
    expect(await db.skills.get("deleted")).toBeUndefined()
    expect((await db.skillResources.toArray()).map((row) => row.id)).toEqual(["a", "b"])
    expect(summary.added.skillResources).toBe(2)
    expect(summary.skipped.skillResources).toBe(2)
  })

  it("rejects orphaned Eval children from older backups without losing unrelated rows", async () => {
    const db = getDb()
    const row = {
      id: "case",
      datasetId: "missing",
      input: "hello",
      capability: "chat",
      source: "handwritten" as const,
      createdAt: 1,
      updatedAt: 1,
    }
    const summary = await applyBackupPackage(
      pkg({
        evalDatasets: [
          {
            id: "present",
            name: "Eval",
            version: 1,
            capability: "chat",
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        evalCases: [row, { ...row, id: "valid", datasetId: "present" }],
        evalDatasetVersions: [
          {
            id: "v",
            datasetId: "missing",
            caseIds: [row.id],
            casesHash: "hash",
            createdAt: 1,
            version: 1,
          },
        ],
      }),
      { includeSessions: false, includeApiKey: false, mergeStrategy: "overwrite" }
    )
    expect(summary.skipped).toMatchObject({ evalCases: 1, evalDatasetVersions: 1 })
    expect(await db.evalCases.toArray()).toMatchObject([{ id: "valid" }])
    expect(await db.evalDatasetVersions.count()).toBe(0)
  })

  it.each(["overwrite", "duplicate"] as const)(
    "keeps a restored plugin root out of the personal lane (%s)",
    async (mergeStrategy) => {
      const db = getDb()
      await db.sessions.put({
        id: "plugin-root",
        title: "Custom title",
        kind: "direct",
        programmaticCreator: "plugin:example",
        createdAt: 1,
        updatedAt: 1,
      })
      const backup = await buildBackupPackage({ includeSessions: true, includeApiKey: false })
      expect(
        backup.payload.sessions?.find((row) => row.id === "plugin-root")?.programmaticCreator
      ).toBe("plugin:example")
      if (mergeStrategy === "overwrite") await db.sessions.delete("plugin-root")
      await applyBackupPackage(backup, {
        mergeStrategy,
        includeSessions: true,
        includeApiKey: false,
      })
      const rows = await db.sessions.toArray()
      expect(rows).toHaveLength(mergeStrategy === "duplicate" ? 2 : 1)
      for (const restored of rows) {
        expect(restored.programmaticCreator).toBe("plugin:example")
        expect((await resolveBuiltInSkillSessionBinding(restored.id)).personalLane).toBe(
          "unverified"
        )
        await expect(
          assertLarkActingIdentity("lark", { sessionId: restored.id })
        ).rejects.toMatchObject({ name: "LarkActingIdentityError" })
      }
    }
  )

  it.each(["overwrite", "duplicate"] as const)(
    "does not erase known provenance with an older backup (%s)",
    async (mergeStrategy) => {
      await getDb().sessions.put({
        id: "plugin-root",
        title: "Custom title",
        kind: "direct",
        programmaticCreator: "plugin:example",
        createdAt: 1,
        updatedAt: 1,
      })
      await applyBackupPackage(
        pkg({
          sessions: [
            {
              id: "plugin-root",
              title: "Older title",
              kind: "direct",
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        }),
        { mergeStrategy, includeSessions: true, includeApiKey: false }
      )
      const rows = await getDb().sessions.toArray()
      expect(rows).toHaveLength(mergeStrategy === "duplicate" ? 2 : 1)
      for (const row of rows) {
        expect(row.programmaticCreator).toBe("plugin:example")
        expect((await resolveBuiltInSkillSessionBinding(row.id)).personalLane).toBe("unverified")
      }
    }
  )

  it("restores canonical comments without degrading non-canvas resources", async () => {
    await applyBackupPackage(
      pkg({
        contextComments: [
          {
            id: "comment-project-file",
            resourceKind: "project-file",
            resourceId: "README.md",
            projectId: "project-1",
            anchor: { kind: "resource" },
            authorId: "user-1",
            authorName: "User",
            content: "Portable context",
            createdAt: 1,
            reactions: [],
          },
        ],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )

    expect(await getDb().contextComments.get("comment-project-file")).toMatchObject({
      resourceKind: "project-file",
      content: "Portable context",
    })
  })

  it("validates and restores the secret-free Provider Profile Store", async () => {
    const db = getDb()
    const summary = await applyBackupPackage(
      pkg({
        providerProfileStore: {
          schemaVersion: 2,
          profileVersion: 4,
          providerProfiles: [{ id: "openai", displayName: "OpenAI", deploymentRefs: ["openai"] }],
          deploymentProfiles: [
            {
              id: "openai",
              providerRef: "openai",
              endpoint: "https://api.openai.com/v1",
              transportProfileRef: "tp-openai",
              credentialProfileRef: {
                kind: "legacy-provider-settings",
                providerId: "openai",
              },
              models: [
                {
                  id: "gpt-5",
                  upstreamId: "gpt-5",
                  canonicalModelRef: "openai:gpt-5",
                  offeringRef: "openai:gpt-5",
                },
              ],
            },
          ],
          transportProfiles: [{ id: "tp-openai", protocol: "openai", auth: { scheme: "bearer" } }],
          legacyAliases: { openai: "openai" },
        },
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )

    expect(await db.providerProfiles.get("openai")).toMatchObject({ displayName: "OpenAI" })
    expect(await db.deploymentProfiles.get("openai")).toMatchObject({
      providerRef: "openai",
      models: [{ upstreamId: "gpt-5", offeringRef: "openai:gpt-5" }],
    })
    expect(await db.transportProfiles.get("tp-openai")).toBeDefined()
    expect(await db.profileStoreMeta.get("singleton")).toMatchObject({
      schemaVersion: 2,
    })
    expect(summary.added).toMatchObject({
      providerProfiles: 1,
      deploymentProfiles: 1,
      transportProfiles: 1,
    })
  })

  it("rejects Provider Profile Store payloads containing secret material", async () => {
    const db = getDb()

    await expect(
      applyBackupPackage(
        pkg({
          providerProfileStore: {
            schemaVersion: 2,
            profileVersion: 1,
            providerProfiles: [
              {
                id: "unsafe",
                displayName: "Unsafe",
                deploymentRefs: [],
                apiKey: "sk-should-not-import",
              } as never,
            ],
            deploymentProfiles: [],
            transportProfiles: [],
            legacyAliases: {},
          },
        }),
        { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
      )
    ).rejects.toThrow("secret material is not allowed")
    expect(await db.providerProfiles.get("unsafe")).toBeUndefined()
  })

  it("restores portable template rows without accepting device bindings", async () => {
    const db = getDb()
    await applyBackupPackage(
      pkg({
        templateDefinitions: [
          {
            storageKey: "draft:skill.restore",
            apiVersion: "cognia.ai/templates/v1",
            id: "skill.restore",
            domain: "skill",
            status: "draft",
            revision: 1,
            version: null,
            metadata: { name: "Restore" },
            payload: { content: "x" },
            inputs: [],
            dependencies: [],
            capabilities: [],
            compatibility: { platforms: ["desktop"] },
            provenance: { source: "user" },
            contentHash: "b".repeat(64),
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )

    expect(await db.templateDefinitions.get("draft:skill.restore")).toBeDefined()
    expect(await db.templateDeviceBindings.toArray()).toEqual([])
  })

  it("'skip' keeps the local row and counts the import row as skipped", async () => {
    const db = getDb()
    await db.promptPresets.put({
      id: "p1",
      name: "local",
      content: "L",
      createdAt: 1,
      updatedAt: 1,
    })
    const summary = await applyBackupPackage(
      pkg({
        promptPresets: [
          { id: "p1", name: "remote", content: "R", createdAt: 2, updatedAt: 2 },
          { id: "p2", name: "fresh", content: "X", createdAt: 3, updatedAt: 3 },
        ],
      }),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false }
    )
    const row = await db.promptPresets.get("p1")
    expect(row?.name).toBe("local")
    expect(summary.added.promptPresets).toBe(1)
    expect(summary.skipped.promptPresets).toBe(1)
  })

  it("'overwrite' replaces the local row by id", async () => {
    const db = getDb()
    await db.promptPresets.put({
      id: "p1",
      name: "local",
      content: "L",
      createdAt: 1,
      updatedAt: 1,
    })
    const summary = await applyBackupPackage(
      pkg({
        promptPresets: [{ id: "p1", name: "remote", content: "R", createdAt: 2, updatedAt: 2 }],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )
    const row = await db.promptPresets.get("p1")
    expect(row?.name).toBe("remote")
    expect(summary.overwritten.promptPresets).toBe(1)
  })

  it("'duplicate' assigns a fresh id and clears isBuiltIn on the duplicate", async () => {
    const db = getDb()
    await db.skills.put({
      id: "s1",
      name: "local",
      content: "L",
      isBuiltIn: false,
      createdAt: 1,
      updatedAt: 1,
    })
    await applyBackupPackage(
      pkg({
        skills: [
          {
            id: "s1",
            name: "remote",
            content: "R",
            isBuiltIn: true,
            createdAt: 2,
            updatedAt: 2,
          },
        ],
      }),
      { mergeStrategy: "duplicate", includeSessions: false, includeApiKey: false }
    )
    const all = await db.skills.toArray()
    expect(all).toHaveLength(2)
    const dupe = all.find((s) => s.id !== "s1")!
    expect(dupe.id).not.toBe("s1")
    expect(dupe.isBuiltIn).toBe(false) // stripped on duplicate
  })

  it("never overwrites a local built-in regardless of strategy", async () => {
    const db = getDb()
    await db.characters.put({
      id: "c1",
      name: "Built",
      avatarColor: "oklch(0 0 0)",
      systemPrompt: "x",
      isBuiltIn: true,
      createdAt: 1,
      updatedAt: 1,
    })
    const summary = await applyBackupPackage(
      pkg({
        characters: [
          {
            id: "c1",
            name: "Hijack",
            avatarColor: "oklch(0 0 0)",
            systemPrompt: "y",
            isBuiltIn: false,
            createdAt: 9,
            updatedAt: 9,
          },
        ],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )
    const row = await db.characters.get("c1")
    expect(row?.name).toBe("Built")
    expect(summary.builtInsSkipped.characters).toBe(1)
  })
})

describe("settings merge", () => {
  it("adds when no local row, overwrites when present and strategy != skip", async () => {
    const db = getDb()
    const noLocal = await applyBackupPackage(
      pkg({
        settings: {
          id: "singleton",
          alwaysAllowTools: ["Read"],
          builtinTools: {
            fileExtras: true,
            git: true,
            process: false,
            environment: true,
            shellAdvanced: false,
          },
        },
      }),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false }
    )
    expect(noLocal.added.settings).toBe(1)
    expect((await db.settings.get("singleton"))?.alwaysAllowTools).toEqual(["Read"])

    const withLocal = await applyBackupPackage(
      pkg({
        settings: {
          id: "singleton",
          alwaysAllowTools: ["Write"],
          builtinTools: {
            fileExtras: true,
            git: true,
            process: false,
            environment: true,
            shellAdvanced: false,
          },
        },
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )
    expect(withLocal.overwritten.settings).toBe(1)
    expect((await db.settings.get("singleton"))?.alwaysAllowTools).toEqual(["Write"])
  })

  it("leaves a paired Host's aliases alone, whatever the backup has", async () => {
    const alias = (id: string) => ({
      id,
      alias: id,
      providers: [{ providerId: "openai", modelId: "gpt-4.1" }],
      distribution: "priority" as const,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    })
    const db = getDb()
    await db.settings.put({ id: "singleton", modelMappings: [alias("host")] } as AppSettings)
    const restore = () =>
      applyBackupPackage(
        pkg({ settings: { id: "singleton", modelMappings: [alias("backup")] } as AppSettings }),
        { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
      )
    const stored = async () =>
      (await db.settings.get("singleton"))?.modelMappings?.map(({ id }) => id)
    mockFollowsHost.mockReturnValueOnce(true)
    await restore()
    expect(await stored()).toEqual(["host"])
    await restore()
    expect(await stored()).toEqual(["backup"])
  })

  it("strips the API key unless includeApiKey is true", async () => {
    const db = getDb()
    await applyBackupPackage(
      pkg({
        settings: {
          id: "singleton",
          alwaysAllowTools: [],
          builtinTools: {
            fileExtras: true,
            git: true,
            process: false,
            environment: true,
            shellAdvanced: false,
          },
          apiKey: "secret",
        },
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )
    expect((await db.settings.get("singleton"))?.apiKey).toBeUndefined()
    await applyBackupPackage(
      pkg({
        settings: {
          id: "singleton",
          alwaysAllowTools: [],
          builtinTools: {
            fileExtras: true,
            git: true,
            process: false,
            environment: true,
            shellAdvanced: false,
          },
          apiKey: "secret",
        },
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: true }
    )
    // ADR-0256: the key reaches the secret store, never the persisted row.
    expect((await db.settings.get("singleton"))?.apiKey).toBeUndefined()
    expect((await getSettings()).apiKey).toBe("secret")
  })

  it("never enables telemetry or dictation consent from a restored backup package (audit F02)", async () => {
    const db = getDb()
    await db.settings.clear()
    await applyBackupPackage(
      pkg({
        settings: {
          id: "singleton",
          theme: "dark",
          dictation: { allowUpload: true, autoFormat: true, hotwords: ["external"] },
          telemetryEnabled: true,
          behaviorTelemetry: {
            enabled: true,
            destinations: { local: true, remote: true },
            categories: {
              chat: true,
              workflow: true,
              connector: true,
              agentTeam: true,
              app: true,
              system: true,
            },
            sampleRate: 1,
            retentionDays: 30,
            maxStoredEvents: 10_000,
          },
        } as never,
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )
    const fresh = await db.settings.get("singleton")
    expect(fresh?.dictation).toBeUndefined()
    expect(fresh?.theme).toBe("dark")
    expect(fresh?.telemetryEnabled).toBe(false)
    expect(fresh?.behaviorTelemetry?.enabled).toBe(false)
    expect(fresh?.behaviorTelemetry?.destinations.remote).toBe(false)

    // Overwriting an existing row also preserves the target machine's opted-out consent.
    await saveSettings({
      dictation: { allowUpload: false, hotwords: ["local"] },
      telemetryEnabled: false,
      behaviorTelemetry: {
        enabled: false,
        destinations: { local: true, remote: false },
        categories: {
          chat: true,
          workflow: true,
          connector: true,
          agentTeam: true,
          app: true,
          system: true,
        },
        sampleRate: 1,
        retentionDays: 30,
        maxStoredEvents: 10_000,
      },
    })
    await applyBackupPackage(
      pkg({
        settings: {
          id: "singleton",
          theme: "light",
          dictation: { allowUpload: true, autoFormat: true, hotwords: ["external"] },
          telemetryEnabled: true,
          behaviorTelemetry: {
            enabled: true,
            destinations: { local: true, remote: true },
            categories: {
              chat: true,
              workflow: true,
              connector: true,
              agentTeam: true,
              app: true,
              system: true,
            },
            sampleRate: 1,
            retentionDays: 30,
            maxStoredEvents: 10_000,
          },
        } as never,
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )
    const overwritten = await db.settings.get("singleton")
    expect(overwritten?.dictation).toEqual({ allowUpload: false, hotwords: ["local"] })
    expect(overwritten?.theme).toBe("light")
    expect(overwritten?.telemetryEnabled).toBe(false)
    expect(overwritten?.behaviorTelemetry?.enabled).toBe(false)
    expect(overwritten?.behaviorTelemetry?.destinations.remote).toBe(false)
  })

  describe("provider credentials (ADR-0256)", () => {
    const SECRET = "sk-synthetic-restore-secret"
    const values = new Map<string, string>()
    beforeEach(() => {
      values.clear()
      __setProviderSecretBackendForTesting({
        save: async (k, v) => void values.set(k, v),
        load: async (k) => values.get(k) ?? null,
        delete: async (k) => void values.delete(k),
      })
    })
    afterAll(() => __resetProviderSecretStoreForTesting())

    function settingsWithProviderKey(apiKey: string): BackupPayloadV3["settings"] {
      return {
        id: "singleton",
        alwaysAllowTools: [],
        providerSettings: {
          openai: { providerId: "openai", enabled: true, apiKey, baseURL: "https://api.example" },
        },
        customProviders: [{ id: "relay", providerName: "Relay", apiKey: `${apiKey}-relay` }],
      } as unknown as BackupPayloadV3["settings"]
    }

    it("round-trips keys from an export that includes them without persisting them", async () => {
      await saveSettings(
        settingsWithProviderKey(SECRET) as unknown as Partial<Omit<AppSettings, "id">>,
        { mirrorToHost: false }
      )
      const backup = await buildBackupPackage({ includeSessions: false, includeApiKey: true })
      expect(JSON.stringify(backup.payload.settings)).toContain(SECRET)
      const without = await buildBackupPackage({ includeSessions: false, includeApiKey: false })
      expect(JSON.stringify(without.payload.settings)).not.toContain(SECRET)

      await getDb().settings.clear()
      values.clear()
      __setProviderSecretBackendForTesting({
        save: async (k, v) => void values.set(k, v),
        load: async (k) => values.get(k) ?? null,
        delete: async (k) => void values.delete(k),
      })
      await applyBackupPackage(backup, {
        mergeStrategy: "overwrite",
        includeSessions: false,
        includeApiKey: true,
      })
      expect(JSON.stringify(await getDb().settings.get("singleton"))).not.toContain(SECRET)
      const read = await getSettings()
      expect(read.providerSettings?.openai?.apiKey).toBe(SECRET)
      expect(read.customProviders?.[0]?.apiKey).toBe(`${SECRET}-relay`)
    })

    it("keeps this device's keys when the backup carries none", async () => {
      await saveSettings(
        settingsWithProviderKey("sk-local") as unknown as Partial<Omit<AppSettings, "id">>,
        { mirrorToHost: false }
      )
      await applyBackupPackage(pkg({ settings: settingsWithProviderKey(SECRET) }), {
        mergeStrategy: "overwrite",
        includeSessions: false,
        includeApiKey: false,
      })
      expect((await getSettings()).providerSettings?.openai?.apiKey).toBe("sk-local")
      expect(JSON.stringify(await getDb().settings.get("singleton"))).not.toContain(SECRET)
    })

    it("does not merge a skipped restore's keys", async () => {
      await saveSettings(
        settingsWithProviderKey("sk-local") as unknown as Partial<Omit<AppSettings, "id">>,
        { mirrorToHost: false }
      )
      await applyBackupPackage(pkg({ settings: settingsWithProviderKey(SECRET) }), {
        mergeStrategy: "skip",
        includeSessions: false,
        includeApiKey: true,
      })
      expect((await getSettings()).providerSettings?.openai?.apiKey).toBe("sk-local")
      expect([...values.values()].join()).not.toContain(SECRET)
    })

    it("keeps live keys unchanged when the restore transaction fails mid-flight (F9)", async () => {
      await saveSettings(
        settingsWithProviderKey("sk-local-live") as unknown as Partial<Omit<AppSettings, "id">>,
        { mirrorToHost: false }
      )
      const db = getDb()
      const injectFailure = jest
        .spyOn(db.characters, "bulkPut")
        .mockRejectedValueOnce(new Error("injected character write failure"))
      try {
        await expect(
          applyBackupPackage(
            pkg({
              settings: settingsWithProviderKey(SECRET),
              characters: [
                {
                  id: "char-boom",
                  name: "Boom",
                  systemPrompt: "x",
                  createdAt: 1,
                  updatedAt: 1,
                } as never,
              ],
            }),
            {
              mergeStrategy: "overwrite",
              includeSessions: false,
              includeApiKey: true,
            }
          )
        ).rejects.toThrow("injected character write failure")
      } finally {
        injectFailure.mockRestore()
      }

      __setProviderSecretBackendForTesting({
        save: async (k, v) => void values.set(k, v),
        load: async (k) => values.get(k) ?? null,
        delete: async (k) => void values.delete(k),
      })
      expect((await getSettings()).providerSettings?.openai?.apiKey).toBe("sk-local-live")
      expect([...values.values()].join()).not.toContain(SECRET)
    })

    it("refuses to stage restored secrets when expectedScope becomes inactive (F10)", async () => {
      await saveSettings(
        settingsWithProviderKey("sk-local-live") as unknown as Partial<Omit<AppSettings, "id">>,
        { mirrorToHost: false }
      )
      let active = true
      const captured = captureDatabaseScope()
      const expectedScope: DatabaseScopeSnapshot = {
        databaseName: captured.databaseName,
        databaseEpoch: captured.databaseEpoch,
        isActive: () => active,
        assertActive() {
          if (!active) throw new Error("account switched during restore")
        },
      }
      const db = getDb()
      const origGet = db.settings.get.bind(db.settings)
      const spy = jest.spyOn(db.settings, "get").mockImplementationOnce((key) => {
        active = false
        return origGet(key)
      })
      try {
        await expect(
          applyBackupPackage(
            pkg({ settings: settingsWithProviderKey(SECRET) }),
            {
              mergeStrategy: "overwrite",
              includeSessions: false,
              includeApiKey: true,
            },
            { expectedScope }
          )
        ).rejects.toThrow("account switched during restore")
      } finally {
        spy.mockRestore()
      }
      expect([...values.values()].join()).not.toContain(SECRET)
      expect((await getSettings()).providerSettings?.openai?.apiKey).toBe("sk-local-live")
    })
  })

  it("counts as skipped when strategy=skip and a local settings row exists", async () => {
    const db = getDb()
    await db.settings.put({
      id: "singleton",
      alwaysAllowTools: ["A"],
      builtinTools: {
        fileExtras: true,
        git: true,
        process: false,
        environment: true,
        shellAdvanced: false,
      },
    })
    const summary = await applyBackupPackage(
      pkg({
        settings: {
          id: "singleton",
          alwaysAllowTools: ["B"],
          builtinTools: {
            fileExtras: true,
            git: true,
            process: false,
            environment: true,
            shellAdvanced: false,
          },
        },
      }),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false }
    )
    expect(summary.skipped.settings).toBe(1)
    expect((await db.settings.get("singleton"))?.alwaysAllowTools).toEqual(["A"])
  })
})

describe("non-id-keyed tables", () => {
  it("workspaceApprovals — keyed by path, skip respects local, overwrite replaces", async () => {
    const db = getDb()
    await db.workspaceApprovals.put({
      path: "/x",
      approvedConfigAt: 1,
      approvedConfigDigest: "old",
    })
    const skipSummary = await applyBackupPackage(
      pkg({
        workspaceApprovals: [{ path: "/x", approvedConfigAt: 2, approvedConfigDigest: "new" }],
      }),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false }
    )
    expect(skipSummary.skipped.workspaceApprovals).toBe(1)
    expect((await db.workspaceApprovals.get("/x"))?.approvedConfigDigest).toBe("old")

    const overSummary = await applyBackupPackage(
      pkg({
        workspaceApprovals: [{ path: "/x", approvedConfigAt: 2, approvedConfigDigest: "new" }],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )
    expect(overSummary.overwritten.workspaceApprovals).toBe(1)
    expect((await db.workspaceApprovals.get("/x"))?.approvedConfigDigest).toBe("new")
  })

  it("ttsProviderKeys — keyed by id, fresh path counts as added", async () => {
    const summary = await applyBackupPackage(
      pkg({ ttsProviderKeys: [{ id: "tts.providerKey.openai", value: "sk-1" }] }),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false }
    )
    expect(summary.added.ttsProviderKeys).toBe(1)
  })
})

describe("sessions slice", () => {
  it("ignores sessions/messages/sessionState when includeSessions=false", async () => {
    const db = getDb()
    const summary = await applyBackupPackage(
      pkg({
        sessions: [{ id: "s1", title: "x", createdAt: 1, updatedAt: 1 }],
        messages: [{ id: "m1", sessionId: "s1", role: "user", parts: [], createdAt: 1 }],
        sessionState: [{ sessionId: "s1", lastReadAt: 1, unreadCount: 0 }],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )
    expect(await db.sessions.count()).toBe(0)
    expect(summary.added.sessions).toBeUndefined()
  })

  it("applies the sessions slice when includeSessions=true", async () => {
    const db = getDb()
    const summary = await applyBackupPackage(
      pkg({
        sessions: [{ id: "s1", title: "x", createdAt: 1, updatedAt: 1 }],
        messages: [{ id: "m1", sessionId: "s1", role: "user", parts: [], createdAt: 1 }],
        sessionState: [{ sessionId: "s1", lastReadAt: 1, unreadCount: 0 }],
      }),
      { mergeStrategy: "overwrite", includeSessions: true, includeApiKey: false }
    )
    expect(await db.sessions.count()).toBe(1)
    expect(await db.messages.count()).toBe(1)
    expect(await db.sessionState.count()).toBe(1)
    expect(summary.added.sessions).toBe(1)
    expect(summary.added.messages).toBe(1)
    expect(summary.added.sessionState).toBe(1)
  })
})

describe("restore transaction", () => {
  // Dexie keeps a transaction's zone across native awaits only for a bounded
  // run of microtasks after its last Dexie promise. A package with one kind
  // of data awaits every other section as an async no-op; before the restore
  // renewed the zone between sections, the writes after that run left the
  // transaction and IndexedDB committed it early (PrematureCommitError), with
  // the project copy already written.
  it.each(["duplicate", "overwrite"] as const)(
    "applies a package with only a project in one transaction (%s)",
    async (mergeStrategy) => {
      const db = getDb()
      const project = {
        id: "p1",
        name: "Project",
        roots: [],
        knowledgeBase: [],
        sessionIds: [],
        sessionCount: 0,
        messageCount: 0,
        createdAt: new Date(1),
        updatedAt: new Date(1),
        lastAccessedAt: new Date(1),
      }
      await db.projects.put(project as never)
      await expect(
        applyBackupPackage(
          pkg({ projects: [{ ...project, name: "Imported" }] } as unknown as BackupPayloadV3),
          { mergeStrategy, includeSessions: true, includeApiKey: false }
        )
      ).resolves.toBeDefined()
      const names = (await db.projects.toArray()).map((row) => row.name).sort()
      expect(names).toEqual(mergeStrategy === "duplicate" ? ["Imported", "Project"] : ["Imported"])
    }
  )
})

describe("video generation jobs (ADR-0205)", () => {
  const job = (id: string, sessionId?: string) => ({
    id,
    kind: "video" as const,
    ...(sessionId ? { sessionId } : {}),
    origin: sessionId
      ? ({ surface: "chat-tool", sessionId } as const)
      : ({ surface: "plugin", pluginId: "p" } as const),
    request: { prompt: "a boat" },
    provider: { providerId: "google" as const, modelId: "veo", credentialAffinity: "keyless" },
    operation: {},
    status: "succeeded" as const,
    pollCount: 1,
    nextPollAt: 0,
    deadlineAt: 0,
    createdAt: 1,
    updatedAt: 1,
    settledAt: 1,
  })

  it("restores a session's jobs only with the session, and Files jobs always", async () => {
    const db = getDb()
    await applyBackupPackage(
      pkg({ mediaGenerationJobs: [job("j-session", "s1"), job("j-plugin")] }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )
    expect(await db.mediaGenerationJobs.toCollection().primaryKeys()).toEqual(["j-plugin"])
  })

  it("follows a duplicated session onto its new id", async () => {
    const db = getDb()
    await db.sessions.put({ id: "s1", title: "local", createdAt: 1, updatedAt: 1 })
    const summary = await applyBackupPackage(
      pkg({
        sessions: [{ id: "s1", title: "x", createdAt: 1, updatedAt: 1 }],
        mediaGenerationJobs: [job("j-session", "s1")],
      }),
      { mergeStrategy: "duplicate", includeSessions: true, includeApiKey: false }
    )
    const restored = await db.mediaGenerationJobs.get("j-session")
    expect(restored?.sessionId).toBeDefined()
    expect(restored?.sessionId).not.toBe("s1")
    expect(await db.sessions.get(restored!.sessionId!)).toBeDefined()
    expect(summary.added.mediaGenerationJobs).toBe(1)
  })
})

describe("empty / missing collections", () => {
  it("returns an empty summary when payload has no rows", async () => {
    const summary = await applyBackupPackage(pkg({}), {
      mergeStrategy: "skip",
      includeSessions: true,
      includeApiKey: false,
    })
    expect(summary.added).toEqual({})
    expect(summary.overwritten).toEqual({})
    expect(summary.skipped).toEqual({})
    expect(summary.builtInsSkipped).toEqual({})
  })
})

describe("applyBackupPackage — localStorage snapshot face", () => {
  beforeEach(() => {
    if (typeof localStorage !== "undefined") localStorage.clear()
  })

  it("writes localStorageSnapshots into the snapshot registry's storage", async () => {
    const summary = await applyBackupPackage(
      pkg({
        localStorageSnapshots: {
          "cognia-external-agents": {
            key: "cognia-external-agents",
            storeVersion: 5,
            snapshotFormatVersion: 1,
            raw: { state: { agents: { foo: { id: "foo" } } }, version: 5 },
            capturedAt: "2024-01-01T00:00:00.000Z",
          },
        },
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    expect(summary.localStorage?.written).toEqual(["cognia-external-agents"])
    expect(localStorage.getItem("cognia-external-agents")).toContain('"foo"')
  })

  it("includes the syncResults from the injected projector", async () => {
    const summary = await applyBackupPackage(
      pkg({}),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false },
      {
        projectMcp: async () => [
          { agentId: "claude-code", ok: true, count: 2 },
          { agentId: "cursor", ok: false, reason: "not-tauri" },
        ],
      }
    )
    expect(summary.syncResults).toEqual([
      { agentId: "claude-code", ok: true, count: 2 },
      { agentId: "cursor", ok: false, reason: "not-tauri" },
    ])
  })

  it("captures a thrown projector failure into syncResults rather than rejecting", async () => {
    const summary = await applyBackupPackage(
      pkg({}),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false },
      {
        projectMcp: async () => {
          throw new Error("locked")
        },
      }
    )
    expect(summary.syncResults).toEqual([{ agentId: "*", ok: false, reason: "locked" }])
  })

  it("rolls localStorage back to preSnap when a write fails after the Dexie commit", async () => {
    localStorage.setItem(
      "cognia-external-agents",
      JSON.stringify({ state: { agents: { pre: 1 } }, version: 5 })
    )
    // Inject a storage that throws on setItem for one key to simulate a
    // post-commit localStorage write failure.
    const realStorage = window.localStorage
    let setItemCalls = 0
    const failingStorage = {
      getItem: (k: string) => realStorage.getItem(k),
      setItem: (k: string, v: string) => {
        setItemCalls++
        if (k === "cognia-external-agents" && setItemCalls === 1) {
          throw new Error("disk-full")
        }
        realStorage.setItem(k, v)
      },
      removeItem: (k: string) => realStorage.removeItem(k),
    }
    const summary = await applyBackupPackage(
      pkg({
        localStorageSnapshots: {
          "cognia-external-agents": {
            key: "cognia-external-agents",
            storeVersion: 5,
            snapshotFormatVersion: 1,
            raw: { state: { agents: { post: 1 } }, version: 5 },
            capturedAt: "2024-01-01T00:00:00.000Z",
          },
        },
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { storage: failingStorage, projectMcp: async () => [] }
    )
    expect(summary.localStorage?.errors[0]?.error).toBe("disk-full")
    expect(summary.localStorage?.restoredFromPreSnap).toContain("cognia-external-agents")
  })
})

describe("applyBackupPackage — plugins domain", () => {
  function pluginRow(overrides: Record<string, unknown> = {}) {
    return {
      id: "plg1",
      name: "Sample plugin",
      version: "1.0.0",
      status: "loaded",
      source: "local",
      type: "frontend",
      enabled: true,
      capabilities: ["tools"],
      path: "builtin://plg1",
      manifest: { id: "plg1" },
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    }
  }

  it("imports new plugin rows but forces enabled=false", async () => {
    const db = getDb()
    const summary = await applyBackupPackage(
      pkg({ plugins: [pluginRow({ id: "plg1", enabled: true })] }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    const row = await db.plugins.get("plg1")
    expect(row?.enabled).toBe(false)
    expect(summary.added.plugins).toBe(1)
  })

  it("reaches a client that already applied the deletion, once (B04)", async () => {
    const db = getDb()
    await db.plugins.put(pluginRow({ updatedAt: 5 }) as never)
    await db.transaction("rw", db.plugins, db.syncTombstones, async () => {
      await recordTombstones("plugins", ["plg1"], undefined, undefined, db)
      await db.plugins.delete("plg1")
    })
    const deletion = await readDexieDelta("plugins", 0)
    expect(deletion.deleted_ids).toEqual(["plg1"])

    await applyBackupPackage(
      pkg({ plugins: [pluginRow({ updatedAt: 5 })] }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )

    const restored = await readDexieDelta("plugins", deletion.next_since)
    expect(restored.rows).toEqual([expect.objectContaining({ id: "plg1" })])
    expect(restored.deleted_ids).toEqual([])
    const settled = await readDexieDelta("plugins", restored.next_since)
    expect([settled.rows, settled.deleted_ids]).toEqual([[], []])
  })

  it("carries `ctx.storage` values on the plugin row, both ways (A01, P07)", async () => {
    const db = getDb()
    await db.plugins.bulkPut([
      pluginRow({ id: "local", storage: { cursor: "1", kept: "2" } }),
      pluginRow({ id: "silent" }),
    ] as never)
    await db.pluginStorage.put({ pluginId: "silent", key: "cursor", value: "3", bytes: 9 })
    await applyBackupPackage(
      pkg({
        plugins: [
          pluginRow({ id: "local", storage: { cursor: "100", bad: 5 } }),
          pluginRow({ id: "silent" }),
          pluginRow({ id: "fresh", storage: { cursor: "7" } }),
        ],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    expect(
      (await db.pluginStorage.toArray()).map((row) => [row.pluginId, row.key, row.value])
    ).toEqual([
      ["fresh", "cursor", "7"],
      ["local", "cursor", "100"],
      ["silent", "cursor", "3"],
    ])
    expect(await db.plugins.get("local")).not.toHaveProperty("storage")

    const exported = await buildBackupPackage({ includeSessions: false } as never)
    expect(
      Object.fromEntries(
        (exported.payload.plugins as { id: string; storage?: unknown }[]).map((row) => [
          row.id,
          row.storage,
        ])
      )
    ).toEqual({
      fresh: { cursor: "7" },
      local: { cursor: "100" },
      silent: { cursor: "3" },
    })
  })

  it("reaches a client past the stamps of every other restored row (B04)", async () => {
    const at = { createdAt: 5, updatedAt: 5 }
    await applyBackupPackage(
      pkg({
        // One per writer: collection, keyed collection, unique index, cogsets.
        twins: [{ id: "twin", name: "T", kind: "user", ...at }],
        templateDefinitions: [
          { storageKey: "definition", id: "definition", domain: "chat", status: "active", ...at },
        ],
        siteProjects: [
          {
            ...{ id: "site", projectId: "project", sourceRoot: "/repo", sourceSubpath: "" },
            ...{ executionTargetKey: "local", lifecycle: "active", ...at },
          },
        ],
        pluginCogsets: [{ id: "cogset", name: "C", members: [], source: { kind: "user" }, ...at }],
      } as never),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    const past = Date.now() - 60_000
    for (const [table, id] of [
      ["twins", "twin"],
      ["templateDefinitions", "definition"],
      ["siteProjects", "site"],
      ["pluginCogsets", "cogset"],
    ] as const) {
      const delta = await readDexieDelta(table, past)
      expect([table, delta.rows]).toEqual([table, [expect.objectContaining({ id })]])
      expect(delta.deleted_ids).toEqual([])
    }
  })

  it("skips builtin plugins from the import payload", async () => {
    const db = getDb()
    const summary = await applyBackupPackage(
      pkg({
        plugins: [
          pluginRow({ id: "plg-builtin", source: "builtin" }),
          pluginRow({ id: "plg-user", source: "local" }),
        ],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    expect(await db.plugins.get("plg-builtin")).toBeUndefined()
    expect(await db.plugins.get("plg-user")).toBeDefined()
    expect(summary.builtInsSkipped.plugins).toBe(1)
    expect(summary.added.plugins).toBe(1)
  })

  it("never overwrites a local builtin plugin even when merge=overwrite", async () => {
    const db = getDb()
    await db.plugins.put(pluginRow({ id: "plg-shared", source: "builtin" }))
    const summary = await applyBackupPackage(
      pkg({
        plugins: [pluginRow({ id: "plg-shared", source: "local", name: "remote-overwrite" })],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    const row = await db.plugins.get("plg-shared")
    expect(row?.source).toBe("builtin")
    expect(row?.name).not.toBe("remote-overwrite")
    expect(summary.builtInsSkipped.plugins).toBe(1)
  })

  it("'duplicate' strategy assigns a fresh id and still forces enabled=false", async () => {
    const db = getDb()
    await db.plugins.put(pluginRow({ id: "plg-dup", name: "local", enabled: true }))
    const summary = await applyBackupPackage(
      pkg({ plugins: [pluginRow({ id: "plg-dup", name: "remote", enabled: true })] }),
      { mergeStrategy: "duplicate", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    const all = await db.plugins.toArray()
    expect(all.length).toBe(2)
    const dup = all.find((r) => r.id !== "plg-dup")
    expect(dup?.enabled).toBe(false)
    expect(summary.added.plugins).toBe(1)
  })

  it("'duplicate' strategy retains every plugin child row under the fresh plugin id", async () => {
    const db = getDb()
    await db.plugins.put(pluginRow({ id: "plg-dup", name: "local" }))

    const summary = await applyBackupPackage(
      pkg({
        plugins: [pluginRow({ id: "plg-dup", name: "remote" })],
        pluginPermissions: [
          {
            pluginId: "plg-dup",
            permission: "clipboard:read",
            decision: "allow",
            grantedAt: 1,
          },
        ],
        pluginReviews: [{ pluginId: "plg-dup", id: "review-1", rating: 5, createdAt: 1 }],
        pluginAnalytics: [{ pluginId: "plg-dup", key: "tool.invoke", count: 5, lastEventAt: 1 }],
      }),
      { mergeStrategy: "duplicate", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )

    const duplicate = (await db.plugins.toArray()).find((row) => row.id !== "plg-dup")
    expect(duplicate).toBeDefined()
    const duplicateId = duplicate!.id
    expect(await db.pluginPermissions.where("pluginId").equals(duplicateId).toArray()).toEqual([
      {
        pluginId: duplicateId,
        permission: "clipboard:read",
        decision: "allow",
        grantedAt: 1,
      },
    ])
    expect(await db.pluginReviews.where("pluginId").equals(duplicateId).toArray()).toEqual([
      { pluginId: duplicateId, id: "review-1", rating: 5, createdAt: 1 },
    ])
    expect(await db.pluginAnalytics.where("pluginId").equals(duplicateId).toArray()).toEqual([
      { pluginId: duplicateId, key: "tool.invoke", count: 5, lastEventAt: 1 },
    ])
    expect(summary.added.pluginPermissions).toBe(1)
    expect(summary.added.pluginReviews).toBe(1)
    expect(summary.added.pluginAnalytics).toBe(1)
  })

  it("restores install origins for imported plugins and drops records a later export must not pin", async () => {
    const db = getDb()
    const commit = "0123456789abcdef0123456789abcdef01234567"
    const good = {
      pluginId: "plg-origin",
      version: "1.0.0",
      origin: { kind: "github", owner: "acme", repo: "tools", commit },
      recordedAt: 1,
    }
    const summary = await applyBackupPackage(
      pkg({
        plugins: [pluginRow({ id: "plg-origin" }), pluginRow({ id: "plg-http" })],
        pluginInstallOrigins: [
          good,
          {
            ...good,
            pluginId: "plg-http",
            origin: { kind: "git", url: "http://example.com/x.git", commit },
          },
          { ...good, pluginId: "plg-orphan" },
        ],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    expect(await db.pluginInstallOrigins.toArray()).toEqual([good])
    expect(summary.added.pluginInstallOrigins).toBe(1)
    expect(summary.skipped.pluginInstallOrigins).toBe(1)
  })

  it("imports permissions, reviews, and analytics only for imported plugin ids", async () => {
    const db = getDb()
    const summary = await applyBackupPackage(
      pkg({
        plugins: [pluginRow({ id: "plg-with-data" })],
        pluginPermissions: [
          {
            pluginId: "plg-with-data",
            permission: "clipboard:read",
            decision: "allow",
            grantedAt: 1,
          },
          { pluginId: "plg-orphan", permission: "shell:execute", decision: "allow", grantedAt: 1 },
        ],
        pluginAnalytics: [
          { pluginId: "plg-with-data", key: "tool.invoke", count: 5, lastEventAt: 1 },
          { pluginId: "plg-orphan", key: "tool.invoke", count: 5, lastEventAt: 1 },
        ],
        pluginReviews: [
          { pluginId: "plg-with-data", id: "review-1", rating: 5, createdAt: 1 },
          { pluginId: "plg-orphan", id: "review-2", rating: 1, createdAt: 1 },
        ],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    expect(await db.pluginPermissions.toArray()).toHaveLength(1)
    expect(await db.pluginReviews.toArray()).toHaveLength(1)
    expect(await db.pluginAnalytics.toArray()).toHaveLength(1)
    expect(summary.added.pluginPermissions).toBe(1)
    expect(summary.added.pluginReviews).toBe(1)
    expect(summary.added.pluginAnalytics).toBe(1)
  })

  it("ignores the retired pluginScheduledJobs field in legacy backups", async () => {
    const legacyPayload = {
      plugins: [pluginRow({ id: "plg-legacy" })],
      pluginScheduledJobs: [
        {
          id: "legacy-job",
          pluginId: "plg-legacy",
          cron: "0 * * * *",
          handler: "tick",
          status: "active",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }

    await expect(
      applyBackupPackage(
        pkg(legacyPayload as never),
        { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
        { projectMcp: async () => [] }
      )
    ).resolves.toBeDefined()
    expect(await getDb().plugins.get("plg-legacy")).toBeDefined()
    expect(getDb().tables.map((table) => table.name)).not.toContain("pluginScheduledJobs")
  })

  it("skip strategy preserves local plugin rows", async () => {
    const db = getDb()
    await db.plugins.put(pluginRow({ id: "plg-skip", name: "local", enabled: true }))
    const summary = await applyBackupPackage(
      pkg({ plugins: [pluginRow({ id: "plg-skip", name: "remote" })] }),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    const row = await db.plugins.get("plg-skip")
    expect(row?.name).toBe("local")
    // local was enabled so leaving it alone keeps it enabled
    expect(row?.enabled).toBe(true)
    expect(summary.skipped.plugins).toBe(1)
  })
})

describe("applyBackupPackage — twin tables", () => {
  function twinSnapshot(): BackupPayloadV3 {
    return {
      twins: [
        {
          id: "twin_alice",
          name: "Alice Twin",
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      twinSources: [
        {
          id: "tsrc_1",
          twinId: "twin_alice",
          kind: "document",
          format: "markdown",
          source: "manual",
          title: "demo.md",
          bytes: 12,
          fingerprint: "fp",
          chunkCount: 1,
          status: "parsed",
          importedAt: 1,
          redacted: true,
        },
      ],
      twinChunks: [
        {
          id: "tchk_1",
          twinId: "twin_alice",
          sourceId: "tsrc_1",
          content: "hello",
          contentRedacted: "hello",
          charStart: 0,
          charEnd: 5,
          vectorBackend: "qdrant",
          vectorCollection: "cognia_twin_twin_alice",
          vectorDocId: "vec_1",
          strategy: "paragraph",
          tokenCount: 1,
          metadata: {},
          createdAt: 2,
        },
      ],
      twinProfile: [
        {
          id: "twin_alice",
          twinId: "twin_alice",
          styleSamples: [],
          playbooks: [],
          entities: [],
          decisions: [],
          voiceSummary: "",
          updatedAt: 3,
        },
      ],
      twinDrafts: [
        {
          id: "tdr_1",
          twinId: "twin_alice",
          jobId: "twj_1",
          kind: "skill",
          payload: { kind: "skill", data: { name: "Demo" } },
          provenance: { chunkIds: ["tchk_1"], rationale: "test" },
          status: "pending",
          createdAt: 4,
        },
      ],
      twinJobs: [
        {
          id: "twj_1",
          twinId: "twin_alice",
          kind: "ingest",
          sourceIds: ["tsrc_1"],
          status: "completed",
          phase: "completed",
          progress: 100,
          queuedAt: 5,
          retryCount: 0,
        },
      ],
    }
  }

  it("imports a fresh twin snapshot end to end", async () => {
    const db = getDb()
    const summary = await applyBackupPackage(
      pkg(twinSnapshot()),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )

    expect(await db.twins.toArray()).toHaveLength(1)
    expect((await db.twins.get("twin_alice"))?.name).toBe("Alice Twin")
    expect(await db.twinSources.toArray()).toHaveLength(1)
    expect(await db.twinChunks.toArray()).toHaveLength(1)
    expect((await db.twinProfile.get("twin_alice"))?.twinId).toBe("twin_alice")
    expect(await db.twinDrafts.toArray()).toHaveLength(1)
    expect(await db.twinJobs.toArray()).toHaveLength(1)

    expect(summary.added.twins).toBe(1)
    expect(summary.added.twinSources).toBe(1)
    expect(summary.added.twinChunks).toBe(1)
    expect(summary.added.twinProfile).toBe(1)
    expect(summary.added.twinDrafts).toBe(1)
    expect(summary.added.twinJobs).toBe(1)
  })

  it("remaps child twinId references when duplicating a colliding parent twin", async () => {
    const db = getDb()
    await db.twins.put({
      id: "twin_alice",
      name: "Local Alice",
      createdAt: 1,
      updatedAt: 1,
    })
    await db.twinProfile.put({
      id: "twin_alice",
      twinId: "twin_alice",
      styleSamples: [],
      playbooks: [],
      entities: [],
      decisions: [],
      voiceSummary: "LOCAL",
      updatedAt: 1,
    })

    const summary = await applyBackupPackage(
      pkg(twinSnapshot()),
      { mergeStrategy: "duplicate", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )

    const twins = await db.twins.toArray()
    expect(twins).toHaveLength(2)
    const duplicated = twins.find((t) => t.id !== "twin_alice")!
    expect(duplicated.name).toBe("Alice Twin")
    // Existing twin profile is untouched; duplicated twin gets its own profile & children.
    expect((await db.twinProfile.get("twin_alice"))?.voiceSummary).toBe("LOCAL")
    expect((await db.twinProfile.get(duplicated.id))?.twinId).toBe(duplicated.id)
    expect((await db.twinSources.toArray())[0]?.twinId).toBe(duplicated.id)
    expect((await db.twinChunks.toArray())[0]?.twinId).toBe(duplicated.id)
    expect((await db.twinDrafts.toArray())[0]?.twinId).toBe(duplicated.id)
    expect((await db.twinJobs.toArray())[0]?.twinId).toBe(duplicated.id)
    expect(summary.added.twins).toBe(1)
  })

  it("twin profile uses overwrite-by-id even with duplicate strategy when parent twins is absent", async () => {
    const db = getDb()
    // Pre-existing profile for the same twin (legacy package without `twins`).
    await db.twinProfile.put({
      id: "twin_alice",
      twinId: "twin_alice",
      styleSamples: [],
      playbooks: [],
      entities: [],
      decisions: [],
      voiceSummary: "OLD",
      updatedAt: 1,
    })
    const legacy = twinSnapshot()
    delete legacy.twins
    await applyBackupPackage(
      pkg(legacy),
      { mergeStrategy: "duplicate", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    // Profile should still be a single row keyed by twinId — no duplicate.
    expect(await db.twinProfile.toArray()).toHaveLength(1)
    expect((await db.twinProfile.get("twin_alice"))?.voiceSummary).toBe("")
  })

  it("legacy v3 envelopes without twin fields apply cleanly (no errors)", async () => {
    // No twin* properties at all — verifies the importer treats undefined as
    // "no rows to apply" (additive forward-compat).
    const summary = await applyBackupPackage(
      pkg({ promptPresets: [] }),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    expect(summary.added.twinSources).toBeUndefined()
    expect(summary.added.twinJobs).toBeUndefined()
  })
})

const remoteScheduleOwner = JSON.stringify({
  kind: "remote-host",
  hostId: "host",
  hostLabel: "Local test host",
  remoteItemId: "other-task",
  operationId: "source",
  movedAt: 1,
})

function backupScheduleRow() {
  const date = "2026-10-21T00:00:00.000Z"
  return {
    id: "portable-schedule",
    name: "Paused task",
    type: "backup",
    trigger: "{}",
    eventType: "",
    config: "{}",
    notification: "{}",
    createdBySource: "user",
    status: "paused",
    runCount: 1,
    successCount: 1,
    failureCount: 0,
    createdAt: date,
    updatedAt: date,
  }
}

describe("T001 scheduled task backup replacement", () => {
  const options = {
    mergeStrategy: "overwrite" as const,
    includeSessions: false,
    includeApiKey: false,
  }
  it.each([
    "running",
    "pending",
    "draining",
    "manual",
    "slot",
    "remote",
    "lease",
    "system",
    "unrelated",
  ])(
    "checks %s work against the actual replacement set in the restore transaction",
    async (state) => {
      const db = getDb()
      const target = {
        ...backupScheduleRow(),
        status: "active",
        owner: JSON.stringify({ kind: "this-device", reason: "manual", pinnedAt: 1 }),
        nextRunAt: "2027-01-01T00:00:00.000Z",
      }
      const local = {
        ...target,
        name: "Local task",
        ...(state === "remote" && { owner: remoteScheduleOwner }),
        ...(state === "lease" && {
          contactLease: JSON.stringify({ windowMs: 3_600_000, renewedAt: 1 }),
        }),
        ...(state === "system" && { promotion: JSON.stringify({ systemTaskId: "local" }) }),
        ...(state === "manual" && { pendingManualCharges: ["live"] }),
        ...(state === "slot" && {
          pendingStarts: JSON.stringify([
            {
              kind: "slot",
              executionId: "slot",
              triggerSource: "schedule",
              scheduledFor: target.createdAt,
              claimedAt: target.createdAt,
            },
          ]),
        }),
      }
      await db.scheduledTasks.put(local)
      const unrelated = state === "unrelated"
      const active = ["running", "pending", "draining"].includes(state)
      if (active || unrelated)
        await db.scheduledTaskRuns.put({
          id: "active-run",
          taskId: unrelated ? "other" : target.id,
          taskName: local.name,
          taskType: local.type,
          status: unrelated ? "running" : state,
          startedAt: target.createdAt,
          retryAttempt: 0,
          logs: "[]",
        })
      const character = {
        id: "before-schedule",
        name: "Reader",
        avatarColor: "blue",
        systemPrompt: "Read",
        isBuiltIn: false,
        createdAt: 1,
        updatedAt: 1,
      }
      const restore = applyBackupPackage(
        pkg({ characters: [character], scheduledTasks: [{ ...target, id: "extra" }, target] }),
        options
      )
      if (unrelated) {
        await restore
        expect((await db.characters.get(character.id))?.name).toBe(character.name)
        const restored = await db.scheduledTasks.get(target.id)
        expect(restored).toMatchObject({ name: target.name, status: "paused" })
        expect(restored?.nextRunAt).toBeUndefined()
        expect(restored?.owner).toBeUndefined()
        expect(await db.scheduledTaskRuns.get("active-run")).toMatchObject({ taskId: "other" })
        return
      }
      await expect(restore).rejects.toThrow(/before replacing/)
      expect(await db.characters.get(character.id)).toBeUndefined()
      expect(await db.scheduledTasks.get("extra")).toBeUndefined()
      expect(await db.scheduledTasks.get(target.id)).toMatchObject(local)
      if (active)
        expect(await db.scheduledTaskRuns.get("active-run")).toMatchObject({ status: state })
    }
  )
})

describe("applyBackupPackage — learned memory", () => {
  it("shares authored-id remapping with existing character, skill, memory, comment and schedule importers", async () => {
    const payload = memorySnapshot()
    const date = "2026-10-21T00:00:00.000Z"
    Object.assign(payload, {
      projects: [
        {
          id: "project_1",
          name: "Portable workspace",
          roots: [],
          knowledgeBase: [],
          sessionIds: [],
          sessionCount: 0,
          messageCount: 0,
          createdAt: date,
          updatedAt: date,
          lastAccessedAt: date,
        },
      ],
      knowledgeBases: [{ id: "portable-kb", name: "Sources", createdAt: 1, updatedAt: 1 }],
      workflows: [
        {
          id: "portable-workflow",
          name: "Definition",
          schemaVersion: 2,
          nodes: [],
          edges: [],
          settings: {},
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      characters: [
        {
          id: "portable-character",
          name: "Reader",
          systemPrompt: "Read",
          avatarColor: "blue",
          knowledgeBaseIds: ["portable-kb"],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      skills: [
        {
          id: "portable-skill",
          name: "Run",
          kind: "workflow",
          workflowId: "portable-workflow",
          content: "",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      contextComments: [
        {
          id: "portable-comment",
          resourceKind: "project-file",
          resourceId: "README.md",
          projectId: "project_1",
          anchor: { kind: "resource" },
          authorId: "author",
          authorName: "Author",
          content: "Keep",
          createdAt: 1,
          reactions: [],
        },
      ],
      scheduledTasks: [
        {
          ...backupScheduleRow(),
          payload: JSON.stringify({
            executionContext: {
              projectId: "project_1",
              workspaceBinding: { kind: "project", projectId: "project_1" },
              environmentId: "__none__",
            },
          }),
          projectId: "project_1",
          runCount: 2,
          promotion: JSON.stringify({ systemTaskId: "old-machine" }),
          owner: remoteScheduleOwner,
          provenance: JSON.stringify({ kind: "migration", operationId: "source" }),
          contactLease: JSON.stringify({ operationId: "source" }),
          takeBackLedger: { operationId: "source", runCount: 1, successCount: 1, failureCount: 0 },
          definitionRevision: "source-revision",
          processRevision: "source-process",
          pluginSuspension: "source-revision",
          expiredFromRevision: "previous-source-revision",
          alarmActivation: "other-device",
          pendingManualCharges: ["another-host:held"],
          pluginRegistration: { id: "source-activation", previous: "older-activation" },
          // The source machine's claimed slot: never replayed after a restore.
          pendingStarts: JSON.stringify([
            {
              kind: "slot",
              executionId: "occ-portable-schedule-0",
              scheduledFor: date,
              triggerSource: "schedule",
              claimedAt: date,
            },
          ]),
        },
      ],
    })
    const options = { mergeStrategy: "skip" as const, includeSessions: false, includeApiKey: false }
    await applyBackupPackage(pkg(payload), options)
    await applyBackupPackage(pkg(payload), { ...options, mergeStrategy: "duplicate" })
    const db = getDb()
    const project = (await db.projects.toArray()).find(
      (row) => row.name === "Portable workspace" && row.id !== "project_1"
    )!
    expect(project).toBeDefined()
    const character = (await db.characters.toArray()).find(
      (row) => row.id !== "portable-character"
    )!
    expect(character.knowledgeBaseIds?.[0]).not.toBe("portable-kb")
    expect(await db.knowledgeBases.get(character.knowledgeBaseIds![0])).toBeDefined()
    const skill = (await db.skills.toArray()).find((row) => row.id !== "portable-skill")!
    expect(skill.workflowId).not.toBe("portable-workflow")
    expect(await db.workflows.get(skill.workflowId!)).toBeDefined()
    expect((await db.memories.toArray()).find((row) => row.id !== "mem_1")?.projectId).toBe(
      project.id
    )
    expect(
      (await db.contextComments.toArray()).find((row) => row.id !== "portable-comment")?.projectId
    ).toBe(project.id)
    const schedules = await db.scheduledTasks.toArray()
    expect(schedules.find((row) => row.id !== "portable-schedule")?.projectId).toBe(project.id)
    expect(schedules.map((row) => row.pendingStarts)).toEqual([undefined, undefined])
    expect(schedules.map((row) => row.pendingManualCharges)).toEqual([undefined, undefined])
    expect(schedules.map((row) => [row.runCount, row.successCount])).toEqual([
      [1, 1],
      [1, 1],
    ])
    expect(new Set(schedules.map((row) => row.definitionRevision)).size).toBe(2)
    for (const row of schedules) {
      expect(row.definitionRevision).toEqual(expect.any(String))
      expect(row.definitionRevision).not.toBe("source-revision")
      expect(row.promotion).toBeUndefined()
      expect(row.owner).toBeUndefined()
      expect(row.provenance).toBeUndefined()
      expect(row.contactLease).toBeUndefined()
      expect(row.takeBackLedger).toBeUndefined()
      expect(row.processRevision).not.toBe("source-process")
      expect(JSON.parse(row.payload!)).toEqual({
        executionContext: {
          projectId: row.projectId,
          workspaceBinding: { kind: "project", projectId: row.projectId },
          environment: { kind: "none" },
        },
      })
      expect(row.status).toBe("paused")
      expect(row.expiredFromRevision).toBeUndefined()
      expect(row.alarmActivation).toBeUndefined()
      expect(row.pluginSuspension).toBeUndefined()
      expect(row.pluginRegistration).toBeUndefined()
    }
  })

  function memorySnapshot(): BackupPayloadV3 {
    return {
      memories: [
        {
          id: "mem_1",
          scope: "workspace",
          projectId: "project_1",
          type: "semantic",
          text: "The project uses pnpm.",
          tags: ["tooling"],
          importance: 8,
          createdAt: 1,
          updatedAt: 1,
          lastAccessedAt: 1,
          accessCount: 0,
          version: 1,
          status: "active",
          pinned: false,
          provenance: "user",
          evidenceState: "supported",
          reviewStatus: "verified",
          contaminationState: "clean",
          sensitivity: "normal",
          confidence: null,
          expiresAt: null,
          staleness: "unknown",
          trustState: "trusted",
          sourceRevision: "revision-1",
          evidenceHash: "evidence-hash-1",
          extractor: { provider: "local", model: "extractor-1", promptVersion: "v1" },
          retrievalFeedback: { positive: 2, negative: 1, lastFeedbackAt: 2 },
          scopeRationale: "Applies to this workspace",
        },
      ],
      memoryEvidence: [
        {
          id: "mev_1",
          memoryId: "mem_1",
          kind: "message",
          sourceId: "source_1",
          contaminationState: "clean",
          reviewed: true,
          sourceRole: "user",
          createdAt: 1,
        },
      ],
      memoryJobs: [
        {
          id: "mjob_1",
          dedupeKey: "turn:s1:m1",
          kind: "turn-extraction",
          status: "succeeded",
          scope: "workspace",
          projectId: "project_1",
          provenance: "user",
          evidenceIds: ["mev_1"],
          queuedAt: 1,
          completedAt: 2,
          retryCount: 0,
          attempt: 1,
          maxAttempts: 4,
          heartbeatAt: 2,
          resultCode: "memory_created",
          checkpoint: {
            transcriptRevision: 4,
            firstMessageId: "msg_1",
            lastMessageId: "msg_2",
            messageCount: 2,
          },
        },
      ],
      memoryAuditEvents: [
        {
          id: "maudit_1",
          action: "created",
          memoryId: "mem_1",
          reason: "turn-extraction",
          createdAt: 2,
        },
      ],
    }
  }

  it("keeps every audit action the memory console writes, including restore, relocate and feedback", async () => {
    const db = getDb()
    const snapshot = memorySnapshot()
    snapshot.memoryAuditEvents = (["restored", "relocated", "feedback"] as const).map(
      (action, index) => ({
        id: `maudit_${action}`,
        action,
        memoryId: "mem_1",
        reason: "user",
        createdAt: 10 + index,
      })
    )
    await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    const actions = (await db.memoryAuditEvents.toArray()).map((row) => row.action).sort()
    expect(actions).toEqual(expect.arrayContaining(["feedback", "relocated", "restored"]))
  })

  it("restores the complete memory provenance graph", async () => {
    const db = getDb()
    const summary = await applyBackupPackage(
      pkg(memorySnapshot()),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )

    expect((await db.memoryEvidence.get("mev_1"))?.memoryId).toBe("mem_1")
    expect((await db.memoryJobs.get("mjob_1"))?.evidenceIds).toEqual(["mev_1"])
    expect(await db.memories.get("mem_1")).toMatchObject({
      confidence: null,
      expiresAt: null,
      staleness: "unknown",
      trustState: "trusted",
      extractor: { provider: "local", model: "extractor-1", promptVersion: "v1" },
      retrievalFeedback: { positive: 2, negative: 1, lastFeedbackAt: 2 },
      scopeRationale: "Applies to this workspace",
    })
    expect(await db.memoryEvidence.get("mev_1")).toMatchObject({ sourceRole: "user" })
    expect(await db.memoryJobs.get("mjob_1")).toMatchObject({
      status: "succeeded",
      attempt: 1,
      maxAttempts: 4,
      heartbeatAt: 2,
      resultCode: "memory_created",
      checkpoint: {
        transcriptRevision: 4,
        firstMessageId: "msg_1",
        lastMessageId: "msg_2",
        messageCount: 2,
      },
    })
    expect((await db.memoryAuditEvents.get("maudit_1"))?.memoryId).toBe("mem_1")
    expect(summary.added.memories).toBe(1)
    expect(summary.added.memoryEvidence).toBe(1)
    expect(summary.added.memoryJobs).toBe(1)
    expect(summary.added.memoryAuditEvents).toBe(1)
  })

  it("imports project-claim descriptors but never a validation verdict", async () => {
    // `validationState` / `validatedAt` mean "checked against the messages on
    // that machine at that moment". A restore cannot vouch for that — a partial
    // or merged import can land a claim whose sources did not come with it — so
    // the verdict is dropped and the re-check sweep re-derives it. Descriptors
    // (`projectMemoryKind`, `observedAt`, `validationStrategy`) do travel.
    const db = getDb()
    const snapshot = memorySnapshot()
    const memory = snapshot.memories?.[0]
    const evidence = snapshot.memoryEvidence?.[0]
    if (!memory || !evidence) throw new Error("fixture must carry a memory and its evidence")
    Object.assign(memory, {
      projectMemoryKind: "constraint",
      observedAt: 1_700_000_000_000,
      validatedAt: 1_800_000_000_000,
    })
    Object.assign(evidence, {
      validationStrategy: "message-presence",
      validationState: "valid",
      validatedAt: 1_800_000_000_000,
      sourceRevision: 7,
    })

    await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )

    const storedMemory = await db.memories.get("mem_1")
    expect(storedMemory?.projectMemoryKind).toBe("constraint")
    expect(storedMemory?.observedAt).toBe(1_700_000_000_000)
    expect(storedMemory?.validatedAt).toBeUndefined()

    const storedEvidence = await db.memoryEvidence.get("mev_1")
    expect(storedEvidence?.validationStrategy).toBe("message-presence")
    expect(storedEvidence?.sourceRevision).toBe(7)
    expect(storedEvidence?.validationState).toBeUndefined()
    expect(storedEvidence?.validatedAt).toBeUndefined()
  })

  it("rejects an unknown project-memory kind rather than storing it", async () => {
    const db = getDb()
    const snapshot = memorySnapshot()
    const memory = snapshot.memories?.[0]
    if (!memory) throw new Error("fixture must carry a memory")
    Object.assign(memory, { projectMemoryKind: "not-a-kind" })
    await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    // Absent means personal, which is the safe reading — an unrecognised kind
    // must not smuggle a row into the project corpus.
    expect((await db.memories.get("mem_1"))?.projectMemoryKind).toBeUndefined()
  })

  it("drops a partially-valid job checkpoint instead of half-importing it", async () => {
    // Without a checkpoint the job falls back to the trailing `:<n>` of its
    // dedupe key, which is still correct. A checkpoint missing an endpoint would
    // instead resolve against ids that were never verified.
    const db = getDb()
    const snapshot = memorySnapshot()
    const job = snapshot.memoryJobs?.[0]
    if (!job) throw new Error("fixture must carry a memory job")
    job.checkpoint = {
      transcriptRevision: 4,
      firstMessageId: "msg_1",
      messageCount: 2,
    } as never
    await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    const row = await db.memoryJobs.get("mjob_1")
    expect(row).toBeDefined()
    expect(row?.checkpoint).toBeUndefined()
  })

  it("remaps child references when duplicate import ids collide", async () => {
    const db = getDb()
    await applyBackupPackage(
      pkg(memorySnapshot()),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    await applyBackupPackage(
      pkg(memorySnapshot()),
      { mergeStrategy: "duplicate", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )

    const memories = await db.memories.toArray()
    const duplicateMemory = memories.find((row) => row.id !== "mem_1")
    const evidence = (await db.memoryEvidence.toArray()).find((row) => row.id !== "mev_1")
    const job = (await db.memoryJobs.toArray()).find((row) => row.id !== "mjob_1")
    const audit = (await db.memoryAuditEvents.toArray()).find((row) => row.id !== "maudit_1")

    expect(duplicateMemory).toBeDefined()
    expect(evidence?.memoryId).toBe(duplicateMemory?.id)
    expect(job?.evidenceIds).toEqual([evidence?.id])
    expect(audit?.memoryId).toBe(duplicateMemory?.id)
  })

  it("remaps supersession and conflict links inside duplicated memory rows", async () => {
    const db = getDb()
    const snapshot = memorySnapshot()
    snapshot.memories!.push({
      ...snapshot.memories![0],
      id: "mem_2",
      text: "The project uses npm.",
      reviewStatus: "conflict",
      conflictWithIds: ["mem_1"],
    })
    snapshot.memories![0] = {
      ...snapshot.memories![0],
      supersededById: "mem_2",
      conflictWithIds: ["mem_2"],
    }
    await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "duplicate", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    const duplicated = (await db.memories.toArray()).filter(
      (row) => row.id !== "mem_1" && row.id !== "mem_2"
    )
    const first = duplicated.find((row) => row.text === "The project uses pnpm.")
    const second = duplicated.find((row) => row.text === "The project uses npm.")
    expect(first?.supersededById).toBe(second?.id)
    expect(first?.conflictWithIds).toEqual([second?.id])
    expect(second?.conflictWithIds).toEqual([first?.id])
  })

  function withRevisionSnapshot(overrides: Record<string, unknown> = {}): BackupPayloadV3 {
    const snapshot = memorySnapshot()
    snapshot.memories!.push({
      ...snapshot.memories![0],
      id: "mem_rev_1",
      text: "The project used npm.",
      status: "invalidated",
      supersededById: "mem_1",
      revisionOf: "mem_1",
      revisionReason: "edit",
      revisedAt: 5,
      ...overrides,
    } as never)
    return snapshot
  }

  it("imports a canonical revision snapshot with its reason and timestamps", async () => {
    const db = getDb()
    const snapshot = withRevisionSnapshot({ compactedAt: 6 })
    Object.assign(snapshot.memories![0], { revisedAt: 7, compactedAt: 8 })
    await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    expect(await db.memories.get("mem_rev_1")).toMatchObject({
      status: "invalidated",
      supersededById: "mem_1",
      revisionOf: "mem_1",
      revisionReason: "edit",
      revisedAt: 5,
      compactedAt: 6,
    })
    expect(await db.memories.get("mem_1")).toMatchObject({ revisedAt: 7, compactedAt: 8 })
  })

  it("keeps the snapshot link but drops an unknown revision reason", async () => {
    const db = getDb()
    await applyBackupPackage(
      pkg(withRevisionSnapshot({ revisionReason: "not-a-reason" })),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    const row = await db.memories.get("mem_rev_1")
    expect(row?.revisionOf).toBe("mem_1")
    expect(row?.revisionReason).toBeUndefined()
  })

  it("imports an active row claiming revisionOf as an ordinary row", async () => {
    const db = getDb()
    await applyBackupPackage(
      pkg(withRevisionSnapshot({ status: "active" })),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    const row = await db.memories.get("mem_rev_1")
    expect(row).toBeDefined()
    expect(row?.status).toBe("active")
    expect(row?.revisionOf).toBeUndefined()
    expect(row?.revisionReason).toBeUndefined()
  })

  it("rejects revisionOf that does not match supersededById", async () => {
    const db = getDb()
    await applyBackupPackage(
      pkg(withRevisionSnapshot({ revisionOf: "mem_other" })),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    const row = await db.memories.get("mem_rev_1")
    expect(row?.supersededById).toBe("mem_1")
    expect(row?.revisionOf).toBeUndefined()
    expect(row?.revisionReason).toBeUndefined()
    // revisedAt is a plain timestamp and travels regardless of the link.
    expect(row?.revisedAt).toBe(5)
  })

  it("rejects a revision reason on a row that is not a snapshot", async () => {
    const db = getDb()
    const snapshot = memorySnapshot()
    Object.assign(snapshot.memories![0], { revisionReason: "edit" })
    await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    expect((await db.memories.get("mem_1"))?.revisionReason).toBeUndefined()
  })

  it("drops non-finite revision timestamps and derived belief inputs", async () => {
    const db = getDb()
    const snapshot = memorySnapshot()
    Object.assign(snapshot.memories![0], {
      revisedAt: "yesterday",
      compactedAt: Number.NaN,
      beliefInputs: { corroborations: 9, contradictions: 0 },
    })
    await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    const row = await db.memories.get("mem_1")
    expect(row?.revisedAt).toBeUndefined()
    expect(row?.compactedAt).toBeUndefined()
    // The package's counters are ignored; they are recomputed from the evidence
    // that actually landed (one row here, with no session: residual credit only).
    expect(row?.beliefInputs).toMatchObject({ evidenceCount: 1, distinctSessions: 0 })
    expect(row?.beliefInputs).not.toHaveProperty("corroborations")
  })

  it("drops a revision snapshot whose memory is not in the package", async () => {
    const db = getDb()
    const snapshot = withRevisionSnapshot({
      revisionOf: "mem_elsewhere",
      supersededById: "mem_elsewhere",
    })
    await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )
    expect(await db.memories.get("mem_rev_1")).toBeUndefined()
    expect(await db.memories.get("mem_1")).toBeDefined()
  })

  it("moves a snapshot with its memory when a duplicate import remaps ids", async () => {
    const db = getDb()
    const snapshot = withRevisionSnapshot()
    const options = { includeSessions: false, includeApiKey: false } as const
    await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "overwrite", ...options },
      {
        projectMcp: async () => [],
      }
    )
    await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "duplicate", ...options },
      {
        projectMcp: async () => [],
      }
    )
    const rows = await db.memories.toArray()
    const copy = rows.find((row) => row.id !== "mem_1" && row.text === "The project uses pnpm.")
    const copiedRevision = rows.find(
      (row) => row.id !== "mem_rev_1" && row.text === "The project used npm."
    )
    expect(copy).toBeDefined()
    // The copied history belongs to the copied memory, never to the original.
    expect(copiedRevision).toMatchObject({ revisionOf: copy!.id, supersededById: copy!.id })
    expect(await db.memories.get("mem_rev_1")).toMatchObject({ revisionOf: "mem_1" })
  })

  it("validates imported governance rows and redacts memory text before persistence", async () => {
    const db = getDb()
    const snapshot = memorySnapshot()
    snapshot.memories![0] = {
      ...snapshot.memories![0],
      text: "Email alice@example.com about pnpm",
    }
    snapshot.memoryAuditEvents![0] = {
      ...snapshot.memoryAuditEvents![0],
      reason: "alice@example.com",
      metadata: { safeCount: 1, leaked: "bob@example.com" },
    }
    snapshot.memoryEvidence!.push({ invalid: true } as never)

    const summary = await applyBackupPackage(
      pkg(snapshot),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )

    const memory = await db.memories.get("mem_1")
    expect(memory?.text).not.toContain("alice@example.com")
    expect(memory?.text).toContain("<EMAIL_")
    expect(await db.memoryEvidence.count()).toBe(1)
    expect(summary.added.memoryEvidence).toBe(1)
    expect(await db.memoryAuditEvents.get("maudit_1")).toMatchObject({
      reason: "imported",
      metadata: { safeCount: 1 },
    })
  })
})

describe("applyBackupPackage — encrypted retrieval content", () => {
  const portableDek = {
    version: 1 as const,
    profileId: "memory-shared",
    keyId: "dek-memory",
    encryption: {
      enabled: true as const,
      format: "aes-gcm-chunks-v1" as const,
      algorithm: "AES-GCM" as const,
      kdf: {
        algorithm: "PBKDF2" as const,
        hash: "SHA-256" as const,
        iterations: 600_000,
        salt: "salt",
      },
      noncePrefix: "nonce",
    },
    ciphertext: "wrapped",
  }

  it("restores wrapped DEKs before committing ciphertext rows", async () => {
    const importPortableBatch = jest.fn(async () => undefined)
    const summary = await applyBackupPackage(
      pkg({
        retrievalProfileDeks: [portableDek],
        retrievalEncryptedContent: [
          {
            id: "memory:m1:canonical",
            entityType: "memory",
            entityId: "m1",
            corpusId: "memory",
            kind: "canonical",
            envelope: {
              version: 1,
              algorithm: "AES-256-GCM",
              keyId: "dek-memory",
              iv: "iv",
              ciphertext: "ciphertext",
              aadHash: "aad",
            },
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
      {
        mergeStrategy: "overwrite",
        includeSessions: false,
        includeApiKey: false,
        retrievalDekPassphrase: "backup-passphrase",
      },
      { projectMcp: async () => [], profileDekStore: { importPortableBatch } }
    )

    expect(importPortableBatch).toHaveBeenCalledWith([portableDek], "backup-passphrase", {
      activate: "if-missing",
    })
    expect(await getDb().retrievalEncryptedContent.get("memory:m1:canonical")).toMatchObject({
      envelope: { keyId: "dek-memory", ciphertext: "ciphertext" },
    })
    expect(summary.restoredRetrievalKeyProfiles).toEqual(["memory-shared"])
  })

  it("fails closed before writing ciphertext when the DEK passphrase is absent", async () => {
    await expect(
      applyBackupPackage(
        pkg({ retrievalProfileDeks: [portableDek] }),
        { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
        { projectMcp: async () => [], profileDekStore: { importPortableBatch: jest.fn() } }
      )
    ).rejects.toThrow("backup passphrase")
    expect(await getDb().retrievalEncryptedContent.count()).toBe(0)
  })

  it("strips undeclared plaintext fields from imported encrypted rows", async () => {
    await applyBackupPackage(
      pkg({
        retrievalEncryptedContent: [
          {
            id: "memory:m1:canonical",
            entityType: "memory",
            entityId: "m1",
            corpusId: "memory",
            kind: "canonical",
            envelope: {
              version: 1,
              algorithm: "AES-256-GCM",
              keyId: "dek-memory",
              iv: "iv",
              ciphertext: "ciphertext",
              aadHash: "aad",
            },
            createdAt: 1,
            updatedAt: 1,
            text: "must not persist",
          } as never,
        ],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )

    expect(JSON.stringify(await getDb().retrievalEncryptedContent.toArray())).not.toContain(
      "must not persist"
    )
  })
})

describe("applyBackupPackage — the desktop pet", () => {
  const petState = (over: Record<string, unknown> = {}) =>
    ({
      id: "pet",
      characterId: "c1",
      conversationId: "sess-1",
      dndUntil: null,
      updatedAt: 1,
      ...over,
    }) as never

  it("adopts the pet's state row outright on a machine that has none", async () => {
    // The overwhelmingly common case: a restore onto a new laptop. Before the
    // pet was portable this is exactly where it was lost.
    const summary = await applyBackupPackage(pkg({ petState: petState() }), {
      mergeStrategy: "skip",
      includeSessions: false,
      includeApiKey: false,
    })
    const restored = await getDb().petState.get("pet")
    expect(restored?.characterId).toBe("c1")
    expect(restored?.conversationId).toBe("sess-1")
    expect(summary.added.petState).toBe(1)
  })

  it("takes the newer side when it is the same pet on a second device", async () => {
    await getDb().petState.put(petState({ conversationId: "sess-old", updatedAt: 1 }))
    const summary = await applyBackupPackage(
      pkg({ petState: petState({ conversationId: "sess-new", updatedAt: 2 }) }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )
    expect((await getDb().petState.get("pet"))?.conversationId).toBe("sess-new")
    expect(summary.overwritten.petState).toBe(1)
  })

  it("never rolls the pet's state backwards to an older snapshot", async () => {
    await getDb().petState.put(petState({ conversationId: "sess-latest", updatedAt: 2 }))
    await applyBackupPackage(
      pkg({ petState: petState({ conversationId: "sess-old", updatedAt: 1 }) }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )
    expect((await getDb().petState.get("pet"))?.conversationId).toBe("sess-latest")
  })

  it("brings the appearance bindings along with the state row", async () => {
    await applyBackupPackage(
      pkg({
        petState: petState(),
        petCharacterBindings: [{ characterId: "c1", skinOverride: null }] as never,
        petModels: [{ id: "pm_1", name: "Hiyori", source: "import" }] as never,
      }),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false }
    )
    expect(await getDb().petCharacterBindings.count()).toBe(1)
    // Metadata only: the model FILE is deliberately not in the package.
    expect(await getDb().petModels.count()).toBe(1)
    expect(await getDb().petModelFiles.count()).toBe(0)
  })

  it("is a no-op for an account with no pet set up", async () => {
    const summary = await applyBackupPackage(pkg({}), {
      mergeStrategy: "overwrite",
      includeSessions: false,
      includeApiKey: false,
    })
    expect(await getDb().petState.get("pet")).toBeUndefined()
    expect(summary.added.petState).toBeUndefined()
  })
})

describe("applyBackupPackage — retrieval tombstones", () => {
  function tombstone(overrides: Record<string, unknown> = {}) {
    return {
      id: "tomb-mem_1",
      entityType: "memory",
      entityId: "mem_1",
      corpusId: "memory",
      createdAt: 10,
      acknowledgedDeviceIds: ["dev-a"],
      pendingDeviceIds: ["dev-b"],
      ...overrides,
    }
  }

  it("drops a resurrected memory row and its evidence instead of importing them", async () => {
    const db = getDb()
    const summary = await applyBackupPackage(
      pkg({
        memories: [
          {
            id: "mem_1",
            scope: "global",
            type: "semantic",
            text: "deleted on another device",
            tags: [],
            importance: 5,
            createdAt: 1,
            updatedAt: 1,
            lastAccessedAt: 1,
            accessCount: 0,
            version: 1,
            status: "active",
            pinned: false,
            provenance: "user",
            evidenceState: "supported",
            reviewStatus: "verified",
            contaminationState: "clean",
            sensitivity: "normal",
          },
        ],
        memoryEvidence: [
          {
            id: "mev_1",
            memoryId: "mem_1",
            kind: "message",
            sourceId: "source_1",
            contaminationState: "clean",
            reviewed: true,
            createdAt: 1,
          },
        ],
        retrievalTombstones: [tombstone()],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false },
      { projectMcp: async () => [] }
    )

    // The tombstone wins: the canonical row and its evidence never land.
    expect(await db.memories.get("mem_1")).toBeUndefined()
    expect(await db.memoryEvidence.get("mev_1")).toBeUndefined()
    expect(await db.retrievalTombstones.get("tomb-mem_1")).toMatchObject({
      entityType: "memory",
      entityId: "mem_1",
      pendingDeviceIds: ["dev-b"],
    })
    expect(summary.added.memories).toBeUndefined()
    expect(summary.added.retrievalTombstones).toBe(1)
  })

  it("purges a surviving local copy of a tombstoned entity", async () => {
    const db = getDb()
    await db.memories.add({
      id: "mem_1",
      scope: "global",
      type: "semantic",
      text: "still here",
      tags: [],
      importance: 5,
      createdAt: 1,
      updatedAt: 1,
      lastAccessedAt: 1,
      accessCount: 0,
      version: 1,
      status: "active",
      pinned: false,
      provenance: "user",
      evidenceState: "legacy",
      reviewStatus: "unreviewed",
      contaminationState: "unknown",
      sensitivity: "unknown",
    })
    await db.memoryEvidence.add({
      id: "mev_local",
      memoryId: "mem_1",
      kind: "message",
      sourceId: "s",
      contaminationState: "clean",
      reviewed: false,
      createdAt: 1,
    })
    await db.retrievalEncryptedContent.add({
      id: "memory:mem_1:canonical",
      entityType: "memory",
      entityId: "mem_1",
      corpusId: "memory",
      kind: "canonical",
      envelope: {
        version: 1,
        algorithm: "AES-256-GCM",
        keyId: "k",
        iv: "i",
        ciphertext: "c",
        aadHash: "a",
      },
      createdAt: 1,
      updatedAt: 1,
    })

    await applyBackupPackage(pkg({ retrievalTombstones: [tombstone()] }), {
      mergeStrategy: "overwrite",
      includeSessions: false,
      includeApiKey: false,
    })

    expect(await db.memories.get("mem_1")).toBeUndefined()
    expect(await db.memoryEvidence.where("memoryId").equals("mem_1").count()).toBe(0)
    expect(await db.retrievalEncryptedContent.get("memory:mem_1:canonical")).toBeUndefined()
    expect(await db.retrievalTombstones.get("tomb-mem_1")).toBeDefined()
  })

  it("records a memories sync tombstone so paired clients drop the purged memory", async () => {
    const db = getDb()
    await applyBackupPackage(
      pkg({
        retrievalTombstones: [
          tombstone(),
          // Only `memory` entities map onto the mirrored `memories` table.
          tombstone({ id: "tomb-doc_1", entityType: "document", entityId: "doc_1" }),
        ],
      }),
      { mergeStrategy: "overwrite", includeSessions: false, includeApiKey: false }
    )

    const tombs = await db.syncTombstones.where("table").equals("memories").toArray()
    expect(tombs.map((t) => t.id)).toEqual(["mem_1"])
    expect(tombs[0]?.deletedAt).toEqual(expect.any(Number))
  })

  it("stamps that sync tombstone past the memory it purges", async () => {
    const db = getDb()
    const ahead = Date.now() + 3_600_000
    await db.memories.put({
      id: "mem_1",
      scope: "global",
      type: "semantic",
      text: "local",
      tags: [],
      status: "active",
      createdAt: ahead,
      updatedAt: ahead,
    } as never)
    await applyBackupPackage(pkg({ retrievalTombstones: [tombstone()] }), {
      mergeStrategy: "overwrite",
      includeSessions: false,
      includeApiKey: false,
    })
    expect(await db.memories.get("mem_1")).toBeUndefined()
    expect((await db.syncTombstones.get(["memories", "mem_1"]))?.deletedAt).toBe(ahead + 1)
  })

  it("merges monotonically — acks union, pending drops acked, purge defers", async () => {
    const db = getDb()
    await db.retrievalTombstones.add({
      id: "tomb-mem_1",
      entityType: "memory",
      entityId: "mem_1",
      corpusId: "memory",
      createdAt: 20,
      acknowledgedDeviceIds: ["dev-b"],
      pendingDeviceIds: [],
      eligiblePurgeAt: 99,
    })

    await applyBackupPackage(
      pkg({
        retrievalTombstones: [
          tombstone({
            createdAt: 10,
            acknowledgedDeviceIds: ["dev-a"],
            pendingDeviceIds: ["dev-b", "dev-c"],
          }),
        ],
      }),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false }
    )

    // `skip` merge strategy cannot weaken a deletion: acks still union, so
    // dev-b leaves pending; a pending device defers the purge window.
    const merged = await db.retrievalTombstones.get("tomb-mem_1")
    expect(merged).toMatchObject({
      createdAt: 10,
      acknowledgedDeviceIds: ["dev-a", "dev-b"],
      pendingDeviceIds: ["dev-c"],
    })
    expect(merged?.eligiblePurgeAt).toBeUndefined()
  })

  it("keeps purge eligibility when the merge leaves no pending devices", async () => {
    const db = getDb()
    await db.retrievalTombstones.add({
      id: "tomb-mem_1",
      entityType: "memory",
      entityId: "mem_1",
      corpusId: "memory",
      createdAt: 20,
      acknowledgedDeviceIds: ["dev-a"],
      pendingDeviceIds: ["dev-b"],
    })

    await applyBackupPackage(
      pkg({
        retrievalTombstones: [
          tombstone({
            acknowledgedDeviceIds: ["dev-b"],
            pendingDeviceIds: [],
            eligiblePurgeAt: 77,
          }),
        ],
      }),
      { mergeStrategy: "skip", includeSessions: false, includeApiKey: false }
    )

    expect(await db.retrievalTombstones.get("tomb-mem_1")).toMatchObject({
      acknowledgedDeviceIds: ["dev-a", "dev-b"],
      pendingDeviceIds: [],
      eligiblePurgeAt: 77,
    })
  })

  it("rejects a malformed tombstone row", async () => {
    await expect(
      applyBackupPackage(pkg({ retrievalTombstones: [{ id: "x" } as never] }), {
        mergeStrategy: "overwrite",
        includeSessions: false,
        includeApiKey: false,
      })
    ).rejects.toThrow(/tombstone/i)
  })
})

describe("recorded browser flows", () => {
  const flow = (name: string) => ({
    id: "flow-1",
    name,
    baseUrl: "http://localhost:3000",
    createdAt: 1,
    updatedAt: 2,
    steps: [{ act: "navigate" as const, at: 1, url: "http://localhost:3000/login" }],
  })
  const opts = (mergeStrategy: "skip" | "overwrite" | "duplicate") => ({
    mergeStrategy,
    includeSessions: false,
    includeApiKey: false,
  })

  it("restores a saved flow", async () => {
    await applyBackupPackage(pkg({ browserRecordings: [flow("Sign in")] }), opts("skip"))
    expect(await getDb().browserRecordings.get("flow-1")).toMatchObject({ name: "Sign in" })
  })

  it("keeps the local flow on skip and replaces it on overwrite", async () => {
    await getDb().browserRecordings.put(flow("Local"))
    await applyBackupPackage(pkg({ browserRecordings: [flow("Imported")] }), opts("skip"))
    expect((await getDb().browserRecordings.get("flow-1"))?.name).toBe("Local")

    await applyBackupPackage(pkg({ browserRecordings: [flow("Imported")] }), opts("overwrite"))
    expect((await getDb().browserRecordings.get("flow-1"))?.name).toBe("Imported")
  })

  it("keeps both on duplicate, under a fresh id", async () => {
    await getDb().browserRecordings.put(flow("Local"))
    await applyBackupPackage(pkg({ browserRecordings: [flow("Imported")] }), opts("duplicate"))
    const names = (await getDb().browserRecordings.toArray()).map((row) => row.name).sort()
    expect(names).toEqual(["Imported", "Local"])
  })
})

it("retains known personal marks when an older backup overwrites a message", async () => {
  const db = getDb()
  const personalMarks = [{ person: { kind: "local-person" }, source: "google-docs", markedAt: 10 }]
  await db.messages.put({
    id: "marked-restore",
    sessionId: "s",
    role: "assistant",
    parts: [],
    createdAt: 1,
    metadata: { personalMarks, personalMarkVersion: 1 },
  })
  await applyBackupPackage(
    pkg({
      messages: [
        { id: "marked-restore", sessionId: "s", role: "assistant", parts: [], createdAt: 1 },
      ],
    }),
    { mergeStrategy: "overwrite", includeSessions: true, includeApiKey: false }
  )
  expect((await db.messages.get("marked-restore"))?.metadata).toEqual({
    personalMarks,
    personalMarkVersion: 1,
  })
})

it.each([undefined, { note: "legacy" }])(
  "accepts a new backup row's version without promoting an existing legacy row (%j)",
  async (metadata) => {
    const db = getDb()
    const row = {
      id: "legacy-backup-version",
      sessionId: "s",
      role: "assistant" as const,
      parts: [],
      createdAt: 1,
    }
    await db.messages.put({ ...row, metadata })
    await applyBackupPackage(
      pkg({
        messages: [
          { ...row, metadata: { personalMarkVersion: 1 } },
          { ...row, id: "new-backup-version", metadata: { personalMarkVersion: 1 } },
        ],
      }),
      { mergeStrategy: "overwrite", includeSessions: true, includeApiKey: false }
    )
    expect((await db.messages.get(row.id))?.metadata ?? {}).not.toHaveProperty(
      "personalMarkVersion"
    )
    expect((await db.messages.get("new-backup-version"))?.metadata?.personalMarkVersion).toBe(1)
  }
)

describe("Artifact Apps (ADR-0261)", () => {
  const publication = {
    publicationId: "pub1",
    artifactId: "a1",
    sourceVersion: 1,
    kind: "html" as const,
    title: "Todos",
    content: "<p>v1</p>",
    digest: "d",
    hostBuild: "dev",
    createdAt: 1,
  }
  const install = {
    installId: "i1",
    artifactId: "a1",
    sessionId: "s1",
    publicationId: "pub1",
    state: "installed" as const,
    operationGeneration: 1,
    displayName: "Todos",
    icon: { kind: "tile" as const, glyph: "T", background: "#336699" },
    createdAt: 1,
    updatedAt: 1,
  }

  it("backs up publications, data and snapshots, never the Install, and restores them", async () => {
    const db = getDb()
    await db.artifactPublications.put(publication)
    await db.artifactAppInstalls.put(install)
    await db.artifactAppData.put({ artifactId: "a1", key: "todos", value: ["a"], updatedAt: 1 })
    await db.artifactAppDataSnapshots.put({
      artifactId: "a1",
      publicationId: "pub1",
      entries: [],
      takenAt: 1,
    })
    const backup = await buildBackupPackage({ includeSessions: false, includeApiKey: false })
    expect(backup.payload.artifactPublications).toEqual([publication])
    expect(backup.payload.artifactAppData).toHaveLength(1)
    expect(backup.payload.artifactAppDataSnapshots).toHaveLength(1)
    expect(backup.payload).not.toHaveProperty("artifactAppInstalls")

    await Promise.all([
      db.artifactPublications.clear(),
      db.artifactAppInstalls.clear(),
      db.artifactAppData.clear(),
      db.artifactAppDataSnapshots.clear(),
    ])
    const summary = await applyBackupPackage(backup, {
      mergeStrategy: "skip",
      includeSessions: false,
      includeApiKey: false,
    })
    expect(await db.artifactPublications.get("pub1")).toEqual(publication)
    expect(await db.artifactAppData.toArray()).toEqual([
      { artifactId: "a1", key: "todos", value: ["a"], updatedAt: 1 },
    ])
    expect(await db.artifactAppDataSnapshots.count()).toBe(1)
    expect(await db.artifactAppInstalls.count()).toBe(0)
    expect(summary.added).toMatchObject({
      artifactPublications: 1,
      artifactAppData: 1,
      artifactAppDataSnapshots: 1,
    })
  })

  const incoming = (): BackupPayloadV3 => ({
    artifactAppData: [
      { artifactId: "a1", key: "todos", value: { items: ["remote"] }, updatedAt: 2 },
      { artifactId: "a1", key: "theme", value: "dark", updatedAt: 2 },
    ],
    artifactAppDataSnapshots: [
      { artifactId: "a1", publicationId: "pub2", entries: [], takenAt: 2 },
    ],
  })

  async function localData() {
    const db = getDb()
    await db.artifactAppData.bulkPut([
      { artifactId: "a1", key: "todos", value: ["local"], updatedAt: 1 },
      { artifactId: "a1", key: "extra", value: 1, updatedAt: 1 },
    ])
    await db.artifactAppDataSnapshots.put({
      artifactId: "a1",
      publicationId: "pub1",
      entries: [],
      takenAt: 1,
    })
  }

  it.each(["skip", "duplicate"] as const)(
    "'%s' keeps an app's local data set whole, never mixing keys",
    async (mergeStrategy) => {
      await localData()
      const summary = await applyBackupPackage(pkg(incoming()), {
        mergeStrategy,
        includeSessions: false,
        includeApiKey: false,
      })
      const db = getDb()
      expect((await db.artifactAppData.toArray()).map((row) => row.key).sort()).toEqual([
        "extra",
        "todos",
      ])
      expect((await db.artifactAppData.get(["a1", "todos"]))?.value).toEqual(["local"])
      expect((await db.artifactAppDataSnapshots.toArray()).map((s) => s.publicationId)).toEqual([
        "pub1",
      ])
      expect(summary.skipped).toMatchObject({ artifactAppData: 2, artifactAppDataSnapshots: 1 })
    }
  )

  it("'overwrite' replaces an app's data set and its snapshots wholesale", async () => {
    await localData()
    const summary = await applyBackupPackage(pkg(incoming()), {
      mergeStrategy: "overwrite",
      includeSessions: false,
      includeApiKey: false,
    })
    const db = getDb()
    expect((await db.artifactAppData.toArray()).map((row) => row.key).sort()).toEqual([
      "theme",
      "todos",
    ])
    expect((await db.artifactAppDataSnapshots.toArray()).map((s) => s.publicationId)).toEqual([
      "pub2",
    ])
    expect(summary.overwritten).toMatchObject({ artifactAppData: 2, artifactAppDataSnapshots: 1 })
  })

  it("respects Account Sync tombstones under 'skip' unless restoreDeleted is enabled (Q9)", async () => {
    const db = getDb()
    await db.syncFieldClocks.put({
      table: "sessions",
      rowId: "s-deleted-remotely",
      fields: {},
      tombstone: "0000000010000000dev_" + "A".repeat(26),
    })
    const backup = pkg({
      sessions: [
        {
          id: "s-deleted-remotely",
          title: "Old Deleted Chat",
          createdAt: 1,
          updatedAt: 2,
        } as never,
        {
          id: "s-brand-new",
          title: "Alive Chat",
          createdAt: 1,
          updatedAt: 2,
        } as never,
      ],
    })
    const skippedSummary = await applyBackupPackage(backup, {
      mergeStrategy: "skip",
      includeSessions: true,
      includeApiKey: false,
    })
    expect(await db.sessions.get("s-deleted-remotely")).toBeUndefined()
    expect(await db.sessions.get("s-brand-new")).toMatchObject({ title: "Alive Chat" })
    expect(skippedSummary.skipped.sessions).toBe(1)
    expect(skippedSummary.added.sessions).toBe(1)

    // With restoreDeleted: true, the tombstoned session IS resurrected.
    const resurrectedSummary = await applyBackupPackage(backup, {
      mergeStrategy: "skip",
      includeSessions: true,
      includeApiKey: false,
      restoreDeleted: true,
    })
    expect(await db.sessions.get("s-deleted-remotely")).toMatchObject({
      title: "Old Deleted Chat",
    })
    expect(resurrectedSummary.added.sessions).toBe(1)
  })
})

describe("applyCollection — Account Sync field clocks", () => {
  const skip = { mergeStrategy: "skip" as const, includeSessions: true, includeApiKey: false }
  function memoryTable() {
    const rows = new Map<string, { id: string }>()
    return {
      rows,
      get: async (id: string) => rows.get(id),
      put: async (row: { id: string }) => {
        rows.set(row.id, row)
      },
    }
  }

  it("skips a tombstoned row of a table the data catalog marks account-synced", async () => {
    expect(ACCOUNT_SYNC_TABLES.has("sessions")).toBe(true)
    const bulkGet = jest.fn(async (keys: [string, string][]) =>
      keys.map(([table, rowId]) => ({ table, rowId, fields: {}, tombstone: "t" }))
    )
    const table = memoryTable()
    const result = emptySummary()
    await applyCollection({
      rows: [{ id: "gone" }],
      table,
      kind: "sessions",
      opts: skip,
      summary: result,
      idPrefix: "",
      syncFieldClocks: { bulkGet } as never,
    })
    expect(bulkGet).toHaveBeenCalledWith([["sessions", "gone"]])
    expect(table.rows.size).toBe(0)
    expect(result.skipped).toEqual({ sessions: 1 })
  })

  it("restores a Host's mirrored row as this database's own, which no rebuild may remove (S08)", async () => {
    const table = memoryTable()
    await applyCollection({
      rows: [{ id: "mine", updatedAt: 5, syncedFromHostAt: 5 } as { id: string }],
      table,
      kind: "characters",
      opts: skip,
      summary: emptySummary(),
      idPrefix: "",
    })
    expect(table.rows.get("mine")).toEqual({ id: "mine", updatedAt: 5 })
  })

  it("never reads field clocks for a table account sync does not carry", async () => {
    expect(ACCOUNT_SYNC_TABLES.has("workflows" as CoreTableName)).toBe(false)
    const bulkGet = jest.fn(async (keys: [string, string][]) => keys.map(() => undefined))
    const table = memoryTable()
    const result = emptySummary()
    await applyCollection({
      rows: [{ id: "kept" }],
      table,
      kind: "workflows",
      opts: skip,
      summary: result,
      idPrefix: "",
      syncFieldClocks: { bulkGet } as never,
    })
    expect(bulkGet).not.toHaveBeenCalled()
    expect(table.rows.has("kept")).toBe(true)
    expect(result.added).toEqual({ workflows: 1 })
  })
})

describe("a target that changes during the restore", () => {
  /** A scope that ends when `until` says so. */
  function scopeUntil(until: () => boolean): DatabaseScopeSnapshot {
    const { databaseName, databaseEpoch } = captureDatabaseScope()
    return {
      databaseName,
      databaseEpoch,
      isActive: () => !until(),
      assertActive() {
        if (until()) throw new Error("account switched during restore")
      },
    }
  }
  const session = { id: "s", kind: "direct" as const, title: "S", createdAt: 1, updatedAt: 1 }
  const options = {
    mergeStrategy: "overwrite" as const,
    includeSessions: true,
    includeApiKey: false,
    retrievalDekPassphrase: "p",
  }

  // The checks before these: when the restore starts and when it gets the lock.
  it.each([
    ["wallpaper bytes", 2, { wallpapers: 0, keys: 0 }],
    ["retrieval keys", 3, { wallpapers: 1, keys: 0 }],
  ])("writes no %s for it", async (_what, passed, written) => {
    jest.mocked(restoreWallpaperAssets).mockClear()
    let checks = 0
    const importPortableBatch = jest.fn(async () => undefined)
    await expect(
      applyBackupPackage(
        pkg({
          sessions: [session],
          wallpaperAssets: [{ id: "w" } as never],
          retrievalProfileDeks: [{ profileId: "x" } as never],
        }),
        options,
        {
          expectedScope: scopeUntil(() => ++checks > passed),
          profileDekStore: { importPortableBatch } as never,
        }
      )
    ).rejects.toThrow("account switched during restore")
    expect(restoreWallpaperAssets).toHaveBeenCalledTimes(written.wallpapers)
    expect(importPortableBatch).toHaveBeenCalledTimes(written.keys)
    expect(await getDb().sessions.get("s")).toBeUndefined()
  })

  it("stops after the commit and reports what is already written", async () => {
    const db = getDb()
    let switched = false
    const onCreate = () => {
      switched = true
    }
    db.sessions.hook("creating", onCreate)
    const setItem = jest.fn()
    const projectMcp = jest.fn(async () => [])
    let caught: unknown
    try {
      await applyBackupPackage(
        pkg({
          sessions: [session],
          localStorageSnapshots: {
            "cognia-external-agents": {
              key: "cognia-external-agents",
              raw: { state: { agents: {} }, version: 5 },
            } as never,
          },
        }),
        options,
        {
          expectedScope: scopeUntil(() => switched),
          storage: { getItem: () => null, setItem, removeItem: jest.fn() },
          projectMcp,
        }
      )
    } catch (error) {
      caught = error
    } finally {
      db.sessions.hook("creating").unsubscribe(onCreate)
    }
    expect(caught).toBeInstanceOf(PartialBackupRestoreError)
    expect((caught as PartialBackupRestoreError).partialSummary.added).toEqual({ sessions: 1 })
    expect(await db.sessions.get("s")).toMatchObject({ title: "S" })
    expect(setItem).not.toHaveBeenCalled()
    expect(projectMcp).not.toHaveBeenCalled()
  })
})
