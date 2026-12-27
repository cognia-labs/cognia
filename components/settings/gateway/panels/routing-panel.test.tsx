/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

import {
  DEFAULT_GATEWAY_CONFIG,
  type GatewayConfig,
  type GatewayKeyCooldown,
  type GatewayStatus,
} from "@/types/gateway"

import { GatewayRoutingPanel, groupCooldownsByProvider, isValidRetryStatus } from "./routing-panel"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}))

const mockProbe = jest.fn()
const mockResetCooldowns = jest.fn()
jest.mock("@/lib/tauri/gateway", () => ({
  gatewayProbeUpstream: (...args: unknown[]) => mockProbe(...args),
  gatewayResetCooldowns: (...args: unknown[]) => mockResetCooldowns(...args),
}))

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}))

const baseStatus: GatewayStatus = {
  running: true,
  boundPort: 47823,
  hasToken: true,
  bindInterface: "loopback",
  pendingRestartFields: [],
  callsTotal: 10,
  lastCallAt: null,
  snapshotGeneratedAtMs: null,
  snapshotProviderCount: 2,
  snapshotAliasCount: 2,
  modelAliases: ["fast", "powerful"],
}

function setup({
  config = {},
  status = baseStatus,
  cooldowns = [],
  activeTab,
  onTabChange,
}: {
  config?: Partial<GatewayConfig>
  status?: GatewayStatus | null
  cooldowns?: GatewayKeyCooldown[]
  activeTab?: "live" | "timeouts" | "protection" | "stripping"
  onTabChange?: (tab: "live" | "timeouts" | "protection" | "stripping") => void
} = {}) {
  const persist = jest.fn().mockResolvedValue(undefined)
  const onRefreshStatus = jest.fn().mockResolvedValue(undefined)
  const onRefreshCooldowns = jest.fn().mockResolvedValue(undefined)
  render(
    <GatewayRoutingPanel
      ctx={{
        config: { ...DEFAULT_GATEWAY_CONFIG, ...config },
        status,
        persist,
        replace: jest.fn(),
        pendingRestartFields: status?.pendingRestartFields ?? [],
      }}
      cooldowns={cooldowns}
      activeTab={activeTab}
      onTabChange={onTabChange}
      onRefreshStatus={onRefreshStatus}
      onRefreshCooldowns={onRefreshCooldowns}
    />
  )
  return { persist, onRefreshStatus, onRefreshCooldowns }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.useRealTimers()
  mockResetCooldowns.mockResolvedValue(2)
  mockProbe.mockResolvedValue([
    {
      providerId: "anthropic",
      modelId: "claude-sonnet-5",
      ok: true,
      status: 200,
      latencyMs: 320,
      error: null,
    },
    {
      providerId: "openai",
      modelId: "gpt-5",
      ok: false,
      status: null,
      latencyMs: 110,
      error: "rate limited",
    },
  ])
})

describe("pure helpers", () => {
  it("validates 3-digit HTTP status codes 100–599", () => {
    expect(isValidRetryStatus("429")).toBe(true)
    expect(isValidRetryStatus("503")).toBe(true)
    expect(isValidRetryStatus("99")).toBe(false)
    expect(isValidRetryStatus("600")).toBe(false)
    expect(isValidRetryStatus("abc")).toBe(false)
  })

  it("groups cooldowns by provider in first-seen order", () => {
    const groups = groupCooldownsByProvider([
      { providerId: "openai", keyHint: "…1", untilMs: 0, permanent: true, reason: "r1" },
      { providerId: "anthropic", keyHint: "…2", untilMs: 0, permanent: true, reason: "r2" },
      { providerId: "openai", keyHint: "…3", untilMs: 0, permanent: true, reason: "r3" },
    ])
    expect(groups.map(([p, rows]) => [p, rows.length])).toEqual([
      ["openai", 2],
      ["anthropic", 1],
    ])
  })
})

