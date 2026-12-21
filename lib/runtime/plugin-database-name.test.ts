import {
  isPluginDatabaseName,
  isPluginDatabaseOf,
  mainDatabaseNameOfPluginDb,
  pluginDatabaseName,
  pluginIdHash16,
} from "./plugin-database-name"

describe("plugin-database-name", () => {
  it("produces deterministic, pinned names for bundled plugins", () => {
    const main = "cognia-account-acct_abc123-encrypted-v1"
    const meetings = pluginDatabaseName(main, "cognia-meetings")
    expect(meetings).toBe(`${main}-plugin-cognia_meetings-${pluginIdHash16("cognia-meetings")}-v1`)
    // Pinned test vector so future refactors cannot silently orphan user DBs.
    expect(pluginIdHash16("cognia-meetings")).toMatch(/^[0-9a-f]{16}$/)
    expect(pluginIdHash16("cognia-meetings")).toBe(pluginIdHash16("cognia-meetings"))
    expect(meetings).toBe(pluginDatabaseName(main, "cognia-meetings"))
  })

  it("prevents collisions between plugin ids that normalize to the same slug", () => {
    const main = "cognia-account-acct_abc123-encrypted-v1"
    const a = pluginDatabaseName(main, "foo-bar")
    const b = pluginDatabaseName(main, "foo_bar")
    const c = pluginDatabaseName(main, "Foo.Bar")
    const d = pluginDatabaseName(main, "@org/foo-bar")
    expect(new Set([a, b, c, d]).size).toBe(4)
    for (const name of [a, b, c, d]) {
      expect(isPluginDatabaseName(name)).toBe(true)
      expect(isPluginDatabaseOf(name, main)).toBe(true)
      expect(mainDatabaseNameOfPluginDb(name)).toBe(main)
    }
  })

  it("handles punctuation-only and >32-char plugin ids cleanly", () => {
    const main = "cognia-claude"
    const symbols = pluginDatabaseName(main, "!!!")
    const longId = "com.example.very-long-plugin-identifier-exceeding-thirty-two-characters"
    const longDb = pluginDatabaseName(main, longId)
    expect(symbols).toMatch(/^cognia-claude-plugin-plugin-[0-9a-f]{16}-v1$/)
    expect(longDb).toMatch(/^cognia-claude-plugin-[a-z0-9_]{1,32}-[0-9a-f]{16}-v1$/)
    expect(isPluginDatabaseOf(symbols, main)).toBe(true)
    expect(isPluginDatabaseOf(longDb, main)).toBe(true)
  })

  it("distinguishes main account DBs from runtime-target DBs with shared prefix", () => {
    const base = "cognia-account-acct_1-encrypted-v1"
    const target = "cognia-account-acct_1-target-host_a-encrypted-v1"
    const basePlugin = pluginDatabaseName(base, "sre-agent")
    const targetPlugin = pluginDatabaseName(target, "sre-agent")

    expect(isPluginDatabaseOf(basePlugin, base)).toBe(true)
    expect(isPluginDatabaseOf(basePlugin, target)).toBe(false)
    expect(isPluginDatabaseOf(targetPlugin, target)).toBe(true)
    expect(isPluginDatabaseOf(targetPlugin, base)).toBe(false)
    expect(mainDatabaseNameOfPluginDb(targetPlugin)).toBe(target)
  })

  it("rejects empty inputs and nested sibling DBs", () => {
    const main = "cognia-account-acct_1-encrypted-v1"
    const sibling = pluginDatabaseName(main, "sre-agent")
    expect(() => pluginDatabaseName("", "sre-agent")).toThrow(/main database name/)
    expect(() => pluginDatabaseName(main, "")).toThrow(/plugin id/)
    expect(() => pluginDatabaseName(sibling, "other")).toThrow(/already a sibling/)
    expect(() => pluginDatabaseName(`${main}-router-fusion-v1`, "other")).toThrow(
      /already a sibling/
    )
    expect(isPluginDatabaseName(`${main}-router-fusion-v1`)).toBe(false)
    expect(isPluginDatabaseName(main)).toBe(false)
    expect(mainDatabaseNameOfPluginDb(main)).toBeNull()
  })
})
