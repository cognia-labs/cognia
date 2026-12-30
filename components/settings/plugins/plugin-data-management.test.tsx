import "fake-indexeddb/auto"
import React from "react"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { PluginDataManagement } from "./plugin-data-management"

// Mock useLiveQuery so we control the returned data without a real Dexie setup.
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: jest.fn(),
}))

jest.mock("@/lib/accounts/active-account-id", () => ({
  getActiveAccountId: () => "acct-a",
  subscribeAccountScopeChanged: () => () => {},
}))

jest.mock("@/lib/db/schema", () => ({
  captureDatabaseScope: () => ({ databaseEpoch: 1, isActive: () => true }),
  getDb: jest.fn(() => ({
    pluginDexieMeta: {
      toArray: jest.fn(),
      where: jest.fn(() => ({
        equals: jest.fn(() => ({ toArray: jest.fn() })),
      })),
    },
  })),
}))

jest.mock("@/hooks/plugins/use-plugin-storage-estimate", () => ({
  usePluginStorageEstimate: () => ({
    estimate: {
      tables: [
        { kind: "plugin", table: "github-delivery:events", estimatedBytes: 24 },
        { kind: "host", table: "pluginDataSnapshots", estimatedBytes: 26 },
        { kind: "host", table: "pluginAuditLog", estimatedBytes: 701 },
      ],
      unavailableTables: [],
    },
    loading: false,
  }),
}))

jest.mock("@/lib/plugin/dexie/bridge", () => ({
  clearPluginTables: jest.fn(),
}))

jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: jest.fn(() => false),
}))

// The purge must never reach the uninstall authority.
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: jest.fn(() => ({ uninstallPlugin: jest.fn() })),
}))

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}))

// Mock next-intl so we don't need a provider in unit tests.
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

import { useLiveQuery } from "dexie-react-hooks"
import { toast } from "sonner"
import { clearPluginTables } from "@/lib/plugin/dexie/bridge"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { getPluginManager } from "@/lib/plugin/core/manager"
import { getDb } from "@/lib/db/schema"
import { createStorageAPI, pluginSettingsStorageKey } from "@/lib/plugin/api/storage-api"
import { activatePluginRuntimeAccount } from "@/lib/plugin/security/account-runtime-gate"
import { installPluginRecordReader } from "@/lib/plugin/registries/plugin-liveness"

const useLiveQueryMock = useLiveQuery as jest.Mock
const clearPluginTablesMock = clearPluginTables as jest.Mock
const isMirroredMock = isMirroredPluginClient as jest.Mock

const githubMeta = {
  pluginId: "github-delivery",
  tableNames: ["github-delivery:repos", "github-delivery:events"],
  dexieVersion: 28,
  appliedAt: 1,
}

beforeEach(() => {
  jest.clearAllMocks()
  localStorage.clear()
  activatePluginRuntimeAccount("acct-a")
  installPluginRecordReader(() => ({ status: "disabled", source: "builtin" }))
  isMirroredMock.mockReturnValue(false)
})

async function confirmDelete(pluginId: string) {
  const user = userEvent.setup()
  await user.click(screen.getByTestId(`delete-data-${pluginId}`))
  const dialog = await screen.findByRole("alertdialog")
  await user.click(within(dialog).getByRole("button", { name: "deleteDialog.confirm" }))
}

