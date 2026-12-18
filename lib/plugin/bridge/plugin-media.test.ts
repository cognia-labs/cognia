const mockInvoke = jest.fn()
const mockIsTauri = jest.fn()

jest.mock("@/lib/file/file-operations", () => ({
  readTextFile: jest.fn(),
}))
jest.mock("@/lib/platform/detect", () => ({
  isTauri: () => mockIsTauri(),
}))
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

import {
  classifyMediaSource,
  fetchRemoteMedia,
  mediaKindFromPath,
  PluginMediaError,
  readPluginMedia,
  toPluginMediaError,
} from "./plugin-media"

const BUILTIN_WITH_RESOURCES = "cognia-azur-lane-theme"
const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64")

describe("plugin-media", () => {
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  const createObjectURL = jest.fn((_blob: Blob) => "blob:cognia/1")
  const revokeObjectURL = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    mockIsTauri.mockReturnValue(false)
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL
  })

  afterAll(() => {
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
  })

  describe("mediaKindFromPath", () => {
    it.each([
      ["screens/one.PNG", "image"],
      ["a\\b\\diagram.svg", "image"],
      ["clip.webm", "video"],
      ["intro.mp4?x=1#t=2", "video"],
      ["theme.opus", "audio"],
      ["https://cdn.test/a/b.wav?sig=1", "audio"],
      ["data:image/png;base64,AAAA", "image"],
      ["data:video/mp4;base64,AAAA", "video"],
      ["data:text/html,<p>", null],
      ["README.md", null],
      [".png", null],
      ["noext", null],
      ["https://cdn.test/", null],
      ["https://[bad", null],
    ])("%s -> %s", (path, kind) => {
      expect(mediaKindFromPath(path)).toBe(kind)
    })
  })

  describe("classifyMediaSource", () => {
    const root = "/data/plugins/demo"
    const builtin = `builtin://${BUILTIN_WITH_RESOURCES}`

    it.each([
      ["screens/one.png", root, "local"],
      ["./screens/one.png", root, "local"],
      ["screens/one.png", builtin, "builtin"],
      [`/plugins/${BUILTIN_WITH_RESOURCES}/one.png`, builtin, "builtin"],
      ["/static/shared.png", builtin, "builtin"],
      ["https://cdn.example.com/one.png", root, "remote"],
      ["  https://cdn.example.com/one.png  ", null, "remote"],
      ["data:image/png;base64,AAAA", root, "inline"],
      ["blob:https://app.test/0f7e", root, "inline"],
    ])("%s under %s is %s", (src, pluginRoot, expected) => {
      expect(classifyMediaSource(src, pluginRoot)).toBe(expected)
    })

    it.each([
      ["", root],
      ["   ", root],
      [null, root],
      ["http://cdn.example.com/one.png", root],
      ["https://user:pass@cdn.example.com/one.png", root],
      ["//cdn.example.com/one.png", root],
      ["//cdn.example.com/one.png", builtin],
      ["\\\\server\\share\\one.png", root],
      ["javascript:alert(1)", root],
      ["file:///etc/passwd", root],
      ["C:\\Users\\me\\one.png", root],
      ["../outside.png", root],
      ["screens/../one.png", root],
      ["/static/shared.png", root],
      ["/plugins/other/one.png", builtin],
      ["data:text/html,<script>alert(1)</script>", root],
      ["screens/one.png", null],
      ["screenshot", root],
    ])("%s under %s is invalid", (src, pluginRoot) => {
      expect(classifyMediaSource(src, pluginRoot)).toBe("invalid")
    })
  })

  describe("readPluginMedia", () => {
    it("serves a built-in from its public mirror without IPC", async () => {
      mockIsTauri.mockReturnValue(true)
      const handle = await readPluginMedia({
        pluginId: BUILTIN_WITH_RESOURCES,
        pluginPath: `builtin://${BUILTIN_WITH_RESOURCES}`,
        entry: "shots/one.png",
      })
      expect(handle).toEqual(
        expect.objectContaining({
          url: `/_cognia/builtin-plugins/${BUILTIN_WITH_RESOURCES}/resources/shots/one.png`,
          mime: "image/png",
          bytes: 0,
        })
      )
      handle.revoke()
      expect(mockInvoke).not.toHaveBeenCalled()
      expect(revokeObjectURL).not.toHaveBeenCalled()
    })

    it("refuses a built-in entry that escapes or points off-origin", async () => {
      for (const entry of ["../x.png", "https://cdn.example.com/x.png", "/plugins/other/x.png"]) {
        await expect(
          readPluginMedia({
            pluginId: BUILTIN_WITH_RESOURCES,
            pluginPath: `builtin://${BUILTIN_WITH_RESOURCES}`,
            entry,
          })
        ).rejects.toMatchObject({ code: "invalid_argument" })
      }
    })

    it("reads through the host on Tauri and hands back a revocable blob URL", async () => {
      mockIsTauri.mockReturnValue(true)
      mockInvoke.mockResolvedValue({ mime: "image/png", base64: PNG_BASE64, bytes: 7 })

      const handle = await readPluginMedia({
        pluginId: "demo",
        pluginPath: "/data/plugins/demo",
        entry: "./screens\\one.png",
        kind: "image",
      })

      expect(mockInvoke).toHaveBeenCalledWith("plugin_read_media_entry", {
        pluginId: "demo",
        pluginPath: "/data/plugins/demo",
        entry: "screens/one.png",
        kind: "image",
      })
      expect(handle.url).toBe("blob:cognia/1")
      expect(handle.mime).toBe("image/png")
      expect(handle.bytes).toBe(7)
      const blob = createObjectURL.mock.calls[0]?.[0]
      expect(blob?.type).toBe("image/png")
      expect(blob?.size).toBe(7)

      handle.revoke()
      handle.revoke()
      expect(revokeObjectURL).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:cognia/1")
    })

    it("omits kind when the caller does not expect one", async () => {
      mockIsTauri.mockReturnValue(true)
      mockInvoke.mockResolvedValue({ mime: "video/mp4", base64: PNG_BASE64, bytes: 7 })
      await readPluginMedia({ pluginId: "demo", pluginPath: "/p", entry: "clip.mp4" })
      expect(mockInvoke).toHaveBeenCalledWith("plugin_read_media_entry", {
        pluginId: "demo",
        pluginPath: "/p",
        entry: "clip.mp4",
      })
    })

    it("maps the host's typed refusal onto PluginMediaError", async () => {
      mockIsTauri.mockReturnValue(true)
      mockInvoke.mockRejectedValue({ code: "too_large", message: "media exceeds the 8-byte limit" })
      const error = await readPluginMedia({
        pluginId: "demo",
        pluginPath: "/p",
        entry: "a.png",
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(PluginMediaError)
      expect(error).toMatchObject({
        code: "too_large",
        message: "media exceeds the 8-byte limit",
      })
    })

    it("refuses a payload that is not a media type", async () => {
      mockIsTauri.mockReturnValue(true)
      mockInvoke.mockResolvedValue({ mime: "text/html", base64: "PGgxPg==", bytes: 4 })
      await expect(
        readPluginMedia({ pluginId: "demo", pluginPath: "/p", entry: "a.png" })
      ).rejects.toMatchObject({ code: "unsupported_media" })
      mockInvoke.mockResolvedValue(null)
      await expect(
        readPluginMedia({ pluginId: "demo", pluginPath: "/p", entry: "a.png" })
      ).rejects.toMatchObject({ code: "unsupported_media" })
      expect(createObjectURL).not.toHaveBeenCalled()
    })

    it("keeps the joined plugin path off the desktop shell", async () => {
      const handle = await readPluginMedia({
        pluginId: "demo",
        pluginPath: "/data/plugins/demo",
        entry: "screens/one.webp",
      })
      expect(handle).toEqual(
        expect.objectContaining({
          url: "/data/plugins/demo/screens/one.webp",
          mime: "image/webp",
          bytes: 0,
        })
      )
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    it("refuses unsafe entries before any read", async () => {
      mockIsTauri.mockReturnValue(true)
      for (const entry of ["../secret.png", "/etc/passwd", "a/../../b.png", ""]) {
        await expect(
          readPluginMedia({ pluginId: "demo", pluginPath: "/p", entry })
        ).rejects.toMatchObject({ code: "invalid_argument" })
      }
      expect(mockInvoke).not.toHaveBeenCalled()
    })
  })

  describe("fetchRemoteMedia", () => {
    it("fetches through the host on Tauri without the fragment", async () => {
      mockIsTauri.mockReturnValue(true)
      mockInvoke.mockResolvedValue({ mime: "image/gif", base64: PNG_BASE64, bytes: 7 })
      const handle = await fetchRemoteMedia(" https://cdn.example.com/a.gif?v=1#frag ")
      expect(mockInvoke).toHaveBeenCalledWith("plugin_fetch_remote_media", {
        url: "https://cdn.example.com/a.gif?v=1",
      })
      expect(handle).toEqual(expect.objectContaining({ url: "blob:cognia/1", mime: "image/gif" }))
    })

    it("keeps the HTTPS URL off the desktop shell", async () => {
      const handle = await fetchRemoteMedia("https://cdn.example.com/v/clip.webm")
      expect(handle).toEqual(
        expect.objectContaining({
          url: "https://cdn.example.com/v/clip.webm",
          mime: "video/webm",
          bytes: 0,
        })
      )
      handle.revoke()
      expect(revokeObjectURL).not.toHaveBeenCalled()
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    it("refuses non-HTTPS, credentialed and malformed URLs", async () => {
      mockIsTauri.mockReturnValue(true)
      await expect(fetchRemoteMedia("http://cdn.example.com/a.png")).rejects.toMatchObject({
        code: "destination_denied",
      })
      await expect(fetchRemoteMedia("https://u:p@cdn.example.com/a.png")).rejects.toMatchObject({
        code: "destination_denied",
      })
      await expect(fetchRemoteMedia("not a url")).rejects.toMatchObject({
        code: "invalid_argument",
      })
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    it("surfaces a host timeout as its own code", async () => {
      mockIsTauri.mockReturnValue(true)
      mockInvoke.mockRejectedValue({ code: "timeout", message: "remote media request timed out" })
      await expect(fetchRemoteMedia("https://cdn.example.com/a.png")).rejects.toMatchObject({
        code: "timeout",
      })
    })
  })

  describe("toPluginMediaError", () => {
    it("normalizes every rejection shape", () => {
      const existing = new PluginMediaError("kind_mismatch", "x")
      expect(toPluginMediaError(existing)).toBe(existing)
      expect(toPluginMediaError({ code: "destination_denied", message: "no" })).toMatchObject({
        code: "destination_denied",
        message: "no",
      })
      expect(toPluginMediaError({ code: "svg_active_content" })).toMatchObject({
        code: "svg_active_content",
        message: "svg_active_content",
      })
      expect(toPluginMediaError({ code: "made_up", message: "odd" })).toMatchObject({
        code: "unknown",
        message: "odd",
      })
      expect(toPluginMediaError(new Error("boom"))).toMatchObject({
        code: "unknown",
        message: "boom",
      })
      expect(toPluginMediaError("command plugin_read_media_entry not found")).toMatchObject({
        code: "unknown",
        message: "command plugin_read_media_entry not found",
      })
      expect(toPluginMediaError(42)).toMatchObject({ code: "unknown", message: "42" })
      expect(toPluginMediaError(null).name).toBe("PluginMediaError")
    })
  })
})
