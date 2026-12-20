const rows = new Map<string, { manifest: unknown; enabled: boolean; userOverrides?: unknown }>()
let mirrored = false
let nodeTarget = false
const webviews: Array<{ pluginId: string }> = []

jest.mock("@/lib/db/plugins", () => ({
  getPlugin: async (id: string) => rows.get(id),
  updatePluginUserOverrides: async (id: string, change: (current: unknown) => unknown) => {
    const row = rows.get(id)
    if (!row) return null
    row.userOverrides = change(row.userOverrides)
    return row.userOverrides
  },
}))
jest.mock("./mirrored-client", () => ({ isMirroredPluginClient: () => mirrored }))
jest.mock("./loader", () => ({ isNodeTargetFrontend: () => nodeTarget }))
jest.mock("@/lib/plugin/registries/webview-registry", () => ({
  getWebviewSnapshot: () => webviews,
}))

import {
  getPluginNetworkAllowlist,
  postureChangesFixedNetworkSurface,
  updatePluginNetworkAllowlist,
} from "./plugin-network-allowlist"
import { isPluginSettingsError } from "./plugin-settings-error"
import { __setPluginSecurityPostureForTesting } from "@/lib/plugin/security/security-posture"
import {
  __resetPluginUserOverridesForTesting,
  __setPluginUserOverridesForTesting,
  effectivePluginNetworkAccess,
} from "./plugin-user-overrides"

const networkAccess = { allowedDomains: ["api.a.com", "CDN.b.com"], reasoning: "r" }

beforeEach(() => {
  rows.clear()
  mirrored = false
  nodeTarget = false
  webviews.length = 0
  __resetPluginUserOverridesForTesting()
  rows.set("p", { manifest: { id: "p", networkAccess }, enabled: true })
})

afterEach(() => {
  __setPluginSecurityPostureForTesting(null)
})

describe("getPluginNetworkAllowlist", () => {
  it("refuses an unknown plugin", async () => {
    const error = await getPluginNetworkAllowlist("missing").catch((caught: unknown) => caught)
    expect(isPluginSettingsError(error, "not-installed")).toBe(true)
  })

  it("reports the declaration with no edits", async () => {
    await expect(getPluginNetworkAllowlist("p")).resolves.toEqual({
      declared: ["api.a.com", "cdn.b.com"],
      added: [],
      removed: [],
      effective: ["api.a.com", "cdn.b.com"],
      withheldByPosture: [],
    })
  })

  it("reports the stored edits and the merged list", async () => {
    rows.get("p")!.userOverrides = { network: { added: ["x.com"], removed: ["cdn.b.com"] } }
    await expect(getPluginNetworkAllowlist("p")).resolves.toEqual({
      declared: ["api.a.com", "cdn.b.com"],
      added: ["x.com"],
      removed: ["cdn.b.com"],
      effective: ["api.a.com", "x.com"],
      withheldByPosture: [],
    })
  })

  it("reports the wildcard the strict posture withholds, and keeps added names effective", async () => {
    rows.set("w", {
      manifest: { id: "w", networkAccess: { allowedDomains: ["*"] } },
      enabled: true,
      userOverrides: { network: { added: ["named.com"], removed: [] } },
    })
    await expect(getPluginNetworkAllowlist("w")).resolves.toMatchObject({
      effective: ["*", "named.com"],
      withheldByPosture: [],
    })
    __setPluginSecurityPostureForTesting("strict")
    await expect(getPluginNetworkAllowlist("w")).resolves.toMatchObject({
      effective: ["named.com"],
      withheldByPosture: ["*"],
    })
  })
})

