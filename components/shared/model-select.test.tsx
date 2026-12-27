/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { TooltipProvider } from "@/components/ui/tooltip"

import { MODEL_SELECT_TRIGGER_ATTRIBUTE, ModelSelect } from "./model-select"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { useSettingsStore } from "@/stores/settings"
import { useModelPickerPreferencesStore } from "@/stores/shared/model-picker-preferences-store"
import { PROVIDERS } from "@cognia/provider-types/provider"
import enMessages from "@/i18n/messages/en.json"
import { primeModelsDevCatalogCache } from "@/lib/ai/providers/models-dev-sync"

// Radix Popover + cmdk Command need these pointer/scroll primitives in jsdom.
beforeAll(() => {
  if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = () => false
  if (!Element.prototype.setPointerCapture) Element.prototype.setPointerCapture = () => {}
  if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = () => {}
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
})

mountWindowedRows()

const useIsMobileMock = jest.fn().mockReturnValue(false)
jest.mock("@/hooks/ui/use-mobile", () => ({
  useIsMobile: () => useIsMobileMock(),
}))

// A plain browser has no sign-in to ask a shell about, so a provider without a
// key is known to need setup instead of being unknown.
jest.mock("@/lib/runtime/standalone-mode", () => ({
  ...jest.requireActual("@/lib/runtime/standalone-mode"),
  isStandaloneChatMode: () => true,
}))

beforeEach(() => {
  useIsMobileMock.mockReset().mockReturnValue(false)
  useModelPickerPreferencesStore.setState({ favoriteModels: [], recentModels: [] })
})

afterEach(() => act(() => primeModelsDevCatalogCache(null)))

const ANTHROPIC_MODEL = PROVIDERS.anthropic.defaultModel
const ANTHROPIC_NAME = PROVIDERS.anthropic.models.find((m) => m.id === ANTHROPIC_MODEL)?.name

function seedSettings() {
  useSettingsStore.setState({
    settings: {
      providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant-test" } },
      customProviders: [],
    },
  } as never)
}

function renderSelect(props: Partial<React.ComponentProps<typeof ModelSelect>> = {}) {
  return render(
    <TooltipProvider>
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ModelSelect model={ANTHROPIC_MODEL} provider="anthropic" onSelect={jest.fn()} {...props} />
      </NextIntlClientProvider>
    </TooltipProvider>
  )
}

describe("ModelSelect headings", () => {
  it("renders the provider name once with its refresh action in the same heading", () => {
    const refresh = jest.fn()
    renderSelect({
      leadingGroups: [
        {
          providerId: "pi",
          providerName: "Pi",
          models: [{ id: "m1", name: "Plugin model" }],
          headingAction: <button onClick={refresh}>Refresh models</button>,
        },
      ],
    })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(screen.getAllByText("Pi")).toHaveLength(1)
    fireEvent.click(screen.getByRole("button", { name: "Refresh models" }))
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByText("Plugin model")).toBeInTheDocument()
  })
})

