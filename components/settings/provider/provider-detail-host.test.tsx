/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

import type { UseProviderSettingsResult } from "@/hooks/settings/use-provider-settings"

import { ProviderDetailHost, type ProviderDetailHostProps } from "./provider-detail-host"
import type { ProviderModelsTabProps } from "./provider-models-tab"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

// The panel itself is covered by its own suite. Here it is a probe that reports
// which slot got which component, because the three-way branch that fills those
// slots is the whole point of this module.
jest.mock("./provider-detail-panel", () => ({
  ProviderDetailPanel: (props: Record<string, unknown>) => (
    <div data-testid="panel" data-connection-status={String(props.connectionStatus)}>
      <div data-testid="slot-connect">{props.connectTab as React.ReactNode}</div>
      <div data-testid="slot-models">{props.modelsTab as React.ReactNode}</div>
      <div data-testid="slot-usage">
        {props.usageTab === undefined ? "no-usage-tab" : (props.usageTab as React.ReactNode)}
      </div>
      <div data-testid="slot-diagnostics">{props.diagnosticsTab as React.ReactNode}</div>
      <div data-testid="panel-flags">
        {[
          props.isDefault ? "default" : "",
          props.onDelete ? "deletable" : "",
          props.onBack ? "backable" : "",
          props.onSetDefault ? "settable" : "",
        ]
          .filter(Boolean)
          .join(",")}
      </div>
      <output aria-label="model count">
        {(props.provider as { modelCount?: number } | null)?.modelCount}
      </output>
    </div>
  ),
}))

// `jest.mock` factories are hoisted above every const in the file, so the
// stub has to be built inside each factory rather than shared from one.
// The stub must render both slots. The tab is the thing that decides WHERE
// the auth rows and the provider-specific panels go, so a stub that drops them
// would leave those assertions passing while testing nothing.
jest.mock("./provider-config-tab", () => ({
  ProviderConfigTab: ({
    authSlot,
    children,
    providerModels,
    onCustomHeadersChange,
    onApiFlavorChange,
    onTestConnection,
  }: {
    authSlot?: React.ReactNode
    children?: React.ReactNode
    providerModels?: Array<{ id: string; source?: string }>
    onCustomHeadersChange?: (headers: Record<string, string>) => void
    onApiFlavorChange?: (flavor: "responses") => void
    onTestConnection?: () => void
  }) => (
    <div data-testid="config-tab">
      <button onClick={() => onCustomHeadersChange?.({ "X-Tenant": "team" })}>relay headers</button>
      <button onClick={() => onApiFlavorChange?.("responses")}>responses transport</button>
      <button onClick={() => onTestConnection?.()}>verify credentials</button>
      <output aria-label="default model options">
        {providerModels?.map((model) => `${model.source}:${model.id}`).join(" ")}
      </output>
      <div data-testid="config-tab-auth-slot">{authSlot}</div>
      <div data-testid="config-tab-extras-slot">{children}</div>
    </div>
  ),
}))
const mockModelsTab = jest.fn()
jest.mock("./provider-models-tab", () => ({
  ProviderModelsTab: (props: unknown) => {
    mockModelsTab(props)
    return <div data-testid="models-tab" />
  },
}))
const mockRefreshModels = jest.fn()
jest.mock("./use-provider-model-refresh", () => ({
  useProviderModelRefresh: (providerId: string) => ({
    state: { status: "idle" },
    refresh: () => mockRefreshModels(providerId),
  }),
}))
jest.mock("./provider-cost-tab", () => ({ ProviderCostTab: () => <div data-testid="cost-tab" /> }))
jest.mock("./provider-diagnostics-tab", () => ({
  ProviderDiagnosticsTab: ({
    connectionTest,
  }: {
    connectionTest?: { success: boolean; error?: string } | null
  }) => (
    <div
      data-testid="diagnostics-tab"
      data-connection-test={JSON.stringify(connectionTest ?? null)}
    />
  ),
}))
jest.mock("./provider-parameters-tab", () => ({
  ProviderParametersTab: ({
    onSettingsChange,
  }: {
    onSettingsChange: (patch: { inferenceDefaults: { temperature: number } }) => void
  }) => (
    <button
      data-testid="parameters-tab"
      onClick={() => onSettingsChange({ inferenceDefaults: { temperature: 0.3 } })}
    >
      save inference settings
    </button>
  ),
}))
jest.mock("./provider-custom-inline-config", () => ({
  CustomProviderInlineConfig: () => <div data-testid="custom-inline-config" />,
}))
jest.mock("./provider-setup-checklist", () => ({
  ProviderSetupChecklist: ({ onVerify }: { onVerify?: () => void }) => (
    <button data-testid="setup-checklist" onClick={onVerify}>
      verify setup
    </button>
  ),
}))
jest.mock("./oauth-login-button", () => ({
  OAuthLoginButton: () => <div data-testid="oauth-login" />,
}))
const mockRefused = new Set<string>()
jest.mock("@/hooks/ai/use-refused-credentials", () => ({
  useRefusedCredentials: () => (id: string) => mockRefused.has(id),
}))
jest.mock("./key-login-row", () => ({
  KeyLoginRow: ({ baseURL }: { baseURL?: string }) => (
    <div data-testid="key-login" data-base-url={baseURL} />
  ),
}))
jest.mock("./local-provider-settings", () => ({
  LocalProviderSettings: () => <div data-testid="local-settings" />,
}))
jest.mock("./local-provider-model-manager", () => ({
  LocalProviderModelManager: () => <div data-testid="local-model-manager" />,
}))
jest.mock("./openrouter-settings", () => ({
  OpenRouterSettings: () => <div data-testid="openrouter-settings" />,
}))
jest.mock("./openrouter-key-management", () => ({
  OpenRouterKeyManagement: () => <div data-testid="openrouter-keys" />,
}))
jest.mock("./cliproxyapi-settings", () => ({
  CLIProxyAPISettings: () => <div data-testid="cliproxyapi-settings" />,
}))
jest.mock("./magpie-settings", () => ({
  MagpieSettings: () => <button>Discover local Magpie</button>,
}))

