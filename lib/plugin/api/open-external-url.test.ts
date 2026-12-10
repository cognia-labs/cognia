jest.mock("@/lib/platform/detect", () => ({
  isTauri: jest.fn(() => false),
  isCapacitor: jest.fn(() => false),
}))

jest.mock("@/lib/tauri/opener", () => ({
  openExternal: jest.fn(async () => undefined),
}))

jest.mock("@/lib/capacitor/browser", () => ({
  open: jest.fn(async () => ({ kind: "ok" as const })),
}))

jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(async () => ({ success: true, data: { opened: true } })),
}))

jest.mock("@/lib/tauri/transport-routing", () => ({
  getActiveRemoteTransport: jest.fn(() => null),
}))

import { invoke } from "@tauri-apps/api/core"
import { open as openInAppBrowser } from "@/lib/capacitor/browser"
import { isCapacitor, isTauri } from "@/lib/platform/detect"
import { openExternal } from "@/lib/tauri/opener"
import { getActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import {
  ExternalUrlBlockedError,
  openPluginExternalUrl,
  validatePluginExternalUrl,
} from "./open-external-url"

describe("openPluginExternalUrl", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(isTauri).mockReturnValue(false)
    jest.mocked(isCapacitor).mockReturnValue(false)
    jest.mocked(openInAppBrowser).mockResolvedValue({ kind: "ok" } as never)
    jest.mocked(invoke).mockResolvedValue({ success: true, data: { opened: true } })
    jest.mocked(getActiveRemoteTransport).mockReturnValue(null)
  })

  it("opens valid https URLs through an injected opener", async () => {
    const opener = jest.fn(async () => undefined)
    await expect(
      openPluginExternalUrl("https://vc.feishu.cn/j/123456789", { opener })
    ).resolves.toBe(true)
    expect(opener).toHaveBeenCalledWith("https://vc.feishu.cn/j/123456789")
  })

  it("allows declared safe custom app schemes and blocks undeclared or dangerous schemes", async () => {
    const opener = jest.fn(async () => undefined)
    await expect(
      openPluginExternalUrl("feishu://applink.feishu.cn/client/vc/join", {
        allowedSchemes: ["feishu", "lark"],
        opener,
      })
    ).resolves.toBe(true)
    expect(opener).toHaveBeenCalledWith("feishu://applink.feishu.cn/client/vc/join")

    await expect(
      openPluginExternalUrl("feishu://applink.feishu.cn/client/vc/join", { opener })
    ).rejects.toThrow(ExternalUrlBlockedError)

    for (const bad of [
      "http://example.com",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "tauri://localhost/index.html",
      "cognia://oauth/callback",
      "chrome-extension://abcdef/popup.html",
      "ms-appinstaller:?source=https://evil.test",
      "ms-word:ofe|u|https://evil.test/a.docx",
      "ms-excel:ofe|u|https://evil.test/a.xlsx",
      "ldap://evil.test/cn=user",
      "rdp://evil.test",
      "applescript://com.apple.scripteditor",
      "jnlp://evil.test/app.jnlp",
      "mhtml:https://evil.test/a.mht",
      "https://user:pass@example.com/meeting",
    ]) {
      expect(() =>
        validatePluginExternalUrl(bad, [
          "http",
          "file",
          "javascript",
          "data",
          "tauri",
          "cognia",
          "chrome-extension",
          "ms-appinstaller",
          "ms-word",
          "ms-excel",
          "ldap",
          "rdp",
          "applescript",
          "jnlp",
          "mhtml",
        ])
      ).toThrow(ExternalUrlBlockedError)
    }
  })

  it("routes Tauri https URLs via local openExternal and declared custom schemes via local Tauri invoke", async () => {
    jest.mocked(isTauri).mockReturnValue(true)

    await expect(
      openPluginExternalUrl("https://vc.feishu.cn/j/123456789", { pluginId: "feishu-vc" })
    ).resolves.toBe(true)
    expect(openExternal).toHaveBeenCalledWith("https://vc.feishu.cn/j/123456789")
    expect(invoke).not.toHaveBeenCalled()

    await expect(
      openPluginExternalUrl("feishu://applink.feishu.cn/client/vc/join", {
        pluginId: "feishu-vc",
        allowedSchemes: ["feishu"],
      })
    ).resolves.toBe(true)
    expect(invoke).toHaveBeenCalledWith("plugin_api_invoke", {
      request: expect.objectContaining({
        pluginId: "feishu-vc",
        api: "ui:openExternalUrl",
        payload: { url: "feishu://applink.feishu.cn/client/vc/join" },
      }),
    })
  })

  it("routes Capacitor https via in-app browser, returns false for Capacitor custom schemes and headless", async () => {
    jest.mocked(isCapacitor).mockReturnValue(true)
    await expect(openPluginExternalUrl("https://vc.feishu.cn/j/123")).resolves.toBe(true)
    expect(openInAppBrowser).toHaveBeenCalledWith({ url: "https://vc.feishu.cn/j/123" })

    // Custom app schemes are unsupported by @capacitor/browser and must return false honestly.
    await expect(
      openPluginExternalUrl("feishu://applink.feishu.cn/client/vc/join", {
        allowedSchemes: ["feishu"],
      })
    ).resolves.toBe(false)

    jest.mocked(isCapacitor).mockReturnValue(false)
    const originalWindow = globalThis.window
    try {
      Object.defineProperty(globalThis, "window", { value: undefined, configurable: true })
      await expect(openPluginExternalUrl("https://vc.feishu.cn/j/123")).resolves.toBe(false)
    } finally {
      Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true })
    }
  })

  it("uses window.open with noopener,noreferrer in browser mode", async () => {
    const openSpy = jest.fn(() => null)
    const originalWindow = globalThis.window
    try {
      Object.defineProperty(globalThis, "window", {
        value: { open: openSpy },
        configurable: true,
      })
      await expect(openPluginExternalUrl("https://vc.feishu.cn/j/999")).resolves.toBe(true)
      expect(openSpy).toHaveBeenCalledWith(
        "https://vc.feishu.cn/j/999",
        "_blank",
        "noopener,noreferrer"
      )
    } finally {
      Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true })
    }
  })

  it("authorizes custom schemes against an attached remote headless Host before invoking local Tauri opener", async () => {
    jest.mocked(isTauri).mockReturnValue(true)
    const remoteCall = jest.fn(async () => ({
      success: false,
      error: { code: "NOT_SUPPORTED", message: "ui:openExternalUrl requires desktop UI" },
    }))
    jest.mocked(getActiveRemoteTransport).mockReturnValue({ call: remoteCall } as never)

    await expect(
      openPluginExternalUrl("feishu://applink.feishu.cn/client/vc/join", {
        pluginId: "feishu-vc",
        allowedSchemes: ["feishu"],
      })
    ).resolves.toBe(true)

    expect(remoteCall).toHaveBeenCalledWith("plugin_api_invoke", {
      request: expect.objectContaining({
        pluginId: "feishu-vc",
        api: "ui:openExternalUrl",
        payload: { url: "feishu://applink.feishu.cn/client/vc/join" },
      }),
    })
    expect(invoke).toHaveBeenCalledWith("plugin_api_invoke", {
      request: expect.objectContaining({
        pluginId: "feishu-vc",
        api: "ui:openExternalUrl",
        payload: {
          url: "feishu://applink.feishu.cn/client/vc/join",
          remoteHostAllowedSchemes: ["https", "feishu"],
        },
      }),
    })

    // Remote denial must fail closed and never invoke local desktop opener.
    jest.mocked(invoke).mockClear()
    remoteCall.mockResolvedValueOnce({
      success: false,
      error: { code: "PERMISSION_DENIED", message: "plugin is disabled on remote host" },
    })
    await expect(
      openPluginExternalUrl("feishu://applink.feishu.cn/client/vc/join", {
        pluginId: "feishu-vc",
        allowedSchemes: ["feishu"],
      })
    ).rejects.toThrow("plugin is disabled on remote host")
    expect(invoke).not.toHaveBeenCalled()
  })
})