describe("ModelSelect", () => {
  beforeEach(() => seedSettings())

  it("includes the visible Auto badge and automatic model label in its name", () => {
    renderSelect({ model: "auto" })
    const trigger = screen.getByRole("button", { name: /switch model/i })
    expect(trigger).toHaveAccessibleName(
      expect.stringContaining(enMessages.chat.composer.modelPicker.autoBadge)
    )
    expect(trigger).toHaveAccessibleName(
      expect.stringContaining(enMessages.chat.composer.modelPicker.autoModel)
    )
  })

  it("labels the trigger with the catalog display name", () => {
    renderSelect()
    expect(screen.getByRole("button").textContent).toContain(ANTHROPIC_NAME)
    expect(screen.getByRole("button")).toHaveAccessibleName(
      expect.stringContaining(ANTHROPIC_NAME!)
    )
  })

  it("keeps a retired configured pin visible with a translated explanation, without selecting it", () => {
    const retired = "claude-3-haiku-20240307"
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: true, defaultModel: retired } },
        customProviders: [],
      },
    } as never)
    const onSelect = jest.fn()
    renderSelect({ model: retired, onSelect })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const row = screen.getAllByRole("option").find((item) => item.textContent?.includes(retired))
    expect(row).toHaveAttribute("data-disabled", "true")
    expect(row).toHaveTextContent(enMessages.modelCatalog.lifecycles.retired)
    fireEvent.click(row!)
    expect(onSelect).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().settings?.providerSettings?.anthropic?.defaultModel).toBe(
      retired
    )
  })

  it("refreshes an open picker when catalog sync retires a discovered model", () => {
    const modelId = "account-discovered-model"
    const catalogRow = (status: string) => ({
      id: "singleton",
      fetchedAt: 1,
      source: "remote" as const,
      providers: {
        anthropic: {
          modelsDevId: "anthropic",
          name: "Anthropic",
          models: [{ id: modelId, name: "Discovered model", status }],
        },
      },
    })
    primeModelsDevCatalogCache(catalogRow("active"))
    useSettingsStore.setState({
      settings: {
        providerSettings: {
          anthropic: {
            enabled: true,
            discoveredModels: [{ id: modelId, name: "Discovered model" }],
          },
        },
        customProviders: [],
      },
    } as never)
    renderSelect()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(screen.getByRole("option", { name: /Discovered model/ })).toBeInTheDocument()
    act(() => primeModelsDevCatalogCache(catalogRow("retired")))
    expect(screen.queryByRole("option", { name: /Discovered model/ })).not.toBeInTheDocument()
  })

  it("reports the provider alongside the model on selection", () => {
    const onSelect = jest.fn()
    renderSelect({ onSelect })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const other = PROVIDERS.anthropic.models.find((m) => m.id !== ANTHROPIC_MODEL)!
    fireEvent.click(screen.getByText(other.name))
    expect(onSelect).toHaveBeenCalledWith({ providerId: "anthropic", modelId: other.id })
  })

  it("hides the Auto routing row unless the surface can honour it", () => {
    renderSelect()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(
      screen.queryByText(enMessages.chat.composer.modelPicker.autoModel)
    ).not.toBeInTheDocument()
  })

  it("shows and reports the Auto row when a handler is supplied", () => {
    const onSelectAuto = jest.fn()
    renderSelect({ onSelectAuto })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    fireEvent.click(screen.getByText(enMessages.chat.composer.modelPicker.autoModel))
    expect(onSelectAuto).toHaveBeenCalled()
  })

  it("puts the active tick and the model metadata on the right of the row", () => {
    renderSelect()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    // The trigger carries the same name, so pick the occurrence inside a row.
    const row = screen
      .getAllByText(ANTHROPIC_NAME!)
      .map((el) => el.closest("[data-slot='command-item']"))
      .find(Boolean)
    expect(row).toBeTruthy()
    const children = Array.from(row!.children)
    // Identity column first, tick last — nothing indents the name off the
    // left edge, and the row's trailing space is where the tick lives.
    expect(children[0]).toHaveTextContent(ANTHROPIC_NAME!)
    expect(children.at(-1)?.tagName.toLowerCase()).toBe("svg")
  })

  it("keeps the trigger shrinkable so long model ids truncate", () => {
    renderSelect({ model: "a-very-long-provider-scoped-model-identifier" })
    const trigger = screen.getByRole("button")
    expect(trigger.className).toContain("min-w-0")
    expect(trigger.className).toContain("max-w-full")
  })
})

describe("ModelSelect for a field that names its provider", () => {
  beforeEach(() => seedSettings())

  it("puts the provider beside the model on the closed trigger", () => {
    renderSelect({ namesProvider: true })
    expect(screen.getByRole("button").textContent).toBe(`${ANTHROPIC_NAME} · Anthropic`)
  })

  it("takes the name from the caller's own group", () => {
    renderSelect({
      namesProvider: true,
      provider: "openai",
      model: "gpt-org",
      leadingGroups: [
        { providerId: "openai", providerName: "Org", models: [{ id: "gpt-org", name: "Org GPT" }] },
      ],
    })
    expect(screen.getByRole("button").textContent).toBe("Org GPT · OpenAI")
  })
})