describe("PluginDataManagement", () => {
  it.each([undefined, "sync-only"])(
    "offers data deletion for sync-only plugins in %s mode",
    async (pluginId) => {
      const cursors = [
        { key: "one", owner: "plugin:sync-only" },
        { key: "two", owner: "plugin:sync-only" },
        { key: "host", owner: "host" },
      ]
      const table = { toArray: async () => [] }
      jest.mocked(getDb).mockReturnValueOnce({
        pluginDexieMeta: { ...table, where: () => ({ equals: () => table }) },
        externalSyncCursors: {
          where: (field: string) => {
            expect(field).toBe("owner")
            return {
              equals: (owner: string) => ({
                toArray: async () => cursors.filter((row) => row.owner === owner),
              }),
              startsWith: (prefix: string) => ({
                toArray: async () => cursors.filter((row) => row.owner.startsWith(prefix)),
              }),
            }
          },
        },
      } as never)
      useLiveQueryMock.mockReturnValue([])
      const { unmount } = render(<PluginDataManagement pluginId={pluginId} />)
      const query = useLiveQueryMock.mock.calls[0][0]
      const rows = await query()
      expect(rows).toEqual([{ pluginId: "sync-only", tableNames: [], syncCount: 2 }])
      unmount()
      useLiveQueryMock.mockReturnValue(rows)
      clearPluginTablesMock.mockResolvedValue([])
      render(<PluginDataManagement pluginId={pluginId} />)
      expect(screen.getByText('syncCount:{"count":2}')).toBeInTheDocument()
      await confirmDelete("sync-only")
      await waitFor(() =>
        expect(clearPluginTablesMock).toHaveBeenCalledWith(expect.any(Function), "sync-only")
      )
      expect(getPluginManager).not.toHaveBeenCalled()
      expect(toast.success).toHaveBeenCalledWith('purged:{"pluginId":"sync-only"}')
    }
  )
  it("shows the all-plugins empty state when no plugins have registered tables", () => {
    useLiveQueryMock.mockReturnValue([])
    render(<PluginDataManagement />)
    expect(screen.getByText("emptyForAll")).toBeInTheDocument()
    expect(screen.queryByText("emptyForPlugin")).not.toBeInTheDocument()
  })

  it("shows the single-plugin empty state when pluginId is set but no row returns", () => {
    useLiveQueryMock.mockReturnValue([])
    render(<PluginDataManagement pluginId="github-delivery" />)
    expect(screen.getByText("emptyForPlugin")).toBeInTheDocument()
    expect(screen.queryByText("emptyForAll")).not.toBeInTheDocument()
  })

  it("renders the empty state as plain text, not a box", () => {
    useLiveQueryMock.mockReturnValue([])
    const { container } = render(<PluginDataManagement pluginId="github-delivery" />)
    expect(container.querySelector("[data-slot='card']")).toBeNull()
    expect(container.querySelector(".border-dashed")).toBeNull()
  })

  it("renders one divided row per plugin meta row (list mode) with logical table names", () => {
    useLiveQueryMock.mockReturnValue([
      githubMeta,
      {
        pluginId: "another-plugin",
        tableNames: ["another-plugin:foo"],
        dexieVersion: 28,
        appliedAt: 1,
      },
    ])
    render(<PluginDataManagement />)
    expect(screen.getByTestId("plugin-data-management-list")).toBeInTheDocument()
    expect(screen.getByText("github-delivery")).toBeInTheDocument()
    expect(screen.getByText("repos")).toHaveAttribute("title", "github-delivery:repos")
    expect(screen.getByText("events")).toBeInTheDocument()
    expect(screen.getByText("another-plugin")).toBeInTheDocument()
    expect(screen.getByText('tableCount:{"count":2}')).toBeInTheDocument()
    expect(screen.getAllByText('registeredSize:{"size":"50B"}')).toHaveLength(2)
  })

  it("uses the single-mode testid and omits the repeated plugin id", () => {
    useLiveQueryMock.mockReturnValue([githubMeta])
    render(<PluginDataManagement pluginId="github-delivery" />)
    expect(screen.getByTestId("plugin-data-management-single")).toBeInTheDocument()
    expect(screen.queryByTestId("plugin-data-management-list")).not.toBeInTheDocument()
    expect(screen.queryByText("github-delivery")).not.toBeInTheDocument()
    expect(screen.getByText("repos")).toBeInTheDocument()
  })

  it("gives the Delete data button a phone-sized hit area", () => {
    useLiveQueryMock.mockReturnValue([githubMeta])
    render(<PluginDataManagement />)
    const button = screen.getByTestId("delete-data-github-delivery")
    expect(button).toHaveTextContent("deleteButton")
    expect(button).toHaveClass("pointer-coarse:h-10")
  })

  it("asks first, then clears the tables without uninstalling the plugin", async () => {
    useLiveQueryMock.mockReturnValue([githubMeta])
    clearPluginTablesMock.mockResolvedValue(githubMeta.tableNames)
    render(<PluginDataManagement pluginId="github-delivery" />)

    await confirmDelete("github-delivery")

    await waitFor(() => expect(clearPluginTablesMock).toHaveBeenCalledTimes(1))
    expect(clearPluginTablesMock.mock.calls[0][1]).toBe("github-delivery")
    expect(getPluginManager).not.toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalledWith('purged:{"pluginId":"github-delivery"}')
  })

  it("does nothing when the confirmation is cancelled", async () => {
    useLiveQueryMock.mockReturnValue([githubMeta])
    render(<PluginDataManagement pluginId="github-delivery" />)
    const user = userEvent.setup()
    await user.click(screen.getByTestId("delete-data-github-delivery"))
    const dialog = await screen.findByRole("alertdialog")
    await user.click(within(dialog).getByRole("button", { name: "deleteDialog.cancel" }))
    expect(clearPluginTablesMock).not.toHaveBeenCalled()
  })

  it("toasts the failure with its reason instead of only logging it", async () => {
    useLiveQueryMock.mockReturnValue([githubMeta])
    clearPluginTablesMock.mockRejectedValue(new Error("QuotaExceededError"))
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {})
    render(<PluginDataManagement pluginId="github-delivery" />)

    await confirmDelete("github-delivery")

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('purgeFailed:{"pluginId":"github-delivery"}', {
        description: "QuotaExceededError",
      })
    )
    expect(toast.success).not.toHaveBeenCalled()
    // The button settles back to idle so the user can retry.
    await waitFor(() =>
      expect(screen.getByTestId("delete-data-github-delivery")).not.toBeDisabled()
    )
    consoleError.mockRestore()
  })

  it("refuses on a mirrored client and says why inline", () => {
    isMirroredMock.mockReturnValue(true)
    useLiveQueryMock.mockReturnValue([githubMeta])
    render(<PluginDataManagement pluginId="github-delivery" />)
    expect(screen.getByTestId("plugin-data-management-blocked")).toHaveTextContent(
      "mirroredBlocked"
    )
    expect(screen.getByTestId("delete-data-github-delivery")).toBeDisabled()
  })

  it("shows a placeholder, not the empty state, while registrations load", () => {
    useLiveQueryMock.mockReturnValue(undefined)
    render(<PluginDataManagement />)
    expect(screen.getByTestId("plugin-data-management-loading")).toHaveAttribute(
      "aria-busy",
      "true"
    )
    expect(screen.queryByText("emptyForAll")).not.toBeInTheDocument()
  })
})