describe("GatewayRoutingPanel", () => {
  it("shows empty parked state, refreshes, restores all, and reports errors cleanly", async () => {
    const user = userEvent.setup()
    const { onRefreshCooldowns } = setup({
      cooldowns: [],
      status: {
        ...baseStatus,
        running: false,
        routingStrategyUnavailable: "custom-plugin",
        snapshotProblems: [{ code: "alias-reserved", subject: "auto" }],
      },
    })

    expect(screen.getByText("strategyUnavailable:custom-plugin")).toBeInTheDocument()
    expect(screen.getByText("alias-reserved:auto,")).toBeInTheDocument()
    expect(screen.getByText("cooldownsEmpty")).toBeInTheDocument()
    expect(screen.getByText("selfCheckNeedsRunning")).toBeInTheDocument()

    onRefreshCooldowns.mockRejectedValueOnce(new Error("boom"))
    await user.click(screen.getByTestId("gateway-cooldowns-refresh"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("cooldownsRefreshFailed"))
  })

  it("restores per-provider and global cooldowns, ticks countdowns, and runs probe via Enter and error branch", async () => {
    const user = userEvent.setup()
    const { onRefreshCooldowns, onRefreshStatus } = setup({
      cooldowns: [
        {
          providerId: "openai",
          keyHint: "…4f2a",
          untilMs: Date.now() + 95_000,
          permanent: false,
          reason: "429 Too Many Requests",
        },
        {
          providerId: "groq",
          keyHint: "…11ab",
          untilMs: 0,
          permanent: true,
          reason: "insufficient_quota",
        },
      ],
    })

    expect(screen.getByTestId("gateway-cooldown-group-openai")).toBeInTheDocument()
    expect(screen.getByTestId("gateway-cooldown-remaining")).toHaveTextContent(
      "cooldownsRecoversInMinutes"
    )

    await user.click(screen.getByRole("button", { name: "cooldownsRestoreProviderAria:OpenAI" }))
    await waitFor(() => expect(mockResetCooldowns).toHaveBeenCalledWith("openai"))
    expect(onRefreshCooldowns).toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: "cooldownsReset" }))
    await waitFor(() => expect(mockResetCooldowns).toHaveBeenCalledWith())

    mockResetCooldowns.mockRejectedValueOnce(new Error("reset fail"))
    await user.click(screen.getByRole("button", { name: "cooldownsReset" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("cooldownsResetFailed"))

    // Quick-pick alias and probe via Enter key.
    await user.click(screen.getByRole("button", { name: "fast" }))
    fireEvent.keyDown(screen.getByLabelText("selfCheckModel"), { key: "Enter" })
    await waitFor(() => expect(mockProbe).toHaveBeenCalledWith("fast"))
    expect(onRefreshStatus).toHaveBeenCalled()
    expect(screen.getByTestId("gateway-probe-error-openai")).toHaveTextContent("rate limited")
    expect(screen.getByText("selfCheckNoStatus")).toBeInTheDocument()

    // Probe error surface.
    mockProbe.mockRejectedValueOnce(new Error("no matching candidate"))
    await user.click(screen.getByTestId("gateway-probe-run"))
    expect(await screen.findByTestId("gateway-probe-error")).toHaveTextContent(
      "no matching candidate"
    )
  })

  it("refreshes cooldowns automatically when a short countdown elapses", () => {
    jest.useFakeTimers()
    const { onRefreshCooldowns } = setup({
      cooldowns: [
        {
          providerId: "openai",
          keyHint: "…short",
          untilMs: Date.now() + 1_500,
          permanent: false,
          reason: "429",
        },
      ],
    })
    expect(screen.getByTestId("gateway-cooldown-remaining")).toHaveTextContent(
      "cooldownsRecoversIn:2"
    )
    act(() => {
      jest.advanceTimersByTime(2_000)
    })
    expect(screen.getByTestId("gateway-cooldown-recovered")).toBeInTheDocument()
    expect(onRefreshCooldowns).toHaveBeenCalled()
  })

  it("edits all timeout, streamHeaderTimeoutSecs, retry, and routing engine controls", async () => {
    const user = userEvent.setup()
    const onTabChange = jest.fn()
    const { persist } = setup({
      activeTab: "timeouts",
      onTabChange,
      config: { streamHeaderTimeoutSecs: 20, streamIdleTimeoutSecs: 0, requestTimeoutSecs: 0 },
      status: { ...baseStatus, pendingRestartFields: ["connectTimeoutSecs"] },
    })

    expect(screen.getByTestId("gateway-timeout-timeline")).toHaveTextContent("20s")
    expect(screen.getByTestId("gateway-timeout-timeline")).toHaveTextContent("timeoutUnlimited")

    const editNum = (label: string, val: string) => {
      const el = screen.getByLabelText(label)
      fireEvent.change(el, { target: { value: val } })
      fireEvent.blur(el)
    }

    editNum("connectTimeout", "45")
    expect(persist).toHaveBeenCalledWith({ connectTimeoutSecs: 45 })
    editNum("requestTimeout", "120")
    expect(persist).toHaveBeenCalledWith({ requestTimeoutSecs: 120 })
    editNum("streamIdleTimeout", "90")
    expect(persist).toHaveBeenCalledWith({ streamIdleTimeoutSecs: 90 })

    // streamHeaderTimeoutSecs: Escape reverts, Enter commits, blank clears to undefined.
    const headerInput = screen.getByLabelText("streamHeaderTimeout") as HTMLInputElement
    fireEvent.change(headerInput, { target: { value: "99" } })
    fireEvent.keyDown(headerInput, { key: "Escape" })
    expect(headerInput.value).toBe("20")

    fireEvent.change(headerInput, { target: { value: "35" } })
    fireEvent.keyDown(headerInput, { key: "Enter" })
    expect(persist).toHaveBeenCalledWith({ streamHeaderTimeoutSecs: 35 })

    fireEvent.change(headerInput, { target: { value: "" } })
    fireEvent.blur(headerInput)
    expect(persist).toHaveBeenCalledWith({ streamHeaderTimeoutSecs: undefined })

    editNum("maxRetries", "4")
    expect(persist).toHaveBeenCalledWith({ maxRetries: 4 })
    editNum("retryBackoffBase", "500")
    expect(persist).toHaveBeenCalledWith({ retryBackoffBaseMs: 500 })
    editNum("retryBackoffMax", "8000")
    expect(persist).toHaveBeenCalledWith({ retryBackoffMaxMs: 8000 })
    editNum("maxRetryWait", "12000")
    expect(persist).toHaveBeenCalledWith({ maxRetryWaitMs: 12000 })

    const retryChip = screen.getByLabelText("retryStatusCodes")
    fireEvent.change(retryChip, { target: { value: "529" } })
    fireEvent.keyDown(retryChip, { key: "Enter" })
    expect(persist).toHaveBeenCalledWith({
      retryStatusCodes: [...DEFAULT_GATEWAY_CONFIG.retryStatusCodes, 529],
    })

    await user.click(screen.getByRole("switch", { name: "respectRetryAfter" }))
    expect(persist).toHaveBeenCalledWith({ respectRetryAfter: false })

    await user.click(screen.getByRole("switch", { name: "gatewayLocalRoutingV2" }))
    expect(persist).toHaveBeenCalledWith({ gatewayLocalRoutingV2: false })

    await user.click(screen.getByTestId("gateway-routing-tab-protection"))
    expect(onTabChange).toHaveBeenCalledWith("protection")
  })

  it("does not fire a spurious write when blurring an empty null streamHeaderTimeoutSecs", async () => {
    const user = userEvent.setup()
    const { persist } = setup({ config: { streamHeaderTimeoutSecs: null } })

    await user.click(screen.getByTestId("gateway-routing-tab-timeouts"))
    const headerInput = screen.getByLabelText("streamHeaderTimeout")
    fireEvent.focus(headerInput)
    fireEvent.blur(headerInput)
    expect(persist).not.toHaveBeenCalled()

    fireEvent.change(headerInput, { target: { value: "-5" } })
    fireEvent.blur(headerInput)
    expect(persist).not.toHaveBeenCalled()

    const retryInput = screen.getByLabelText("retryStatusCodes")
    fireEvent.change(retryInput, { target: { value: "999" } })
    fireEvent.keyDown(retryInput, { key: "Enter" })
    expect(screen.getByText("retryStatusCodesInvalid")).toBeInTheDocument()
    expect(persist).not.toHaveBeenCalled()
  })

  it("edits cooldowns, disable keywords, subscription rotation, and concurrency caps", async () => {
    const user = userEvent.setup()
    const { persist } = setup({
      activeTab: "protection",
      config: { subscriptionRotationProviderIds: ["anthropic"] },
      status: {
        ...baseStatus,
        subscriptionRotationProviders: [
          { providerId: "anthropic", accountCount: 2 },
          { providerId: "openai", accountCount: 3 },
        ],
      },
    })

    const editNum = (label: string, val: string) => {
      const el = screen.getByLabelText(label)
      fireEvent.change(el, { target: { value: val } })
      fireEvent.blur(el)
    }

    editNum("cooldownFallback", "30")
    expect(persist).toHaveBeenCalledWith({ cooldownFallbackSecs: 30 })
    editNum("overloadCooldown", "900")
    expect(persist).toHaveBeenCalledWith({ overloadCooldownSecs: 900 })

    const kw = screen.getByLabelText("disableKeywords")
    fireEvent.change(kw, { target: { value: "billing_suspended" } })
    fireEvent.keyDown(kw, { key: "Enter" })
    expect(persist).toHaveBeenCalledWith({
      disableKeywords: [...DEFAULT_GATEWAY_CONFIG.disableKeywords, "billing_suspended"],
    })

    await user.click(
      screen.getByRole("checkbox", { name: "subscriptionRotationProvider:Anthropic,2" })
    )
    expect(persist).toHaveBeenCalledWith({ subscriptionRotationProviderIds: [] })

    await user.click(
      screen.getByRole("checkbox", { name: "subscriptionRotationProvider:OpenAI,3" })
    )
    expect(persist).toHaveBeenCalledWith({
      subscriptionRotationProviderIds: ["anthropic", "openai"],
    })

    editNum("maxConcurrentPerKey", "10")
    expect(persist).toHaveBeenCalledWith({ maxConcurrentPerKey: 10 })
    editNum("maxConcurrentPerUpstreamKey", "5")
    expect(persist).toHaveBeenCalledWith({ maxConcurrentPerUpstreamKey: 5 })
    editNum("concurrencyWait", "3000")
    expect(persist).toHaveBeenCalledWith({ concurrencyWaitMs: 3000 })
  })

  it("renders outbound strip preview with dynamic providers and validates fieldStripAllow", async () => {
    const user = userEvent.setup()
    const { persist } = setup({
      activeTab: "stripping",
      config: {
        strippedRequestFields: ["service_tier", "custom_header_flag"],
        fieldStripAllow: ["deepseek:service_tier"],
      },
    })

    expect(screen.getByTestId("gateway-strip-preview")).toHaveTextContent("custom_header_flag")

    // Switch target provider to dynamically discovered "deepseek" -> re-permitted tag shows!
    await user.click(screen.getByRole("combobox", { name: "stripPreviewProvider" }))
    await user.click(await screen.findByRole("option", { name: "deepseek" }))
    expect(screen.getByTestId("gateway-strip-preview")).toHaveTextContent("stripTagAllowed")

    const strippedInput = screen.getByLabelText("strippedFields")
    fireEvent.change(strippedInput, { target: { value: "user" } })
    fireEvent.keyDown(strippedInput, { key: "Enter" })
    expect(persist).toHaveBeenCalledWith({
      strippedRequestFields: ["service_tier", "custom_header_flag", "user"],
    })

    const allowInput = screen.getByLabelText("fieldStripAllow")
    fireEvent.change(allowInput, { target: { value: "badformat" } })
    fireEvent.keyDown(allowInput, { key: "Enter" })
    expect(screen.getByText("fieldStripAllowInvalid")).toBeInTheDocument()

    fireEvent.change(allowInput, { target: { value: "anthropic:store" } })
    fireEvent.keyDown(allowInput, { key: "Enter" })
    expect(persist).toHaveBeenCalledWith({
      fieldStripAllow: ["deepseek:service_tier", "anthropic:store"],
    })
  })
})
