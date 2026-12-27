/**
 * @jest-environment jsdom
 */
import React from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { AppSettings } from "@cognia/agent-config-types"
import { offeredModelIds } from "@cognia/provider-routing/provider-model-catalog"
import { patchCustomProvider } from "@/lib/settings/provider-mutations"
import { CustomProviderDialog } from "./custom-provider-dialog"

// Mock next-intl
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

// Mock stores - use stable references to avoid infinite loops
const mockAddCustomProvider = jest.fn()
const mockUpdateCustomProvider = jest.fn()
const mockRemoveCustomProvider = jest.fn()
const mockDiscoverOpenAICompatibleModels = jest.fn()
const mockCustomProviders: Record<string, unknown>[] = []

const mockState = () => ({
  customProviders: mockCustomProviders,
  addCustomProvider: mockAddCustomProvider,
  updateCustomProvider: mockUpdateCustomProvider,
  removeCustomProvider: mockRemoveCustomProvider,
})
jest.mock("@/stores/settings", () => ({
  useSettingsStore: Object.assign(
    (selector: (state: ReturnType<typeof mockState>) => unknown) => selector(mockState()),
    { getState: () => mockState() }
  ),
}))

jest.mock("@cognia/provider-core/providers/model-discovery", () => {
  const actual = jest.requireActual("@cognia/provider-core/providers/model-discovery")
  return {
    ...actual,
    discoverOpenAICompatibleModels: (...args: unknown[]) =>
      mockDiscoverOpenAICompatibleModels(...args),
  }
})

jest.mock("@/lib/ai/infrastructure/api-test", () => ({
  testCustomProviderConnectionByProtocol: jest.fn().mockResolvedValue({ success: true }),
}))
// eslint-disable-next-line @typescript-eslint/no-require-imports
const apiTest = require("@/lib/ai/infrastructure/api-test") as {
  testCustomProviderConnectionByProtocol: jest.Mock
}

// Mock UI components
jest.mock("@/components/ui/button")

jest.mock("@/components/ui/input", () => ({
  Input: ({
    value,
    onChange,
    placeholder,
    type,
    id,
  }: React.InputHTMLAttributes<HTMLInputElement>) => (
    <input
      value={value}
      onChange={onChange}
      placeholder={placeholder}
      type={type}
      id={id}
      data-testid={id || "input"}
    />
  ),
}))

jest.mock("@/components/ui/label")

jest.mock("@/components/ui/badge")

jest.mock("@/components/ui/select", () => ({
  Select: ({ children, value }: { children: React.ReactNode; value?: string }) => (
    <div data-testid="api-protocol-select" data-value={value}>
      {children}
    </div>
  ),
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ children }: { children: React.ReactNode; value: string }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectValue: ({ placeholder }: { placeholder?: string }) => <>{placeholder}</>,
}))

jest.mock("@/components/ui/dialog")

