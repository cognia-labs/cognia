/** @jest-environment jsdom */

import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import enMessages from "@/i18n/messages/en.json"
import type { PluginRuntimeLogEntry } from "@/lib/plugin/devtools/runtime-log-stream"
import { usePluginsStore } from "@/stores/plugins"
import { useDevProjectStore } from "@/stores/plugins/dev-project-store"
import { usePluginDevSessionStore } from "@/stores/plugins/plugin-dev-session-store"
import { DesktopActiveWorkError } from "@/lib/tauri/updater"
import { WASM_LOG_DRAIN_FAILURE_KIND } from "@/lib/plugin/wasm-bridge/log-buffer"

const mockStatus = jest.fn()
jest.mock("@/hooks/plugins/use-cognia-cli-status", () => ({
  useCogniaCliStatus: () => mockStatus(),
}))
jest.mock("./cognia-cli-status-card", () => ({
  CogniaCliStatusCard: () => <div data-testid="cli-status" />,
}))
jest.mock("./cognia-cli-launcher", () => ({
  CogniaCliLauncher: () => <div data-testid="cli-launcher" />,
}))
jest.mock("./hot-reload-diagnostics", () => ({
  HotReloadDiagnostics: () => <div data-testid="hot-reload" />,
}))
jest.mock("./plugin-watch-card", () => ({
  PluginWatchCard: () => <div data-testid="watch-card" />,
}))

const terminalWrite = jest.fn().mockResolvedValue(undefined)
let mockLiveSession: { isExited: boolean; write: typeof terminalWrite } | undefined
jest.mock("@/lib/terminal/session-registry", () => ({
  getLiveSession: () => mockLiveSession,
}))
const mockLaunchCognia = jest.fn()
jest.mock("@/lib/terminal/run-cognia", () => ({
  launchCognia: (...args: unknown[]) => mockLaunchCognia(...args),
}))
const mockToastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => mockToastError(...args) } }))

const relaunchAppMock = jest.fn(async (_options?: unknown) => {})
jest.mock("@/lib/tauri/updater", () => ({
  ...jest.requireActual("@/lib/tauri/updater"),
  relaunchApp: (options: unknown) => relaunchAppMock(options),
}))
const mockGetLogs = jest.fn()
const mockOnLog = jest.fn()
jest.mock("@/lib/plugin/devtools/runtime-log-stream", () => ({
  ...jest.requireActual("@/lib/plugin/devtools/runtime-log-stream"),
  getPluginRuntimeLogs: (...args: unknown[]) => mockGetLogs(...args),
  subscribePluginRuntimeLogs: (...args: unknown[]) => mockOnLog(...args),
  clearPluginRuntimeLogs: jest.fn(),
}))
const setPanelOpen = jest.fn()
const setActiveSession = jest.fn()
jest.mock("@/stores/terminal/terminal-store", () => ({
  useTerminalStore: { getState: () => ({ sessions: {}, setPanelOpen, setActiveSession }) },
}))

import { filterRuntimeLogs, PluginDevSessionWorkbench } from "./plugin-dev-session-workbench"

function renderWorkbench() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <PluginDevSessionWorkbench />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  jest.restoreAllMocks()
  jest.clearAllMocks()
  mockLiveSession = { isExited: false, write: terminalWrite }
  mockGetLogs.mockReturnValue([])
  mockOnLog.mockReturnValue(jest.fn())
  usePluginDevSessionStore.getState().clear()
  useDevProjectStore.getState().clearProject()
  usePluginsStore.setState({ devtoolsView: "session" })
  mockStatus.mockReturnValue({ supported: true })
  relaunchAppMock.mockReset().mockResolvedValue(undefined)
})

