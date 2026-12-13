/** @jest-environment jsdom */
const mockReadUpdateCenterSettings = jest.fn(() => ({
  catalogUrl: undefined as string | undefined,
}))
jest.mock("./runtime", () => ({
  readUpdateCenterSettings: () => mockReadUpdateCenterSettings(),
}))

import { checkDesktopUpdateCandidate } from "./desktop-check"
import type { CatalogEntry } from "./catalog-types"

const OPTIONS = { channel: "stable" as const, rolloutBucket: 100, manual: true }

function desktopEntry(overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    assetId: "app",
    kind: "desktop",
    executor: "tauri",
    version: "2.0.0",
    channel: "stable",
    criticality: "routine",
    releasedAt: "2026-12-01T00:00:00Z",
    target: "windows",
    url: "https://update.cognia.cn/cognia-2.0.0.exe",
    signature: "sig-2.0.0",
    ...overrides,
  }
}

describe("checkDesktopUpdateCandidate (HU-10)", () => {
  it("reads the catalog URL from the Update Center settings unless the caller names one", async () => {
    mockReadUpdateCenterSettings.mockReturnValueOnce({
      catalogUrl: "https://catalog.example/settings.json",
    })
    const fetchCatalog = jest.fn(async () => ({ status: "ok" as const, entries: [] }))
    const deps = {
      appVersion: "1.0.0",
      osFamily: () => "windows" as const,
      fetchCatalog,
      checkNative: async () => null,
    }
    await checkDesktopUpdateCandidate(OPTIONS, deps)
    expect(fetchCatalog).toHaveBeenLastCalledWith(expect.anything(), {
      catalogUrl: "https://catalog.example/settings.json",
      platform: "windows",
    })
    mockReadUpdateCenterSettings.mockClear()
    await checkDesktopUpdateCandidate(OPTIONS, {
      ...deps,
      catalogUrl: "https://catalog.example/override.json",
    })
    expect(mockReadUpdateCenterSettings).not.toHaveBeenCalled()
    expect(fetchCatalog).toHaveBeenLastCalledWith(expect.anything(), {
      catalogUrl: "https://catalog.example/override.json",
      platform: "windows",
    })
  })

  it("excludes a revoked native fallback release using the signed catalog policy", async () => {
    const result = await checkDesktopUpdateCandidate(OPTIONS, {
      appVersion: "1.0.0",
      osFamily: () => "windows",
      fetchCatalog: async () => ({
        status: "ok",
        entries: [desktopEntry({ version: "2.0.0", revoked: true })],
      }),
      checkNative: async () => ({ version: "2.0.0", body: "fallback latest.json" }),
    })
    expect(result).toBeNull()
  })

  it("carries signed catalog url and signature onto the returned desktop candidate", async () => {
    const result = await checkDesktopUpdateCandidate(OPTIONS, {
      appVersion: "1.0.0",
      osFamily: () => "windows",
      fetchCatalog: async () => ({
        status: "ok",
        entries: [desktopEntry()],
      }),
      checkNative: async () => ({ version: "2.0.0", body: "native notes" }),
    })
    expect(result).toMatchObject({
      version: "2.0.0",
      downloadUrl: "https://update.cognia.cn/cognia-2.0.0.exe",
      signature: "sig-2.0.0",
    })
  })

  it("falls back to the native feed when no catalog trust root is configured", async () => {
    const result = await checkDesktopUpdateCandidate(OPTIONS, {
      appVersion: "1.0.0",
      osFamily: () => "windows",
      fetchCatalog: async () => ({ status: "unconfigured" }),
      checkNative: async () => ({ version: "1.5.0", body: "native" }),
    })
    expect(result).toEqual({ version: "1.5.0", body: "native" })
  })

  it("never lets a different unreviewed native fallback version supersede an offered catalog release (HU-10)", async () => {
    const result = await checkDesktopUpdateCandidate(OPTIONS, {
      appVersion: "1.0.0",
      osFamily: () => "windows",
      fetchCatalog: async () => ({
        status: "ok",
        entries: [desktopEntry({ version: "2.0.0" })],
      }),
      checkNative: async () => ({ version: "2.1.0", body: "unreviewed fallback" }),
    })
    expect(result).toMatchObject({
      version: "2.0.0",
      signature: "sig-2.0.0",
    })
  })

  it("never falls through to the native feed when the signed catalog paused or held back the release (HU-10 P1)", async () => {
    const checkNative = jest.fn(async () => ({ version: "2.0.0", body: "fallback" }))
    const paused = await checkDesktopUpdateCandidate(OPTIONS, {
      appVersion: "1.0.0",
      osFamily: () => "windows",
      fetchCatalog: async () => ({
        status: "ok",
        entries: [desktopEntry({ version: "2.0.0", rollout: { paused: true, percentage: 100 } })],
      }),
      checkNative,
    })
    expect(paused).toBeNull()
    expect(checkNative).not.toHaveBeenCalled()

    const heldBack = await checkDesktopUpdateCandidate(
      { channel: "stable", rolloutBucket: 9000, manual: false },
      {
        appVersion: "1.0.0",
        osFamily: () => "windows",
        fetchCatalog: async () => ({
          status: "ok",
          entries: [desktopEntry({ version: "2.0.0", rollout: { percentage: 10 } })],
        }),
        checkNative,
      }
    )
    expect(heldBack).toBeNull()
    expect(checkNative).not.toHaveBeenCalled()
  })

  it("marks catalogDegraded when falling back after primary catalog failure and catalogMismatch on divergence (HU-10)", async () => {
    const degraded = await checkDesktopUpdateCandidate(OPTIONS, {
      appVersion: "1.0.0",
      osFamily: () => "windows",
      fetchCatalog: async () => ({ status: "unavailable", error: new Error("timeout") }),
      checkNative: async () => ({ version: "2.0.0", body: "fallback" }),
    })
    expect(degraded).toMatchObject({ version: "2.0.0", catalogDegraded: true })

    const mismatched = await checkDesktopUpdateCandidate(OPTIONS, {
      appVersion: "1.0.0",
      osFamily: () => "windows",
      fetchCatalog: async () => ({
        status: "ok",
        entries: [desktopEntry({ version: "2.0.0" })],
      }),
      checkNative: async () => ({ version: "1.9.0", body: "stale native" }),
    })
    expect(mismatched).toMatchObject({ version: "2.0.0", catalogMismatch: true })
  })

  it("prefers signed catalog release notes over native text and ignores empty native strings (A04)", async () => {
    const withEmptyNative = await checkDesktopUpdateCandidate(OPTIONS, {
      appVersion: "1.0.0",
      osFamily: () => "windows",
      fetchCatalog: async () => ({
        status: "ok",
        entries: [desktopEntry({ version: "2.0.0", releaseNotes: "Signed catalog notes" })],
      }),
      checkNative: async () => ({ version: "2.0.0", body: "" }),
    })
    expect(withEmptyNative?.body).toBe("Signed catalog notes")

    const withDifferentNative = await checkDesktopUpdateCandidate(OPTIONS, {
      appVersion: "1.0.0",
      osFamily: () => "windows",
      fetchCatalog: async () => ({
        status: "ok",
        entries: [desktopEntry({ version: "2.0.0", releaseNotes: "Signed catalog notes" })],
      }),
      checkNative: async () => ({ version: "2.0.0", body: "Raw native notes" }),
    })
    expect(withDifferentNative?.body).toBe("Signed catalog notes")

    const fallbackToNative = await checkDesktopUpdateCandidate(OPTIONS, {
      appVersion: "1.0.0",
      osFamily: () => "windows",
      fetchCatalog: async () => ({
        status: "ok",
        entries: [desktopEntry({ version: "2.0.0", releaseNotes: undefined })],
      }),
      checkNative: async () => ({ version: "2.0.0", body: "Fallback native notes" }),
    })
    expect(fallbackToNative?.body).toBe("Fallback native notes")
  })
})