describe("CustomProviderDialog", () => {
  const defaultProps = {
    open: true,
    onOpenChange: jest.fn(),
    editingProviderId: null,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockAddCustomProvider.mockResolvedValue("custom-provider")
    mockUpdateCustomProvider.mockResolvedValue(undefined)
    mockRemoveCustomProvider.mockResolvedValue(undefined)
    mockCustomProviders.length = 0
  })

  it("renders when open", () => {
    render(<CustomProviderDialog {...defaultProps} />)
    expect(screen.getByTestId("dialog")).toBeInTheDocument()
  })

  // The dialog is a grid, whose column grows with its content unless told not to.
  it("keeps its form as narrow as the dialog", () => {
    render(<CustomProviderDialog {...defaultProps} />)
    expect(screen.getByTestId("provider-name").closest(".py-4")).toHaveClass("min-w-0")
  })

  it("does not render when closed", () => {
    render(<CustomProviderDialog {...defaultProps} open={false} />)
    expect(screen.queryByTestId("dialog")).not.toBeInTheDocument()
  })

  it("displays add provider title when not editing", () => {
    render(<CustomProviderDialog {...defaultProps} />)
    expect(screen.getByText("addCustomProvider")).toBeInTheDocument()
  })

  it("lists plugin-contributed protocol adapters in the protocol picker", async () => {
    const { registerProtocolAdapter, __resetProtocolAdaptersForTesting } =
      await import("@cognia/provider-core/providers/protocol-adapter-registry")
    registerProtocolAdapter(
      {
        id: "acme-plugin:wire",
        label: "Acme Wire",
        spec: {
          kind: "openai-compatible-variant",
          urlTemplate: "{baseURL}/chat",
          responsePaths: { textDelta: "choices[0].delta.content" },
        },
      },
      { pluginId: "acme-plugin" }
    )
    try {
      render(<CustomProviderDialog {...defaultProps} />)
      expect(screen.getByText("Acme Wire")).toBeInTheDocument()
      // Built-ins are still present alongside.
      expect(screen.getByText("OpenAI")).toBeInTheDocument()
    } finally {
      __resetProtocolAdaptersForTesting()
    }
  })

  it("displays provider name input", () => {
    render(<CustomProviderDialog {...defaultProps} />)
    expect(screen.getByText("providerName")).toBeInTheDocument()
  })

  it("displays base URL input", () => {
    render(<CustomProviderDialog {...defaultProps} />)
    expect(screen.getByText("baseURL")).toBeInTheDocument()
  })

  it("displays API key input", () => {
    render(<CustomProviderDialog {...defaultProps} />)
    expect(screen.getByText("apiKeyOptional")).toBeInTheDocument()
  })

  it("displays models section", () => {
    render(<CustomProviderDialog {...defaultProps} />)
    expect(screen.getByText("models")).toBeInTheDocument()
  })

  it("displays save button", () => {
    render(<CustomProviderDialog {...defaultProps} />)
    expect(screen.getByText("save")).toBeInTheDocument()
  })

  it("displays cancel button", () => {
    render(<CustomProviderDialog {...defaultProps} />)
    expect(screen.getByText("cancel")).toBeInTheDocument()
  })

  it("displays test button", () => {
    render(<CustomProviderDialog {...defaultProps} />)
    expect(screen.getByText("test")).toBeInTheDocument()
  })

  it("shows the OpenAI endpoint-family (apiFlavor) picker for the openai protocol", () => {
    // Default protocol is openai → the Responses/Chat override is offered.
    render(<CustomProviderDialog {...defaultProps} />)
    expect(screen.getByText("apiFlavor")).toBeInTheDocument()
    expect(screen.getByText("apiFlavorResponses")).toBeInTheDocument()
    expect(screen.getByText("apiFlavorChat")).toBeInTheDocument()
  })

  it("loads a saved apiFlavor when editing an openai custom provider", async () => {
    mockCustomProviders.push({
      id: "custom-resp",
      providerId: "custom-resp",
      customName: "Azure Custom",
      name: "Azure Custom",
      isCustom: true,
      baseURL: "https://x.openai.azure.com",
      apiKey: "az-key",
      apiProtocol: "openai",
      apiFlavor: "responses",
      customModels: ["gpt-5"],
      defaultModel: "gpt-5",
      enabled: true,
    })

    render(<CustomProviderDialog {...defaultProps} editingProviderId="custom-resp" />)

    // Source seeds via setTimeout(0); the flavor Select wrapper carries the
    // loaded value once hydrated (both protocol + flavor share the mock testid).
    await waitFor(() => {
      const selects = screen.getAllByTestId("api-protocol-select")
      expect(selects.some((el) => el.getAttribute("data-value") === "responses")).toBe(true)
    })
  })

  it("starts a new provider from what the caller knows, and saves nothing by itself", async () => {
    const prefill = {
      customName: "Mine",
      baseURL: "http://127.0.0.1:8000/v1",
      customModels: ["qwen3"],
    }
    render(<CustomProviderDialog {...defaultProps} prefill={prefill} />)
    await waitFor(() => expect(screen.getByTestId("base-url")).toHaveValue(prefill.baseURL))
    expect(mockAddCustomProvider).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText("save"))
    await waitFor(() =>
      expect(mockAddCustomProvider).toHaveBeenCalledWith(expect.objectContaining(prefill))
    )
  })

  it("uses the saved provider identity for a billable connection check", async () => {
    mockCustomProviders.push({
      id: "relay",
      providerId: "relay",
      customName: "Relay",
      name: "Relay",
      isCustom: true,
      baseURL: "https://relay.test",
      apiKey: "k",
      apiProtocol: "anthropic",
      customModels: ["m"],
      defaultModel: "m",
      enabled: true,
    })
    render(<CustomProviderDialog {...defaultProps} editingProviderId="relay" />)
    await waitFor(() => expect(screen.getByTestId("base-url")).toHaveValue("https://relay.test"))
    fireEvent.click(screen.getByText("test"))
    await waitFor(() =>
      expect(apiTest.testCustomProviderConnectionByProtocol).toHaveBeenCalledWith(
        "https://relay.test",
        "k",
        "anthropic",
        "m",
        undefined,
        "relay"
      )
    )
  })

  it("loads discovered models for remote-only custom providers when editing", async () => {
    mockCustomProviders.push({
      id: "custom-discovered",
      providerId: "custom-discovered",
      customName: "Remote Custom",
      name: "Remote Custom",
      isCustom: true,
      baseURL: "https://custom.example.com/v1",
      apiKey: "sk-custom",
      apiProtocol: "openai",
      customModels: [],
      discoveredModels: [
        {
          id: "provider/alpha-1",
          name: "Alpha 1",
          supportsTools: true,
          supportsStreaming: true,
        },
      ],
      discoveredModelsLastFetched: 1_700_000_000_000,
      defaultModel: "provider/alpha-1",
      enabled: true,
    })

    render(<CustomProviderDialog {...defaultProps} editingProviderId="custom-discovered" />)

    // Source seeds via setTimeout(0); wait for hydration before asserting.
    await waitFor(() => {
      expect(screen.getByText("Alpha 1")).toBeInTheDocument()
    })
  })

  it("keeps an edited provider open until the update is persisted", async () => {
    let resolveUpdate: (() => void) | undefined
    mockUpdateCustomProvider.mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveUpdate = resolve))
    )
    mockCustomProviders.push({
      id: "custom-pending",
      providerId: "custom-pending",
      customName: "Pending Provider",
      name: "Pending Provider",
      isCustom: true,
      baseURL: "https://custom.example.com/v1",
      apiKey: "sk-custom",
      apiProtocol: "openai",
      customModels: ["model-1"],
      defaultModel: "model-1",
      enabled: true,
    })
    const onOpenChange = jest.fn()
    render(
      <CustomProviderDialog open onOpenChange={onOpenChange} editingProviderId="custom-pending" />
    )
    await waitFor(() => expect(screen.getByDisplayValue("Pending Provider")).toBeInTheDocument())

    fireEvent.click(screen.getByText("save"))
    expect(screen.getByText("saving")).toBeDisabled()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)

    resolveUpdate?.()
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it("preserves the editor and reports a failed provider mutation", async () => {
    mockUpdateCustomProvider.mockRejectedValueOnce(new Error("database unavailable"))
    mockCustomProviders.push({
      id: "custom-failed",
      providerId: "custom-failed",
      customName: "Failed Provider",
      name: "Failed Provider",
      isCustom: true,
      baseURL: "https://custom.example.com/v1",
      apiKey: "sk-custom",
      apiProtocol: "openai",
      customModels: ["model-1"],
      defaultModel: "model-1",
      enabled: true,
    })
    const onOpenChange = jest.fn()
    render(
      <CustomProviderDialog open onOpenChange={onOpenChange} editingProviderId="custom-failed" />
    )
    await waitFor(() => expect(screen.getByDisplayValue("Failed Provider")).toBeInTheDocument())

    fireEvent.click(screen.getByText("save"))

    expect(await screen.findByRole("alert")).toHaveTextContent("customProviderMutationFailed")
    expect(screen.getByDisplayValue("Failed Provider")).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it("persists shared discovered model cache after refreshing openai-compatible models", async () => {
    mockDiscoverOpenAICompatibleModels.mockResolvedValue([
      {
        id: "provider/alpha-1",
        name: "Alpha 1",
        contextLength: 64000,
        supportsTools: true,
        supportsStreaming: true,
      },
    ])

    render(<CustomProviderDialog {...defaultProps} />)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })

    fireEvent.change(screen.getByTestId("provider-name"), {
      target: { value: "Remote Custom" },
    })
    fireEvent.change(screen.getByTestId("base-url"), {
      target: { value: "https://custom.example.com/v1" },
    })
    fireEvent.change(screen.getByTestId("api-key"), {
      target: { value: "sk-custom" },
    })
    fireEvent.click(screen.getByRole("button", { name: "clickRefreshToLoad" }))

    await waitFor(() => {
      expect(mockDiscoverOpenAICompatibleModels).toHaveBeenCalledWith({
        baseURL: "https://custom.example.com/v1",
        apiKey: "sk-custom",
      })
    })

    // Discovery state is committed asynchronously; wait until the save button
    // re-enables (i.e. availableModels.length > 0 has propagated) before
    // firing the save click.
    await waitFor(() => {
      expect(screen.getByText("save")).not.toBeDisabled()
    })

    fireEvent.click(screen.getByText("save"))

    await waitFor(() => {
      expect(mockAddCustomProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          customName: "Remote Custom",
          baseURL: "https://custom.example.com/v1",
          apiKey: "sk-custom",
          apiProtocol: "openai",
          customModels: [],
          discoveredModels: [
            expect.objectContaining({
              id: "provider/alpha-1",
              name: "Alpha 1",
            }),
          ],
          discoveredModelsLastFetched: expect.any(Number),
          defaultModel: "provider/alpha-1",
        })
      )
    })
  })

  describe("a draft whose connection changes", () => {
    const saved = {
      id: "relay",
      providerId: "relay",
      customName: "Relay",
      name: "Relay",
      isCustom: true,
      baseURL: "https://a.example/v1",
      apiKey: "fake-key",
      apiProtocol: "openai",
      customHeaders: { "X-Tenant": "acme" },
      customModels: ["manual"],
      discoveredModels: [{ id: "old-default", name: "Old default" }],
      discoveredModelsLastFetched: 1,
      defaultModel: "old-default",
      enabled: false,
    }

    async function edit(row: Record<string, unknown> = {}) {
      mockCustomProviders.push({ ...saved, ...row })
      const view = render(<CustomProviderDialog {...defaultProps} editingProviderId="relay" />)
      await waitFor(() => expect(screen.getByTestId("base-url")).toHaveValue(saved.baseURL))
      return view
    }
    const type = (field: string, value: string) =>
      fireEvent.change(screen.getByTestId(field), { target: { value } })
    /** The settings after the save the dialog asked for, as the store makes it. */
    const saveSettings = async (current: Partial<AppSettings> = {}) => {
      fireEvent.click(screen.getByText("save"))
      await waitFor(() => expect(mockUpdateCustomProvider).toHaveBeenCalled())
      const [id, patch] = mockUpdateCustomProvider.mock.calls[0]
      const settings = {
        ...current,
        customProviders: mockCustomProviders,
      } as unknown as AppSettings
      return { ...settings, ...patchCustomProvider(settings, id, patch) } as AppSettings
    }
    const save = async () => (await saveSettings()).customProviders![0]

    it("lists models with the draft's own headers", async () => {
      mockDiscoverOpenAICompatibleModels.mockResolvedValue([{ id: "new" }])
      await edit()
      fireEvent.click(screen.getByRole("button", { name: "clickRefreshToLoad" }))
      await waitFor(() =>
        expect(mockDiscoverOpenAICompatibleModels).toHaveBeenCalledWith({
          baseURL: saved.baseURL,
          apiKey: saved.apiKey,
          customHeaders: saved.customHeaders,
        })
      )
      expect(await screen.findByText("new")).toBeInTheDocument()
    })

    it.each([
      ["address", "base-url", "https://b.example/v1"],
      ["key", "api-key", "fake-other"],
    ])("ignores models listed before the %s changed", async (_name, field, value) => {
      let answer!: (models: unknown) => void
      mockDiscoverOpenAICompatibleModels.mockReturnValue(
        new Promise((resolve) => (answer = resolve))
      )
      await edit()
      fireEvent.click(screen.getByRole("button", { name: "clickRefreshToLoad" }))
      type(field, value)
      await act(async () => answer([{ id: "a-only", name: "Only on A" }]))
      expect(screen.queryByText("Only on A")).not.toBeInTheDocument()
      // The next refresh does not wait for the old one.
      expect(screen.getByRole("button", { name: "clickRefreshToLoad" })).toBeEnabled()
    })

    it("saves a default the provider still offers", async () => {
      await edit()
      type("base-url", "https://b.example/v1")
      const row = await save()
      expect(row).toMatchObject({
        baseURL: "https://b.example/v1",
        customModels: ["manual"],
        defaultModel: "manual",
      })
      expect(row.discoveredModels).toBeUndefined()
    })

    it("keeps every field that was not edited here as it is when it is saved", async () => {
      await edit()
      type("provider-name", "Renamed")
      mockCustomProviders.splice(0, 1, {
        ...saved,
        enabled: true,
        apiKey: "fake-rotated",
        discoveredModels: [{ id: "found-meanwhile" }],
      })
      expect(await save()).toEqual({
        ...saved,
        customName: "Renamed",
        name: "Renamed",
        models: saved.customModels,
        enabled: true,
        apiKey: "fake-rotated",
        discoveredModels: [{ id: "found-meanwhile" }],
      })
    })

    it("saves a key together with the address it was typed beside", async () => {
      await edit()
      type("api-key", "fake-other")
      mockCustomProviders.splice(0, 1, { ...saved, baseURL: "https://b.example/v1" })
      expect(await save()).toMatchObject({ apiKey: "fake-other", baseURL: saved.baseURL })
    })

    it("does not offer the previous key's models under another key", async () => {
      await edit()
      type("api-key", "fake-other")
      expect(screen.queryByText("Old default")).not.toBeInTheDocument()
      const row = await save()
      expect(row.discoveredModels).toBeUndefined()
      expect(row.discoveredModelsLastFetched).toBeUndefined()
    })

    it("saves the list it fetched for the key it saves", async () => {
      mockDiscoverOpenAICompatibleModels.mockResolvedValue([{ id: "new" }])
      await edit()
      type("api-key", "fake-other")
      fireEvent.click(screen.getByRole("button", { name: "clickRefreshToLoad" }))
      await screen.findByText("new")
      expect(await save()).toMatchObject({
        apiKey: "fake-other",
        discoveredModels: [{ id: "new" }],
        discoveredModelsLastFetched: expect.any(Number),
      })
    })

    it.each([
      ["the name", () => type("provider-name", "Renamed")],
      ["the key", () => type("api-key", "fake-other")],
    ])("changes no default when only %s is edited", async (_name, change) => {
      // The list that had both defaults went with an earlier key.
      await edit({ discoveredModels: undefined, defaultModel: "own" })
      change()
      for (const appDefault of ["own", "another-one"]) {
        mockUpdateCustomProvider.mockClear()
        const next = await saveSettings({ defaultProvider: "relay", defaultModel: appDefault })
        expect(next.customProviders![0].defaultModel).toBe("own")
        expect(next.defaultModel).toBe(appDefault)
      }
    })

    describe("a removed model", () => {
      const remove = (index: number) =>
        fireEvent.click(screen.getAllByRole("button", { name: "removeModel" })[index])
      const chosen = {
        customModels: ["m1", "m2", "m3"],
        discoveredModels: undefined,
        defaultModel: "m1",
      }

      it("leaves the chosen models and the ones kept from Auto", async () => {
        await edit({ ...chosen, enabledModels: ["m1", "m2"], autoExcludedModels: ["m2"] })
        remove(1)
        const row = await save()
        expect(offeredModelIds("relay", row)).toEqual(["m1"])
        expect(row.autoExcludedModels).toBeUndefined()
      })

      it("does not switch every model on when it was the last chosen one", async () => {
        await edit({ ...chosen, enabledModels: ["m2"] })
        remove(1)
        expect(offeredModelIds("relay", await save())).toEqual(["m1"])
      })

      it("hands the default to a model that is switched on", async () => {
        await edit({ ...chosen, enabledModels: ["m1", "m3"] })
        remove(0)
        const row = await save()
        expect(row.defaultModel).toBe("m3")
        expect(offeredModelIds("relay", row)).toEqual(["m3"])
      })

      it("leaves a list the provider was asked for", async () => {
        await edit()
        remove(0)
        expect(await save()).toMatchObject({ discoveredModels: [], defaultModel: "manual" })
      })

      it("stays chosen when it is added again before saving", async () => {
        await edit({ ...chosen, enabledModels: ["m1", "m2"] })
        remove(1)
        fireEvent.change(screen.getByPlaceholderText("modelPlaceholder"), {
          target: { value: "m2" },
        })
        fireEvent.click(screen.getByRole("button", { name: "addModel" }))
        expect(offeredModelIds("relay", await save())).toEqual(["m1", "m2"])
      })
    })

    describe("an added model", () => {
      const add = (value: string) => {
        fireEvent.change(screen.getByPlaceholderText("modelPlaceholder"), { target: { value } })
        fireEvent.click(screen.getByRole("button", { name: "addModel" }))
      }
      const typed = { customModels: ["m1", "m2"], discoveredModels: undefined, defaultModel: "m1" }

      it("is on beside the models that were chosen", async () => {
        await edit({ ...typed, enabledModels: ["m1"] })
        add("m3")
        expect(offeredModelIds("relay", await save())).toEqual(["m1", "m3"])
      })

      it("leaves every other model on when nothing was chosen", async () => {
        await edit(typed)
        add("m3")
        const row = await save()
        expect(row.enabledModels).toBeUndefined()
        expect(offeredModelIds("relay", row)).toEqual(["m1", "m2", "m3"])
      })
    })

    it("does not decide whether the provider is on", async () => {
      await edit()
      expect((await save()).enabled).toBe(saved.enabled)
    })

    it("drops a test answer that belongs to the previous key or model", async () => {
      let answer!: (result: unknown) => void
      apiTest.testCustomProviderConnectionByProtocol.mockReturnValueOnce(
        new Promise((resolve) => (answer = resolve))
      )
      await edit()
      fireEvent.click(screen.getByText("test"))
      type("api-key", "fake-other")
      await act(async () => answer({ success: true, message: "ok" }))
      expect(screen.queryByText("configTab.connectionSuccess")).not.toBeInTheDocument()

      fireEvent.click(screen.getByText("test"))
      expect(await screen.findByText("configTab.connectionSuccess")).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "manual" }))
      expect(screen.queryByText("configTab.connectionSuccess")).not.toBeInTheDocument()
    })

    it("keeps what was typed when a stored provider is written meanwhile", async () => {
      const view = await edit()
      type("provider-name", "Typed name")
      type("base-url", "https://typed.example/v1")
      // A verification, a key rotation or another window: every row is new.
      mockCustomProviders.splice(0, 1, { ...saved, verificationStatus: "verified" })
      view.rerender(<CustomProviderDialog {...defaultProps} editingProviderId="relay" />)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
      expect(screen.getByTestId("provider-name")).toHaveValue("Typed name")
      expect(screen.getByTestId("base-url")).toHaveValue("https://typed.example/v1")
      expect(screen.getByTestId("api-key")).toHaveValue(saved.apiKey)
    })
  })

  describe("connection test (shared useConnectionTest hook)", () => {
    // The dialog's mount effect schedules a `setTimeout(...,0)` field reset
    // (see the "Load data when editing" effect). Flush it before typing so
    // the reset doesn't race and clobber the values fired below.
    async function renderAndFlushMountReset() {
      render(<CustomProviderDialog {...defaultProps} />)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
      fireEvent.change(screen.getByPlaceholderText("modelPlaceholder"), {
        target: { value: "gateway-model" },
      })
      fireEvent.click(screen.getByRole("button", { name: "addModel" }))
    }

    it("permits a base-URL-only test for a keyless gateway", async () => {
      await renderAndFlushMountReset()
      fireEvent.change(screen.getByTestId("base-url"), {
        target: { value: "http://localhost:11434/v1" },
      })

      fireEvent.click(screen.getByText("test"))

      await waitFor(() =>
        expect(apiTest.testCustomProviderConnectionByProtocol).toHaveBeenCalledWith(
          "http://localhost:11434/v1",
          "",
          "openai",
          "gateway-model",
          undefined
        )
      )
      // A local endpoint may stay keyless, so no "key required" hint.
      expect(screen.queryByTestId("custom-provider-key-hint")).toBeNull()
    })

    it("explains that a keyless public endpoint cannot be enabled", async () => {
      await renderAndFlushMountReset()
      fireEvent.change(screen.getByTestId("base-url"), {
        target: { value: "https://gateway.example/v1" },
      })
      expect(screen.getByTestId("custom-provider-key-hint")).toHaveTextContent(
        "customProviderKeyRequiredForPublicEndpoint"
      )
    })

    it("shows the ConnectionStatusCard success state and forwards latency", async () => {
      apiTest.testCustomProviderConnectionByProtocol.mockResolvedValueOnce({
        success: true,
        message: "Connected successfully.",
        latency_ms: 88,
      })
      await renderAndFlushMountReset()
      fireEvent.change(screen.getByTestId("base-url"), {
        target: { value: "https://custom.example.com/v1" },
      })
      fireEvent.change(screen.getByTestId("api-key"), { target: { value: "sk-x" } })
      fireEvent.click(screen.getByText("test"))

      expect(await screen.findByText("configTab.connectionSuccess")).toBeInTheDocument()
      expect(screen.getByText(/88/)).toBeInTheDocument()
    })

    it("shows the ConnectionStatusCard error state with the failure message", async () => {
      apiTest.testCustomProviderConnectionByProtocol.mockResolvedValueOnce({
        success: false,
        message: "API error: 401",
      })
      await renderAndFlushMountReset()
      fireEvent.change(screen.getByTestId("base-url"), {
        target: { value: "https://custom.example.com/v1" },
      })
      fireEvent.change(screen.getByTestId("api-key"), { target: { value: "bad-key" } })
      fireEvent.click(screen.getByText("test"))

      expect(await screen.findByText("configTab.connectionFailed")).toBeInTheDocument()
      expect(screen.getByText("API error: 401")).toBeInTheDocument()
    })

    it("shows the amber 'limited' state instead of collapsing it into success", async () => {
      apiTest.testCustomProviderConnectionByProtocol.mockResolvedValueOnce({
        success: true,
        outcome: "limited",
        message: "Verified with caveats.",
      })
      await renderAndFlushMountReset()
      fireEvent.change(screen.getByTestId("base-url"), {
        target: { value: "https://custom.example.com/v1" },
      })
      fireEvent.change(screen.getByTestId("api-key"), { target: { value: "sk-x" } })
      fireEvent.click(screen.getByText("test"))

      expect(await screen.findByText("verificationLimited")).toBeInTheDocument()
      expect(screen.queryByText("configTab.connectionSuccess")).not.toBeInTheDocument()
    })

    it("clears a stale result when the base URL is edited again", async () => {
      apiTest.testCustomProviderConnectionByProtocol.mockResolvedValueOnce({
        success: false,
        message: "API error: 401",
      })
      await renderAndFlushMountReset()
      fireEvent.change(screen.getByTestId("base-url"), {
        target: { value: "https://custom.example.com/v1" },
      })
      fireEvent.change(screen.getByTestId("api-key"), { target: { value: "bad-key" } })
      fireEvent.click(screen.getByText("test"))
      expect(await screen.findByText("configTab.connectionFailed")).toBeInTheDocument()

      fireEvent.change(screen.getByTestId("base-url"), {
        target: { value: "https://retry.example.com/v1" },
      })
      expect(screen.queryByText("configTab.connectionFailed")).not.toBeInTheDocument()
    })
  })
})
