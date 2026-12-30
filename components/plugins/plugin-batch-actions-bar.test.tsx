/**
 * @jest-environment jsdom
 */

import { act, render, screen, fireEvent, waitFor } from "@testing-library/react"
import type { PluginRow } from "@/lib/db/plugin-types"

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, vars?: Record<string, unknown>) => {
    if (vars && typeof vars.count === "number") return `${key}:${vars.count}`
    if (vars) return `${key}:${JSON.stringify(vars)}`
    return key
  },
}))

const mockProfile = jest.fn(() => "tauri")
jest.mock("@/hooks/plugins/use-plugin-runtime-profile", () => ({
  usePluginRuntimeProfile: () => mockProfile(),
}))

const setPluginEnabledForHostMock = jest.fn(
  async (
    _id: string,
    _enabled: boolean
  ): Promise<{ ok: boolean; queued: boolean; waitingForService?: boolean; error?: string }> => ({
    ok: true,
    queued: false,
  })
)
const baseRows: PluginRow[] = [
  {
    id: "a",
    name: "A",
    version: "1.0.0",
    status: "enabled",
    source: "marketplace",
    type: "frontend",
    enabled: true,
    capabilities: [],
    path: "/",
    manifest: { id: "a" },
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "b",
    name: "B",
    version: "1.0.0",
    status: "enabled",
    source: "marketplace",
    type: "frontend",
    enabled: true,
    capabilities: [],
    path: "/",
    manifest: { id: "b" },
    createdAt: 1,
    updatedAt: 1,
  },
]
let mockRows: PluginRow[]
const mockRowSubscribers = new Set<() => void>()

function publishRows(rows: PluginRow[]) {
  mockRows = rows
  for (const notify of mockRowSubscribers) notify()
}

jest.mock("@/hooks/plugins/use-cogsets", () => ({
  ...jest.requireActual("@/hooks/plugins/use-cogsets"),
  usePluginCogsetMembership: () => null,
}))

jest.mock("dexie-react-hooks", () => {
  const { useSyncExternalStore } = jest.requireActual<typeof import("react")>("react")
  const subscribe = (notify: () => void) => {
    mockRowSubscribers.add(notify)
    return () => {
      mockRowSubscribers.delete(notify)
    }
  }
  return { useLiveQuery: () => useSyncExternalStore(subscribe, () => mockRows) }
})

jest.mock("@/lib/db/plugins", () => ({
  listPlugins: jest.fn(() => Promise.resolve(mockRows)),
}))

jest.mock("@/lib/plugin/core/set-plugin-enabled-for-host", () => ({
  setPluginEnabledForHost: (id: string, enabled: boolean) =>
    setPluginEnabledForHostMock(id, enabled),
  isMirroredPluginClient: () => false,
}))

const toastMock = jest.fn()
const toastSuccess = jest.fn()
const toastError = jest.fn()
const toastWarning = jest.fn()
const toastMessage = jest.fn()
jest.mock("sonner", () => ({
  toast: Object.assign((...args: unknown[]) => toastMock(...args), {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
    warning: (...args: unknown[]) => toastWarning(...args),
    message: (...args: unknown[]) => toastMessage(...args),
  }),
}))

const checkForUpdatesMock = jest.fn(async (_ids?: string[]) => [
  { pluginId: "a", latestVersion: "2.0.0" },
])
const installUpdateMock = jest.fn(
  async (
    _id: string,
    _v: string
  ): Promise<{
    success: boolean
    error?: string
    requiresRestart?: boolean
    missingPrograms?: Array<{ name: string; anyOf?: string }>
    rollback?: { attempted: boolean; succeeded: boolean }
    reviewRequired?: Record<string, unknown>
  }> => ({
    success: true,
    error: undefined,
  })
)
jest.mock("@/lib/plugin/lifecycle/updater", () => ({
  getPluginUpdater: () => ({
    checkForUpdatesDetailed: async (ids?: string[]) => ({
      updates: await checkForUpdatesMock(ids),
      failedIds: new Set(),
      missingIds: new Set(),
    }),
    installUpdate: (id: string, v: string) => installUpdateMock(id, v),
  }),
}))

