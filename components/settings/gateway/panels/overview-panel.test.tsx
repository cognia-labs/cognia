/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"

import {
  DEFAULT_GATEWAY_CONFIG,
  type GatewayConfig,
  type GatewayKeyCooldown,
  type GatewayRequestLogRow,
  type GatewayStatus,
} from "@/types/gateway"

import {
  computeLatencyPercentiles,
  gatewayClientOrigin,
  GatewayOverviewPanel,
} from "./overview-panel"

const NOW = new Date("2026-09-30T12:00:00.000Z")

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
  useNow: () => NOW,
  useFormatter: () => ({
    dateTime: (date: Date) => `date:${date.toISOString()}`,
    relativeTime: (date: Date) => `rel:${date.toISOString()}`,
    number: (value: number, opts?: { style?: string }) =>
      opts?.style === "currency"
        ? `$${value.toFixed(4)}`
        : opts?.style === "percent"
          ? `${(value * 100).toFixed(1)}%`
          : String(value),
  }),
}))

let liveLogRows: GatewayRequestLogRow[] = []
let failLiveQuery = false
const mockEstimateCost = jest.fn()

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (query: () => unknown) => {
    void query()
    return failLiveQuery ? undefined : liveLogRows
  },
}))
jest.mock("@/lib/db/gateway-request-log", () => ({
  ...jest.requireActual("@/lib/db/gateway-request-log"),
  listGatewayRequestLog: jest.fn(() =>
    failLiveQuery ? Promise.reject(new Error("db offline")) : Promise.resolve(liveLogRows)
  ),
}))
jest.mock("@cognia/provider-core/providers/model-pricing", () => ({
  estimateCallCostUsd: (...args: unknown[]) => mockEstimateCost(...args),
}))

const baseStatus: GatewayStatus = {
  running: true,
  boundPort: 47823,
  hasToken: true,
  bindInterface: "loopback",
  pendingRestartFields: [],
  callsTotal: 1284,
  lastCallAt: new Date(NOW.getTime() - 45_000).toISOString(),
  snapshotGeneratedAtMs: NOW.getTime() - 5 * 60_000,
  snapshotProviderCount: 4,
  snapshotAliasCount: 6,
  modelAliases: ["fast", "balanced"],
  localRoutingEnabled: true,
  routingPolicyRevision: "rev-2026-09-30",
  routingStrategy: "least-busy",
}

function logRow(over: Partial<GatewayRequestLogRow> = {}): GatewayRequestLogRow {
  return {
    id: "r1",
    at: NOW.toISOString(),
    route: "/v1/messages",
    remoteIp: "127.0.0.1",
    keyId: null,
    model: "fast",
    providerId: "openai",
    status: 200,
    latencyMs: 320,
    inputTokens: 1000,
    outputTokens: 200,
    error: null,
    stream: false,
    ...over,
  }
}

function setup({
  config = {},
  status = baseStatus,
  cooldowns = [],
  starting = false,
}: {
  config?: Partial<GatewayConfig>
  status?: GatewayStatus | null
  cooldowns?: GatewayKeyCooldown[]
  starting?: boolean
} = {}) {
  const onToggleEnabled = jest.fn().mockResolvedValue(undefined)
  const onNavigate = jest.fn()
  const mergedConfig = { ...DEFAULT_GATEWAY_CONFIG, ...config }
  render(
    <GatewayOverviewPanel
      ctx={{
        config: mergedConfig,
        status,
        persist: jest.fn().mockResolvedValue(undefined),
        replace: jest.fn().mockResolvedValue(undefined),
        pendingRestartFields: status?.pendingRestartFields ?? [],
      }}
      cooldowns={cooldowns}
      starting={starting}
      onToggleEnabled={onToggleEnabled}
      onNavigate={onNavigate}
    />
  )
  return { onToggleEnabled, onNavigate }
}

beforeEach(() => {
  liveLogRows = []
  failLiveQuery = false
  mockEstimateCost.mockReset().mockReturnValue(undefined)
})

