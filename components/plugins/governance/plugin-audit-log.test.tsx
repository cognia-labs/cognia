/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type {
  PluginAuditExport,
  PluginAuditExportSummary,
  PluginAuditLogQuery,
  PluginAuditLogRow,
} from "@/lib/plugin/security/audit-log-store"
import type { UsePluginAuditLogResult } from "@/hooks/plugins/use-plugin-audit-log"

jest.mock("next-intl", () => ({
  useLocale: () => "zh-CN",
  useTranslations:
    () =>
    (key: string, values?: Record<string, unknown>): string =>
      values ? `${key}:${JSON.stringify(values)}` : key,
  // Rows render their time through `<AuditLogEntry>`'s next-intl formatter.
  useFormatter: () => ({
    dateTime: (value: Date | number, options?: Intl.DateTimeFormatOptions) =>
      `fmt:${new Date(value).toISOString()}:${options?.dateStyle ?? "-"}`,
  }),
}))

const mockToastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => mockToastError(...args) } }))

// "alpha" is installed with a zh-CN name; "beta" is no longer installed.
const mockInstalled = [
  {
    id: "alpha",
    name: "Alpha",
    manifest: {
      nameKey: "plugin.name",
      i18n: { locales: { "zh-CN": { "plugin.name": "阿尔法" } } },
    },
  },
]
jest.mock("@/hooks/plugins", () => ({
  usePlugins: () => ({ all: mockInstalled, loading: false }),
}))

const mockQueries: PluginAuditLogQuery[] = []
let mockLog: Omit<UsePluginAuditLogResult, "exportAs">
const mockExportAs = jest.fn<Promise<PluginAuditExport>, ["csv" | "json"]>()
jest.mock("@/hooks/plugins/use-plugin-audit-log", () => ({
  usePluginAuditLog: (query: PluginAuditLogQuery) => {
    mockQueries.push(query)
    return { ...mockLog, exportAs: mockExportAs }
  },
}))

const mockDownloadBlob = jest.fn()
jest.mock("@/lib/files/download", () => ({
  downloadBlob: (...args: unknown[]) => mockDownloadBlob(...args),
}))

import { PluginAuditLog } from "./plugin-audit-log"

