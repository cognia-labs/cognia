/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import zh from "@/i18n/messages/zh-CN.json"
import starter from "@/plugins/anthropic-skills/plugin.json"

import { PluginsPanel } from "./plugins-panel"

const mockToggleLabels = {
  en: jest.requireActual("@/i18n/messages/en/mobile/plugins.json").toggleAria,
  "zh-CN": jest.requireActual("@/i18n/messages/zh-CN/mobile/plugins.json").toggleAria,
}
let mockLocale: keyof typeof mockToggleLabels = "en"
let mockMirrored = false
jest.mock("next-intl", () => ({
  useLocale: () => mockLocale,
  useTranslations: (namespace: string) => {
    if (mockLocale === "zh-CN") {
      return (key: string, values: Record<string, string> = {}) => {
        const text = `${namespace}.${key}`
          .split(".")
          .reduce<unknown>((value, part) => (value as Record<string, unknown>)?.[part], zh)
        return typeof text === "string"
          ? text.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? name)
          : key
      }
    }
    return (key: string, args?: { name?: string }) =>
      key === "toggleAria" ? mockToggleLabels[mockLocale].replace("{name}", args?.name) : key
  },
}))

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: jest.fn(),
}))

jest.mock("@/lib/db/schema", () => {
  const plugins = {
    update: jest.fn().mockResolvedValue(undefined),
    toArray: jest.fn().mockResolvedValue([]),
  }
  return { getDb: () => ({ plugins }) }
})

jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueue: jest.fn().mockResolvedValue(undefined),
}))

jest.mock("@/lib/plugin/core/set-plugin-enabled-for-host", () => ({
  isMirroredPluginClient: () => mockMirrored,
  setPluginEnabledForHost: jest.fn().mockResolvedValue({ ok: true, queued: false }),
}))

// The switcher has its own suite; here it only has to be mounted in place.
jest.mock("@/components/plugins/cogsets/cogset-switcher", () => ({
  CogsetSwitcher: () => <div data-testid="cogset-switcher-stub" />,
}))
jest.mock("sonner", () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn(), message: jest.fn() },
}))

import { useLiveQuery } from "dexie-react-hooks"
import { getDb } from "@/lib/db/schema"
import { enqueue } from "@/lib/db/mobile-outbound-queue"
import { setPluginEnabledForHost } from "@/lib/plugin/core/set-plugin-enabled-for-host"

const useLiveQueryMock = useLiveQuery as jest.Mock
const updateMock = getDb().plugins.update as jest.Mock
const enqueueMock = enqueue as jest.Mock
const setEnabledMock = setPluginEnabledForHost as jest.Mock

beforeEach(() => {
  mockLocale = "en"
  useLiveQueryMock.mockReset()
  updateMock.mockClear()
  enqueueMock.mockClear()
  setEnabledMock.mockClear().mockResolvedValue({ ok: true, queued: false })
})