// `./provider-status-utils` stays real: the header status pill is derived
// here, and a stub that always says "connected" hid the header disagreeing
// with the rail about a keyless local engine.
jest.mock("@cognia/provider-core/providers/provider-parameter-schemas", () => ({
  getSchemaForProvider: () => undefined,
}))
jest.mock("@cognia/provider-types", () => ({
  ...jest.requireActual("@cognia/provider-types"),
  validateBedrockConnectionSettings: () => ({ valid: true }),
}))

const settings = {
  customTestResults: {},
  customTestMessages: {},
  testResults: {},
  testingProviders: {},
  testingCustomProviders: {},
  customProviders: {},
  updateCustomProvider: jest.fn(),
  setDefaultProvider: jest.fn(),
  testCustomProvider: jest.fn(),
  testProvider: jest.fn(),
} as unknown as UseProviderSettingsResult

const builtIn = {
  id: "openai",
  name: "OpenAI",
  defaultModel: "gpt-4.1",
  models: [{ id: "gpt-4.1" }],
  dashboardUrl: "https://platform.openai.com",
  docsUrl: "https://platform.openai.com/docs",
} as unknown as ProviderDetailHostProps["selectedBuiltIn"]

function renderHost(over: Partial<ProviderDetailHostProps> = {}) {
  const props: ProviderDetailHostProps = {
    selectedId: "openai",
    selectedBuiltIn: builtIn,
    selectedCustom: undefined,
    selectedSettings: undefined,
    selectedName: "OpenAI",
    selectedReadiness: null,
    isCustom: false,
    isLocalProvider: false,
    isEnabled: true,
    canEnable: true,
    enableBlockedReason: undefined,
    canSetDefault: true,
    setDefaultBlockedReason: undefined,
    isDefault: false,
    settings,
    liveProviderHealth: {},
    setProviderConfig: jest.fn(),
    diagnosticStatusByModel: {},
    configTestResult: null,
    onTestConnection: jest.fn(),
    onEditCustom: jest.fn(),
    onPersistLocalModels: jest.fn(),
    onRequestDelete: jest.fn(),
    ...over,
  }
  return { ...render(<ProviderDetailHost {...props} />), props }
}