describe("account data resets for built-ins", () => {
  const id = "cognia-glance-example"
  const key = "focus-state"
  const prefs = pluginSettingsStorageKey("acct-a", id)
  const api = createStorageAPI(id)
  async function mount() {
    await api.set(key, "hidden-goal")
    localStorage.setItem(prefs, '{"theme":"private-theme"}')
    await createStorageAPI("other").set("irrelevant", "hidden")
    useLiveQueryMock.mockReturnValue([])
    const user = userEvent.setup()
    render(<PluginDataManagement pluginId={id} />)
    return user
  }
  it("lists only this plugin's storage types, bytes and account without rendering values", async () => {
    await mount()
    expect(screen.queryByText("emptyForPlugin")).not.toBeInTheDocument()
    expect(screen.getByText(/acct-a/)).toBeInTheDocument()
    expect(screen.getByText(/savedEntries:.*size/)).toHaveTextContent(/B/)
    expect(screen.getByText(/preferences:.*size/)).toHaveTextContent(/B/)
    expect(screen.queryByText(/hidden-goal|private-theme|irrelevant/)).not.toBeInTheDocument()
    expect(screen.queryByTestId(`delete-data-${id}`)).not.toBeInTheDocument()
  })
  it("resets the selected state only after a focused confirmation and refreshes both categories", async () => {
    const user = await mount()
    await user.click(screen.getByRole("button", { name: /deleteEntry/ }))
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent("acct-a")
    expect(dialog).toHaveTextContent(key)
    expect(await api.get(key)).toBe("hidden-goal")
    await user.click(within(dialog).getByRole("button", { name: "deleteDialog.confirm" }))
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /deleteEntry/ })).not.toBeInTheDocument()
    )
    expect(await api.has(key)).toBe(false)
    expect(localStorage.getItem(prefs)).not.toBeNull()
    expect(clearPluginTables).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "resetPreferences" }))
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "deleteDialog.confirm",
      })
    )
    await waitFor(() => expect(screen.getByText("emptyForPlugin")).toBeInTheDocument())
    expect(localStorage.getItem(prefs)).toBeNull()
    expect(clearPluginTables).not.toHaveBeenCalled()
    expect(getPluginManager).not.toHaveBeenCalled()
  })
  it("does not act on a stale confirmation after switching accounts", async () => {
    const user = await mount()
    await user.click(screen.getByRole("button", { name: "resetPreferences" }))
    const dialog = await screen.findByRole("alertdialog")
    activatePluginRuntimeAccount("acct-b")
    await user.click(within(dialog).getByRole("button", { name: "deleteDialog.confirm" }))
    expect(localStorage.getItem(prefs)).not.toBeNull()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalled()
  })
  it("separates registered, preference and saved entry actions in list mode", async () => {
    await createStorageAPI("github-delivery").set("cursor", "private token")
    localStorage.setItem(prefs, "{ }")
    useLiveQueryMock.mockReturnValue([githubMeta])
    clearPluginTablesMock.mockResolvedValue([])
    render(<PluginDataManagement />)
    expect(screen.getByText(id)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "resetPreferences" })).toBeEnabled()
    expect(screen.getByRole("button", { name: /deleteEntry/ })).toBeEnabled()
    await confirmDelete("github-delivery")
    expect(await createStorageAPI("github-delivery").has("cursor")).toBe(true)
    expect(localStorage.getItem(prefs)).not.toBeNull()
  })
  it("deletes exactly the selected key and keeps the other entries", async () => {
    await api.set("first", "other state")
    await api.set("last", "more state")
    const user = await mount()
    await user.selectOptions(screen.getByRole("combobox", { name: "selectEntry" }), "last")
    await user.click(screen.getByRole("button", { name: /deleteEntry/ }))
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent("last")
    await user.click(within(dialog).getByRole("button", { name: "deleteDialog.confirm" }))
    await waitFor(() => expect(screen.queryByRole("option", { name: /last/ })).toBeNull())
    expect(await api.has("last")).toBe(false)
    expect(await api.get(key)).toBe("hidden-goal")
    expect(await api.get("first")).toBe("other state")
  })

  it("blocks deleting a value that a running plugin can still write back", async () => {
    installPluginRecordReader(() => ({ status: "enabled", source: "builtin" }))
    await mount()
    expect(screen.getByText("disableFirst")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /deleteEntry/ })).toBeDisabled()
    expect(screen.getByRole("button", { name: "resetPreferences" })).toBeDisabled()
  })
})