import { PluginBatchActionsBar } from "./plugin-batch-actions-bar"
import { DEFAULT_PLUGIN_FILTERS, usePluginsStore } from "@/stores/plugins"
import { COMPACT_ABOVE_TAB_BAR_BOTTOM } from "@/lib/shell/compact-shell"
import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"
import { setActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import {
  activatePluginRuntimeAccount,
  blockPluginRuntimeAccount,
} from "@/lib/plugin/security/account-runtime-gate"

beforeEach(() => {
  setPluginEnabledForHostMock.mockClear()
  setPluginEnabledForHostMock.mockImplementation(async () => ({ ok: true, queued: false }))
  mockProfile.mockReturnValue("tauri")
  toastMock.mockClear()
  toastSuccess.mockClear()
  toastError.mockClear()
  toastWarning.mockClear()
  toastMessage.mockClear()
  mockRows = baseRows.map((row) => ({ ...row, manifest: { ...row.manifest } }))
  checkForUpdatesMock.mockClear()
  installUpdateMock.mockClear()
  installUpdateMock.mockResolvedValue({ success: true, error: undefined })
  usePluginsStore.setState({
    activeSection: "library",
    filters: DEFAULT_PLUGIN_FILTERS,
    selection: new Set(["a", "b"]),
    deleteTarget: null,
    deleteQueue: [],
  })
})

describe("PluginBatchActionsBar", () => {
  it("does not offer a forced update for a bundled row with a leftover badge", () => {
    mockRows[0].source = "builtin"
    mockRows[0].manifest = { id: "a", updateAvailable: true }
    render(<PluginBatchActionsBar />)
    expect(screen.queryByRole("button", { name: /updateAll/ })).not.toBeInTheDocument()
  })
  it.each(["disable", "update"])(
    "continues a %s batch when live rows hide a completed item",
    async (action) => {
      const ids = ["a", "b", "c"]
      const updating = action === "update"
      mockRows = ids.map((id) => ({
        ...baseRows[0],
        id,
        name: id.toUpperCase(),
        manifest: { id, updateAvailable: true },
      }))
      const panel = usePluginsStore.getState()
      panel.selectAll(ids)
      panel.setFilters(updating ? { hasUpdate: true } : { statuses: ["enabled"] })
      const second = Promise.withResolvers<{ ok: true; queued: false; success: true }>()
      const receipt = { ok: true, queued: false, success: true } as const
      const dispatch = updating ? installUpdateMock : setPluginEnabledForHostMock
      dispatch.mockResolvedValueOnce(receipt).mockReturnValueOnce(second.promise)
      if (updating)
        checkForUpdatesMock.mockResolvedValueOnce(
          ids.map((pluginId) => ({ pluginId, latestVersion: "2.0.0" }))
        )
      render(<PluginBatchActionsBar />)
      fireEvent.click(screen.getByRole("button", { name: updating ? "updateAll:3" : "disableAll" }))
      await waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2))
      act(() =>
        publishRows(
          mockRows.map((row) =>
            row.id === "a"
              ? { ...row, enabled: false, manifest: { id: "a", updateAvailable: false } }
              : row
          )
        )
      )
      expect([...usePluginsStore.getState().selection]).toEqual(["b", "c"])
      const busy = screen
        .getByRole("button", { name: updating ? "updateAll:2" : "disableAll" })
        .hasAttribute("disabled")
      await act(async () => second.resolve(receipt))
      expect(dispatch.mock.calls.map(([id]) => id)).toEqual(ids)
      expect(busy).toBe(true)
      expect(updating ? toastMock : toastSuccess).toHaveBeenCalledTimes(1)
    }
  )

  it("skips an unprocessed hidden row and continues with remaining visible rows", async () => {
    const ids = ["a", "b", "c"]
    mockRows = ids.map((id) => ({ ...baseRows[0], id, name: id.toUpperCase(), manifest: { id } }))
    const panel = usePluginsStore.getState()
    panel.selectAll(ids)
    panel.setFilters({ statuses: ["enabled"] })
    const first = Promise.withResolvers<{ ok: true; queued: false }>()
    setPluginEnabledForHostMock.mockReturnValueOnce(first.promise)
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByText("disableAll"))
    act(() =>
      publishRows(mockRows.map((row) => (row.id === "b" ? { ...row, enabled: false } : row)))
    )
    await act(async () => first.resolve({ ok: true, queued: false }))
    expect(setPluginEnabledForHostMock.mock.calls.map(([id]) => id)).toEqual(["a", "c"])
    expect(toastSuccess).toHaveBeenCalledWith(expect.stringContaining('"skipped":1'))
  })

  it("treats an explicit new selection of the same ids as a different batch", async () => {
    const first = Promise.withResolvers<{ ok: true; queued: false }>()
    setPluginEnabledForHostMock.mockReturnValueOnce(first.promise)
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByText("disableAll"))
    act(() => usePluginsStore.getState().selectAll(["a", "b"]))
    await act(async () => first.resolve({ ok: true, queued: false }))
    expect(setPluginEnabledForHostMock).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("button", { name: "disableAll" })).toBeEnabled()
    expect(toastSuccess).not.toHaveBeenCalled()
  })
  it.each(["switch", "return", "unmount"])(
    "stops at the pending toggle after %s",
    async (change) => {
      setActiveRuntimeTargetContext("acct_batch", "host-a")
      usePluginsStore.getState().selectAll(["a", "b"])
      const pending = Promise.withResolvers<{ ok: boolean; queued: boolean }>()
      setPluginEnabledForHostMock.mockReturnValueOnce(pending.promise)
      const view = render(<PluginBatchActionsBar />)
      fireEvent.click(screen.getByText("disableAll"))
      expect(setPluginEnabledForHostMock).toHaveBeenCalledTimes(1)
      let replacementEnabled = false
      if (change === "unmount") view.unmount()
      else {
        act(() => {
          setActiveRuntimeTargetContext("acct_batch", "host-b")
          if (change === "return") setActiveRuntimeTargetContext("acct_batch", "host-a")
          usePluginsStore.getState().selectAll(["b"])
        })
        replacementEnabled = !screen.getByTestId("plugin-batch-toggle").hasAttribute("disabled")
      }
      await act(async () => pending.resolve({ ok: true, queued: false }))
      expect(setPluginEnabledForHostMock).toHaveBeenCalledTimes(1)
      expect(toastSuccess).not.toHaveBeenCalled()
      if (change !== "unmount") {
        expect([...usePluginsStore.getState().selection]).toEqual(["b"])
        expect(replacementEnabled).toBe(true)
      }
    }
  )

  it("drops an update check completed after a Host transition", async () => {
    mockRows[0].manifest = { id: "a", updateAvailable: true }
    const pending = Promise.withResolvers<{ pluginId: string; latestVersion: string }[]>()
    checkForUpdatesMock.mockReturnValueOnce(pending.promise)
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByRole("button", { name: "updateAll:1" }))
    await waitFor(() => expect(checkForUpdatesMock).toHaveBeenCalledTimes(1))
    await act(async () => {
      await runRuntimeTargetTransition(async () => {})
      pending.resolve([{ pluginId: "a", latestVersion: "2.0.0" }])
    })
    expect(installUpdateMock).not.toHaveBeenCalled()
    expect(toastMock).not.toHaveBeenCalled()
  })

  it("stops before another install when the first outlives its selection", async () => {
    const updates = mockRows.map(({ id }) => ({ pluginId: id, latestVersion: "2.0.0" }))
    for (const row of mockRows) row.manifest = { id: row.id, updateAvailable: true }
    checkForUpdatesMock.mockResolvedValueOnce(updates)
    const pending = Promise.withResolvers<{ success: boolean }>()
    installUpdateMock.mockReturnValueOnce(pending.promise)
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByRole("button", { name: "updateAll:2" }))
    await waitFor(() => expect(installUpdateMock).toHaveBeenCalled())
    await act(async () => {
      await runRuntimeTargetTransition(async () => {})
      pending.resolve({ success: true })
    })
    expect(installUpdateMock).toHaveBeenCalledTimes(1)
    expect(toastMock).not.toHaveBeenCalled()
  })

  it("only installs checked releases for selected updatable rows", async () => {
    mockRows[0].manifest = { id: "a", updateAvailable: true }
    checkForUpdatesMock.mockResolvedValueOnce([
      { pluginId: "b", latestVersion: "2.0.0" },
      { pluginId: "a", latestVersion: "2.0.0" },
    ])
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByRole("button", { name: "updateAll:1" }))
    await waitFor(() => expect(toastMock).toHaveBeenCalled())
    expect(installUpdateMock.mock.calls).toEqual([["a", "2.0.0"]])
  })
  it("stops toggling after the original account is unlocked again", async () => {
    setActiveRuntimeTargetContext("acct_batch", "host-a")
    activatePluginRuntimeAccount("acct_batch")
    usePluginsStore.getState().selectAll(["a", "b"])
    const pending = Promise.withResolvers<{ ok: boolean; queued: boolean }>()
    setPluginEnabledForHostMock.mockReturnValueOnce(pending.promise)
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByText("disableAll"))
    await act(async () => {
      blockPluginRuntimeAccount()
      activatePluginRuntimeAccount("acct_batch")
      pending.resolve({ ok: true, queued: false })
    })
    expect(setPluginEnabledForHostMock).toHaveBeenCalledTimes(1)
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(usePluginsStore.getState().selection.size).toBe(0)
  })
  it("counts and names plugins waiting for services separately", async () => {
    mockRows[0].enabled = false
    setPluginEnabledForHostMock.mockResolvedValueOnce({
      ok: true,
      queued: false,
      waitingForService: true,
    })
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByText("enableAll"))
    await waitFor(() =>
      expect(toastWarning).toHaveBeenCalledWith(
        'toggleResult:{"applied":1,"queued":0,"waiting":1,"failed":0,"skipped":0}',
        expect.objectContaining({ description: expect.stringContaining("A") })
      )
    )
  })
  it("names the programs that an updated plugin still needs", async () => {
    mockRows[0].manifest = { id: "a", updateAvailable: true }
    installUpdateMock.mockResolvedValueOnce({
      success: true,
      missingPrograms: [
        { name: "docker", anyOf: "engine" },
        { name: "podman", anyOf: "engine" },
      ],
    })
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByRole("button", { name: "updateAll:1" }))
    await waitFor(() =>
      expect(toastWarning).toHaveBeenCalledWith(
        'programsMissing:{"name":"a","programs":"docker or podman"}'
      )
    )
  })
  it("names the update requiring recovery in batch results", async () => {
    mockRows[0].manifest = { id: "a", updateAvailable: true }
    installUpdateMock.mockResolvedValueOnce({
      success: false,
      requiresRestart: true,
      rollback: { attempted: true, succeeded: false },
    })
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByRole("button", { name: "updateAll:1" }))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(toastError.mock.calls[0][1].description).toMatch(/recoveryRequired.*a/)
    expect(toastError.mock.calls[0][1].description).toMatch(/restartRequired.*a/)
  })
  it("returns null when selection is empty", () => {
    usePluginsStore.setState({ selection: new Set() })
    const { container } = render(<PluginBatchActionsBar />)
    expect(container.firstChild).toBeNull()
  })

  it("renders the selected count", () => {
    render(<PluginBatchActionsBar />)
    expect(screen.getByText(/selected:2/)).toBeInTheDocument()
  })

  it("offers disable-all when the selection consists of running or waiting automatic plugins", async () => {
    for (const row of mockRows) {
      row.enabled = false
      row.lifecycle = {
        intent: "auto",
        actual: row.id === "a" ? "active" : "waiting",
        revision: 3,
        updatedAt: 4,
      }
    }
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByText("disableAll"))
    await waitFor(() => expect(setPluginEnabledForHostMock).toHaveBeenCalledTimes(2))
    expect(setPluginEnabledForHostMock).toHaveBeenCalledWith("a", false)
    expect(setPluginEnabledForHostMock).toHaveBeenCalledWith("b", false)
  })

  it("disable-all toggles every selected row, one at a time", async () => {
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByText("disableAll"))

    // Sequential by design: each toggle now runs a real activation, and
    // `withLifecycleLock` serializes them anyway — so only the first has fired
    // synchronously and the rest need the microtask queue to drain.
    expect(setPluginEnabledForHostMock).toHaveBeenCalledTimes(1)

    await waitFor(() => expect(setPluginEnabledForHostMock).toHaveBeenCalledTimes(2))
    expect(setPluginEnabledForHostMock).toHaveBeenCalledWith("a", false)
    expect(setPluginEnabledForHostMock).toHaveBeenCalledWith("b", false)
  })

  it("reports one summary toast once the whole batch settles", async () => {
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByText("disableAll"))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1))
    expect(toastSuccess.mock.calls[0][0]).toBe(
      'toggleResult:{"applied":2,"queued":0,"waiting":0,"failed":0,"skipped":0}'
    )
  })

  it("aggregates failures by name instead of dropping them", async () => {
    setPluginEnabledForHostMock.mockImplementation(async (id: string) =>
      id === "b" ? { ok: false, queued: false, error: "boom" } : { ok: true, queued: false }
    )
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByText("disableAll"))
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError.mock.calls[0][0]).toBe(
      'toggleResult:{"applied":1,"queued":0,"waiting":0,"failed":1,"skipped":0}'
    )
    expect(toastError.mock.calls[0][1].description).toBe('toggleFailedNames:{"names":"B"}')
  })

  it("disables the bar while the batch runs", async () => {
    let release!: () => void
    setPluginEnabledForHostMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ ok: true, queued: false })
        })
    )
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByTestId("plugin-batch-toggle"))
    await waitFor(() => expect(screen.getByTestId("plugin-batch-toggle")).toBeDisabled())
    expect(screen.getByLabelText("uninstall")).toBeDisabled()
    expect(screen.getByLabelText("clearSelection")).toBeDisabled()
    expect(screen.getByRole("region", { name: "ariaLabel" })).toHaveAttribute("aria-busy", "true")
    release()
    await waitFor(() => expect(setPluginEnabledForHostMock).toHaveBeenCalledTimes(2))
    release()
    await waitFor(() => expect(screen.getByTestId("plugin-batch-toggle")).not.toBeDisabled())
  })

  it("skips plugins this host cannot run when enabling, and says so", async () => {
    mockProfile.mockReturnValue("browser")
    mockRows[0].enabled = false
    mockRows[1].enabled = false
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByText("enableAll"))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1))
    expect(setPluginEnabledForHostMock).not.toHaveBeenCalled()
    expect(toastSuccess.mock.calls[0][0]).toBe(
      'toggleResult:{"applied":0,"queued":0,"waiting":0,"failed":0,"skipped":2}'
    )
  })

  it("leaves built-ins out of a batch uninstall", () => {
    mockRows[0].source = "builtin"
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByLabelText("uninstall"))
    const state = usePluginsStore.getState()
    expect(state.deleteTarget).toEqual({ pluginId: "b", name: "B" })
    expect(state.deleteQueue).toEqual([])
    expect(toastMessage).toHaveBeenCalledWith("uninstallSkipped:1")
  })

  it("clear-selection button empties the selection", () => {
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByLabelText("clearSelection"))
    expect(usePluginsStore.getState().selection.size).toBe(0)
  })

  it("hides secondary labels behind hidden sm:inline on narrow viewports", () => {
    render(<PluginBatchActionsBar />)
    const disableLabel = screen.getByText("disableAll")
    const uninstallLabel = screen.getByText("uninstall")
    for (const label of [disableLabel, uninstallLabel]) {
      expect(label.className).toContain("hidden")
      expect(label.className).toContain("sm:inline")
    }
  })

  it("does not render the legacy refresh button", () => {
    render(<PluginBatchActionsBar />)
    expect(screen.queryByText("refresh")).not.toBeInTheDocument()
  })

  it("Uninstall enqueues every selected plugin into the delete queue", () => {
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByLabelText("uninstall"))
    const state = usePluginsStore.getState()
    // Head of the queue lands in deleteTarget, the rest stays in deleteQueue.
    expect(state.deleteTarget).toEqual({ pluginId: "a", name: "A" })
    expect(state.deleteQueue).toEqual([{ pluginId: "b", name: "B" }])
  })

  it("hides the update button when no selected plugin has an update", () => {
    render(<PluginBatchActionsBar />)
    expect(screen.queryByLabelText(/updateAll/)).not.toBeInTheDocument()
  })

  it("counts a fulfilled refusal as failed and shows its error (U22)", async () => {
    mockRows[0].manifest = { id: "a", updateAvailable: true }
    installUpdateMock.mockResolvedValueOnce({ success: false, error: "Restart required" })
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByRole("button", { name: "updateAll:1" }))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('updateResult:{"ok":0,"failed":1}', {
        description: "a · Restart required",
      })
    )
  })

  it("warns separately when a batch update requires scope review (A11)", async () => {
    mockRows[0].manifest = { id: "a", updateAvailable: true }
    installUpdateMock.mockResolvedValueOnce({
      success: false,
      error: "PLUGIN_UPDATE_PERMISSION_REVIEW_REQUIRED: shellCommands",
      reviewRequired: {
        pluginId: "a",
        targetVersion: "2.0.0",
        widenedScopes: ["shellCommands"],
        details: {
          permissions: [],
          networkAccess: false,
          shellCommands: ["curl"],
          readPaths: [],
          writePaths: [],
          wasmPreopens: [],
        },
        approvalKey: "k1",
      },
    })
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByRole("button", { name: "updateAll:1" }))
    await waitFor(() => expect(toastWarning).toHaveBeenCalledWith("updateNeedsReview:1"))
    expect(toastError).not.toHaveBeenCalled()
  })

  it("shows the update button and applies updates to updatable selected plugins", async () => {
    mockRows[0].manifest = { id: "a", updateAvailable: true }
    render(<PluginBatchActionsBar />)
    const btn = screen.getByLabelText("updateAll:1")
    fireEvent.click(btn)
    await waitFor(() => expect(installUpdateMock).toHaveBeenCalledWith("a", "2.0.0"))
    expect(checkForUpdatesMock).toHaveBeenCalledWith(["a"])
    expect(toastMock).toHaveBeenCalled()
  })

  describe("only what is visible", () => {
    // "A" survives a query for "a"; "B" does not (ids, names and manifests
    // are single letters, so the query is unambiguous).
    const filterToA = () =>
      usePluginsStore.setState({ filters: { ...DEFAULT_PLUGIN_FILTERS, query: "a" } })

    it("counts and acts on selected rows the filter still shows", async () => {
      filterToA()
      render(<PluginBatchActionsBar />)
      expect(screen.getByText(/selected:1/)).toBeInTheDocument()
      fireEvent.click(screen.getByTestId("plugin-batch-toggle"))
      await waitFor(() => expect(toastSuccess).toHaveBeenCalled())
      expect(setPluginEnabledForHostMock.mock.calls.map(([id]) => id)).toEqual(["a"])
    })

    it("never queues a hidden plugin for uninstall", () => {
      filterToA()
      render(<PluginBatchActionsBar />)
      fireEvent.click(screen.getByLabelText("uninstall"))
      const state = usePluginsStore.getState()
      expect(state.deleteTarget?.pluginId).toBe("a")
      expect(state.deleteQueue).toEqual([])
    })

    it("prunes the selection to the visible set when the filter changes", async () => {
      render(<PluginBatchActionsBar />)
      expect(usePluginsStore.getState().selection.size).toBe(2)
      act(() => filterToA())
      await waitFor(() => expect([...usePluginsStore.getState().selection]).toEqual(["a"]))
      // Clearing the filter does not resurrect what was pruned.
      act(() => usePluginsStore.setState({ filters: DEFAULT_PLUGIN_FILTERS }))
      expect(screen.getByText(/selected:1/)).toBeInTheDocument()
    })

    it("renders nothing when every selected plugin is filtered out", () => {
      usePluginsStore.setState({ filters: { ...DEFAULT_PLUGIN_FILTERS, query: "zzz" } })
      const { container } = render(<PluginBatchActionsBar />)
      expect(container.firstChild).toBeNull()
    })

    it("steps aside outside the Library without dropping the selection", () => {
      usePluginsStore.setState({ activeSection: "discover" })
      const { container } = render(<PluginBatchActionsBar />)
      expect(container.firstChild).toBeNull()
      expect(usePluginsStore.getState().selection.size).toBe(2)
    })
  })

  it("Clear-selection drops any pending delete queue", () => {
    usePluginsStore.setState({
      selection: new Set(["a"]),
      deleteQueue: [{ pluginId: "b", name: "B" }],
    })
    render(<PluginBatchActionsBar />)
    fireEvent.click(screen.getByLabelText("clearSelection"))
    expect(usePluginsStore.getState().deleteQueue).toEqual([])
    expect(usePluginsStore.getState().selection.size).toBe(0)
  })

  /**
   * The bar is `fixed`, and the two shells that mount it disagree about what
   * is at the bottom of the viewport: `PluginPanel` has nothing there,
   * `PluginsMobileBody` has `MobileTabBar`. The offset is therefore the
   * caller's to state, and the merge has to actually REPLACE the default —
   * two `bottom-*` utilities both present would be decided by stylesheet
   * order, not by the caller.
   */
  describe("bottom offset", () => {
    const bar = () => screen.getByRole("region", { name: "ariaLabel" })

    it("clears only the safe area by default, for the shell with no tab bar", () => {
      render(<PluginBatchActionsBar />)
      expect(bar().className).toContain("bottom-[max(1rem,env(safe-area-inset-bottom))]")
    })

    it("takes the caller's lift instead of the default, not alongside it", () => {
      render(<PluginBatchActionsBar className={COMPACT_ABOVE_TAB_BAR_BOTTOM} />)
      expect(bar().className).toContain(COMPACT_ABOVE_TAB_BAR_BOTTOM)
      expect(bar().className).not.toContain("bottom-[max(1rem,env(safe-area-inset-bottom))]")
    })

    it("keeps the rest of the floating-bar geometry when a class is passed", () => {
      render(<PluginBatchActionsBar className={COMPACT_ABOVE_TAB_BAR_BOTTOM} />)
      for (const cls of ["fixed", "left-1/2", "-translate-x-1/2", "z-30"]) {
        expect(bar().className).toContain(cls)
      }
    })
  })
})
