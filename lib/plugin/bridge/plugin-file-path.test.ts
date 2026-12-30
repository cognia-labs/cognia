const mockReadTextFile = jest.fn()
const mockInvoke = jest.fn()
const mockIsTauri = jest.fn()

jest.mock("@/lib/file/file-operations", () => ({
  readTextFile: (...args: unknown[]) => mockReadTextFile(...args),
}))
jest.mock("@/lib/platform/detect", () => ({
  isTauri: () => mockIsTauri(),
}))
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

import {
  clearPluginIconDataUrlCache,
  getCachedPluginIconDataUrl,
  isUnsafeRelativePath,
  joinPluginPath,
  loadPluginIconDataUrl,
  MAX_PLUGIN_ICON_BYTES,
  publicBuiltinAssetUrl,
  publicBuiltinScreenshotUrl,
  readContainedPluginAsset,
  readContainedPluginFile,
} from "./plugin-file-path"

describe("plugin-file-path", () => {
  it("maps shared mobile icons and clones without changing unaffected or desktop resource URLs", () => {
    const previous = process.env
    const id = "cognia-material-icon-theme"
    const files = {
      [id + "/resources/icons/dtx.clone.svg"]: id + "/resources/icons/doctex.clone.svg",
    }
    const aliases = JSON.stringify({ icons: [id], files })
    try {
      for (const platform of ["mobile", "web"]) {
        process.env = {
          ...previous,
          NEXT_PUBLIC_PLATFORM: platform,
          NEXT_PUBLIC_BUILTIN_RESOURCE_ALIASES: aliases,
        }
        jest.isolateModules(() => {
          const { publicBuiltinAssetUrl: asset } =
            jest.requireActual<typeof import("./plugin-file-path")>("./plugin-file-path")
          const base = "/_cognia/builtin-plugins/" + id + "/resources/"
          expect(asset(id, "./assets/icon.png")).toBe(
            platform === "mobile"
              ? "/_cognia/plugin-icons/" + id + "/assets/icon.png"
              : base + "assets/icon.png"
          )
          expect(asset(id, "icons/dtx.clone.svg")).toBe(
            base + (platform === "mobile" ? "icons/doctex.clone.svg" : "icons/dtx.clone.svg")
          )
          expect(asset(id, "assets/space here.png")).toBe(base + "assets/space%20here.png")
        })
      }
    } finally {
      process.env = previous
    }
  })

  it("uses package resources for builtin screenshots and rejects foreign or encoded escaping paths", () => {
    const id = "cognia-azur-lane-theme"
    expect(publicBuiltinScreenshotUrl(id, `/plugins/${id}/assets/one.png`)).toBe(
      `/_cognia/builtin-plugins/${id}/resources/assets/one.png`
    )
    expect(publicBuiltinScreenshotUrl(id, "shots/space%20name.png")).toBe(
      `/_cognia/builtin-plugins/${id}/resources/shots/space%20name.png`
    )
    for (const candidate of [
      "/plugins/other/image.png",
      "../outside.png",
      "%2e%2e/outside.png",
      "%252e%252e/outside.png",
      "bad%ZZ.png",
    ]) {
      expect(publicBuiltinScreenshotUrl(id, candidate)).toBeUndefined()
    }
    expect(publicBuiltinScreenshotUrl(id, "https://example.test/image.png")).toBe(
      "https://example.test/image.png"
    )
  })
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsTauri.mockReturnValue(false)
  })

  it("rejects traversal and resolves valid nested paths", () => {
    expect(isUnsafeRelativePath("../outside.json")).toBe(true)
    expect(joinPluginPath("/plugins/demo", "themes/dark.json")).toBe(
      "/plugins/demo/themes/dark.json"
    )
  })

  it("uses the browser file facade outside Tauri", async () => {
    mockReadTextFile.mockResolvedValue("theme")

    await expect(
      readContainedPluginFile("demo", "/plugins/demo", "themes/dark.json")
    ).resolves.toBe("theme")
    expect(mockReadTextFile).toHaveBeenCalledWith("/plugins/demo/themes/dark.json")
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("uses the native no-follow command for installed Tauri plugins", async () => {
    mockIsTauri.mockReturnValue(true)
    mockInvoke.mockResolvedValue("theme")

    await expect(
      readContainedPluginFile("demo", "/plugins/demo", "themes/dark.json")
    ).resolves.toBe("theme")
    expect(mockInvoke).toHaveBeenCalledWith("plugin_read_entry", {
      pluginId: "demo",
      pluginPath: "/plugins/demo",
      entry: "themes/dark.json",
    })
    expect(mockReadTextFile).not.toHaveBeenCalled()
  })

  it("rejects unsafe paths before invoking either reader", async () => {
    await expect(
      readContainedPluginFile("demo", "/plugins/demo", "../outside.json")
    ).rejects.toThrow(/unsafe plugin path/)
    expect(mockInvoke).not.toHaveBeenCalled()
    expect(mockReadTextFile).not.toHaveBeenCalled()
  })

  it("returns a data URL from the native no-follow binary reader", async () => {
    mockIsTauri.mockReturnValue(true)
    mockInvoke.mockResolvedValue("AAEC")

    await expect(
      readContainedPluginAsset("demo", "/plugins/demo", "assets/image.png", "image/png")
    ).resolves.toBe("data:image/png;base64,AAEC")
    expect(mockInvoke).toHaveBeenCalledWith("plugin_read_entry_base64", {
      pluginId: "demo",
      pluginPath: "/plugins/demo",
      entry: "assets/image.png",
    })
  })

  it("maps browser-builtin assets to their static public URL", async () => {
    expect(publicBuiltinAssetUrl("cognia-rhodes", "assets/field deck.webp")).toBe(
      "/plugins/cognia-rhodes/assets/field%20deck.webp"
    )
    await expect(
      readContainedPluginAsset(
        "cognia-rhodes",
        "builtin://cognia-rhodes",
        "assets/field deck.webp",
        "image/webp"
      )
    ).resolves.toBe("/plugins/cognia-rhodes/assets/field%20deck.webp")
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("resolves generated builtin assets beside their independent bundle", () => {
    expect(publicBuiltinAssetUrl("cognia-anime-effort", "assets/operator.webp")).toBe(
      "/_cognia/builtin-plugins/cognia-anime-effort/resources/assets/operator.webp"
    )
  })

  it("uses the public URL for a built-in asset inside Tauri too", async () => {
    mockIsTauri.mockReturnValue(true)

    await expect(
      readContainedPluginAsset(
        "cognia-rhodes",
        "builtin://cognia-rhodes",
        "assets/wallpaper.webp",
        "image/webp"
      )
    ).resolves.toBe("/plugins/cognia-rhodes/assets/wallpaper.webp")
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  describe("built-in text reads", () => {
    let fetchSpy: jest.SpiedFunction<typeof fetch>

    beforeEach(() => {
      fetchSpy = jest.spyOn(globalThis, "fetch")
    })

    afterEach(() => {
      fetchSpy.mockRestore()
    })

    it("reads a built-in's JSON from its public mirror, not the synthetic root", async () => {
      // `readTextFile("builtin://…")` used to reach `fetch("builtin://…")`, which
      // no browser accepts — so a bundled icon theme could never load.
      fetchSpy.mockResolvedValue(new Response('{"file":"f"}', { status: 200 }))

      await expect(
        readContainedPluginFile(
          "cognia-material-icon-theme",
          "builtin://cognia-material-icon-theme",
          "dist/material-icons.json"
        )
      ).resolves.toBe('{"file":"f"}')
      expect(fetchSpy).toHaveBeenCalledWith(
        "/_cognia/builtin-plugins/cognia-material-icon-theme/resources/dist/material-icons.json"
      )
      expect(mockReadTextFile).not.toHaveBeenCalled()
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    it("uses the same mirror inside Tauri, where plugin-fs has no builtin:// file", async () => {
      mockIsTauri.mockReturnValue(true)
      fetchSpy.mockResolvedValue(new Response("theme", { status: 200 }))

      await expect(
        readContainedPluginFile("cognia-rhodes", "builtin://cognia-rhodes", "themes/dark.json")
      ).resolves.toBe("theme")
      expect(fetchSpy).toHaveBeenCalledWith("/plugins/cognia-rhodes/themes/dark.json")
      expect(mockInvoke).not.toHaveBeenCalled()
      expect(mockReadTextFile).not.toHaveBeenCalled()
    })

    it("drops VS Code's leading './' from the mirror URL", async () => {
      fetchSpy.mockResolvedValue(new Response("theme", { status: 200 }))

      await readContainedPluginFile("demo", "builtin://demo", "./dist/theme.json")
      expect(fetchSpy).toHaveBeenCalledWith("/plugins/demo/dist/theme.json")
      expect(publicBuiltinAssetUrl("demo", "./icons/./a b.svg")).toBe(
        "/plugins/demo/icons/a%20b.svg"
      )
    })

    it("surfaces a missing mirror file as an error instead of an empty theme", async () => {
      fetchSpy.mockResolvedValue(new Response("not found", { status: 404 }))

      await expect(
        readContainedPluginFile("demo", "builtin://demo", "dist/missing.json")
      ).rejects.toThrow("HTTP 404 reading built-in plugin asset /plugins/demo/dist/missing.json")
    })

    it("rejects traversal before any request leaves for the mirror", async () => {
      await expect(
        readContainedPluginFile("demo", "builtin://demo", "../other-plugin/theme.json")
      ).rejects.toThrow(/unsafe plugin path/)
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })

  it("rejects unsafe binary asset paths before native invocation", async () => {
    mockIsTauri.mockReturnValue(true)
    await expect(
      readContainedPluginAsset("demo", "/plugins/demo", "..\\outside.png", "image/png")
    ).rejects.toThrow(/unsafe plugin path/)
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("loads and caches plugin icon data URLs with the icon byte ceiling", async () => {
    clearPluginIconDataUrlCache()
    mockIsTauri.mockReturnValue(true)
    mockInvoke.mockResolvedValue("iVBORw0KGgo=")

    const first = await loadPluginIconDataUrl("demo", "/plugins/demo", "assets/icon.png")
    const second = await loadPluginIconDataUrl("demo", "/plugins/demo", "assets/icon.png")

    expect(first).toBe("data:image/png;base64,iVBORw0KGgo=")
    expect(second).toBe(first)
    expect(getCachedPluginIconDataUrl("demo", "/plugins/demo", "assets/icon.png")).toBe(first)
    expect(mockInvoke).toHaveBeenCalledTimes(1)
    expect(mockInvoke).toHaveBeenCalledWith("plugin_read_entry_base64", {
      pluginId: "demo",
      pluginPath: "/plugins/demo",
      entry: "assets/icon.png",
      maxBytes: MAX_PLUGIN_ICON_BYTES,
    })

    clearPluginIconDataUrlCache("demo")
    expect(getCachedPluginIconDataUrl("demo", "/plugins/demo", "assets/icon.png")).toBeNull()
  })

  it("does not repopulate the resolved cache after a pending icon is invalidated", async () => {
    clearPluginIconDataUrlCache()
    mockIsTauri.mockReturnValue(true)
    mockInvoke.mockResolvedValueOnce("b2xk")
    const key = ["demo", "/plugins/demo", "icon.png"] as const
    const stale = loadPluginIconDataUrl(...key)
    clearPluginIconDataUrlCache("demo")
    await stale
    expect(getCachedPluginIconDataUrl(...key)).toBeNull()
  })

  it("keeps a replacement icon request when an invalidated read fails", async () => {
    clearPluginIconDataUrlCache()
    mockIsTauri.mockReturnValue(true)
    mockInvoke.mockRejectedValueOnce(new Error("gone")).mockResolvedValueOnce("bmV3")
    const key = ["demo", "/plugins/demo", "icon.png"] as const
    const stale = loadPluginIconDataUrl(...key)
    clearPluginIconDataUrlCache("demo")
    const replacement = loadPluginIconDataUrl(...key)
    await expect(stale).resolves.toBeNull()
    expect(loadPluginIconDataUrl(...key)).toBe(replacement)
    await expect(replacement).resolves.toBe("data:image/png;base64,bmV3")
  })

  it("rejects non-image icon extensions without invoking native reader", async () => {
    clearPluginIconDataUrlCache()
    mockIsTauri.mockReturnValue(true)
    await expect(
      loadPluginIconDataUrl("demo", "/plugins/demo", "dist/index.js")
    ).resolves.toBeNull()
    expect(mockInvoke).not.toHaveBeenCalled()
  })
})
