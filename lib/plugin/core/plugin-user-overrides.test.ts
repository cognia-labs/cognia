const rows = new Map<string, { userOverrides?: unknown }>()

jest.mock("@/lib/db/plugins", () => ({
  getPlugin: async (id: string) => rows.get(id),
  updatePluginUserOverrides: async (
    id: string,
    change: (current: unknown) => unknown
  ): Promise<unknown> => {
    const row = rows.get(id)
    if (!row) return null
    const next = change(row.userOverrides)
    if (next === undefined) delete row.userOverrides
    else row.userOverrides = next
    return next
  },
}))

import type { PluginUserOverrides } from "@/lib/db/plugin-types"
import { __setPluginSecurityPostureForTesting } from "@/lib/plugin/security/security-posture"

import { isPluginSettingsError } from "./plugin-settings-error"
import {
  __resetPluginUserOverridesForTesting,
  __setPluginUserOverridesForTesting,
  effectivePluginNetworkAccess,
  forgetPluginUserOverrides,
  getCachedPluginUserOverrides,
  isPluginToolDisabled,
  loadPluginUserOverrides,
  normalizePluginUserOverrides,
  subscribePluginUserOverrides,
  writePluginUserOverrides,
} from "./plugin-user-overrides"

beforeEach(() => {
  rows.clear()
  __resetPluginUserOverridesForTesting()
})

afterEach(() => {
  __setPluginSecurityPostureForTesting(null)
})

describe("normalizePluginUserOverrides", () => {
  it("drops empty parts so no overrides is no field", () => {
    expect(normalizePluginUserOverrides(undefined)).toBeUndefined()
    expect(
      normalizePluginUserOverrides({
        disabledTools: [],
        network: { added: [], removed: [] },
        envReferences: [{ path: [], name: "X" }],
      })
    ).toBeUndefined()
  })

  it("deduplicates and sorts, and keeps several names per path", () => {
    expect(
      normalizePluginUserOverrides({
        disabledTools: ["b", "a", "b"],
        network: { added: ["z.com", "a.com", "z.com"], removed: [] },
        envReferences: [
          { path: ["url"], name: "B" },
          { path: ["url"], name: "A" },
          { path: ["url"], name: "B" },
        ],
        updatedAt: 5,
      })
    ).toEqual({
      disabledTools: ["a", "b"],
      network: { added: ["a.com", "z.com"], removed: [] },
      envReferences: [
        { path: ["url"], name: "A" },
        { path: ["url"], name: "B" },
      ],
      updatedAt: 5,
    })
  })
})

describe("the overrides cache", () => {
  it("is empty until loaded, then follows the row", async () => {
    rows.set("p", { userOverrides: { disabledTools: ["t"] } })
    expect(getCachedPluginUserOverrides("p")).toEqual({})
    expect(isPluginToolDisabled("p", "t")).toBe(false)
    await expect(loadPluginUserOverrides("p")).resolves.toEqual({ disabledTools: ["t"] })
    expect(isPluginToolDisabled("p", "t")).toBe(true)
    expect(isPluginToolDisabled("p", "other")).toBe(false)
  })

  it("can be seeded by tests without a row", () => {
    __setPluginUserOverridesForTesting("p", { disabledTools: ["seeded", "seeded"] })
    expect(getCachedPluginUserOverrides("p")).toEqual({ disabledTools: ["seeded"] })
    __setPluginUserOverridesForTesting("p", {})
    expect(getCachedPluginUserOverrides("p")).toEqual({})
  })

  it("loads nothing for a plugin without a row", async () => {
    await expect(loadPluginUserOverrides("missing")).resolves.toEqual({})
  })

  it("notifies on a load only when the overrides changed", async () => {
    const listener = jest.fn()
    subscribePluginUserOverrides(listener)
    rows.set("p", { userOverrides: { disabledTools: ["t"] } })
    await loadPluginUserOverrides("p")
    await loadPluginUserOverrides("p")
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith("p", { disabledTools: ["t"] })
  })

  it("applies the network edits to the declaration", async () => {
    rows.set("p", { userOverrides: { network: { added: ["b.com"], removed: ["a.com"] } } })
    const declared = { allowedDomains: ["a.com", "c.com"] }
    expect(effectivePluginNetworkAccess("p", declared)).toBe(declared)
    await loadPluginUserOverrides("p")
    expect(effectivePluginNetworkAccess("p", declared)).toEqual({
      allowedDomains: ["c.com", "b.com"],
    })
  })

  it("applies the strict posture after the edits: the wildcard goes, added names stay", async () => {
    rows.set("p", { userOverrides: { network: { added: ["b.com"], removed: [] } } })
    const declared = { allowedDomains: ["*"] }
    await loadPluginUserOverrides("p")
    expect(effectivePluginNetworkAccess("p", declared)).toEqual({ allowedDomains: ["*", "b.com"] })
    __setPluginSecurityPostureForTesting("strict")
    expect(effectivePluginNetworkAccess("p", declared)).toEqual({ allowedDomains: ["b.com"] })
    expect(effectivePluginNetworkAccess("q", declared)).toEqual({ allowedDomains: [] })
    expect(effectivePluginNetworkAccess("q", undefined)).toBeUndefined()
  })

  it("forgets a plugin and tells subscribers", async () => {
    rows.set("p", { userOverrides: { disabledTools: ["t"] } })
    await loadPluginUserOverrides("p")
    const listener = jest.fn()
    subscribePluginUserOverrides(listener)
    forgetPluginUserOverrides("p")
    forgetPluginUserOverrides("p")
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith("p", {})
    expect(isPluginToolDisabled("p", "t")).toBe(false)
  })
})

describe("writePluginUserOverrides", () => {
  it("writes the row, the cache and tells subscribers", async () => {
    rows.set("p", {})
    const listener = jest.fn()
    const unsubscribe = subscribePluginUserOverrides(listener)
    const stored = await writePluginUserOverrides("p", (current) => ({
      ...current,
      disabledTools: ["x"],
    }))
    expect(stored).toEqual({ disabledTools: ["x"], updatedAt: expect.any(Number) })
    expect(rows.get("p")?.userOverrides).toEqual(stored)
    expect(isPluginToolDisabled("p", "x")).toBe(true)
    expect(listener).toHaveBeenCalledWith("p", stored)
    unsubscribe()
    await writePluginUserOverrides("p", (current) => current)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("removes the field when nothing is left", async () => {
    rows.set("p", { userOverrides: { disabledTools: ["x"] } })
    const stored = await writePluginUserOverrides("p", (current: PluginUserOverrides) => ({
      ...current,
      disabledTools: [],
    }))
    expect(stored).toEqual({})
    expect(rows.get("p")).toEqual({})
  })

  it("refuses a plugin without a row", async () => {
    const error = await writePluginUserOverrides("missing", (current) => current).catch(
      (caught: unknown) => caught
    )
    expect(isPluginSettingsError(error, "not-installed")).toBe(true)
  })

  it("keeps other listeners running when one throws", async () => {
    rows.set("p", {})
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const after = jest.fn()
    subscribePluginUserOverrides(() => {
      throw new Error("boom")
    })
    subscribePluginUserOverrides(after)
    await writePluginUserOverrides("p", () => ({ disabledTools: ["y"] }))
    expect(after).toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