const modelsTabProps = () => mockModelsTab.mock.lastCall![0] as ProviderModelsTabProps

describe("ProviderDetailHost", () => {
  describe("a built-in provider", () => {
    it("counts discovered models for a gateway without a static model list", () => {
      renderHost({
        selectedId: "magpie",
        selectedSettings: {
          providerId: "magpie",
          enabled: true,
          defaultModel: "",
          discoveredModels: [{ id: "native/coder" }, { id: "native/writer" }],
        },
      })
      expect(screen.getByLabelText("model count")).toHaveTextContent("2")
    })

    it("writes model edits to its row and refreshes the selected provider", () => {
      const { props } = renderHost()
      const patch = () => ({ allModelsDisabled: true })
      modelsTabProps().onSettingsChange(patch)
      expect(props.setProviderConfig).toHaveBeenCalledWith("openai", patch)
      modelsTabProps().onRefresh()
      expect(mockRefreshModels).toHaveBeenCalledWith("openai")
    })

    it("offers the models the provider listed as its default, not a stored one it lost", () => {
      renderHost({
        selectedSettings: {
          providerId: "openai",
          enabled: true,
          defaultModel: "gone",
          discoveredModels: [{ id: "a" }, { id: "b" }],
        },
      })
      expect(screen.getByLabelText("default model options")).toHaveTextContent(
        /^discovered:a discovered:b$/
      )
    })

    it("mounts the Magpie discovery panel for its gateway row", async () => {
      renderHost({ selectedId: "magpie" })
      expect(
        await screen.findByRole("button", { name: "Discover local Magpie" })
      ).toBeInTheDocument()
    })
    it("fills the connect slot with the shared config tab", () => {
      renderHost()
      expect(screen.getByTestId("slot-connect")).toContainElement(screen.getByTestId("config-tab"))
    })

    // Both panels shipped with a catalog entry and a full settings schema but
    // were never mounted, so every field they expose was unreachable. They
    // self-gate, so mounting them for every built-in is safe.
    // Above the credentials block, not after the whole tab: they are the ways
    // in that do NOT involve typing a key, so they belong over the field they
    // replace rather than 400px below it.
    it("feeds the OAuth and guided-key rows through the tab's auth slot", () => {
      renderHost()
      const authSlot = screen.getByTestId("config-tab-auth-slot")
      expect(authSlot).toContainElement(screen.getByTestId("oauth-login"))
      expect(authSlot).toContainElement(screen.getByTestId("key-login"))
    })

    it("tells the guided-key row which address the key was entered for", () => {
      renderHost({
        selectedSettings: {
          providerId: "openai",
          enabled: true,
          defaultModel: "gpt-5",
          apiKey: "FAKE",
          baseURL: "https://relay.test/v1",
        },
      })
      expect(screen.getByTestId("key-login")).toHaveAttribute(
        "data-base-url",
        "https://relay.test/v1"
      )
    })

    // These panels are `next/dynamic`, so they arrive a tick after mount and
    // need an async finder rather than a synchronous get.
    it("mounts the OpenRouter panels only for openrouter", async () => {
      const { unmount } = renderHost()
      expect(screen.queryByTestId("openrouter-settings")).not.toBeInTheDocument()
      unmount()

      renderHost({ selectedId: "openrouter" })
      expect(await screen.findByTestId("openrouter-settings")).toBeInTheDocument()
      expect(await screen.findByTestId("openrouter-keys")).toBeInTheDocument()
      expect(screen.getByTestId("config-tab-extras-slot")).toContainElement(
        screen.getByTestId("openrouter-settings")
      )
    })

    it("mounts the CLIProxyAPI panel only for cliproxyapi", async () => {
      const { unmount } = renderHost()
      expect(screen.queryByTestId("cliproxyapi-settings")).not.toBeInTheDocument()
      unmount()

      renderHost({ selectedId: "cliproxyapi" })
      expect(await screen.findByTestId("cliproxyapi-settings")).toBeInTheDocument()
      expect(screen.getByTestId("config-tab-extras-slot")).toContainElement(
        screen.getByTestId("cliproxyapi-settings")
      )
    })

    it("gets the models tab and a usage tab", () => {
      renderHost()
      expect(screen.getByTestId("models-tab")).toBeInTheDocument()
      expect(screen.getByTestId("cost-tab")).toBeInTheDocument()
    })
  })

  describe("a custom provider", () => {
    const custom = {
      id: "my-gateway",
      isCustom: true,
      customName: "My Gateway",
      apiProtocol: "openai",
      customModels: ["a"],
    } as unknown as ProviderDetailHostProps["selectedCustom"]

    it("swaps the connect slot for the inline custom form", () => {
      renderHost({ isCustom: true, selectedCustom: custom, selectedBuiltIn: undefined })
      expect(screen.getByTestId("custom-inline-config")).toBeInTheDocument()
      expect(screen.queryByTestId("config-tab")).not.toBeInTheDocument()
    })

    it("gets the same models tab, with the way to the form where ids are typed", () => {
      const { props } = renderHost({
        selectedId: "my-gateway",
        isCustom: true,
        selectedCustom: custom,
        selectedBuiltIn: undefined,
      })
      const tab = modelsTabProps()
      expect(tab.models.map((model) => model.id)).toEqual(["a"])
      expect(tab.source).toEqual({ kind: "typed" })
      tab.onEditModels!()
      expect(props.onEditCustom).toHaveBeenCalled()
      const patch = () => null
      tab.onSettingsChange(patch)
      expect(settings.updateCustomProvider).toHaveBeenCalledWith("my-gateway", patch)
    })

    it("is the only kind that can be deleted", () => {
      const { unmount } = renderHost({
        isCustom: true,
        selectedCustom: custom,
        selectedBuiltIn: undefined,
      })
      expect(screen.getByTestId("panel-flags")).toHaveTextContent("deletable")
      unmount()

      renderHost()
      expect(screen.getByTestId("panel-flags")).not.toHaveTextContent("deletable")
    })
  })

  describe("a local engine", () => {
    const local = { isLocalProvider: true, selectedId: "ollama" }

    it("gets its own dashboard in the connect slot", async () => {
      renderHost({ ...local, selectedBuiltIn: undefined })
      expect(await screen.findByTestId("local-settings")).toBeInTheDocument()
      expect(screen.queryByTestId("config-tab")).not.toBeInTheDocument()
    })

    it("gets the local model manager instead of the catalog grid", async () => {
      renderHost(local)
      expect(await screen.findByTestId("local-model-manager")).toBeInTheDocument()
      expect(screen.queryByTestId("models-tab")).not.toBeInTheDocument()
    })

    // Recorded here so the change in a later commit is a deliberate edit to a
    // pinned expectation rather than a silent flip. Token counts are written
    // for local engines and nothing renders them today.
    it("has no usage tab today", () => {
      renderHost(local)
      expect(screen.getByTestId("slot-usage")).toHaveTextContent("no-usage-tab")
    })
  })

  describe("a provider that refused its key", () => {
    beforeEach(() => mockRefused.add("openai").add("mine"))
    afterEach(() => mockRefused.clear())

    it.each([
      ["built-in", {}],
      [
        "custom",
        {
          isCustom: true,
          selectedId: "mine",
          selectedBuiltIn: undefined,
          selectedCustom: { id: "mine", customName: "Mine", baseURL: "https://m", apiKey: "k" },
        } as unknown as Partial<ProviderDetailHostProps>,
      ],
    ])("says so for a %s one, over an older verification", (_kind, over) => {
      renderHost({
        selectedSettings: {
          providerId: "openai",
          enabled: true,
          apiKey: "k",
          defaultModel: "m",
          verificationStatus: "verified",
        },
        ...over,
      })
      expect(screen.getByRole("alert")).toHaveTextContent("title")
      expect(screen.getByTestId("panel")).toHaveAttribute("data-connection-status", "error")
    })
  })

  // The rail row and this header pill must agree. A local engine is keyless
  // and defaults to a well-known port, so an empty key and base URL do not
  // mean "not configured" once it is enabled or verified. The rail already
  // applied that rule; the header did not, and read "Not configured" beside a
  // "Connected" rail row.
  describe("header connection status for a local engine", () => {
    const ollama = {
      id: "ollama",
      name: "Ollama",
      defaultModel: "llama3.2",
      models: [],
    } as unknown as ProviderDetailHostProps["selectedBuiltIn"]
    const local = {
      isLocalProvider: true,
      selectedId: "ollama",
      selectedBuiltIn: ollama,
      selectedName: "Ollama",
    }
    const status = () => screen.getByTestId("panel").getAttribute("data-connection-status")

    it("reads an enabled keyless engine with no base URL as untested", () => {
      renderHost({
        ...local,
        selectedSettings: { providerId: "ollama", enabled: true, defaultModel: "llama3.2" },
      })
      expect(status()).toBe("untested")
    })

    it("reads an engine verified in this session as connected", () => {
      renderHost({
        ...local,
        selectedSettings: { providerId: "ollama", enabled: true, defaultModel: "llama3.2" },
        settings: {
          ...settings,
          testResults: { ollama: { success: true } },
        } as unknown as UseProviderSettingsResult,
      })
      expect(status()).toBe("connected")
    })

    // A persisted verification configures the engine on its own, even with
    // the enable switch off.
    it("reads a previously verified engine as connected", () => {
      renderHost({
        ...local,
        selectedSettings: {
          providerId: "ollama",
          enabled: false,
          defaultModel: "llama3.2",
          verificationStatus: "verified",
        },
      })
      expect(status()).toBe("connected")
    })

    it("still reads a disabled, unverified engine as not configured", () => {
      renderHost({
        ...local,
        selectedSettings: { providerId: "ollama", enabled: false, defaultModel: "llama3.2" },
      })
      expect(status()).toBe("not-configured")
    })

    // The keyless rule is scoped to the local category. An enabled cloud
    // provider with no key is still not configured.
    it("does not extend the keyless rule to a cloud provider", () => {
      renderHost({
        selectedSettings: { providerId: "openai", enabled: true, defaultModel: "gpt-4.1" },
      })
      expect(status()).toBe("not-configured")
    })
  })

  describe("an unknown selection", () => {
    it("says so instead of rendering a blank pane", () => {
      renderHost({ selectedBuiltIn: undefined, selectedCustom: undefined, isCustom: false })
      expect(screen.getByTestId("unknown-provider-placeholder")).toBeInTheDocument()
    })
  })

  describe("header affordances", () => {
    it("marks the app default provider", () => {
      renderHost({ isDefault: true })
      expect(screen.getByTestId("panel-flags")).toHaveTextContent("default")
    })

    it("withholds set-as-default when the provider cannot be one", () => {
      renderHost({ canSetDefault: false })
      expect(screen.getByTestId("panel-flags")).not.toHaveTextContent("settable")
    })

    // The back arrow only exists in the mobile push-navigation layout. A split
    // layout passes no handler and the panel renders no arrow.
    it("offers a back arrow only when the caller supplies one", () => {
      const { unmount } = renderHost()
      expect(screen.getByTestId("panel-flags")).not.toHaveTextContent("backable")
      unmount()

      renderHost({ onBack: jest.fn() })
      expect(screen.getByTestId("panel-flags")).toHaveTextContent("backable")
    })
  })

  it("always renders a diagnostics tab, whatever the provider kind", () => {
    const { unmount } = renderHost()
    expect(screen.getByTestId("diagnostics-tab")).toBeInTheDocument()
    unmount()

    renderHost({ isLocalProvider: true, selectedId: "ollama" })
    expect(screen.getByTestId("diagnostics-tab")).toBeInTheDocument()
  })

  // The row / header status reads the connection test; the diagnostics tiles
  // do not. The tab gets the same test so it can say where "Error" came from.
  it("hands the diagnostics tab the connection test behind the header status", () => {
    const { unmount } = renderHost({
      configTestResult: { success: false, error: "Failed to fetch", testedAt: 5 },
    })
    expect(
      JSON.parse(screen.getByTestId("diagnostics-tab").getAttribute("data-connection-test")!)
    ).toEqual({ success: false, error: "Failed to fetch", testedAt: 5 })
    unmount()

    // A custom provider keeps only the outcome string.
    renderHost({
      isCustom: true,
      selectedId: "gw",
      selectedBuiltIn: undefined,
      selectedCustom: { id: "gw", customName: "GW" } as never,
      settings: { ...settings, customTestResults: { gw: "error" } } as never,
    })
    expect(
      JSON.parse(screen.getByTestId("diagnostics-tab").getAttribute("data-connection-test")!)
    ).toEqual({ success: false })
  })

  // Parameters was a tab of its own holding one collapsible block. It is now
  // the last block of Connect, for every provider kind.
  it("puts the request parameters at the end of the connect slot", () => {
    renderHost()
    expect(screen.getByTestId("slot-connect")).toContainElement(
      screen.getByTestId("parameters-tab")
    )
  })

  it("gives a custom endpoint and a local engine the parameters block too", async () => {
    const { unmount } = renderHost({
      isCustom: true,
      selectedBuiltIn: undefined,
      selectedCustom: { id: "gw", customName: "GW" } as never,
    })
    expect(screen.getByTestId("slot-connect")).toContainElement(
      screen.getByTestId("parameters-tab")
    )
    unmount()

    renderHost({ isLocalProvider: true, selectedId: "ollama", selectedBuiltIn: undefined })
    expect(await screen.findByTestId("local-settings")).toBeInTheDocument()
    expect(screen.getByTestId("slot-connect")).toContainElement(
      screen.getByTestId("parameters-tab")
    )
  })

  // The placeholder branch is the one connect case with no parameters block:
  // there is no provider to configure.
  it("gives the unknown-provider placeholder no parameters block", () => {
    renderHost({ selectedBuiltIn: undefined, selectedCustom: undefined, isCustom: false })
    expect(screen.queryByTestId("parameters-tab")).not.toBeInTheDocument()
  })

  it("shows the setup checklist once readiness has been derived", () => {
    const { unmount } = renderHost()
    expect(screen.queryByTestId("setup-checklist")).not.toBeInTheDocument()
    unmount()

    renderHost({
      selectedReadiness: {
        setupChecklist: [],
        eligibility: { testConnection: { allowed: true } },
      } as unknown as ProviderDetailHostProps["selectedReadiness"],
    })
    expect(screen.getByTestId("setup-checklist")).toBeInTheDocument()
  })
})