describe("gatewayClientOrigin", () => {
  it("uses trimmed publicOrigin without trailing slashes when configured", () => {
    expect(
      gatewayClientOrigin(
        { ...DEFAULT_GATEWAY_CONFIG, publicOrigin: "https://gw.example.com///" },
        baseStatus
      )
    ).toBe("https://gw.example.com")
  })

  it("falls back to loopback with boundPort or configured port", () => {
    expect(gatewayClientOrigin(DEFAULT_GATEWAY_CONFIG, { ...baseStatus, boundPort: 49000 })).toBe(
      "http://127.0.0.1:49000"
    )
    expect(gatewayClientOrigin({ ...DEFAULT_GATEWAY_CONFIG, port: 48123 }, null)).toBe(
      "http://127.0.0.1:48123"
    )
  })
})

describe("computeLatencyPercentiles", () => {
  it("returns null when no rows carry measured latency", () => {
    expect(computeLatencyPercentiles([])).toEqual({ p50: null, p95: null })
  })

  it("computes nearest-rank p50 and p95 ignoring unknown-latency rows", () => {
    const rows = [100, 200, 300, 1000, 5000].map((latencyMs, idx) =>
      logRow({ id: `r-${idx}`, latencyMs })
    )
    expect(computeLatencyPercentiles(rows)).toEqual({ p50: 300, p95: 5000 })
  })

  it("preserves tail spikes on small windows via nearest-rank P95", () => {
    const rows = [100, 5000].map((latencyMs, idx) => logRow({ id: `s-${idx}`, latencyMs }))
    expect(computeLatencyPercentiles(rows)).toEqual({ p50: 100, p95: 5000 })
  })
})

