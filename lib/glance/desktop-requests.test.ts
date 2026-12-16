jest.mock("@/lib/island/client", () => ({ sendIslandFocusRow: jest.fn() }))
jest.mock("@/lib/island/focus-request", () => ({ requestIslandFocus: jest.fn() }))
jest.mock("@/lib/island/projection-store", () => ({ getIslandProjection: jest.fn() }))
jest.mock("@/lib/notifications/center-request", () => ({ requestNotificationCenter: jest.fn() }))
jest.mock("@/lib/plugin/commands/registry", () => ({
  executeCommand: jest.fn(),
  getCommand: jest.fn(),
}))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn() }))
jest.mock("@/lib/tauri/fleet", () => ({
  isIslandWindowOpen: jest.fn(),
  openIslandWindow: jest.fn(),
}))
jest.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: jest.fn() }))
jest.mock("./plugin-actions", () => ({ runGlancePluginAction: jest.fn() }))
jest.mock("./start-steps", () => ({ runGlanceStartStep: jest.fn() }))
jest.mock("@/stores/chat", () => {
  const state = { setActiveSession: jest.fn() }
  return { useChatStore: { getState: () => state } }
})
jest.mock("@/stores/ui", () => {
  const state = { setSelectedGuild: jest.fn() }
  return { useUIStore: { getState: () => state } }
})

import { getCurrentWindow } from "@tauri-apps/api/window"

import { requestIslandFocus } from "@/lib/island/focus-request"
import { getIslandProjection } from "@/lib/island/projection-store"
import { requestNotificationCenter } from "@/lib/notifications/center-request"
import { executeCommand, getCommand } from "@/lib/plugin/commands/registry"
import { isTauri } from "@/lib/tauri"
import { useChatStore } from "@/stores/chat"
import { useUIStore } from "@/stores/ui"

import {
  executeDesktopGlanceRequest,
  type DesktopGlanceRequestDeps,
  type GlanceLayoutRequest,
} from "./desktop-requests"
import { runGlancePluginAction } from "./plugin-actions"
import type { GlanceRequestBody } from "./requests"
import { runGlanceStartStep } from "./start-steps"

const requestFocusMock = requestIslandFocus as jest.Mock
const projectionMock = getIslandProjection as jest.Mock
const centerMock = requestNotificationCenter as jest.Mock
const getCommandMock = getCommand as jest.Mock
const executeCommandMock = executeCommand as jest.Mock
const isTauriMock = isTauri as jest.Mock
const getCurrentWindowMock = getCurrentWindow as jest.Mock
const pluginActionMock = runGlancePluginAction as jest.Mock
const startStepMock = runGlanceStartStep as jest.Mock

function makeDeps(overrides: Partial<DesktopGlanceRequestDeps> = {}): DesktopGlanceRequestDeps {
  return {
    quota: {
      refreshAll: jest.fn(async () => {}),
      refreshOne: jest.fn(async () => true),
      enable: jest.fn(async () => true),
    },
    refreshUsage: jest.fn(async () => {}),
    usageScope: () => "cognia",
    applyLayout: jest.fn(async () => null),
    navigate: jest.fn(),
    ...overrides,
  }
}

let windowShow: jest.Mock
beforeEach(() => {
  jest.clearAllMocks()
  windowShow = jest.fn(async () => {})
  getCurrentWindowMock.mockReturnValue({ show: windowShow, setFocus: jest.fn(async () => {}) })
  isTauriMock.mockReturnValue(true)
  projectionMock.mockReturnValue(null)
  requestFocusMock.mockResolvedValue(true)
  centerMock.mockReturnValue(false)
})