it("does not show a previous query's deletion button while the next plugin loads", () => {
  let firstResult: (typeof githubMeta)[] | undefined = [githubMeta]
  const useCurrentQuery = () => React.useState(() => firstResult)[0]
  useLiveQueryMock.mockImplementation(useCurrentQuery)
  try {
    const view = render(<PluginDataManagement pluginId="github-delivery" />)
    expect(screen.getByTestId("delete-data-github-delivery")).toBeInTheDocument()
    firstResult = undefined
    view.rerender(<PluginDataManagement pluginId="cognia-glance-example" />)
    expect(screen.queryByTestId("delete-data-github-delivery")).not.toBeInTheDocument()
    expect(screen.getByTestId("plugin-data-management-loading")).toBeInTheDocument()
  } finally {
    useLiveQueryMock.mockReset()
  }
})

it("does not present mirrored storage as empty when the mirror has no registrations", () => {
  isMirroredMock.mockReturnValue(true)
  useLiveQueryMock.mockReturnValue([])
  render(<PluginDataManagement pluginId="cognia-glance-example" />)
  expect(screen.getByText("mirroredBlocked")).toBeInTheDocument()
  expect(screen.queryByText("emptyForPlugin")).not.toBeInTheDocument()
})

it("shows a browser inventory error without hiding registered table controls", () => {
  useLiveQueryMock.mockReturnValue([githubMeta])
  const storage = jest.spyOn(Storage.prototype, "key")
  localStorage.setItem("unrelated", "1")
  storage.mockImplementationOnce(() => {
    throw new Error("unavailable")
  })
  try {
    render(<PluginDataManagement pluginId="github-delivery" />)
    expect(screen.getByRole("alert")).toHaveTextContent("unavailable")
    expect(screen.getByTestId("delete-data-github-delivery")).toBeEnabled()
  } finally {
    storage.mockRestore()
  }
})
