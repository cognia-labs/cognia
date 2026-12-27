import { SETTINGS_SYNC } from "@cognia/agent-config-types/settings-sync"
import { ACCOUNT_SYNC_TABLES, DATA_TABLE_CATALOG } from "@/lib/data-governance/table-catalog"

import {
  SYNC_SCHEMA_VERSION,
  SYNCED_SETTINGS_KEYS,
  SYNCED_TABLES,
  TABLE_POLICIES,
  describeSyncedTables,
  isSyncedTable,
  localFields,
  syncedFields,
  syncsEveryRow,
} from "./tables"

describe("account sync table policies", () => {
  it("syncs creator provenance since schema 2 without transferring plugin ownership", () => {
    expect(SYNC_SCHEMA_VERSION).toBeGreaterThanOrEqual(2)
    expect(TABLE_POLICIES.sessions.fields.programmaticCreator).toBe("sync")
    expect(syncedFields(TABLE_POLICIES.sessions)).toContain("programmaticCreator")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("agentTurnOwner")
  })

  it("cover exactly the tables the data catalog marks account-e2e, with the same class", () => {
    const catalog = [...DATA_TABLE_CATALOG]
      .filter((entry) => entry.accountSync.mode === "account-e2e")
      .map((entry) => [entry.name, entry.accountSync.cls])
      .sort()
    const policies = SYNCED_TABLES.map((table) => [table, TABLE_POLICIES[table].cls]).sort()
    expect(policies).toEqual(catalog)
    expect([...ACCOUNT_SYNC_TABLES.keys()].sort()).toEqual([...SYNCED_TABLES].sort())
  })

  it("name exactly one key field per record table, and never sync it as a field", () => {
    for (const table of SYNCED_TABLES.filter((name) => name !== "settings")) {
      const policy = TABLE_POLICIES[table]
      expect(Object.entries(policy.fields).filter(([, value]) => value === "key")).toEqual([
        ["id", "key"],
      ])
      expect(syncedFields(policy)).not.toContain("id")
    }
  })

  it("keep machine-bound fields on the device", () => {
    expect(TABLE_POLICIES.sessions.fields.knowledgeReading).toBe("local")
    expect(TABLE_POLICIES.characters.fields.knowledgeReading).toBe("local")
    expect(TABLE_POLICIES.settings.fields.knowledgeReading).toBe("local")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("knowledgeReading")
    expect(syncedFields(TABLE_POLICIES.characters)).not.toContain("knowledgeReading")
    expect(TABLE_POLICIES.sessions.fields.accountId).toBe("local")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("accountId")
    expect(TABLE_POLICIES.sessions.fields.workingDir).toBe("local")
    expect(TABLE_POLICIES.sessions.fields.runtimeExtensions).toBe("local")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("runtimeExtensions")
    expect(TABLE_POLICIES.sessions.fields.engineSession).toBe("local")
    expect(TABLE_POLICIES.sessions.fields.hostBinding).toBe("local")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("hostBinding")
    expect(TABLE_POLICIES.sessions.fields.platformBinding).toBe("local")
    expect(TABLE_POLICIES.messages.fields.platformMessageId).toBe("local")
    expect(TABLE_POLICIES.messages.fields.platformConversationKey).toBe("local")
    expect(TABLE_POLICIES.memories.fields.vectorDocId).toBe("local")
    expect(TABLE_POLICIES.memories.fields.vectorTextHash).toBe("local")
    expect(TABLE_POLICIES.skills.fields.nativeDirectory).toBe("local")
    expect(TABLE_POLICIES.characters.fields.sandboxPolicy).toBe("local")
    expect(TABLE_POLICIES.projects.fields.roots).toBe("local")
    expect(TABLE_POLICIES.projects.fields.rootDir).toBe("local")
    expect(TABLE_POLICIES.projects.fields.additionalDirs).toBe("local")
    expect(TABLE_POLICIES.projects.fields.terminalConfig).toBe("local")
    expect(TABLE_POLICIES.projects.fields.workspaceProvisioning).toBe("local")
    expect(TABLE_POLICIES.promptPresets.fields.mcpServerIds).toBe("local")
    expect(TABLE_POLICIES.promptPresets.fields.workingDir).toBe("local")
    expect(TABLE_POLICIES.chatTemplates.fields.usageCount).toBe("local")
    expect(SYNC_SCHEMA_VERSION).toBe(5)
    expect(TABLE_POLICIES.promptPresets.fields.providerId).toBe("sync")
    expect(TABLE_POLICIES.sessions.fields.projectId).toBe("sync")
    expect(TABLE_POLICIES.sessions.fields.folderId).toBe("sync")
    expect(TABLE_POLICIES.sessions.fields.activePresetId).toBe("sync")
    expect(TABLE_POLICIES.memories.fields.projectId).toBe("sync")
    expect(syncedFields(TABLE_POLICIES.messages)).toEqual([
      "createdAt",
      "metadata",
      "parts",
      "projectId",
      "role",
      "senderId",
      "senderKind",
      "sessionId",
      "turnKey",
    ])
  })

  it("keep host-stamped plugin and bot turn ownership on the device", () => {
    expect(TABLE_POLICIES.sessions.fields.agentTurnOwner).toBe("local")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("agentTurnOwner")
  })

  it("keeps side chat parent context retirement on the device", () => {
    expect(TABLE_POLICIES.sessions.fields.asideContextCursor).toBe("local")
    expect(TABLE_POLICIES.sessions.fields.asidePinnedParentMessageIds).toBe("local")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("asidePinnedParentMessageIds")
    expect(TABLE_POLICIES.sessions.fields.asideParentClearedAt).toBe("local")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("asideContextCursor")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("asideParentClearedAt")
  })

  it("keeps original delivery Host bindings device-local", () => {
    expect(TABLE_POLICIES.sessions.fields.deliverySourceHosts).toBe("local")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("deliverySourceHosts")
  })

  it("never replicates one Host's proof of retained engine visibility", () => {
    // The digest rides the engine pointer, which is the Host's own.
    expect(TABLE_POLICIES.sessions.fields.engineSession).toBe("local")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("engineSession")
    expect(SYNC_SCHEMA_VERSION).toBeGreaterThanOrEqual(2)
  })

  it("keeps Host-attached acceptance run authority device-local", () => {
    expect(TABLE_POLICIES.sessions.fields.managedAcceptance).toBe("local")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("managedAcceptance")
  })

  it("sync exactly the settings keys cleared as shared", () => {
    const shared = Object.entries(SETTINGS_SYNC)
      .filter(([, entry]) => entry.category === "shared")
      .map(([key]) => key)
      .sort()
    expect([...SYNCED_SETTINGS_KEYS].sort()).toEqual(shared)
    expect(syncedFields(TABLE_POLICIES.settings)).toEqual(shared)
    expect(TABLE_POLICIES.settings.fields.profile).toBe("sync")
    expect(TABLE_POLICIES.settings.fields.gitSettings).toBe("local")
    expect(TABLE_POLICIES.settings.fields.id).toBe("local")
  })

  it("never sync built-ins, while syncing project-bound memories in schema v4", () => {
    expect(TABLE_POLICIES.characters.syncsRow({ isBuiltIn: true })).toBe(false)
    expect(TABLE_POLICIES.characters.syncsRow({ isBuiltIn: false })).toBe(true)
    expect(TABLE_POLICIES.skills.syncsRow({ source: "builtin" })).toBe(false)
    expect(TABLE_POLICIES.skills.syncsRow({ isBuiltIn: true, source: "custom" })).toBe(false)
    expect(TABLE_POLICIES.skills.syncsRow({ source: "custom" })).toBe(true)
    expect(TABLE_POLICIES.promptPresets.syncsRow({ isBuiltIn: true })).toBe(false)
    expect(TABLE_POLICIES.promptPresets.syncsRow({ isBuiltIn: false })).toBe(true)
    expect(TABLE_POLICIES.memories.syncsRow({ projectId: "p1" })).toBe(true)
    expect(TABLE_POLICIES.memories.syncsRow({ projectId: undefined })).toBe(true)
    expect(TABLE_POLICIES.sessions.syncsRow({})).toBe(true)
    // Tables with no filter share one marker, so callers may skip reading rows.
    expect(
      SYNCED_TABLES.filter((table) => TABLE_POLICIES[table].syncsRow === syncsEveryRow).sort()
    ).toEqual([
      "chatTemplates",
      "memories",
      "messages",
      "projects",
      "promptOverrides",
      "sessionFolders",
      "sessions",
      "settings",
    ])
  })

  it("name exactly the rows their filter keeps on the device", () => {
    for (const table of SYNCED_TABLES) {
      const policy = TABLE_POLICIES[table]
      if (policy.excludes === null) {
        expect(policy.syncsRow).toBe(syncsEveryRow)
      } else {
        expect(policy.excludes).toBe("built-in")
        expect(policy.syncsRow({ isBuiltIn: true })).toBe(false)
        expect(policy.syncsRow({ isBuiltIn: false })).toBe(true)
      }
    }
    expect(SYNCED_TABLES.filter((table) => TABLE_POLICIES[table].excludes).sort()).toEqual([
      "characters",
      "promptPresets",
      "skills",
    ])
  })

  it("describe every synced table from its policy, for the account page", () => {
    const described = describeSyncedTables()
    expect(described.map((entry) => entry.table)).toEqual(SYNCED_TABLES)
    expect(described).toHaveLength(11)
    for (const entry of described) {
      const policy = TABLE_POLICIES[entry.table]
      expect(entry.cls).toBe(policy.cls)
      expect(entry.synced).toEqual(syncedFields(policy))
      expect(entry.local).toEqual(localFields(policy))
      expect(entry.excludes).toBe(policy.excludes)
      // Every field is either described or the row key.
      expect(
        Object.keys(policy.fields).filter(
          (name) => !entry.synced.includes(name) && !entry.local.includes(name)
        )
      ).toEqual(policy.fields.id === "key" ? ["id"] : [])
    }
    expect(described.find((entry) => entry.table === "settings")?.synced).toEqual(
      [...SYNCED_SETTINGS_KEYS].sort()
    )
    expect(localFields(TABLE_POLICIES.messages)).toEqual([
      "collaboration",
      "platformConversationKey",
      "platformMessageId",
      "workingSetSnapshot",
    ])
  })

  it("diff every whole-row write except messages", () => {
    expect(SYNCED_TABLES.filter((table) => !TABLE_POLICIES[table].diff)).toEqual(["messages"])
  })

  it("recognize synced table names only", () => {
    expect(isSyncedTable("sessions")).toBe(true)
    expect(isSyncedTable("workflows")).toBe(false)
    expect(isSyncedTable("constructor")).toBe(false)
  })
})
