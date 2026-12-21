import {
  PLUGIN_DB_INTERNAL_CATALOG,
  PLUGIN_DB_INTERNAL_TABLE_NAMES,
  pluginDbTablePolicy,
  shouldEncryptPluginDbTable,
} from "./plugin-db-catalog"

describe("plugin-db-catalog", () => {
  it("governs every internal store of a per-plugin database exactly once", () => {
    const names = PLUGIN_DB_INTERNAL_CATALOG.map((entry) => entry.name)
    expect(new Set(names).size).toBe(names.length)
    expect([...names].sort()).toEqual([...PLUGIN_DB_INTERNAL_TABLE_NAMES].sort())
  })

  it("encrypts plugin data stores and snapshot chunk rows while keeping metadata stores queryable", () => {
    expect(shouldEncryptPluginDbTable("pluginDataSnapshotRows")).toBe(true)
    expect(shouldEncryptPluginDbTable("cognia-meetings:sessions")).toBe(true)
    expect(shouldEncryptPluginDbTable("strix-security:findings")).toBe(true)
    expect(shouldEncryptPluginDbTable("pluginDexieMeta")).toBe(false)
    expect(shouldEncryptPluginDbTable("pluginDataSnapshots")).toBe(false)
    expect(shouldEncryptPluginDbTable("unknownBareStore")).toBe(false)
  })

  it("declares full account, runtime-target, and plugin delete cascade for every store", () => {
    for (const entry of [
      ...PLUGIN_DB_INTERNAL_CATALOG,
      pluginDbTablePolicy("sre-agent:incidents")!,
    ]) {
      expect(entry.backupPolicy.mode).toBe("device-local")
      expect(entry.syncPolicy.mode).toBe("none")
      expect(entry.accountSync.mode).toBe("none")
      expect(entry.deleteCascade).toMatchObject({
        account: true,
        runtimeTarget: true,
        plugin: true,
      })
    }
  })
})