describe("executeDesktopGlanceRequest", () => {
  describe("refresh", () => {
    it("refreshes quota and leaves the usage index alone for the cognia scope", async () => {
      const deps = makeDeps()
      await expect(executeDesktopGlanceRequest({ kind: "refresh" }, deps)).resolves.toBeNull()
      expect(deps.quota.refreshAll).toHaveBeenCalledTimes(1)
      expect(deps.refreshUsage).not.toHaveBeenCalled()
    })

    it("re-reads the usage index when the surface shows all tools", async () => {
      const deps = makeDeps({ usageScope: () => "all-tools" })
      await executeDesktopGlanceRequest({ kind: "refresh" }, deps)
      expect(deps.refreshUsage).toHaveBeenCalledTimes(1)
    })
  })

  describe("routes", () => {
    it("opens the island on the first row in the named state", async () => {
      projectionMock.mockReturnValue({
        rows: [
          { id: "w1", status: "working" },
          { id: "b1", status: "blocked" },
        ],
      })
      const deps = makeDeps()
      await executeDesktopGlanceRequest({ kind: "open-fleet", filter: "awaiting" }, deps)
      expect(requestFocusMock).toHaveBeenCalledWith("b1", expect.any(Object))
      expect(deps.navigate).not.toHaveBeenCalled()
    })

    it("falls back to the run history when no island opened", async () => {
      requestFocusMock.mockResolvedValue(false)
      const deps = makeDeps()
      await executeDesktopGlanceRequest({ kind: "open-fleet" }, deps)
      expect(deps.navigate).toHaveBeenCalledWith("/agent-runs")
      expect(windowShow).toHaveBeenCalledTimes(1)
    })

    it("navigates to an owner surface", async () => {
      const deps = makeDeps()
      await executeDesktopGlanceRequest({ kind: "open-owner", owner: "scheduler" }, deps)
      expect(deps.navigate).toHaveBeenCalledWith("/scheduler")
    })

    it("opens the notification center in place when one is mounted", async () => {
      centerMock.mockReturnValue(true)
      const deps = makeDeps()
      await executeDesktopGlanceRequest({ kind: "open-owner", owner: "notifications" }, deps)
      expect(deps.navigate).not.toHaveBeenCalled()
    })

    it("opens a conversation in the main chat", async () => {
      const deps = makeDeps()
      await executeDesktopGlanceRequest({ kind: "open-session", sessionId: "s-1" }, deps)
      expect(useChatStore.getState().setActiveSession).toHaveBeenCalledWith("s-1")
      expect(useUIStore.getState().setSelectedGuild).toHaveBeenCalledWith({ kind: "dm" })
      expect(deps.navigate).toHaveBeenCalledWith("/")
    })

    it("does not touch the window outside Tauri", async () => {
      isTauriMock.mockReturnValue(false)
      await executeDesktopGlanceRequest({ kind: "open-owner", owner: "pet" }, makeDeps())
      expect(getCurrentWindowMock).not.toHaveBeenCalled()
    })
  })

  describe("quota", () => {
    it("reports a failed refresh or enable with its error key", async () => {
      const deps = makeDeps({
        quota: {
          refreshAll: jest.fn(async () => {}),
          refreshOne: jest.fn(async () => false),
          enable: jest.fn(async () => false),
        },
      })
      await expect(
        executeDesktopGlanceRequest({ kind: "quota-refresh", key: "k" }, deps)
      ).resolves.toBe("errors.quotaRefresh")
      await expect(
        executeDesktopGlanceRequest(
          { kind: "quota-enable", provider: "anthropic", accountId: "a" },
          deps
        )
      ).resolves.toBe("errors.quotaEnable")
      expect(deps.quota.enable).toHaveBeenCalledWith("anthropic", "a")
    })

    it("resolves null when they work", async () => {
      const deps = makeDeps()
      await expect(
        executeDesktopGlanceRequest({ kind: "quota-refresh", key: "k" }, deps)
      ).resolves.toBeNull()
      expect(deps.quota.refreshOne).toHaveBeenCalledWith("k")
    })
  })

  describe("layout requests", () => {
    const requests: GlanceLayoutRequest[] = [
      { kind: "set-scope", scope: "workspace" },
      { kind: "set-usage-scope", scope: "all-tools" },
      { kind: "set-show-spend", showSpend: true },
      { kind: "set-activity-range", range: "1y" },
      { kind: "set-max-height", maxHeight: 400 },
      { kind: "set-width", width: "narrow" },
      { kind: "set-layout", entries: [] },
      { kind: "apply-preset", preset: "minimal" },
      { kind: "set-delegate-visible", visible: false },
      { kind: "hide-module", id: "start" },
    ]

    it.each(requests.map((r) => [r.kind, r] as const))(
      "%s goes to the surface's own layout",
      async (_kind, request) => {
        const deps = makeDeps()
        await expect(executeDesktopGlanceRequest(request, deps)).resolves.toBeNull()
        expect(deps.applyLayout).toHaveBeenCalledWith(request)
      }
    )

    it("passes back the surface's error for a setting it does not have", async () => {
      const deps = makeDeps({ applyLayout: jest.fn(async () => "errors.requestFailed") })
      await expect(
        executeDesktopGlanceRequest({ kind: "set-width", width: "wide" }, deps)
      ).resolves.toBe("errors.requestFailed")
    })
  })

  describe("actions", () => {
    it("runs a pet care command that exists", async () => {
      getCommandMock.mockReturnValue({ id: "pet.feed" })
      const body: GlanceRequestBody = { kind: "pet-care", command: "pet.feed" }
      await expect(executeDesktopGlanceRequest(body, makeDeps())).resolves.toBeNull()
      expect(executeCommandMock).toHaveBeenCalledWith("pet.feed")
    })

    it("refuses a pet care command nobody registered", async () => {
      getCommandMock.mockReturnValue(undefined)
      await expect(
        executeDesktopGlanceRequest({ kind: "pet-care", command: "pet.play" }, makeDeps())
      ).resolves.toBe("errors.commandUnavailable")
      expect(executeCommandMock).not.toHaveBeenCalled()
    })

    it("runs a plugin module's action and passes its result back", async () => {
      pluginActionMock.mockResolvedValue("errors.commandUnavailable")
      await expect(
        executeDesktopGlanceRequest(
          { kind: "plugin-action", entryId: "plugin:acme:x", actionId: "go" },
          makeDeps()
        )
      ).resolves.toBe("errors.commandUnavailable")
      expect(pluginActionMock).toHaveBeenCalledWith("plugin:acme:x", "go")
    })

    it("brings the main window forward, then takes a Get started step there", async () => {
      const order: string[] = []
      windowShow.mockImplementation(async () => {
        order.push("show")
      })
      startStepMock.mockImplementation(async () => {
        order.push("step")
        return null
      })
      const deps = makeDeps()
      await expect(
        executeDesktopGlanceRequest({ kind: "start-step", step: "schedule" }, deps)
      ).resolves.toBeNull()
      expect(startStepMock).toHaveBeenCalledWith("schedule", {
        navigate: deps.navigate,
        platform: "desktop",
      })
      expect(order).toEqual(["show", "step"])
      expect(deps.applyLayout).not.toHaveBeenCalled()
    })

    it("passes back a step whose door is not there", async () => {
      startStepMock.mockResolvedValue("errors.commandUnavailable")
      await expect(
        executeDesktopGlanceRequest({ kind: "start-step", step: "folder" }, makeDeps())
      ).resolves.toBe("errors.commandUnavailable")
    })
  })
})