describe("PluginDevSessionWorkbench", () => {
  it("shows generation and artifact proof only for a verified active attempt", () => {
    usePluginDevSessionStore.getState().recordReloadResult({
      schemaVersion: 1,
      ok: true,
      outcome: "activated",
      stage: "verify",
      sessionId: "session-a",
      attempt: 3,
      pluginId: "demo.plugin",
      pluginType: "frontend",
      activationProof: {
        previousGeneration: 2,
        generation: 3,
        actualState: "active",
        packageVersion: "1.2.0",
        artifactRevision: "sha256:abc",
        reloadMode: "hot",
      },
    })
    renderWorkbench()
    expect(screen.getByTestId("dev-session-activation-proof")).toHaveTextContent("Generation 3")
    expect(screen.getByTestId("dev-session-activation-proof")).toHaveTextContent("sha256:abc")
  })

  it("shows terminal actions only for an App-launched session and sends one interrupt", async () => {
    usePluginDevSessionStore.getState().attachTerminal("session-app", "terminal-1")
    renderWorkbench()
    expect(screen.getByTestId("dev-session-terminal-actions")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Stop" }))
    expect(terminalWrite).toHaveBeenCalledTimes(1)
    expect(terminalWrite).toHaveBeenCalledWith("\u0003")

    await userEvent.click(screen.getByRole("button", { name: "Open terminal" }))
    expect(setPanelOpen).toHaveBeenCalledWith(true)
    expect(setActiveSession).toHaveBeenCalledWith(null, "terminal-1")
  })

  it("reports an unavailable App terminal instead of claiming it stopped", async () => {
    mockLiveSession = undefined
    usePluginDevSessionStore.getState().attachTerminal("session-app", "terminal-1")
    renderWorkbench()

    await userEvent.click(screen.getByRole("button", { name: "Stop" }))

    expect(mockToastError).toHaveBeenCalledWith(
      enMessages.plugins.devSession.actions.terminalUnavailable
    )
    expect(terminalWrite).not.toHaveBeenCalled()
  })

  it("restarts an App session with a new correlated CLI session", async () => {
    useDevProjectStore.getState().setProject("/tmp/demo", "Demo")
    usePluginDevSessionStore.getState().attachTerminal("session-app", "terminal-1")
    mockLaunchCognia.mockResolvedValue({ kind: "launched", sessionId: "terminal-2" })
    jest.spyOn(crypto, "randomUUID").mockReturnValue("550e8400-e29b-41d4-a716-446655440000")
    renderWorkbench()

    await userEvent.click(screen.getByRole("button", { name: "Restart" }))

    expect(terminalWrite).toHaveBeenCalledWith("\u0003")
    expect(mockLaunchCognia).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "plugin dev --session-id 550e8400-e29b-41d4-a716-446655440000",
        cwd: "/tmp/demo",
      })
    )
    expect(usePluginDevSessionStore.getState().sessions[0]).toEqual(
      expect.objectContaining({
        id: "550e8400-e29b-41d4-a716-446655440000",
        terminalSessionId: "terminal-2",
      })
    )
  })

  it.each([
    [{ kind: "denied" }, enMessages.plugins.devSession.actions.launchDenied],
    [
      { kind: "error", message: "missing binary" },
      enMessages.plugins.devSession.actions.launchFailed.replace("{message}", "missing binary"),
    ],
  ])("shows a restart launch failure for %o", async (outcome, expectedMessage) => {
    useDevProjectStore.getState().setProject("/tmp/demo", "Demo")
    usePluginDevSessionStore.getState().attachTerminal("session-app", "terminal-1")
    mockLaunchCognia.mockResolvedValue(outcome)
    renderWorkbench()

    await userEvent.click(screen.getByRole("button", { name: "Restart" }))

    expect(mockToastError).toHaveBeenCalledWith(expectedMessage)
  })

  it("does not offer terminal actions for an external CLI session", () => {
    usePluginDevSessionStore.getState().ingest({
      schemaVersion: 1,
      sessionId: "external",
      attempt: 0,
      event: "session_started",
      projectName: "External Plugin Project",
      occurredAt: new Date().toISOString(),
    })
    renderWorkbench()
    expect(screen.queryByTestId("dev-session-terminal-actions")).not.toBeInTheDocument()
    expect(screen.getByText(/External Plugin Project/)).toBeInTheDocument()
  })

  it("keeps validation available while explaining that runtime activation needs Desktop", async () => {
    mockStatus.mockReturnValue({ supported: false })
    renderWorkbench()
    expect(screen.getByTestId("dev-session-desktop-required")).toBeInTheDocument()
    expect(screen.getByTestId("plugin-dev-session-workbench")).toBeInTheDocument()
    // Validation lives in its own view; the notice takes the author there.
    await userEvent.click(screen.getByTestId("dev-session-open-validator"))
    expect(usePluginsStore.getState().devtoolsView).toBe("manifest")
  })

  // These were tab panels nested under the section; a log written by a failed
  // reload was a click away from the pipeline that showed the failure.
  it("shows the reload loop and the runtime output together, with no nested tabs", () => {
    renderWorkbench()
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument()
    expect(screen.getByTestId("hot-reload")).toBeInTheDocument()
    expect(screen.getByTestId("watch-card")).toBeInTheDocument()
    expect(screen.getByTestId("dev-session-runtime-logs")).toBeInTheDocument()
    expect(screen.getByTestId("dev-session-attempt-diagnostics")).toBeInTheDocument()
    expect(screen.getByTestId("dev-session-activity")).toHaveTextContent(
      enMessages.plugins.devSession.activity.title
    )
  })

  describe("runtime logs", () => {
    function seedFailedReload(pluginType: "frontend" | "python" | "wasm" | "vscode-extension") {
      usePluginDevSessionStore.getState().recordReloadResult({
        schemaVersion: 1,
        ok: false,
        outcome: "failed",
        stage: "verify",
        sessionId: "session-a",
        attempt: 1,
        pluginId: "demo.plugin",
        pluginType,
        error: {
          code: "activation_failed",
          message: "boom",
          action: "retry",
          retriable: true,
        },
      })
    }

    it("shows every generation, and says so, when no activation has been verified", async () => {
      // The previous behaviour was to show nothing at all without an
      // activation proof, so a plugin whose reload kept failing gave its
      // author an empty card and no output to debug it with.
      seedFailedReload("frontend")
      mockGetLogs.mockReturnValue([
        {
          id: "log-1",
          pluginId: "demo.plugin",
          runtime: "frontend",
          generation: "2",
          level: "error",
          message: "threw during activate",
          timestamp: 1,
        },
      ])
      renderWorkbench()
      expect(await screen.findByText(/threw during activate/)).toBeInTheDocument()
      expect(screen.getByTestId("runtime-logs-scope")).toHaveTextContent(
        /No activation has been verified yet/
      )
      expect(mockGetLogs).toHaveBeenCalledWith("demo.plugin", { generation: null, limit: 200 })
    })

    it("tags each line with the runtime that produced it", async () => {
      // A hybrid plugin emits from two hosts at once.
      seedFailedReload("python")
      mockGetLogs.mockReturnValue([
        {
          id: "log-1",
          pluginId: "demo.plugin",
          runtime: "python",
          generation: null,
          level: "info",
          message: "from the host",
          timestamp: 1,
        },
      ])
      renderWorkbench()
      const line = await screen.findByText(/from the host/)
      expect(line.closest("li")).toHaveAttribute("data-runtime", "python")
    })

    it("shows a wasm guest's log lines with their scope", async () => {
      seedFailedReload("wasm")
      mockGetLogs.mockReturnValue([
        {
          id: "wasm-demo.plugin-host-a-1",
          pluginId: "demo.plugin",
          runtime: "wasm",
          generation: "3",
          level: "warn",
          message: "cache miss",
          timestamp: 1,
          kind: "storage",
        },
      ])
      renderWorkbench()
      const line = await screen.findByText(/storage\s+cache miss/)
      expect(line.closest("li")).toHaveAttribute("data-runtime", "wasm")
      expect(mockGetLogs).toHaveBeenCalledWith("demo.plugin", { generation: null, limit: 200 })
    })

    it("names a failed read of the wasm host's history in the user's language", async () => {
      seedFailedReload("wasm")
      mockGetLogs.mockReturnValue([
        {
          id: "wasm-demo.plugin-drain-1",
          pluginId: "demo.plugin",
          runtime: "wasm",
          generation: null,
          level: "error",
          message: "command plugin_wasm_logs not found",
          timestamp: 1,
          kind: WASM_LOG_DRAIN_FAILURE_KIND,
        },
      ])
      renderWorkbench()
      expect(
        await screen.findByText(
          /Couldn't read the WASM host's log history: command plugin_wasm_logs/
        )
      ).toBeInTheDocument()
      expect(screen.queryByText(new RegExp(WASM_LOG_DRAIN_FAILURE_KIND))).not.toBeInTheDocument()
    })

    it("lets the author expand a logged Error's stack and extra args", async () => {
      seedFailedReload("frontend")
      mockGetLogs.mockReturnValue([
        {
          id: "log-1",
          pluginId: "demo.plugin",
          runtime: "frontend",
          generation: "2",
          level: "error",
          message: "sync failed",
          timestamp: 1,
          args: [{ name: "Error", message: "fetch failed" }, { attempt: 2 }],
          stack: "Error: fetch failed\n    at sync (plugin.js:10:5)",
        },
      ])
      renderWorkbench()
      const details = await screen.findByTestId("runtime-log-details")
      await userEvent.click(screen.getByText("Details"))
      expect(details).toHaveTextContent("at sync (plugin.js:10:5)")
      expect(details).toHaveTextContent('"attempt": 2')
    })

    it("narrows the lines to one level and says when none match", async () => {
      seedFailedReload("frontend")
      mockGetLogs.mockReturnValue([
        {
          id: "log-1",
          pluginId: "demo.plugin",
          runtime: "frontend",
          generation: "2",
          level: "error",
          message: "threw during activate",
          timestamp: 1,
        },
        {
          id: "log-2",
          pluginId: "demo.plugin",
          runtime: "frontend",
          generation: "2",
          level: "info",
          message: "booting",
          timestamp: 2,
        },
      ])
      renderWorkbench()
      expect(await screen.findByText(/booting/)).toBeInTheDocument()

      await userEvent.click(screen.getByTestId("runtime-logs-level-error"))
      expect(screen.getByText(/threw during activate/)).toBeInTheDocument()
      expect(screen.queryByText(/booting/)).not.toBeInTheDocument()

      await userEvent.click(screen.getByTestId("runtime-logs-level-debug"))
      expect(screen.getByTestId("runtime-logs-no-match")).toBeInTheDocument()

      // Clicking the active level again does not leave the filter empty.
      await userEvent.click(screen.getByTestId("runtime-logs-level-debug"))
      expect(screen.getByTestId("runtime-logs-level-debug")).toHaveAttribute("data-state", "on")
    })

    it("says nothing was logged rather than leaving the card blank", async () => {
      seedFailedReload("frontend")
      mockGetLogs.mockReturnValue([])
      renderWorkbench()
      expect(await screen.findByTestId("runtime-logs-empty")).toBeInTheDocument()
    })
  })

  it("shows attempt duration, diagnostics, and generation-filtered runtime logs", async () => {
    usePluginDevSessionStore.getState().ingest({
      schemaVersion: 1,
      sessionId: "session-a",
      attempt: 4,
      event: "build_failed",
      summary: "compile failed",
      durationMs: 321,
      occurredAt: new Date().toISOString(),
    })
    const initialLog: PluginRuntimeLogEntry = {
      id: "log-1",
      pluginId: "demo.plugin",
      runtime: "frontend",
      generation: "5",
      level: "info",
      message: "runtime ready",
      timestamp: 1,
    }
    let visible: PluginRuntimeLogEntry[] = [initialLog]
    mockGetLogs.mockImplementation(() => visible)
    let onChange: (() => void) | undefined
    mockOnLog.mockImplementation((_pluginId: string, handler: () => void) => {
      onChange = handler
      return jest.fn()
    })
    renderWorkbench()

    expect(screen.getByText("321 ms")).toBeInTheDocument()
    expect(await screen.findByText("compile failed")).toBeInTheDocument()
    act(() => {
      usePluginDevSessionStore.getState().recordReloadResult({
        schemaVersion: 1,
        ok: true,
        outcome: "activated",
        stage: "verify",
        sessionId: "session-a",
        attempt: 5,
        pluginId: "demo.plugin",
        pluginType: "frontend",
        activationProof: {
          previousGeneration: 4,
          generation: 5,
          actualState: "active",
          packageVersion: "1.0.0",
          artifactRevision: "sha256:five",
          reloadMode: "hot",
        },
      })
    })
    expect(await screen.findByText("runtime ready")).toBeInTheDocument()
    expect(mockGetLogs).toHaveBeenCalledWith("demo.plugin", { generation: 5, limit: 200 })

    act(() => {
      visible = [
        initialLog,
        { ...initialLog, id: "log-2", level: "error", message: "runtime failed" },
      ]
      onChange?.()
    })
    await waitFor(() => expect(screen.getByText(/runtime failed/)).toBeInTheDocument())
  })

  describe("restart-required", () => {
    function seedRestartRequired() {
      usePluginDevSessionStore.getState().recordReloadResult({
        schemaVersion: 1,
        ok: false,
        outcome: "restart_required",
        stage: "quiesce",
        sessionId: "session-a",
        attempt: 1,
        pluginId: "demo.plugin",
        pluginType: "frontend",
        error: {
          code: "runtime_dirty",
          message: "runtime is dirty",
          action: "Restart Cognia before retrying the development session",
          retriable: false,
        },
      })
    }

    it("offers a restart instead of only telling the user to restart", async () => {
      // `resolvePluginDevCapability` always returned this action as a string,
      // and the workbench rendered it as prose. The one thing only the app can
      // do was the one thing it did not offer.
      seedRestartRequired()
      renderWorkbench()
      await userEvent.click(screen.getByTestId("dev-session-restart-app"))
      await waitFor(() => expect(relaunchAppMock).toHaveBeenCalled())
    })

    it("asks again when work started after the restart was asked for", async () => {
      const summary = {
        activeChats: 1,
        runningTerminals: 0,
        unsavedSkillFiles: 0,
        hasActiveWork: true,
        workIds: ["chat:c1"],
      }
      relaunchAppMock.mockRejectedValueOnce(new DesktopActiveWorkError(summary))
      seedRestartRequired()
      renderWorkbench()
      await userEvent.click(screen.getByTestId("dev-session-restart-app"))
      await userEvent.click(await screen.findByTestId("desktop-update-proceed"))
      await waitFor(() =>
        expect(relaunchAppMock).toHaveBeenLastCalledWith({ confirmedActiveWork: summary })
      )
      expect(relaunchAppMock).toHaveBeenCalledTimes(2)
      expect(mockToastError).not.toHaveBeenCalled()
    })

    it("does not offer a restart for an ordinary failed attempt", () => {
      usePluginDevSessionStore.getState().recordReloadResult({
        schemaVersion: 1,
        ok: false,
        outcome: "failed",
        stage: "verify",
        sessionId: "session-a",
        attempt: 1,
        pluginId: "demo.plugin",
        pluginType: "frontend",
        error: { code: "activation_failed", message: "boom", action: "retry", retriable: true },
      })
      renderWorkbench()
      expect(screen.queryByTestId("dev-session-restart-app")).not.toBeInTheDocument()
    })

    it("re-enables the button and reports a restart that could not start", async () => {
      relaunchAppMock.mockRejectedValueOnce(new Error("process plugin unavailable"))
      seedRestartRequired()
      renderWorkbench()
      await userEvent.click(screen.getByTestId("dev-session-restart-app"))
      await waitFor(() => expect(mockToastError).toHaveBeenCalled())
      expect(screen.getByTestId("dev-session-restart-app")).not.toBeDisabled()
    })
  })
})

describe("filterRuntimeLogs", () => {
  const entry = (id: string, level: PluginRuntimeLogEntry["level"]): PluginRuntimeLogEntry => ({
    id,
    pluginId: "demo.plugin",
    runtime: "frontend",
    generation: null,
    level,
    message: id,
    timestamp: 1,
  })
  const entries = [entry("a", "error"), entry("b", "warn"), entry("c", "error")]

  it("keeps every line for all", () => {
    expect(filterRuntimeLogs(entries, "all").map((e) => e.id)).toEqual(["a", "b", "c"])
  })

  it("keeps only the chosen level, in order", () => {
    expect(filterRuntimeLogs(entries, "error").map((e) => e.id)).toEqual(["a", "c"])
    expect(filterRuntimeLogs(entries, "debug")).toEqual([])
  })
})