describe("GatewayOverviewPanel", () => {
  it("shows setup steps until first request lands and wires all 3 setup actions", () => {
    const { onNavigate, onToggleEnabled } = setup({
      status: { ...baseStatus, running: false, hasToken: true, callsTotal: 0 },
    })

    expect(screen.getByTestId("gateway-setup-steps")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("gateway-setup-action-start"))
    expect(onToggleEnabled).toHaveBeenCalledWith(true)
    fireEvent.click(screen.getByTestId("gateway-setup-action-connect"))
    expect(onNavigate).toHaveBeenCalledWith("connect")
  })

  it("wires step 1 create-key action when no key exists", () => {
    const { onNavigate } = setup({
      status: { ...baseStatus, running: false, hasToken: false, callsTotal: 0 },
    })
    fireEvent.click(screen.getByTestId("gateway-setup-action-key"))
    expect(onNavigate).toHaveBeenCalledWith("keys")
  })

  it("renders protocol surfaces, KPI tiles with sparkline & lower-bound cost, and navigates on every CTA", () => {
    liveLogRows = [
      logRow({ id: "r1", latencyMs: 250, status: 200 }),
      logRow({ id: "r2", latencyMs: 1200, status: 502 }),
      logRow({ id: "r3", providerId: null, model: null, latencyUnknown: true }),
    ]
    mockEstimateCost.mockImplementation(({ modelId }: { modelId: string }) =>
      modelId === "fast" ? 0.0123 : undefined
    )

    const { onNavigate, onToggleEnabled } = setup({
      config: { privacyMode: "mask" },
      starting: false,
    })

    expect(screen.getByTestId("gateway-protocol-surfaces")).toHaveTextContent("Gemini")
    expect(screen.getByTestId("gateway-protocol-surfaces")).toHaveTextContent("Ollama")
    expect(screen.getByTestId("gateway-stat-last-call")).toHaveTextContent(
      "latencyMs:250 / latencyMs:1200"
    )
    expect(screen.getByTestId("gateway-stat-cost")).toHaveTextContent("≥ $0.0246")
    expect(screen.getByText("privacyMaskText")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("switch", { name: "enabled" }))
    expect(onToggleEnabled).toHaveBeenCalledWith(false)

    fireEvent.click(screen.getByTestId("gateway-stat-calls"))
    expect(onNavigate).toHaveBeenCalledWith("logs")

    fireEvent.click(screen.getByTestId("gateway-stat-providers"))
    expect(onNavigate).toHaveBeenCalledWith("exposure")

    fireEvent.click(screen.getByTestId("gateway-stat-cost"))
    expect(onNavigate).toHaveBeenCalledWith("logs")

    fireEvent.click(screen.getByRole("button", { name: "quickActionConnect" }))
    expect(onNavigate).toHaveBeenCalledWith("connect")

    fireEvent.click(screen.getByRole("button", { name: "quickActionNewKey" }))
    expect(onNavigate).toHaveBeenCalledWith("keys")

    fireEvent.click(screen.getByRole("button", { name: "quickActionProbe" }))
    expect(onNavigate).toHaveBeenCalledWith("routing")

    fireEvent.click(screen.getByRole("button", { name: "quickActionLogs" }))
    expect(onNavigate).toHaveBeenCalledWith("logs")

    fireEvent.click(screen.getByRole("button", { name: "nav.items.routing.label" }))
    expect(onNavigate).toHaveBeenCalledWith("routing")
  })

  it("renders attention strip pills for parked upstreams and pending listener or routing restarts", () => {
    const { onNavigate } = setup({
      status: { ...baseStatus, pendingRestartFields: ["port"] },
      cooldowns: [
        {
          providerId: "openai",
          keyHint: "…1234",
          untilMs: NOW.getTime() + 60_000,
          permanent: true,
          reason: "401",
        },
      ],
    })

    const strip = screen.getByTestId("gateway-overview-attention")
    expect(strip).toHaveTextContent("attentionCooldowns:1")
    expect(strip).toHaveTextContent("attentionRestart:1")

    fireEvent.click(screen.getByRole("button", { name: "attentionCooldowns:1" }))
    expect(onNavigate).toHaveBeenCalledWith("routing")

    fireEvent.click(screen.getByRole("button", { name: "attentionRestart:1" }))
    expect(onNavigate).toHaveBeenCalledWith("listener", undefined)
  })

  it("routes attentionRestart pill to routing timeouts tab when connectTimeoutSecs is pending", () => {
    const { onNavigate } = setup({
      status: { ...baseStatus, pendingRestartFields: ["connectTimeoutSecs"] },
    })

    fireEvent.click(screen.getByRole("button", { name: "attentionRestart:1" }))
    expect(onNavigate).toHaveBeenCalledWith("routing", { gatewayRoutingTab: "timeouts" })
  })

  it("handles null status, starting spinner, legacy routing, empty snapshot, and IndexedDB failure", () => {
    failLiveQuery = true
    setup({
      config: { gatewayLocalRoutingV2: false },
      status: {
        ...baseStatus,
        running: false,
        hasToken: false,
        lastCallAt: null,
        snapshotGeneratedAtMs: null,
        localRoutingEnabled: false,
        accountRequired: true,
        ownerAccountId: null,
        routingStrategyUnavailable: "custom-plugin",
        snapshotProblems: [{ code: "alias-reserved", subject: "auto" }],
      },
      starting: true,
    })

    expect(screen.getByTestId("gateway-toggle-pending")).toBeInTheDocument()
    expect(screen.getByRole("switch", { name: "enabled" })).toBeDisabled()
    expect(screen.getByTestId("gateway-account-locked")).toBeInTheDocument()
    expect(screen.getByText("snapshotNone")).toBeInTheDocument()
    expect(screen.getByText("localRoutingLegacy")).toBeInTheDocument()
    expect(screen.getByText("strategyUnavailable:custom-plugin")).toBeInTheDocument()
    expect(screen.getByText("alias-reserved:auto,")).toBeInTheDocument()
  })

  it("handles null status and empty rows cleanly without crashing", () => {
    liveLogRows = [logRow({ id: "single", latencyMs: 180 })]
    mockEstimateCost.mockReturnValue(0.005)
    setup({ status: null })
    expect(screen.getByTestId("gateway-stat-calls")).toHaveTextContent("0")
    expect(screen.getByTestId("gateway-stat-cost")).toHaveTextContent("$0.0050")
  })
})
