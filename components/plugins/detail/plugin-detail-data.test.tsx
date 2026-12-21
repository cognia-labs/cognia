/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"
import type { PluginRow } from "@/lib/db/plugin-types"

const mockMirrored = jest.fn(() => false)
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => mockMirrored(),
}))
const mockTelemetry = jest.fn()
jest.mock("@/hooks/plugins/use-plugin-telemetry", () => ({
  usePluginTelemetry: (...args: unknown[]) => mockTelemetry(...args),
}))
jest.mock("next-intl", () => ({
  useFormatter: () => ({
    number: (value: number, opts?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat("en", opts).format(value),
    dateTime: String,
  }),
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

let mockPlugin: PluginRow | undefined
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => mockPlugin,
}))
jest.mock("@/lib/db/plugins", () => ({
  getPlugin: jest.fn(),
}))

// Each child is a heavyweight component that pulls its own Dexie + registry
// data — stub them so we only verify the composition shape.
jest.mock("@/components/settings/plugins/plugin-data-management", () => ({
  PluginDataManagement: ({ pluginId }: { pluginId: string }) => (
    <div data-testid="data-mgmt" data-plugin-id={pluginId} />
  ),
}))
jest.mock("./plugin-scheduled-jobs", () => ({
  PluginScheduledJobs: ({ pluginId }: { pluginId?: string }) => (
    <div data-testid="scheduled-jobs" data-plugin-id={pluginId} />
  ),
}))
jest.mock("./plugin-analytics", () => ({
  PluginAnalytics: ({ pluginId }: { pluginId?: string }) => (
    <div data-testid="analytics" data-plugin-id={pluginId} />
  ),
}))
jest.mock("../plugin-backup-panel", () => ({
  PluginBackupPanel: ({ pluginId }: { pluginId: string }) => (
    <div data-testid="backup-panel" data-plugin-id={pluginId} />
  ),
}))
jest.mock("./plugin-data-snapshots", () => ({
  PluginDataSnapshots: ({ pluginId }: { pluginId: string }) => (
    <div data-testid="data-snapshots" data-plugin-id={pluginId} />
  ),
}))
jest.mock("./plugin-resource-manager", () => ({
  PluginResourceManager: ({ pluginId }: { pluginId: string }) => (
    <div data-testid="resource-manager" data-plugin-id={pluginId} />
  ),
}))
jest.mock("./plugin-dependency-graph", () => ({
  PluginDependencyGraph: ({ manifest }: { manifest: { id: string } }) => (
    <div data-testid="dep-graph" data-plugin-id={manifest.id} />
  ),
}))

import { PluginDetailData, RESOURCE_LIMITS } from "./plugin-detail-data"
import { DEFAULT_RATE_LIMITS } from "@/lib/plugin/security/rate-limiter"

function makeRow(manifest: Record<string, unknown>): PluginRow {
  return {
    id: "alpha",
    name: "Alpha",
    version: "1.0.0",
    status: "enabled",
    source: "marketplace",
    type: "frontend",
    enabled: true,
    capabilities: [],
    path: "/plugins/alpha",
    manifest: { id: "alpha", ...manifest },
    createdAt: 0,
    updatedAt: 0,
  } as PluginRow
}

const SECTIONS = [
  "data-sub-tables",
  "data-sub-schedules",
  "data-sub-analytics",
  "data-sub-backup",
  "data-sub-resources",
  "data-sub-dependencies",
]

describe("PluginDetailData", () => {
  beforeEach(() => {
    mockMirrored.mockReturnValue(false)
    mockTelemetry.mockClear()
    mockTelemetry.mockReturnValue({ loading: true, summary: null })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it("shows the plugin call series, success rate and latency and switches the query window", async () => {
    // Recharts measures its container before the first ResizeObserver event.
    jest
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 420, 200))
    mockPlugin = makeRow({})
    mockTelemetry.mockReturnValue({
      loading: false,
      summary: {
        series: [{ start: 0, calls: 4, failures: 1 }],
        totals: {
          calls: 4,
          failures: 1,
          successRate: 0.75,
          previousCalls: 3,
          p50: 12,
          p90: 19,
          p95: 27,
          p99: 40,
        },
        byName: [{ channel: "tool", name: "send", share: 1, calls: 4, failures: 1, p50: 12 }],
      },
    })
    render(<PluginDetailData pluginId="alpha" />)
    expect(mockTelemetry).toHaveBeenLastCalledWith("alpha", "24h")
    expect(screen.getByRole("img", { name: /75%/ })).toHaveAttribute("data-value", "0.75")
    expect(screen.getByText("send")).toBeVisible()
    expect(await screen.findByTestId("telemetry-calls-chart")).toBeInTheDocument()
    expect(await screen.findByTestId("telemetry-latency-chart")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "range.week" }))
    expect(mockTelemetry).toHaveBeenLastCalledWith("alpha", "7d")
  })

  it.each([
    [3, 'kpi.deltaTitle:{"count":3,"range":"range.day"}'],
    [null, 'kpi.deltaUnavailable:{"range":"range.day","days":30}'],
  ])("titles the calls with the window before: %s (U07)", (previousCalls, title) => {
    mockPlugin = makeRow({})
    mockTelemetry.mockReturnValue({
      loading: false,
      summary: {
        series: [{ start: 0, calls: 4, failures: 0 }],
        totals: { calls: 4, failures: 0, successRate: 1, previousCalls },
        byName: [],
      },
    })
    render(<PluginDetailData pluginId="alpha" />)
    expect(screen.getByText("kpi.calls").closest("span")).toHaveAttribute("title", title)
  })

  it("keeps remote plugin calls distinct from local telemetry", () => {
    mockPlugin = makeRow({})
    mockMirrored.mockReturnValue(true)
    render(<PluginDetailData pluginId="alpha" />)
    expect(screen.getByText("mirroredNote")).toBeVisible()
    expect(mockTelemetry).not.toHaveBeenCalled()
  })

  it("does not claim a success rate when no calls were recorded", () => {
    mockPlugin = makeRow({})
    mockTelemetry.mockReturnValue({
      loading: false,
      summary: { totals: { calls: 0, successRate: null }, series: [], byName: [] },
    })
    render(<PluginDetailData pluginId="alpha" />)
    expect(screen.getByText("calls.empty")).toBeVisible()
    expect(screen.queryByRole("img", { name: /successRingLabel/ })).toBeNull()
  })
  it("composes six per-plugin surfaces, all visible, and threads pluginId through each", async () => {
    mockPlugin = makeRow({ dependencies: { foo: "1.0.0" } })
    render(<PluginDetailData pluginId="alpha" />)
    // No collapsibles to open: every surface mounts immediately.
    for (const testid of [
      "data-mgmt",
      "scheduled-jobs",
      "analytics",
      "backup-panel",
      "data-snapshots",
      "resource-manager",
      "dep-graph",
    ]) {
      const child = await screen.findByTestId(testid)
      expect(child).toBeVisible()
      expect(child.getAttribute("data-plugin-id")).toBe("alpha")
    }
  })

  it("lists the data snapshots a rollback can restore under the backups", () => {
    mockPlugin = makeRow({})
    render(<PluginDetailData pluginId="alpha" />)
    const backups = screen.getByTestId("data-sub-backup")
    expect(backups).toContainElement(screen.getByTestId("backup-panel"))
    expect(backups).toContainElement(screen.getByTestId("data-snapshots"))
  })

  it("draws flat sections with a heading and hairline, never a bordered box", () => {
    mockPlugin = makeRow({})
    render(<PluginDetailData pluginId="alpha" />)
    for (const id of SECTIONS) {
      const section = screen.getByTestId(id)
      expect(section.tagName).toBe("SECTION")
      expect(section).toHaveAttribute("data-slot", "plugin-detail-group")
      expect(section).toHaveClass("border-t")
      expect(section).not.toHaveClass("rounded-md")
      expect(section).not.toHaveAttribute("data-state")
    }
    expect(screen.getByRole("heading", { name: "sectionTables" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "sectionDependencies" })).toBeInTheDocument()
    expect(screen.getByTestId("plugin-detail-data")).toHaveClass("@container")
  })

  it("shows the declared dependency count in the section heading without expanding", () => {
    mockPlugin = makeRow({ dependencies: { foo: "1.0.0", bar: "^2" } })
    render(<PluginDetailData pluginId="alpha" />)
    expect(screen.getByTestId("data-sub-dependencies-summary")).toHaveTextContent(
      'dependencyCount:{"count":2}'
    )
  })

  it("counts zero declared dependencies when the manifest has none", () => {
    mockPlugin = makeRow({})
    render(<PluginDetailData pluginId="alpha" />)
    expect(screen.getByTestId("data-sub-dependencies-summary")).toHaveTextContent(
      'dependencyCount:{"count":0}'
    )
  })

  it("renders the notFound message when the plugin row is missing", () => {
    mockPlugin = undefined
    render(<PluginDetailData pluginId="missing" />)
    expect(screen.getByText("notFound")).toBeInTheDocument()
  })
})

describe("RESOURCE_LIMITS", () => {
  it("reports the sustained per-minute rate and the burst for every bucket", () => {
    const fetch = RESOURCE_LIMITS.find((rule) => rule.key === "network:fetch")
    expect(fetch).toEqual({ key: "network:fetch", limit: 60, windowMs: 60_000, burst: 60 })
    // 0.2 tokens/s is 12 a minute, not "20 per 5 s".
    const shell = RESOURCE_LIMITS.find((rule) => rule.key === "shell:execute")
    expect(shell).toEqual({ key: "shell:execute", limit: 12, windowMs: 60_000, burst: 10 })
    expect(RESOURCE_LIMITS).toHaveLength(Object.keys(DEFAULT_RATE_LIMITS).length)
    for (const rule of RESOURCE_LIMITS) expect(Number.isInteger(rule.limit)).toBe(true)
  })
})