it("routes transport edits and credential verification from the Config tab to settings", () => {
  const { props } = renderHost()
  fireEvent.click(screen.getByRole("button", { name: "relay headers" }))
  expect(props.setProviderConfig).toHaveBeenCalledWith("openai", {
    customHeaders: { "X-Tenant": "team" },
  })
  fireEvent.click(screen.getByRole("button", { name: "responses transport" }))
  expect(props.setProviderConfig).toHaveBeenCalledWith("openai", { apiFlavor: "responses" })
  fireEvent.click(screen.getByRole("button", { name: "verify credentials" }))
  expect(settings.testProvider).toHaveBeenCalledWith("openai")
})

it.each([false, true])(
  "saves inference settings to the selected provider (custom=%s)",
  (isCustom) => {
    const { props } = renderHost({
      isCustom,
      ...(isCustom
        ? {
            selectedCustom: {
              id: "relay",
              customName: "Relay",
              apiKey: "key",
              baseURL: "https://relay.test",
            } as never,
            selectedId: "relay",
          }
        : {}),
    })
    fireEvent.click(screen.getByRole("button", { name: "save inference settings" }))
    const patch = { inferenceDefaults: { temperature: 0.3 } }
    if (isCustom) expect(settings.updateCustomProvider).toHaveBeenCalledWith("relay", patch)
    else expect(props.setProviderConfig).toHaveBeenCalledWith("openai", patch)
  }
)

it("verifies a custom relay from its setup checklist", () => {
  renderHost({
    isCustom: true,
    selectedId: "relay",
    selectedCustom: { id: "relay", customName: "Relay" } as never,
    selectedReadiness: {
      setupChecklist: [],
      eligibility: { testConnection: { allowed: true } },
    } as never,
  })
  fireEvent.click(screen.getByRole("button", { name: "verify setup" }))
  expect(settings.testCustomProvider).toHaveBeenCalledWith("relay")
})