describe("PluginsPanel", () => {
  it.each([
    ["en", "Toggle"],
    ["zh-CN", "切换"],
  ] as const)(
    "keeps duplicate titles distinct across filtering and toggling in %s",
    async (locale, verb) => {
      mockLocale = locale
      const user = userEvent.setup()
      const rows = [
        { id: "alpha.reader", name: "Reader", enabled: true },
        { id: "beta.reader", name: "Reader", enabled: false },
      ]
      const { rerender } = render(<PluginsPanel rows={rows} />)
      const alpha = `${verb} Reader (alpha.reader)`
      const beta = `${verb} Reader (beta.reader)`
      expect(screen.getByRole("switch", { name: alpha })).toBeChecked()
      expect(screen.getByRole("switch", { name: beta })).not.toBeChecked()
      expect(screen.getByText("alpha.reader")).toBeVisible()
      expect(screen.getByText("beta.reader")).toBeVisible()
      await user.click(screen.getByRole("switch", { name: beta }))
      expect(setEnabledMock).toHaveBeenCalledWith("beta.reader", true)
      rerender(<PluginsPanel rows={[{ ...rows[1]!, enabled: true }]} filtered />)
      expect(screen.getByRole("switch", { name: beta })).toBeChecked()
      expect(screen.queryByRole("switch", { name: alpha })).toBeNull()
    }
  )

  it("uses the current query result and can disable an automatically running contribution in one tap", async () => {
    const user = userEvent.setup()
    useLiveQueryMock.mockReturnValue([{ id: "not-visible", enabled: false }])
    const row = {
      id: "chart",
      name: "Visualize",
      enabled: false,
      lifecycle: { intent: "auto", actual: "active" },
    } as const
    const { rerender } = render(<PluginsPanel rows={[row]} />)
    const toggle = screen.getByRole("switch", { name: /Visualize/ })
    expect(toggle).toBeChecked()
    expect(screen.queryByText("not-visible")).toBeNull()
    await user.click(toggle)
    expect(setEnabledMock).toHaveBeenCalledWith("chart", false)
    rerender(<PluginsPanel rows={[]} filtered />)
    expect(screen.queryAllByRole("switch")).toHaveLength(0)
    expect(useLiveQueryMock).not.toHaveBeenCalled()
  })

  it("renders the empty message when there are no plugins", () => {
    render(<PluginsPanel rows={[]} />)
    expect(screen.getByText("empty")).toBeInTheDocument()
    // The cogset control heads the panel even with nothing installed.
    expect(screen.getByTestId("cogset-switcher-stub")).toBeInTheDocument()
    expect(screen.queryByTestId("plugins-panel")).not.toBeInTheDocument()
  })

  it("renders a row with a version badge per installed plugin", () => {
    const rows = [
      { id: "p1", name: "Web Tools", version: "1.2.0", enabled: true },
      { id: "p2", enabled: false },
    ]
    render(<PluginsPanel rows={rows} />)
    expect(screen.getByTestId("plugins-panel")).toBeInTheDocument()
    expect(screen.getByText("Web Tools")).toBeInTheDocument()
    expect(screen.getByText("v1.2.0")).toBeInTheDocument()
    // p2 falls back to its id for the display name.
    expect(screen.getByText("p2")).toBeInTheDocument()
  })

  // This panel used to write Dexie and enqueue `plugin_set_enabled`
  // unconditionally, which is right on a paired phone and wrong on a desktop
  // or a standalone browser. Where a toggle goes is one decision, and it lives
  // in `setPluginEnabledForHost`.
  it("leaves an unsupported plugin off while allowing a stale on-switch to be cleared", async () => {
    const row = {
      id: "e2b",
      name: "E2B",
      enabled: false,
      manifest: {
        id: "e2b",
        type: "frontend",
        runtimeCompatibility: { browser: { availability: "blocked" } },
      },
    }
    const { rerender } = render(<PluginsPanel rows={[row]} />)
    expect(screen.getByRole("switch", { name: /E2B/ })).toBeDisabled()
    rerender(<PluginsPanel rows={[{ ...row, enabled: true }]} />)
    expect(screen.getByRole("switch", { name: /E2B/ })).toBeEnabled()
  })

  it("delegates a toggle to the host-aware seam", async () => {
    const rows = [{ id: "p1", name: "Web Tools", enabled: false }]
    const user = userEvent.setup()
    render(<PluginsPanel rows={rows} />)
    await user.click(screen.getByTestId("plugin-switch-p1"))
    expect(setEnabledMock).toHaveBeenCalledWith("p1", true)
    expect(updateMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it("says a toggle sent to the Host is queued, not applied", async () => {
    setEnabledMock.mockResolvedValue({ ok: true, queued: true })
    const rows = [{ id: "p1", name: "Web Tools", enabled: false }]
    const user = userEvent.setup()
    render(<PluginsPanel rows={rows} />)
    await user.click(screen.getByTestId("plugin-switch-p1"))
    const { toast } = jest.requireMock("sonner") as { toast: { message: jest.Mock } }
    expect(toast.message).toHaveBeenCalledWith("enableQueued", { description: "queuedHint" })
  })

  it("surfaces a failed toggle as a toast", async () => {
    setEnabledMock.mockResolvedValue({ ok: false, queued: false, error: "no runtime" })
    const rows = [{ id: "p1", name: "Web Tools", enabled: false }]
    const user = userEvent.setup()
    render(<PluginsPanel rows={rows} />)
    await user.click(screen.getByTestId("plugin-switch-p1"))
    const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } }
    expect(toast.error).toHaveBeenCalledWith("toggleFailed")
  })
})

describe("localized Discover plugin feedback", () => {
  beforeEach(() => {
    mockLocale = "zh-CN"
  })

  afterEach(() => {
    mockLocale = "en"
    mockMirrored = false
    __resetRuntimeSnapshotForTesting()
  })

  function showPlugin(manifest: Record<string, unknown>) {
    render(<PluginsPanel rows={[{ id: "demo", enabled: false, manifest }]} />)
    return screen.getByRole("switch", { name: "切换 demo" })
  }

  it("translates the visible title, switch and queued feedback without changing the target", async () => {
    const user = userEvent.setup()
    const rows = [{ id: starter.id, name: starter.name, enabled: false, manifest: starter }]
    const { rerender } = render(<PluginsPanel rows={rows} />)
    expect(screen.getByText("入门技能")).toBeVisible()
    expect(screen.getByText(starter.id)).toBeVisible()
    const label = `入门技能 (${starter.id})`
    setEnabledMock.mockResolvedValueOnce({ ok: true, queued: true })
    await user.click(screen.getByRole("switch", { name: `切换 ${label}` }))
    expect(setEnabledMock).toHaveBeenCalledWith(starter.id, true)
    const { toast } = jest.requireMock("sonner")
    expect(toast.message).toHaveBeenCalledWith(
      zh.plugins.lifecycleFeedback.enableQueued.replace("{name}", label),
      { description: zh.plugins.lifecycleFeedback.queuedHint }
    )
    mockLocale = "en"
    rerender(<PluginsPanel rows={rows} />)
    expect(screen.getByText(starter.name)).toBeVisible()
    expect(
      screen.getByRole("switch", { name: `Toggle ${starter.name} (${starter.id})` })
    ).not.toBeChecked()
  })

  it("explains the standalone Feishu Calendar requirement in Chinese", () => {
    const reason = "confidential-exchange-unavailable"
    const toggle = showPlugin({
      id: "feishu-calendar",
      type: "frontend",
      runtimeCompatibility: { browser: { availability: "blocked", reason } },
    })
    expect(toggle).toBeDisabled()
    expect(screen.getByText(zh.plugins.auth.runtimeSupport.reasons[reason])).toBeVisible()
    expect(screen.queryByText(reason)).toBeNull()
  })

  it("identifies the paired server when the PDF plugin requires graphics", () => {
    mockMirrored = true
    setRuntimeSnapshot({
      target: { id: "paired", kind: "companion", platform: "web" } as never,
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: [], platform: "headless" },
    })
    const reason = "PDF.js processing and preview require a browser Worker and UI shell."
    const toggle = showPlugin({
      id: "cognia-pdf",
      type: "frontend",
      runtimeCompatibility: {
        browser: { availability: "supported" },
        headless: { availability: "blocked", reason },
      },
    })
    expect(toggle).toBeDisabled()
    expect(screen.getByText(zh.plugins.compatibility.blockedOnHost.headless)).toBeVisible()
    expect(screen.queryByText(reason)).toBeNull()
    expect(screen.queryByText(zh.plugins.lifecycleFeedback.enableBlocked)).toBeNull()
  })

  it("reports an uninstalled mirror row in Chinese", async () => {
    mockMirrored = true
    setEnabledMock.mockResolvedValueOnce({ ok: false, queued: true, error: "plugin_not_installed" })
    const user = userEvent.setup()
    const toggle = showPlugin({
      id: "demo",
      runtimeCompatibility: { tauri: { availability: "supported" } },
    })
    await user.click(toggle)
    const { toast } = jest.requireMock("sonner")
    expect(toast.error).toHaveBeenCalledWith(
      zh.mobile.plugins.toggleFailed.replace("{message}", zh.plugins.errors.codes.notFound)
    )
  })
})
