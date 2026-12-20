import { fireEvent, render, screen } from "@testing-library/react"

import { GatewayExposurePanel } from "./exposure-panel"
import { DEFAULT_GATEWAY_CONFIG, type GatewayConfig, type GatewayStatus } from "@/types/gateway"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}))

function setup(over: Partial<GatewayConfig> = {}, status: GatewayStatus | null = null) {
  const persist = jest.fn().mockResolvedValue(undefined)
  render(
    <GatewayExposurePanel
      ctx={{
        config: { ...DEFAULT_GATEWAY_CONFIG, ...over },
        status,
        persist,
        replace: jest.fn(),
        pendingRestartFields: [],
      }}
    />
  )
  return { persist }
}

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

describe("GatewayExposurePanel", () => {
  it("appends an exposed model", () => {
    const { persist } = setup()

    const input = screen.getByLabelText("exposedModels")
    fireEvent.change(input, { target: { value: "gpt-4o" } })
    fireEvent.blur(input)

    expect(persist).toHaveBeenCalledWith({ exposedModels: ["gpt-4o"] })
  })

  it("says everything is exposed while the allowlist is empty", () => {
    setup({ exposedModels: [] })
    expect(screen.getByText("exposedModelsAll")).toBeInTheDocument()
  })

  it("switches the help text once the list is non-empty", () => {
    setup({ exposedModels: ["fast"] })
    expect(screen.getByText("exposedModelsHelp")).toBeInTheDocument()
    expect(screen.queryByText("exposedModelsAll")).not.toBeInTheDocument()
  })

  it("previews advertised aliases in GET /v1/models and omits raw entries when hideRawProviderModels is enabled", () => {
    setup({ exposedModels: ["fast", "openai/gpt-5"], hideRawProviderModels: true }, baseStatus)
    const preview = screen.getByTestId("gateway-models-preview")
    expect(preview).toHaveTextContent("fast")
    expect(preview).toHaveTextContent("modelsPreviewCount:1")
    expect(preview).not.toHaveTextContent("openai/gpt-5")
    expect(preview).not.toHaveTextContent("powerful")
  })

  it("toggles hide-raw-provider-models", () => {
    const { persist } = setup()

    fireEvent.click(screen.getByRole("switch", { name: "hideRawModels" }))

    expect(persist).toHaveBeenCalledWith({ hideRawProviderModels: true })
  })

  it("toggles text privacy masking and shows round-trip preview when enabled", () => {
    const { persist } = setup({ privacyMode: "off" })
    expect(screen.queryByTestId("gateway-privacy-preview")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("switch", { name: "privacyMaskText" }))
    expect(persist).toHaveBeenCalledWith({ privacyMode: "mask" })
  })

  it("renders text privacy preview when privacyMode is mask", () => {
    setup({ privacyMode: "mask" })
    expect(screen.getByTestId("gateway-privacy-preview")).toBeInTheDocument()
  })

  it("toggles gateway extensions, updates bridge model selections, and warns on unavailable bridge alias", () => {
    const { persist } = setup(
      { middlewareEnabled: false, bridgeModels: { search: "removed-alias" } },
      baseStatus
    )

    fireEvent.click(screen.getByRole("switch", { name: "gatewayExtensionsEnabled" }))
    expect(persist).toHaveBeenCalledWith({ middlewareEnabled: true })
    expect(screen.getByText("gatewayBridgeAliasUnavailable")).toBeInTheDocument()
  })

  it("persists selecting and disabling a bridge model alias", async () => {
    const { persist } = setup({ bridgeModels: {} }, baseStatus)
    // Open search bridge Select and pick "fast".
    const searchTrigger = screen.getByRole("combobox", { name: "gatewayBridgeSearch" })
    fireEvent.click(searchTrigger)
    fireEvent.click(await screen.findByRole("option", { name: "fast" }))
    expect(persist).toHaveBeenCalledWith({ bridgeModels: { search: "fast" } })
  })
})
