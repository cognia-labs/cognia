import { SETTINGS_SYNC } from "@cognia/agent-config-types/settings-sync"
import { ACCOUNT_SYNC_TABLES, DATA_TABLE_CATALOG } from "@/lib/data-governance/table-catalog"

import {
  SETTINGS_MERGED_BY_PROPERTY,
  SYNC_SCHEMA_VERSION,
  SYNCED_SETTINGS_KEYS,
  SYNCED_TABLES,
  TABLE_POLICIES,
  describeSyncedTables,
  isSyncedTable,
  localFields,
  rowSchemaVersion,
  syncedFields,
  syncsEveryRow,
  tableSchemaVersion,
} from "./tables"

/** `table.field` of every synced field, by the schema that first carries it. */
function fieldsByVersion(): Map<number, string[]> {
  const found = new Map<number, string[]>()
  for (const table of SYNCED_TABLES)
    for (const name of syncedFields(TABLE_POLICIES[table])) {
      const since = TABLE_POLICIES[table].fields[name] as number
      found.set(since, [...(found.get(since) ?? []), `${table}.${name}`])
    }
  return found
}

describe("account sync table policies", () => {
  it("syncs creator provenance since schema 2 without transferring plugin ownership", () => {
    expect(TABLE_POLICIES.sessions.fields.programmaticCreator).toBe(2)
    expect(syncedFields(TABLE_POLICIES.sessions)).toContain("programmaticCreator")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("agentTurnOwner")
  })

  it("name the schema each field joined in, and never reuse one for a later field", () => {
    const fields = fieldsByVersion()
    expect(Math.max(...fields.keys())).toBeLessThanOrEqual(SYNC_SCHEMA_VERSION)
    // Builds of a version already out do not know a field added to it later:
    // they would take the op and lose the field. A new field changes no count
    // here. It raises SYNC_SCHEMA_VERSION and adds a line for the new version.
    expect(Object.fromEntries([...fields].map(([since, names]) => [since, names.length]))).toEqual({
      1: 229,
      2: 3,
      3: 1,
      4: 63,
      5: 4,
      6: 1,
    })
    expect(fields.get(2)).toEqual([
      "sessions.programmaticCreator",
      "characters.harness",
      "settings.mobileGlanceLayout",
    ])
    expect(fields.get(3)).toEqual(["settings.profile"])
    expect(fields.get(6)).toEqual(["settings.darkModeTheme"])
    const newTables = SYNCED_TABLES.filter((table) => tableSchemaVersion(table) === 4)
    expect(newTables).toEqual([
      "projects",
      "sessionFolders",
      "promptPresets",
      "promptOverrides",
      "chatTemplates",
    ])
    expect(
      fields.get(4)!.filter((name) => !newTables.some((t) => name.startsWith(`${t}.`)))
    ).toEqual([
      "sessions.activePresetId",
      "sessions.folderId",
      "sessions.projectId",
      "messages.projectId",
      "skills.agent",
      "skills.context",
      "memories.projectId",
      "settings.customCssScope",
    ])
    expect(fields.get(5)).toEqual([
      "sessions.engineMode",
      "promptPresets.providerId",
      "settings.defaultProvider",
      "settings.seasonalEffects",
    ])
  })

  it("ask of a reader only what the row holds", () => {
    // An ordinary conversation and its messages: every build that syncs.
    expect(rowSchemaVersion("sessions", "s1", ["title", "model", "updatedAt"])).toBe(1)
    expect(rowSchemaVersion("messages", "m1", ["sessionId", "role", "parts"])).toBe(1)
    expect(rowSchemaVersion("sessions", "s1", ["title", "projectId"])).toBe(4)
    expect(rowSchemaVersion("promptPresets", "p1", ["name", "content"])).toBe(4)
    expect(rowSchemaVersion("promptPresets", "p1", ["name", "providerId"])).toBe(5)
    // A settings row is its key, whatever fields carry its value.
    expect(rowSchemaVersion("settings", "theme", ["value"])).toBe(1)
    expect(rowSchemaVersion("settings", "profile", ["value.bio"])).toBe(3)
    expect(rowSchemaVersion("settings", "profile", ["value"])).toBe(3)
  })

  it("send a field this build does not know at its own version, never lower", () => {
    expect(rowSchemaVersion("sessions", "s1", ["title", "mood"])).toBe(SYNC_SCHEMA_VERSION)
    expect(rowSchemaVersion("sessions", "s1", ["constructor"])).toBe(SYNC_SCHEMA_VERSION)
    expect(rowSchemaVersion("settings", "mood", ["value"])).toBe(SYNC_SCHEMA_VERSION)
  })

  it("merge a settings key by property only for builds that do", () => {
    for (const key of SETTINGS_MERGED_BY_PROPERTY)
      expect(rowSchemaVersion("settings", key, [])).toBeGreaterThanOrEqual(3)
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
    expect(TABLE_POLICIES.sessions.fields.sharingAttempt).toBe("local")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("sharingAttempt")
    expect(TABLE_POLICIES.sessions.fields.importLocator).toBe("local")
    expect(syncedFields(TABLE_POLICIES.sessions)).not.toContain("importLocator")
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
    expect(syncedFields(TABLE_POLICIES.settings)).toContain("profile")
    expect(TABLE_POLICIES.settings.fields.gitSettings).toBe("local")
    expect(TABLE_POLICIES.settings.fields.id).toBe("local")
  })

  it("never sync built-ins, while syncing project-bound memories", () => {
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