describe("ModelSelect with the user's aliases", () => {
  const ENTRY = { providerId: "anthropic", modelId: ANTHROPIC_MODEL }

  beforeEach(() => {
    seedSettings()
    useSettingsStore.setState((state) => ({
      settings: {
        ...state.settings!,
        modelMappings: [
          { id: "a", alias: "work", enabled: true, providers: [ENTRY] },
          { id: "b", alias: "retired", enabled: false, providers: [ENTRY] },
        ] as never,
      },
    }))
  })

  it.each([
    ["is off", { enabled: false }],
    ["needs setup", { enabled: true }],
    ["has the model turned off", { enabled: true, apiKey: "sk", allModelsDisabled: true }],
  ])("locks an alias whose only provider %s, and says so", (_case, row) => {
    const onSelect = jest.fn()
    useSettingsStore.setState((state) => ({
      settings: {
        ...state.settings!,
        providerSettings: { openai: { providerId: "openai", ...row } } as never,
        modelMappings: [
          {
            id: "a",
            alias: "work",
            enabled: true,
            providers: [{ providerId: "openai", modelId: "gpt-4o" }],
          },
        ] as never,
      },
    }))
    renderSelect({ offersAliases: true, onSelect })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const option = screen.getByRole("option", { name: /work/ })
    expect(option).toHaveAttribute("aria-disabled", "true")
    expect(option).toHaveTextContent(enMessages.chat.composer.modelPicker.aliasCannotRun)
    fireEvent.click(option)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("lists a name once, and leaves Auto's name to Auto", () => {
    useSettingsStore.setState((state) => ({
      settings: {
        ...state.settings!,
        modelMappings: ["work", "Work", "auto"].map((alias, id) => ({
          id: String(id),
          alias,
          enabled: true,
          providers: [ENTRY],
        })) as never,
      },
    }))
    renderSelect({ offersAliases: true, provider: "", model: "work" })
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getAllByRole("option", { name: /^(work|auto)/i })).toHaveLength(1)
  })

  it("lists those that are on, reports one without a provider and keeps it out of Recent", () => {
    const onSelect = jest.fn()
    renderSelect({ offersAliases: true, onSelect })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(screen.getByText(enMessages.chat.composer.modelPicker.aliases)).toBeInTheDocument()
    expect(screen.queryByText("retired")).toBeNull()
    fireEvent.click(screen.getByText("work"))
    expect(onSelect).toHaveBeenCalledWith({ providerId: "", modelId: "work" })
    expect(useModelPickerPreferencesStore.getState().recentModels).toEqual([])
  })

  it("ticks and names the active one", () => {
    renderSelect({ offersAliases: true, provider: "", model: "work" })
    expect(screen.getByRole("button")).toHaveTextContent("work")
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("work")
  })

  it("lists none for a surface that needs one model", () => {
    renderSelect()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(screen.queryByText("work")).toBeNull()
  })
})

describe("ModelSelect placeholder", () => {
  it("names the fallback when no model is set, and yields to a real one", () => {
    seedSettings()
    const { unmount } = renderSelect({ model: "", provider: "", placeholder: "App default" })
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveAccessibleName(
      "Switch model: App default"
    )
    unmount()
    renderSelect({ placeholder: "App default" })
    expect(screen.getByRole("button", { name: /switch model/i })).not.toHaveTextContent(
      "App default"
    )
  })
})

describe("ModelSelect shells", () => {
  // ADR-0270 amendment A1: the composer opens the picker for the welcome's
  // quota notice by activating the marked trigger.
  it("marks its trigger so a host can open it exactly as a click would", () => {
    renderSelect({ onSelectAuto: undefined })
    const trigger = document.querySelector<HTMLButtonElement>(`[${MODEL_SELECT_TRIGGER_ATTRIBUTE}]`)
    expect(trigger).toBe(screen.getByRole("button", { name: /switch model/i }))
    act(() => trigger!.click())
    expect(screen.getByTestId("model-select-panel")).toBeInTheDocument()
  })

  it("opens an anchored panel carrying the overlay tier on a desktop pane", () => {
    renderSelect({ onSelectAuto: undefined })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const panel = screen.getByTestId("model-select-panel")
    expect(panel).toHaveAttribute("data-surface-layer", "overlay")
    expect(screen.queryByTestId("responsive-picker-drawer")).toBeNull()
  })

  it("opens a bottom sheet on a phone instead of a popover into the keyboard", () => {
    useIsMobileMock.mockReturnValue(true)
    renderSelect()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(screen.getByTestId("model-select-panel")).toBeInTheDocument()
    // Same panel test id, different shell: the drawer branch is what renders.
    expect(screen.getByTestId("model-select-panel").getAttribute("data-slot")).toBe(
      "drawer-content"
    )
    // The models themselves are still there, unchanged. Two matches: the
    // trigger's own label and the row inside the sheet.
    expect(screen.getAllByText(ANTHROPIC_NAME as string).length).toBeGreaterThan(1)
  })
})

it("updates an open picker when a subscription plugin registers and unloads", async () => {
  const { registerPluginSubscriptionProvider, unregisterSubscriptionProvidersByPlugin } =
    await import("@/lib/subscription/core/provider-registry")
  seedSettings()
  useSettingsStore.setState({
    settings: {
      ...useSettingsStore.getState().settings,
      providerSettings: { "picker:api": { providerId: "picker:api", enabled: true } },
    },
  } as never)
  renderSelect()
  fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
  act(() => {
    registerPluginSubscriptionProvider(
      {
        id: "api",
        name: "Picker Plugin",
        baseUrl: "https://example.test/v1",
        protocol: "openai",
        models: ["picker-model"],
      },
      "picker"
    )
  })
  try {
    expect(screen.getByText("picker-model")).toBeInTheDocument()
  } finally {
    act(() => {
      unregisterSubscriptionProvidersByPlugin("picker")
    })
  }
  expect(screen.queryByText("picker-model")).not.toBeInTheDocument()
})

describe("ModelSelect compact label", () => {
  // On a phone the chip holds a few characters, and the full name ellipsized
  // to the vendor word every Anthropic model shares ("Claude S…").
  it("names the model by what tells it apart and drops the chevron", () => {
    seedSettings()
    renderSelect({
      leadingGroups: [
        {
          providerId: "anthropic",
          providerName: "Anthropic",
          models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
        },
      ],
      model: "claude-sonnet-4-6",
      compactLabel: true,
    })
    const trigger = screen.getByRole("button", { name: /switch model/i })
    const label = trigger.querySelector("span[title]")
    expect(label).toHaveTextContent(/^Sonnet 4\.6$/)
    expect(trigger).toHaveAccessibleName("Switch model: Sonnet 4.6")
    expect(label).toHaveAttribute("title", "claude-sonnet-4-6")
    expect(trigger.querySelector("svg.lucide-chevrons-up-down")).toBeNull()
  })

  it("keeps the full name and chevron by default", () => {
    seedSettings()
    renderSelect({
      leadingGroups: [
        {
          providerId: "anthropic",
          providerName: "Anthropic",
          models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
        },
      ],
      model: "claude-sonnet-4-6",
    })
    const trigger = screen.getByRole("button", { name: /switch model/i })
    expect(trigger.querySelector("span[title]")).toHaveTextContent(/^Claude Sonnet 4\.6$/)
    expect(trigger.querySelector("svg.lucide-chevrons-up-down")).not.toBeNull()
  })
})

describe("ModelSelect for a surface run by an external agent", () => {
  beforeEach(() => act(seedSettings))

  const kimi = {
    providerId: "cognia:external-agent:eac_1",
    providerName: "Kimi Code",
    models: [
      { id: "kimi-code/kimi-for-coding", name: "K2.8 Preview" },
      { id: "kimi-code/k3", name: "K3" },
    ],
  }

  it("lists only the leading groups when providers are hidden", () => {
    const onSelect = jest.fn()
    renderSelect({
      model: "kimi-code/k3",
      provider: kimi.providerId,
      leadingGroups: [kimi],
      hideProviderGroups: true,
      onSelect,
    })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const items = Array.from(document.querySelectorAll('[data-slot="command-item"]'))
    expect(items.map((node) => node.textContent)).toEqual([
      expect.stringContaining("K2.8 Preview"),
      expect.stringContaining("K3"),
    ])
    expect(screen.queryByText(ANTHROPIC_NAME ?? ANTHROPIC_MODEL)).toBeNull()
    fireEvent.click(screen.getByText("K2.8 Preview"))
    expect(onSelect).toHaveBeenCalledWith({
      providerId: kimi.providerId,
      modelId: "kimi-code/kimi-for-coding",
    })
  })

  const piGroup = {
    providerId: "cognia:external-agent:pi",
    providerName: "Pi (native RPC)",
    headingAction: <button type="button">Refresh models</button>,
    models: [
      {
        id: "deepseek/deepseek-flash",
        name: "DeepSeek V4.1 Flash",
        contextLength: 1_000_000,
        supportsVision: true,
        supportsReasoning: true,
      },
      { id: "deepseek/deepseek-v4-pro", name: "DeepSeek V4 Pro", supportsReasoning: true },
    ],
  }

  it("labels each capability glyph for hover and assistive tech", () => {
    renderSelect({ leadingGroups: [piGroup], hideProviderGroups: true })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const [flash, pro] = Array.from(document.querySelectorAll('[data-slot="command-item"]'))
    const vision = flash.querySelector('[aria-label="Vision"]')
    expect(vision).toHaveAttribute("role", "img")
    expect(vision).toHaveAttribute("title", "Vision")
    expect(flash.querySelector('[data-testid="model-context-window"]')).toHaveTextContent("1M")
    expect(pro.querySelector('[aria-label="Vision"]')).toBeNull()
    expect(pro.querySelector('[aria-label="Reasoning"]')).not.toBeNull()
  })

  it("finds models by capability in search", () => {
    renderSelect({ leadingGroups: [piGroup], hideProviderGroups: true })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    fireEvent.change(screen.getByPlaceholderText(/search models/i), {
      target: { value: "vision" },
    })
    const items = Array.from(document.querySelectorAll('[data-slot="command-item"]'))
    expect(items.map((node) => node.textContent)).toEqual([
      expect.stringContaining("DeepSeek V4.1 Flash"),
    ])
  })

  it("prints a row's id under its name unless the id is a placeholder", () => {
    renderSelect({
      model: "__agent-default__",
      provider: kimi.providerId,
      leadingGroups: [
        {
          ...kimi,
          models: [
            { id: "__agent-default__", name: "Default model", hideId: true },
            { id: "kimi-code/k3", name: "K3" },
          ],
        },
      ],
      hideProviderGroups: true,
    })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const [placeholder, named] = Array.from(document.querySelectorAll('[data-slot="command-item"]'))
    expect(placeholder).toHaveTextContent(/^Default model$/)
    expect(named).toHaveTextContent("kimi-code/k3")
  })

  it("explains an empty list through the notice, not a missing-provider message", () => {
    renderSelect({
      model: "",
      provider: kimi.providerId,
      leadingGroups: [],
      hideProviderGroups: true,
      leadingNotice: "Kimi Code's models appear after the first message.",
    })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(screen.getByText(/appear after the first message/i)).toBeInTheDocument()
    expect(screen.queryByText(/no providers configured/i)).toBeNull()
    expect(document.querySelectorAll('[data-slot="command-item"]')).toHaveLength(0)
  })

  it("labels the trigger with the caller's text, keeping the raw id as its title", () => {
    renderSelect({
      model: "kimi-code/k3",
      provider: kimi.providerId,
      leadingGroups: [kimi],
      hideProviderGroups: true,
      triggerLabel: "K3",
    })
    const trigger = screen.getByRole("button", { name: /switch model/i })
    expect(trigger).toHaveTextContent("K3")
    expect(trigger).toHaveAccessibleName("Switch model: K3")
    expect(screen.getByTitle("kimi-code/k3")).toBeInTheDocument()
  })

  it("titles a label-only trigger with the label when no model is known", () => {
    renderSelect({ model: "", provider: kimi.providerId, triggerLabel: "Kimi Code · default" })
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent(
      "Kimi Code · default"
    )
    expect(screen.getByTitle("Kimi Code · default")).toBeInTheDocument()
  })

  const section = { id: "cognia-gateway", label: "Cognia models", notice: "Applies next message." }

  it("introduces a section's groups once, with its notice", () => {
    const onSelect = jest.fn()
    renderSelect({
      model: "kimi-code/k3",
      provider: kimi.providerId,
      hideProviderGroups: true,
      onSelect,
      leadingGroups: [
        kimi,
        {
          providerId: "cognia:gateway:anthropic",
          providerName: "Anthropic",
          section,
          models: [{ id: "claude-opus-5", name: "Claude Opus 5" }],
        },
        {
          providerId: "cognia:gateway:openai",
          providerName: "OpenAI",
          section,
          models: [{ id: "gpt-5.5", name: "GPT-5.5" }],
        },
      ],
    })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(screen.getAllByText("Cognia models")).toHaveLength(1)
    expect(screen.getAllByText("Applies next message.")).toHaveLength(1)
    fireEvent.click(screen.getByText("GPT-5.5"))
    expect(onSelect).toHaveBeenCalledWith({
      providerId: "cognia:gateway:openai",
      modelId: "gpt-5.5",
    })
  })

  it("shows an empty section disabled with its reason and no rows", () => {
    renderSelect({
      model: "kimi-code/k3",
      provider: kimi.providerId,
      hideProviderGroups: true,
      leadingGroups: [
        kimi,
        {
          providerId: "cognia:gateway:",
          providerName: "",
          section: { ...section, notice: "Update the paired Host." },
          models: [],
        },
      ],
    })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(screen.getByText("Cognia models")).toBeInTheDocument()
    expect(screen.getByText("Update the paired Host.")).toBeInTheDocument()
    expect(document.querySelectorAll('[data-slot="command-item"]')).toHaveLength(2)
  })

  it("lists a disabled model with its reason and never reports it", () => {
    const onSelect = jest.fn()
    renderSelect({
      model: "",
      provider: "",
      hideProviderGroups: true,
      onSelect,
      leadingGroups: [
        {
          providerId: "cognia:gateway:openai",
          providerName: "OpenAI",
          models: [
            {
              id: "text-only",
              name: "Text only",
              disabled: true,
              disabledReason: "No tool calling",
            },
          ],
        },
      ],
    })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(screen.getByText("No tool calling")).toBeInTheDocument()
    const row = document.querySelector('[data-slot="command-item"]') as HTMLElement
    expect(row).toHaveAttribute("data-disabled", "true")
    fireEvent.click(screen.getByText("Text only"))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("takes the caller's glyph and hover title on the trigger", () => {
    renderSelect({
      model: "claude-opus-5",
      provider: "cognia:gateway:anthropic",
      triggerLabel: "Claude Opus 5",
      triggerIcon: <span data-testid="cognia-glyph" />,
      triggerTitle: "Kimi Code → Anthropic/Claude Opus 5 via Cognia",
    })
    expect(screen.getByTestId("cognia-glyph")).toBeInTheDocument()
    expect(screen.getByTitle("Kimi Code → Anthropic/Claude Opus 5 via Cognia")).toHaveTextContent(
      "Claude Opus 5"
    )
  })
})

describe("adaptProviderGroup", () => {
  const OPENAI_MODEL = PROVIDERS.openai.defaultModel
  const OPENAI_NAME = PROVIDERS.openai.models.find((m) => m.id === OPENAI_MODEL)?.name

  beforeEach(() => {
    useSettingsStore.setState({
      settings: {
        providerSettings: {
          anthropic: { enabled: true, apiKey: "sk-ant-test", defaultModel: ANTHROPIC_MODEL },
          openai: { enabled: true, apiKey: "sk-openai-test", defaultModel: OPENAI_MODEL },
        },
        customProviders: [],
      },
    } as never)
  })

  const itemTexts = () =>
    Array.from(document.querySelectorAll('[data-slot="command-item"]')).map(
      (node) => node.textContent ?? ""
    )

  it("drops the configured providers a single-operation surface cannot run", () => {
    renderSelect({
      adaptProviderGroup: (group) => (group.providerId === "anthropic" ? null : group),
    })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const texts = itemTexts()
    expect(texts.some((text) => text.includes(OPENAI_NAME ?? OPENAI_MODEL))).toBe(true)
    expect(texts.some((text) => text.includes(ANTHROPIC_NAME ?? ANTHROPIC_MODEL))).toBe(false)
  })

  it("offers the models an adapter puts in a group, and names the chosen one", () => {
    const onSelect = jest.fn()
    const view = renderSelect({
      model: "whisper-1",
      provider: "openai",
      onSelect,
      adaptProviderGroup: (group) =>
        group.providerId === "openai"
          ? { ...group, models: [{ id: "whisper-1", name: "Whisper" }] }
          : null,
    })
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent("Whisper")
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(itemTexts()).toEqual([expect.stringContaining("Whisper")])
    fireEvent.click(screen.getByText("Whisper", { selector: '[data-slot="command-item"] *' }))
    expect(onSelect).toHaveBeenCalledWith({ providerId: "openai", modelId: "whisper-1" })
    view.unmount()
  })

  it("never adapts the caller's own leading groups", () => {
    renderSelect({
      adaptProviderGroup: () => null,
      leadingGroups: [
        { providerId: "lead", providerName: "Lead", models: [{ id: "x", name: "X" }] },
      ],
    })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(itemTexts()).toEqual([expect.stringContaining("X")])
  })

  it("lists every configured provider without a filter", () => {
    renderSelect()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const texts = itemTexts()
    expect(texts.some((text) => text.includes(OPENAI_NAME ?? OPENAI_MODEL))).toBe(true)
    expect(texts.some((text) => text.includes(ANTHROPIC_NAME ?? ANTHROPIC_MODEL))).toBe(true)
  })
})

describe("ModelSelect discovery, filters, and availability", () => {
  beforeEach(() => {
    useSettingsStore.setState({
      settings: {
        providerSettings: {
          anthropic: { enabled: true },
          openai: {
            enabled: true,
            apiKey: "sk-ready",
            discoveredModels: [
              { id: "gpt-vision", name: "GPT Vision", supportsVision: true, supportsTools: true },
              { id: "gpt-reason", name: "GPT Reason", supportsReasoning: true },
              { id: "gpt-plain", name: "GPT Plain" },
            ],
          },
          ollama: {
            enabled: true,
            discoveredModels: [{ id: "llama3.2", name: "Llama 3.2" }],
          },
        },
        customProviders: [],
      },
    } as never)
  })

  it("distinguishes catalog-only providers from ready/local providers and invokes configure", () => {
    const onConfigureProvider = jest.fn()
    renderSelect({ onConfigureProvider })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))

    expect(
      screen.getByText(enMessages.chat.composer.modelPicker.availability.catalogOnly)
    ).toBeInTheDocument()
    expect(
      screen.getByText(enMessages.chat.composer.modelPicker.availability.localProvider)
    ).toBeInTheDocument()

    fireEvent.click(
      screen.getByRole("button", {
        name: enMessages.chat.composer.modelPicker.availability.configure,
      })
    )
    expect(onConfigureProvider).toHaveBeenCalledWith("anthropic")
  })

  it("filters by availability and capabilities and lets the user clear empty filters", () => {
    renderSelect()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const panel = screen.getByTestId("model-select-panel")

    // Ready-only hides unconfigured Anthropic while keeping ready OpenAI + local Ollama.
    fireEvent.click(
      within(panel).getByRole("button", {
        name: enMessages.chat.composer.modelPicker.filterReadyOnly,
      })
    )
    expect(within(panel).queryByText(ANTHROPIC_NAME!)).not.toBeInTheDocument()
    expect(within(panel).getByText("GPT Vision")).toBeInTheDocument()
    expect(within(panel).getByText("Llama 3.2")).toBeInTheDocument()

    // Combining Vision + Reasoning narrows to 0 matches and offers Clear filters.
    fireEvent.click(
      within(panel).getByRole("button", { name: enMessages.chat.composer.modelPicker.capVision })
    )
    expect(within(panel).getByText("GPT Vision")).toBeInTheDocument()
    expect(within(panel).queryByText("GPT Reason")).not.toBeInTheDocument()

    fireEvent.click(
      within(panel).getByRole("button", { name: enMessages.chat.composer.modelPicker.capReasoning })
    )
    expect(
      within(panel).getByText(enMessages.chat.composer.modelPicker.noMatchingModels)
    ).toBeInTheDocument()

    fireEvent.click(
      within(panel).getByRole("button", { name: enMessages.chat.composer.modelPicker.clearFilters })
    )
    expect(within(panel).getByText("GPT Reason")).toBeInTheDocument()
    expect(within(panel).getByText(ANTHROPIC_NAME!)).toBeInTheDocument()
  })

  it("stars a model without selecting it, promotes it to Favorites, and records Recent on select", () => {
    const onSelect = jest.fn()
    renderSelect({ onSelect })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const panel = screen.getByTestId("model-select-panel")

    fireEvent.click(within(panel).getByRole("button", { name: "Favorite GPT Vision" }))
    expect(onSelect).not.toHaveBeenCalled()
    expect(
      within(panel).getByRole("button", {
        name: enMessages.chat.composer.modelPicker.filterFavorites,
      })
    ).toBeInTheDocument()
    expect(within(panel).getAllByTestId("model-group-heading")[0]).toHaveTextContent(
      enMessages.chat.composer.modelPicker.favoritesGroup
    )
    // Promoted once to Favorites (never duplicated inside OpenAI).
    expect(within(panel).getAllByText("GPT Vision")).toHaveLength(1)

    // Selecting another model records it in Recent for the next open.
    fireEvent.click(within(panel).getByText("GPT Reason"))
    expect(onSelect).toHaveBeenCalledWith({ providerId: "openai", modelId: "gpt-reason" })

    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const reopened = screen.getByTestId("model-select-panel")
    expect(
      within(reopened).getByText(enMessages.chat.composer.modelPicker.recentGroup)
    ).toBeInTheDocument()
    expect(within(reopened).getAllByText("GPT Reason")).toHaveLength(1)
  })

  it("disables needs_setup rows so clicking them neither selects nor pollutes Recents, and sorts ready groups first", () => {
    useModelPickerPreferencesStore.setState({ favoriteModels: [], recentModels: [] })
    useSettingsStore.setState({
      settings: {
        providerSettings: {
          anthropic: { enabled: true }, // no apiKey → needs_setup
          openai: {
            enabled: true,
            apiKey: "sk-openai-ready",
            defaultModel: PROVIDERS.openai.defaultModel,
          },
        },
        customProviders: [],
      },
    } as never)

    const onSelect = jest.fn()
    renderSelect({
      model: PROVIDERS.openai.defaultModel,
      provider: "openai",
      onSelect,
    })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const panel = screen.getByTestId("model-select-panel")

    // Ready provider group (OpenAI) must precede unconfigured Anthropic.
    const headings = within(panel)
      .getAllByTestId("model-group-heading")
      .map((node) => node.textContent ?? "")
    const openaiIdx = headings.findIndex((text) => text.includes("OpenAI"))
    const anthropicIdx = headings.findIndex((text) => text.includes("Anthropic"))
    expect(openaiIdx).toBeGreaterThanOrEqual(0)
    expect(anthropicIdx).toBeGreaterThan(openaiIdx)

    // Clicking an unconfigured Anthropic row must NOT select or record Recent.
    const unconfiguredRow = within(panel)
      .getAllByRole("option")
      .find((item) => item.textContent?.includes(ANTHROPIC_MODEL))
    expect(unconfiguredRow).toHaveAttribute("data-disabled", "true")
    fireEvent.click(unconfiguredRow!)
    expect(onSelect).not.toHaveBeenCalled()
    expect(useModelPickerPreferencesStore.getState().recentModels).toEqual([])
  })
})