function exported(overrides: Partial<PluginAuditExportSummary> = {}): PluginAuditExport {
  return {
    file: new Blob(["timestamp,pluginId"]),
    summary: {
      exportedAt: "2026-01-02T00:00:00.000Z",
      source: "database",
      filter: {},
      range: { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" },
      entries: 2,
      complete: true,
      missing: { dropped: 0, pending: 0, removed: 0 },
      lossesKnownSince: "2026-01-01T12:00:00.000Z",
      ...overrides,
    },
  }
}

function row(id: string, overrides: Partial<PluginAuditLogRow> = {}): PluginAuditLogRow {
  return {
    id,
    pluginId: "alpha",
    timestamp: Date.UTC(2026, 0, 1, 10, 0, 0),
    permission: "clipboard:read",
    action: "grant",
    allowed: true,
    ...overrides,
  }
}

const lastQuery = () => mockQueries[mockQueries.length - 1]

beforeEach(() => {
  mockQueries.length = 0
  mockToastError.mockReset()
  mockExportAs.mockReset()
  mockDownloadBlob.mockReset().mockResolvedValue({ kind: "downloaded" })
  mockLog = {
    entries: [
      row("2", { pluginId: "beta", permission: "network:fetch", action: "deny", allowed: false }),
      row("1"),
    ],
    total: 2,
    source: "database",
    pluginIds: ["alpha", "beta"],
    permissions: ["clipboard:read", "network:fetch"],
    loading: false,
  }
})

describe("PluginAuditLog", () => {
  it("lists the stored log as the hook pages it, with each row's date", () => {
    render(<PluginAuditLog />)
    expect(lastQuery()).toEqual({ limit: 50 })
    const rows = within(screen.getByTestId("plugin-audit-log-list")).getAllByRole("listitem")
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent("network:fetch")
    expect(within(rows[0]).getByText("fmt:2026-01-01T10:00:00.000Z:short")).toBeInTheDocument()
    expect(screen.getByText(/description:\{"days":90\}/)).toBeInTheDocument()
  })

  it("names installed plugins by their localized name, and falls back to the id", () => {
    render(<PluginAuditLog />)
    expect(screen.getByText("阿尔法")).toHaveAttribute("title", "alpha")
    expect(screen.getByText("beta")).toBeInTheDocument()
  })

  it("queries the stored log by plugin, permission, action and time window", async () => {
    const user = userEvent.setup()
    const now = Date.UTC(2026, 5, 1)
    const clock = jest.spyOn(Date, "now").mockReturnValue(now)
    try {
      render(<PluginAuditLog />)
      await user.click(screen.getByTestId("plugin-audit-filter-plugin"))
      await user.click(screen.getByRole("option", { name: "beta" }))
      await user.click(screen.getByTestId("plugin-audit-filter-permission"))
      await user.click(screen.getByRole("option", { name: "network:fetch" }))
      await user.click(screen.getByTestId("plugin-audit-filter-action"))
      await user.click(screen.getByRole("option", { name: "actions.deny" }))
      await user.click(screen.getByTestId("plugin-audit-filter-range"))
      await user.click(screen.getByRole("option", { name: "ranges.week" }))
      expect(lastQuery()).toEqual({
        pluginId: "beta",
        permission: "network:fetch",
        action: "deny",
        since: now - 7 * 24 * 60 * 60 * 1000,
        limit: 50,
      })
    } finally {
      clock.mockRestore()
    }
  })

  it("offers the plugins and permissions the whole log holds, not just this page", async () => {
    const user = userEvent.setup()
    mockLog = { ...mockLog, pluginIds: ["alpha", "beta", "gamma"], entries: [row("1")] }
    render(<PluginAuditLog />)
    await user.click(screen.getByTestId("plugin-audit-filter-plugin"))
    expect(screen.getByRole("option", { name: "gamma" })).toBeInTheDocument()
  })

  it("pages the next 50 on Show more, and stops when everything is shown", () => {
    mockLog = { ...mockLog, total: 120 }
    const { rerender } = render(<PluginAuditLog />)
    fireEvent.click(screen.getByTestId("plugin-audit-show-more"))
    expect(lastQuery()).toEqual({ limit: 100 })
    expect(screen.getByTestId("plugin-audit-show-more")).toHaveTextContent(
      'showMore:{"shown":2,"total":120}'
    )

    mockLog = { ...mockLog, total: 2 }
    rerender(<PluginAuditLog />)
    expect(screen.queryByTestId("plugin-audit-show-more")).toBeNull()
  })

  it("keeps the shown rows while the next page loads", () => {
    mockLog = { ...mockLog, total: 120, loading: true }
    render(<PluginAuditLog />)
    expect(screen.getByTestId("plugin-audit-log-list")).toHaveAttribute("aria-busy", "true")
    expect(screen.getByTestId("plugin-audit-show-more")).toBeDisabled()
  })

  const exportNote = () => screen.findByTestId("plugin-audit-export-note")

  it("exports every matching entry and says which period the file covers", async () => {
    const result = exported()
    mockExportAs.mockResolvedValue(result)
    render(<PluginAuditLog />)
    fireEvent.click(screen.getByTestId("plugin-audit-export"))
    const note = await exportNote()
    expect(mockExportAs).toHaveBeenCalledWith("csv")
    expect(mockDownloadBlob).toHaveBeenCalledWith(result.file, "exportFilename")
    expect(note).toHaveTextContent(
      'exportRange:{"count":2,"from":"fmt:2026-01-01T00:00:00.000Z:short","to":"fmt:2026-01-02T00:00:00.000Z:short"}'
    )
    expect(note).toHaveTextContent("exportComplete")
  })

  it("says which entries the file lacks", async () => {
    mockExportAs.mockResolvedValue(
      exported({ complete: false, missing: { dropped: 4_800, pending: 7, removed: 1 } })
    )
    render(<PluginAuditLog />)
    fireEvent.click(screen.getByTestId("plugin-audit-export"))
    const note = await exportNote()
    expect(note).toHaveTextContent('exportDropped:{"count":4800}')
    expect(note).toHaveTextContent('exportPending:{"count":7}')
    expect(note).toHaveTextContent('exportRemoved:{"count":1}')
    expect(note).not.toHaveTextContent("exportComplete")
  })

  it("says when the file holds only this session's entries", async () => {
    mockExportAs.mockResolvedValue(
      exported({
        source: "memory",
        complete: false,
        missing: null,
        range: { from: null, to: "2026-01-02T00:00:00.000Z" },
      })
    )
    render(<PluginAuditLog />)
    fireEvent.click(screen.getByTestId("plugin-audit-export"))
    const note = await exportNote()
    expect(note).toHaveTextContent('exportNoRange:{"count":2}')
    expect(note).toHaveTextContent("exportMemory")
  })

  it("drops the note when the filters it was about change", async () => {
    const user = userEvent.setup()
    mockExportAs.mockResolvedValue(exported())
    render(<PluginAuditLog />)
    fireEvent.click(screen.getByTestId("plugin-audit-export"))
    await exportNote()
    await user.click(screen.getByTestId("plugin-audit-filter-action"))
    await user.click(screen.getByRole("option", { name: "actions.deny" }))
    expect(screen.queryByTestId("plugin-audit-export-note")).toBeNull()
  })

  it("says so when the export fails", async () => {
    mockExportAs.mockRejectedValue(new Error("locked"))
    render(<PluginAuditLog />)
    fireEvent.click(screen.getByTestId("plugin-audit-export"))
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("exportFailed"))
    expect(screen.getByTestId("plugin-audit-export")).toBeEnabled()
  })

  it.each([
    ["could not be saved", { kind: "error", message: "no space" }, 1],
    ["was cancelled", { kind: "cancelled" }, 0],
  ])("claims no export when the file %s", async (_name, outcome, toasts) => {
    mockExportAs.mockResolvedValue(exported())
    mockDownloadBlob.mockResolvedValue(outcome)
    render(<PluginAuditLog />)
    fireEvent.click(screen.getByTestId("plugin-audit-export"))
    await waitFor(() => expect(mockDownloadBlob).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByTestId("plugin-audit-export")).toBeEnabled())
    expect(mockToastError).toHaveBeenCalledTimes(toasts)
    expect(screen.queryByTestId("plugin-audit-export-note")).toBeNull()
  })

  it("disables export and shows the empty state when nothing is logged", () => {
    mockLog = { ...mockLog, entries: [], total: 0, pluginIds: [], permissions: [] }
    render(<PluginAuditLog />)
    expect(screen.getByTestId("plugin-audit-export")).toBeDisabled()
    expect(screen.getByText("empty")).toBeInTheDocument()
  })

  it("says nothing matches when a filter empties the list", async () => {
    const user = userEvent.setup()
    render(<PluginAuditLog />)
    mockLog = { ...mockLog, entries: [], total: 0 }
    await user.click(screen.getByTestId("plugin-audit-filter-action"))
    await user.click(screen.getByRole("option", { name: "actions.revoke" }))
    expect(screen.getByText("emptyFiltered")).toBeInTheDocument()
  })

  it("announces the first load instead of an empty log", () => {
    mockLog = { ...mockLog, entries: [], total: 0, loading: true }
    render(<PluginAuditLog />)
    expect(screen.getByRole("status")).toHaveTextContent("loading")
    expect(screen.queryByText("empty")).toBeNull()
  })

  it("says when it can show only this session's entries", () => {
    mockLog = { ...mockLog, source: "memory" }
    render(<PluginAuditLog />)
    expect(screen.getByTestId("plugin-audit-memory-note")).toHaveTextContent("memoryNote")
  })

  it("lists the entries flat, with no card and no inner scroller", () => {
    render(<PluginAuditLog />)
    const root = screen.getByTestId("plugin-audit-log")
    expect(root.querySelector("[data-slot='card']")).toBeNull()
    expect(root.querySelector("[data-slot='scroll-area']")).toBeNull()
  })
})