describe("updatePluginNetworkAllowlist", () => {
  it("normalizes and stores the edits, and every gate sees them at once", async () => {
    const view = await updatePluginNetworkAllowlist("p", {
      added: ["https://New.C.com/path", "new.c.com", "api.a.com"],
      removed: [" CDN.B.COM "],
    })
    expect(view).toEqual({
      declared: ["api.a.com", "cdn.b.com"],
      added: ["new.c.com"],
      removed: ["cdn.b.com"],
      effective: ["api.a.com", "new.c.com"],
      withheldByPosture: [],
      reloadRequired: false,
    })
    expect(effectivePluginNetworkAccess("p", networkAccess)?.allowedDomains).toEqual([
      "api.a.com",
      "new.c.com",
    ])
  })

  it("leaves a declared domain both removed and added simply declared", async () => {
    const view = await updatePluginNetworkAllowlist("p", {
      added: ["cdn.b.com"],
      removed: ["cdn.b.com"],
    })
    expect(view).toMatchObject({ added: [], removed: [], effective: ["api.a.com", "cdn.b.com"] })
  })

  it("refuses invalid and undeclared entries and saves nothing", async () => {
    const error = await updatePluginNetworkAllowlist("p", {
      added: ["*.wild.com", "ok.com"],
      removed: ["other.com", "  "],
    }).catch((caught: unknown) => caught)
    expect(isPluginSettingsError(error, "invalid-domain")).toBe(true)
    expect((error as { details: unknown }).details).toEqual({
      invalid: ["  ", "*.wild.com"],
      undeclared: ["other.com"],
    })
    expect(rows.get("p")?.userOverrides).toBeUndefined()
  })

  it("asks for a reload when a running surface fixed its list at load", async () => {
    nodeTarget = true
    await expect(
      updatePluginNetworkAllowlist("p", { added: ["x.com"], removed: [] })
    ).resolves.toMatchObject({ reloadRequired: true })

    nodeTarget = false
    webviews.push({ pluginId: "p" })
    await expect(
      updatePluginNetworkAllowlist("p", { added: ["x.com"], removed: [] })
    ).resolves.toMatchObject({ reloadRequired: true })

    rows.get("p")!.enabled = false
    await expect(
      updatePluginNetworkAllowlist("p", { added: ["x.com"], removed: [] })
    ).resolves.toMatchObject({ reloadRequired: false })
  })

  it("does not ask for a reload for another plugin's webview", async () => {
    webviews.push({ pluginId: "other" })
    await expect(
      updatePluginNetworkAllowlist("p", { added: [], removed: [] })
    ).resolves.toMatchObject({ reloadRequired: false })
  })

  it("is host-only", async () => {
    mirrored = true
    const error = await updatePluginNetworkAllowlist("p", { added: [], removed: [] }).catch(
      (caught: unknown) => caught
    )
    expect(isPluginSettingsError(error, "mirrored-client")).toBe(true)
  })

  it("can remove the wildcard a plugin declared", async () => {
    rows.set("w", {
      manifest: { id: "w", networkAccess: { allowedDomains: ["*"] } },
      enabled: true,
    })
    await expect(
      updatePluginNetworkAllowlist("w", { added: ["only.com"], removed: ["*"] })
    ).resolves.toMatchObject({ effective: ["only.com"] })
  })
})

describe("postureChangesFixedNetworkSurface", () => {
  const wildcard = { id: "w", networkAccess: { allowedDomains: ["*"] } } as never

  it("is true for a wildcard allowlist fixed at load by a webview or a Node scope", () => {
    expect(postureChangesFixedNetworkSurface("w", wildcard)).toBe(false)
    webviews.push({ pluginId: "w" })
    expect(postureChangesFixedNetworkSurface("w", wildcard)).toBe(true)
    webviews.length = 0
    nodeTarget = true
    expect(postureChangesFixedNetworkSurface("w", wildcard)).toBe(true)
  })

  it("is false when the posture changes nothing the surface reads", () => {
    nodeTarget = true
    expect(postureChangesFixedNetworkSurface("p", { id: "p", networkAccess } as never)).toBe(false)
    expect(
      postureChangesFixedNetworkSurface("r", {
        id: "r",
        networkAccess: { rules: [{ domain: "*", methods: ["GET"], paths: ["*"] }] },
      } as never)
    ).toBe(false)
    __setPluginUserOverridesForTesting("w", { network: { added: [], removed: ["*"] } })
    expect(postureChangesFixedNetworkSurface("w", wildcard)).toBe(false)
    __setPluginUserOverridesForTesting("p", { network: { added: ["*"], removed: [] } })
    expect(postureChangesFixedNetworkSurface("p", { id: "p", networkAccess } as never)).toBe(true)
  })
})
