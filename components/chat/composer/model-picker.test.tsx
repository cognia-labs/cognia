/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { NextIntlClientProvider } from "next-intl"
import { ModelPicker } from "./model-picker"
import {
  EMPTY_THINKING_SURFACE,
  externalAgentProviderId,
} from "@/lib/ai/agent/external/session/session-models"
import {
  forgetAgentModelSurface,
  recordReportedAgentModelSurface,
} from "@/lib/ai/agent/external/capability/model-surface-cache"
import { PROVIDERS } from "@cognia/provider-types/provider"
import type { UserProviderSettings, CustomProviderSettings } from "@cognia/provider-types/provider"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import { DEFAULT_AUTO_ROUTING } from "@cognia/plugin-contract/types/routing/tool-route"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { collectModelOptions } from "@/lib/ai/model-options"
import { getSession, updateSession, updateSessionAgentModel } from "@/lib/db/sessions"
import { waitForModelSelection } from "@/lib/chat/model-selection"
import { detectHostProfile } from "@/lib/platform/capabilities"
import { useSettingsStore } from "@/stores/settings"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import enMessages from "@/i18n/messages/en.json"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { ChatScopeProvider } from "@/components/chat/chat-scope-provider"

let mockPickerCharacter: import("@cognia/agent-config-types").Character | undefined
jest.mock("@/lib/data-hooks/context", () => ({
  ...jest.requireActual("@/lib/data-hooks/context"),
  useCharacter: () => mockPickerCharacter,
  useOptionalCharacter: () => mockPickerCharacter,
  useOptionalPresets: () => undefined,
}))

// The picker persists model switches through the Dexie sessions table —
// irrelevant for trigger-rendering assertions.
jest.mock("@/lib/db/sessions", () => ({
  updateSession: jest.fn(async () => undefined),
  updateSessionAgentModel: jest.fn(async () => undefined),
  getSession: jest.fn(async () => undefined),
}))

const mockedUpdateSession = updateSession as unknown as jest.Mock
const mockedUpdateAgentModel = updateSessionAgentModel as jest.Mock

// Live-switch deps. The live path is gated on the HOST PROFILE (a shell that
// has a sidecar of its own or is paired to one), not on the webview kind.
// Defaults: a standalone browser, so the existing rendering tests never trip
// the live path; the live-switch suite picks the profile per test.
jest.mock("@/lib/platform/capabilities", () => {
  const actual = jest.requireActual("@/lib/platform/capabilities")
  return { ...actual, detectHostProfile: jest.fn(() => "web-standalone") }
})
const mockHostProfile = detectHostProfile as jest.MockedFunction<typeof detectHostProfile>
const mockSetSessionModel = jest.fn(async (..._a: unknown[]): Promise<void> => undefined)
const mockCloseSession = jest.fn(async (..._a: unknown[]): Promise<void> => undefined)
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => {
  const actual = jest.requireActual("@/lib/ai/agent/execution/sidecar-client")
  return {
    ...actual,
    setSessionModel: (...a: unknown[]) => mockSetSessionModel(...a),
    closeSession: (...a: unknown[]) => mockCloseSession(...a),
  }
})
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }))
import { toast } from "sonner"

// HostState routing. Default: no paired Host took the intent, so every
// existing test sees the local write it saw before.
const mockEnqueueHostStateIntent = jest.fn(async (..._a: unknown[]): Promise<unknown> => null)
const mockAwaitHostStateIntentSettlement = jest.fn(
  async (
    ..._a: unknown[]
  ): Promise<{ outcome: "applied" | "pending" | "rejected"; code?: string }> => ({
    outcome: "applied",
  })
)
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: (...a: unknown[]) => mockEnqueueHostStateIntent(...a),
  awaitHostStateIntentSettlement: (...a: unknown[]) => mockAwaitHostStateIntentSettlement(...a),
}))
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import type { PersonAgentsManifest } from "@/lib/platform/host-feature-manifest"
import { resetNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"

// The welcome draft is module state: a pick made with no session in one test
// must not show up as the next test's starting model.
beforeEach(() => resetNewChatDraft())
/** The welcome draft (ADR-0270 §7), where a pick made with no session lands. */
const welcomeDraft = () => useNewChatDraftStore.getState().draft

// The agent's own models. Default: a built-in lane, so every existing test in
// this file sees exactly the picker it saw before.
const mockAgentModels: {
  agentId: string | null
  agentName: string | null
  externalSessionId: string | null
  surface: {
    choices: Array<{
      modelId: string
      name: string
      capabilities?: { contextWindow?: number; reasoning?: boolean; vision?: boolean }
    }>
    currentModelId: string | null
    write: { kind: string; optionId?: string }
  } | null
  loading: boolean
  status: string
  canRefresh: boolean
  select: jest.Mock
  refresh: jest.Mock
} = {
  agentId: null,
  agentName: null,
  externalSessionId: null,
  surface: null,
  loading: false,
  status: "idle",
  canRefresh: false,
  select: jest.fn(async () => undefined),
  refresh: jest.fn(),
}
jest.mock("@/hooks/agent/use-external-agent-models", () => ({
  useExternalAgentModels: () => mockAgentModels,
}))

// The Cognia models the agent can run on through the gateway. Default: none
// asked (a built-in lane), so the picker shows no Cognia section.
const mockCogniaModels: {
  agentId: string | null
  lane: "local" | "host" | null
  status: string
  providers: Array<{
    providerId: string
    providerName: string
    models: Array<{
      id: string
      name: string
      supportsTools?: boolean
      supportsStreaming?: boolean
    }>
  }>
  reason: string | null
  refresh: jest.Mock
} = { agentId: null, lane: null, status: "idle", providers: [], reason: null, refresh: jest.fn() }
jest.mock("@/hooks/agent/use-cognia-gateway-models", () => ({
  useCogniaGatewayModels: () => mockCogniaModels,
}))

// Radix Popover + cmdk Command need these pointer/scroll primitives in jsdom.
beforeAll(() => {
  if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = () => false
  if (!Element.prototype.setPointerCapture) Element.prototype.setPointerCapture = () => {}
  if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = () => {}
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
})

mountWindowedRows()

/** What the store does with a save, for a `save` that a test holds or refuses. */
type SettingsPatch = Parameters<ReturnType<typeof useSettingsStore.getState>["save"]>[0]
const applySave = async (patch: SettingsPatch) => {
  useSettingsStore.setState((state) => ({
    settings: {
      ...state.settings!,
      ...(typeof patch === "function" ? patch(state.settings!) : patch),
    },
  }))
}

describe("collectModelOptions", () => {
  it("falls back to the built-in anthropic catalog when nothing is configured", () => {
    // Subscription-reuse users never touch providerSettings — the sidecar
    // runtime needs no provider config, so the picker must still offer the
    // curated Claude models instead of rendering an empty list.
    const opts = collectModelOptions(undefined, undefined)
    expect(opts.length).toBeGreaterThan(0)
    expect(opts.every((o) => o.providerId === "anthropic")).toBe(true)
    expect(opts.map((o) => o.modelId)).toContain(PROVIDERS.anthropic.defaultModel)
  })

  it("falls back to the curated catalog for an enabled provider with no configured models", () => {
    const providerSettings: Record<string, UserProviderSettings> = {
      openai: { enabled: true } as unknown as UserProviderSettings,
    }
    const opts = collectModelOptions(providerSettings, undefined)
    const openai = opts.filter((o) => o.providerId === "openai")
    expect(openai.map((o) => o.modelId)).toContain(PROVIDERS.openai.defaultModel)
  })

  it("keeps the catalog beside a default model the catalog does not know", () => {
    const providerSettings: Record<string, UserProviderSettings> = {
      anthropic: {
        enabled: true,
        defaultModel: "claude-custom-model",
      } as unknown as UserProviderSettings,
    }
    const opts = collectModelOptions(providerSettings, undefined)
    expect(opts.map((o) => o.modelId)).toContain(PROVIDERS.anthropic.defaultModel)
    expect(opts[0]).toMatchObject({
      providerId: "anthropic",
      modelId: "claude-custom-model",
      // Unknown id → display name falls back to the raw id.
      modelName: "claude-custom-model",
    })
    // Provider heading is now the human-readable catalog name, not the raw id.
    expect(opts[0].providerName).toBe(PROVIDERS.anthropic.name)
  })

  it("omits the anthropic fallback when the user explicitly disabled anthropic", () => {
    const providerSettings: Record<string, UserProviderSettings> = {
      anthropic: { enabled: false } as unknown as UserProviderSettings,
    }
    expect(collectModelOptions(providerSettings, undefined)).toEqual([])
  })

  it("skips disabled built-in providers", () => {
    const providerSettings: Record<string, UserProviderSettings> = {
      openai: {
        enabled: false,
        defaultModel: "gpt-4o",
      } as unknown as UserProviderSettings,
      anthropic: {
        enabled: true,
        defaultModel: "claude-3-5-sonnet",
      } as unknown as UserProviderSettings,
    }
    const opts = collectModelOptions(providerSettings, undefined)
    expect(new Set(opts.map((o) => o.providerId))).toEqual(new Set(["anthropic"]))
  })

  it("includes the defaultModel even when no whitelist is set", () => {
    const providerSettings: Record<string, UserProviderSettings> = {
      anthropic: {
        enabled: true,
        defaultModel: "claude-3-5-sonnet",
      } as unknown as UserProviderSettings,
    }
    const opts = collectModelOptions(providerSettings, undefined)
    expect(opts[0]).toMatchObject({ providerId: "anthropic", modelId: "claude-3-5-sonnet" })
    expect(opts[0].providerName).toBe(PROVIDERS.anthropic.name)
  })

  it("offers exactly the enabled list, plus the default, when one is set", () => {
    const providerSettings: Record<string, UserProviderSettings> = {
      openai: {
        enabled: true,
        defaultModel: "gpt-4o-mini",
        enabledModels: ["gpt-4o", "gpt-4o-mini"],
        discoveredModels: [{ id: "gpt-4o-mini" }, { id: "o1-preview" }],
      } as unknown as UserProviderSettings,
    }
    const opts = collectModelOptions(providerSettings, undefined)
    const ids = opts
      .filter((o) => o.providerId === "openai")
      .map((o) => o.modelId)
      .sort()
    // The user left o1-preview out of the list, so discovering it adds nothing.
    expect(ids).toEqual(["gpt-4o", "gpt-4o-mini"])
  })

  it("includes custom providers after built-ins", () => {
    const providerSettings: Record<string, UserProviderSettings> = {
      anthropic: {
        enabled: true,
        defaultModel: "claude-3-5-sonnet",
      } as unknown as UserProviderSettings,
    }
    const customProviders: CustomProviderSettings[] = [
      {
        id: "self-hosted",
        name: "My Server",
        enabled: true,
        defaultModel: "llama-3.3-70b",
        customModels: ["llama-3.3-70b", "qwen2.5-32b"],
      } as unknown as CustomProviderSettings,
    ]
    const opts = collectModelOptions(providerSettings, customProviders)
    expect(opts.find((o) => o.providerId === "anthropic")).toBeDefined()
    const customs = opts.filter((o) => o.providerId === "self-hosted")
    expect(customs.map((o) => o.modelId).sort()).toEqual(["llama-3.3-70b", "qwen2.5-32b"])
    expect(customs[0].providerName).toBe("My Server")
  })

  it("skips disabled custom providers", () => {
    const customProviders: CustomProviderSettings[] = [
      {
        id: "self-hosted",
        name: "My Server",
        enabled: false,
        defaultModel: "llama-3.3-70b",
      } as unknown as CustomProviderSettings,
    ]
    const opts = collectModelOptions(undefined, customProviders)
    expect(opts.filter((o) => o.providerId === "self-hosted")).toEqual([])
  })

  it("falls back to provider id when custom provider has no name", () => {
    const customProviders: CustomProviderSettings[] = [
      {
        id: "raw-id",
        enabled: true,
        defaultModel: "x",
      } as unknown as CustomProviderSettings,
    ]
    const opts = collectModelOptions(undefined, customProviders)
    const raw = opts.find((o) => o.providerId === "raw-id")
    expect(raw?.providerName).toBe("raw-id")
  })
})

describe("trigger rendering (narrow-container truncation)", () => {
  function renderPicker(session: ChatSession | null) {
    return render(
      <NextIntlClientProvider locale="en" messages={{}}>
        <TooltipProvider>
          <ModelPicker session={session} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
  }

  const session: ChatSession = {
    id: "ses_1",
    title: "t",
    kind: "direct",
    model: "claude-sonnet-4-5-20250929-very-long-id",
    createdAt: 0,
    updatedAt: 0,
  }

  it("caps the popover trigger width so long model ids truncate instead of overflowing", () => {
    renderPicker(session)
    const trigger = screen.getByRole("button")
    // In a flex-wrap toolbar row a flex item's min-width defaults to its
    // content size — without min-w-0 + max-w-full a long font-mono model id
    // pushes the row wider than a narrow sidebar and overflows the composer.
    expect(trigger.className).toContain("min-w-0")
    expect(trigger.className).toContain("max-w-full")
    const label = trigger.querySelector("span.truncate") as HTMLElement
    expect(label).not.toBeNull()
    expect(label.className).toContain("min-w-0")
  })

  it("caps the between-sessions chip the same way", () => {
    const { container } = renderPicker(null)
    const chip = container.firstChild as HTMLElement
    expect(chip.className).toContain("min-w-0")
    expect(chip.className).toContain("max-w-full")
    const label = chip.querySelector("span.truncate") as HTMLElement
    expect(label).not.toBeNull()
    expect(label.className).toContain("min-w-0")
  })

  // The composer row hands this over at its glyph tiers (phone widths).
  it("passes the compact label through: short name, no chevron", () => {
    render(
      <NextIntlClientProvider locale="en" messages={{}}>
        <TooltipProvider>
          <ModelPicker
            session={{ ...session, model: "anthropic/claude-sonnet-4-5" }}
            compactLabel
          />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
    const trigger = screen.getByRole("button")
    expect(trigger.querySelector("span.truncate")).toHaveTextContent(/^sonnet-4-5$/)
    expect(trigger.querySelector("svg.lucide-chevrons-up-down")).toBeNull()
  })

  it("stays a control between sessions instead of becoming a label", () => {
    // It used to render a plain `<span>`: it named the app default, which IS
    // the model the next turn runs on, so there was a real choice on screen
    // and no way to make it. Every click was silently dropped.
    renderPicker(null)
    expect(screen.getByRole("button")).toBeInTheDocument()
  })

  it("opens an anchored popover without a modal dialog overlay", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker session={session} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))

    expect(document.querySelector('[data-slot="popover-content"]')).toBeInTheDocument()
    expect(document.querySelector('[data-slot="dialog-overlay"]')).not.toBeInTheDocument()
  })
})

describe("friendly name rendering", () => {
  beforeEach(() => {
    mockedUpdateSession.mockClear()
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
        customProviders: [],
      },
    } as never)
  })
  afterEach(() => {
    useSettingsStore.setState({ settings: undefined as never })
  })

  const defaultModel = PROVIDERS.anthropic.defaultModel
  const defaultName = PROVIDERS.anthropic.models.find((m) => m.id === defaultModel)?.name

  function renderPicker(session: ChatSession | null) {
    return render(
      <NextIntlClientProvider locale="en" messages={{}}>
        <TooltipProvider>
          <ModelPicker session={session} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
  }

  const session: ChatSession = {
    id: "ses_1",
    title: "t",
    kind: "direct",
    model: defaultModel,
    providerOverride: "anthropic",
    createdAt: 0,
    updatedAt: 0,
  }

  it("labels the trigger with the active model's catalog display name, not the raw id", () => {
    if (!defaultName || defaultName === defaultModel) return // catalog has no distinct name
    renderPicker(session)
    const trigger = screen.getByRole("button")
    expect(trigger.textContent).toContain(defaultName)
    expect(trigger.querySelector("span.truncate")?.textContent).not.toBe(defaultModel)
  })

  it("opens the list showing model names with the id as secondary, and selects by id", async () => {
    renderPicker(session)
    fireEvent.click(screen.getByRole("button"))
    // The friendly name renders as a selectable row…
    if (defaultName && defaultName !== defaultModel) {
      expect(screen.getAllByText(defaultName).length).toBeGreaterThan(0)
    }
    // …with the raw id shown as the mono secondary line.
    const idCell = screen.getAllByText(defaultModel)
    expect(idCell.length).toBeGreaterThan(0)
    // Clicking the row persists the id (not the display name) on the session.
    fireEvent.click(idCell[0])
    await waitFor(() =>
      expect(mockedUpdateSession).toHaveBeenCalledWith(
        "ses_1",
        expect.objectContaining({ model: defaultModel, providerOverride: "anthropic" })
      )
    )
  })

  it("shows the raw id when the pinned provider does not list the model", () => {
    // Another provider's name for the same id would hide which one is pinned.
    renderPicker({ ...session, providerOverride: "openai" })
    expect(screen.getByRole("button").textContent).toContain(defaultModel)
  })

  it("omits the secondary id line for a model whose name equals its id", () => {
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: true, enabledModels: ["nameless-xyz"] } },
      } as never,
    })
    try {
      renderPicker({ ...session, model: "nameless-xyz" })
      fireEvent.click(screen.getByRole("button"))
      // The id is the primary (and only) label — no distinct display name exists.
      expect(screen.getAllByText("nameless-xyz").length).toBeGreaterThan(0)
    } finally {
      useSettingsStore.setState({ settings: undefined as never })
    }
  })
})

describe("reasoning effort is not restated here", () => {
  // The tier has exactly one composer surface — `./effort-chip`. This picker
  // used to state it twice more (a `· high` qualifier on the trigger and the
  // full selector in the popover footer), which put three labels for one
  // setting within a centimetre of each other on the toolbar.
  const capableSession: ChatSession = {
    id: "ses_effort",
    title: "t",
    kind: "direct",
    model: "claude-sonnet-4-6",
    providerOverride: "anthropic",
    effort: "high",
    createdAt: 0,
    updatedAt: 0,
  }

  function renderPicker(session: ChatSession) {
    return render(
      <NextIntlClientProvider
        locale="en"
        messages={{
          chat: {
            composer: {
              effort: {
                aria: "Thinking level",
                auto: "Auto",
                title: "Effort",
                level: {
                  off: "Auto",
                  low: "Low",
                  medium: "Medium",
                  high: "High",
                  xhigh: "Extra",
                  max: "Max",
                  ultracode: "Ultracode",
                },
              },
              modelPicker: {},
            },
          },
        }}
      >
        <TooltipProvider>
          <ModelPicker session={session} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
  }

  it("keeps the trigger free of an effort qualifier", () => {
    renderPicker(capableSession)

    expect(screen.queryByTestId("model-picker-effort")).not.toBeInTheDocument()
    expect(screen.getByRole("button").textContent).not.toContain("High")
  })

  it("does not mount the effort selector inside the popover", () => {
    renderPicker(capableSession)

    fireEvent.click(screen.getByRole("button"))
    expect(screen.queryByTestId("effort-selector-section")).not.toBeInTheDocument()
    expect(screen.queryByRole("slider", { name: "Thinking level" })).not.toBeInTheDocument()
  })
})

describe("explicit Auto routing selection", () => {
  const session: ChatSession = {
    id: "ses_1",
    title: "t",
    kind: "direct",
    model: PROVIDERS.anthropic.defaultModel,
    providerOverride: "anthropic",
    createdAt: 0,
    updatedAt: 0,
  }
  const renderPicker = (value: ChatSession | null = session) =>
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker session={value} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )

  beforeEach(() => {
    mockedUpdateSession.mockClear()
    mockCloseSession.mockClear()
    mockHostProfile.mockReturnValue("web-standalone")
  })

  afterEach(() => {
    act(() => useSettingsStore.setState({ settings: undefined as never }))
  })

  it("releases an acknowledged Auto label when a preset replaces the model on the same session", async () => {
    useSettingsStore.setState({
      settings: { autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true } } as AppSettings,
      save: jest.fn(async () => undefined),
    })
    const view = renderPicker(session)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    await act(async () => {
      await Promise.resolve()
    })
    const redraw = (value: ChatSession) =>
      view.rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <TooltipProvider>
            <ModelPicker session={value} />
          </TooltipProvider>
        </NextIntlClientProvider>
      )
    redraw({ ...session, model: "auto", providerOverride: undefined })
    expect(screen.getByRole("button")).toHaveTextContent("Auto")
    redraw({ ...session, model: PROVIDERS.anthropic.defaultModel })
    expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
  })

  it("rolls back the optimistic Auto label when session persistence fails", async () => {
    useSettingsStore.setState({
      settings: { autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true } } as AppSettings,
      save: jest.fn(async () => undefined),
    })
    mockedUpdateSession.mockRejectedValueOnce(new Error("Session write failed"))
    renderPicker(session)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't save the model choice: Session write failed"
      )
    )
    expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
  })

  it("orders rapid session choices behind an unfinished runtime reset", async () => {
    let finishReset!: () => void
    const reset = new Promise<void>((resolve) => {
      finishReset = resolve
    })
    mockHostProfile.mockReturnValue("desktop")
    mockCloseSession.mockImplementationOnce(() => reset)
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
        autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true },
      } as unknown as AppSettings,
      save: jest.fn(async () => undefined),
    })
    renderPicker(session)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    await waitFor(() => expect(mockCloseSession).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole("button"))
    const model = PROVIDERS.anthropic.models[0]
    fireEvent.click(screen.getByRole("option", { name: new RegExp(model.id) }))
    let ready = false
    const send = waitForModelSelection(session.id).then(() => {
      ready = true
    })
    try {
      expect(mockedUpdateSession).toHaveBeenCalledTimes(1)
      expect(ready).toBe(false)
      expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
    } finally {
      await act(async () => {
        finishReset()
        await send
      })
    }
    expect(mockedUpdateSession.mock.calls.map((call) => call[1].model)).toEqual(["auto", model.id])
    expect(ready).toBe(true)
  })

  it("rolls back a concrete session choice when its save fails", async () => {
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
        autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true },
      } as unknown as AppSettings,
      save: jest.fn(async () => undefined),
    })
    mockedUpdateSession.mockRejectedValueOnce(new Error("Manual write failed"))
    renderPicker({ ...session, model: "auto", providerOverride: undefined })
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(
      screen.getByRole("option", { name: new RegExp(PROVIDERS.anthropic.models[0].id) })
    )
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't save the model choice: Manual write failed"
      )
    )
    expect(screen.getByRole("button")).toHaveTextContent("Auto")
  })

  it("keeps disabled inherited Auto disabled when the session write fails", async () => {
    const save = jest.fn(applySave)
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
        defaultModel: PROVIDERS.anthropic.defaultModel,
        autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: false, defaultSelection: "auto" },
      } as unknown as AppSettings,
      save,
    })
    mockedUpdateSession.mockRejectedValueOnce(new Error("Session write failed"))
    renderPicker({ ...session, model: undefined, providerOverride: undefined })
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't save the model choice: Session write failed"
      )
    )
    expect(useSettingsStore.getState().settings?.autoRouting?.enabled).toBe(false)
    expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
  })

  it("restores the previous session choice when enabling Auto fails after the row write", async () => {
    const read = getSession as jest.Mock
    read
      .mockResolvedValueOnce(session)
      .mockResolvedValueOnce({ ...session, model: "auto", providerOverride: undefined })
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
        defaultModel: session.model,
        autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: false },
      } as unknown as AppSettings,
      save: jest.fn(async () => {
        throw new Error("Settings write failed")
      }),
    })
    renderPicker(session)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't save the model choice: Settings write failed"
      )
    )
    expect(mockedUpdateSession.mock.calls.map((call) => call[1])).toEqual([
      { model: "auto", providerOverride: undefined },
      { model: session.model, providerOverride: session.providerOverride },
    ])
    expect(useSettingsStore.getState().settings?.autoRouting?.enabled).toBe(false)
    expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
  })

  it("honors a preset after row acknowledgement while the runtime reset is still pending", async () => {
    let finishReset!: () => void
    const reset = new Promise<void>((resolve) => {
      finishReset = resolve
    })
    mockHostProfile.mockReturnValue("desktop")
    mockCloseSession.mockImplementationOnce(() => reset)
    useSettingsStore.setState({
      settings: { autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true } } as AppSettings,
      save: jest.fn(async () => undefined),
    })
    const view = renderPicker(session)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    await waitFor(() => expect(mockCloseSession).toHaveBeenCalledTimes(1))
    const redraw = (value: ChatSession) =>
      view.rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <TooltipProvider>
            <ModelPicker session={value} />
          </TooltipProvider>
        </NextIntlClientProvider>
      )
    try {
      redraw({ ...session, model: "auto", providerOverride: undefined })
      redraw(session)
      expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
    } finally {
      await act(async () => {
        finishReset()
        await waitForModelSelection(session.id)
      })
    }
    expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
  })

  it("shows Auto immediately while its asynchronous settings save is pending", async () => {
    let finishSave!: () => void
    const pending = new Promise<void>((resolve) => {
      finishSave = resolve
    })
    const save = jest.fn(async (patch: SettingsPatch) => {
      await pending
      await applySave(patch)
    })
    useSettingsStore.setState({
      settings: {
        defaultModel: PROVIDERS.anthropic.defaultModel,
        autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: false },
      } as unknown as AppSettings,
      save,
    })
    renderPicker(null)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    expect(useSettingsStore.getState().settings?.autoRouting?.enabled).toBe(false)
    expect(screen.getByRole("button")).toHaveTextContent("Auto")
    await act(async () => {
      finishSave()
      await save.mock.results[0].value
    })
    expect(screen.getByRole("button")).toHaveTextContent("Auto")
    act(() => {
      useSettingsStore.setState((state) => ({
        settings: { ...state.settings!, autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: false } },
      }))
    })
    expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
  })

  it("rolls back a failed asynchronous Auto save and allows a retry", async () => {
    let rejectSave!: (error: Error) => void
    const pending = new Promise<void>((_resolve, reject) => {
      rejectSave = reject
    })
    const save = jest.fn(applySave).mockImplementationOnce(() => pending)
    useSettingsStore.setState({
      settings: {
        defaultModel: PROVIDERS.anthropic.defaultModel,
        autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: false },
      } as unknown as AppSettings,
      save,
    })
    renderPicker(null)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    expect(screen.getByRole("button")).toHaveTextContent("Auto")
    await act(async () => {
      rejectSave(new Error("Settings unavailable"))
      await pending.catch(() => undefined)
    })
    expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
    expect(toast.error).toHaveBeenCalledWith("Couldn't save the model choice: Settings unavailable")
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    await act(async () => {
      await save.mock.results[1].value
    })
    expect(screen.getByRole("button")).toHaveTextContent("Auto")
  })

  it("keeps the newer concrete pick in the draft after an older Auto save finishes", async () => {
    let finishSave!: () => void
    const pending = new Promise<void>((resolve) => {
      finishSave = resolve
    })
    let queue = Promise.resolve()
    const save = jest.fn((patch: SettingsPatch) => {
      queue = queue.then(async () => {
        await pending
        await applySave(patch)
      })
      return queue
    })
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
        defaultModel: PROVIDERS.anthropic.defaultModel,
        autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: false },
      } as unknown as AppSettings,
      save,
    })
    const first = renderPicker(null)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    fireEvent.click(screen.getByRole("button"))
    const model = PROVIDERS.anthropic.models[0]
    fireEvent.click(screen.getByRole("option", { name: new RegExp(model.id) }))
    await act(async () => {
      finishSave()
      await queue
      await waitForModelSelection(null)
    })
    // Auto turned routing on; which model the welcome starts on stayed the
    // draft's, and the newer pick won.
    expect(useSettingsStore.getState().settings?.autoRouting?.enabled).toBe(true)
    expect(useSettingsStore.getState().settings?.autoRouting?.defaultSelection).not.toBe("auto")
    expect(useSettingsStore.getState().settings?.defaultModel).toBe(
      PROVIDERS.anthropic.defaultModel
    )
    expect(welcomeDraft()).toEqual({ model: model.id, providerOverride: "anthropic" })
    first.unmount()
    renderPicker(null)
    expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
  })

  it("keeps a newer concrete choice when an older Auto save rejects", async () => {
    let rejectSave!: (error: Error) => void
    const pending = new Promise<void>((_resolve, reject) => {
      rejectSave = reject
    })
    const save = jest.fn(applySave).mockImplementationOnce(() => pending)
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
        defaultModel: PROVIDERS.anthropic.defaultModel,
        autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: false },
      } as unknown as AppSettings,
      save,
    })
    renderPicker(null)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    fireEvent.click(screen.getByRole("button"))
    const model = PROVIDERS.anthropic.models[0]
    fireEvent.click(screen.getByRole("option", { name: new RegExp(model.id) }))
    await act(async () => {
      rejectSave(new Error("Older save failed"))
      await pending.catch(() => undefined)
      await waitForModelSelection(null)
    })
    expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
    expect(welcomeDraft()).toEqual({ model: model.id, providerOverride: "anthropic" })
    expect(useSettingsStore.getState().settings?.defaultModel).toBe(
      PROVIDERS.anthropic.defaultModel
    )
    expect(toast.error).not.toHaveBeenCalledWith(
      "Couldn't save the model choice: Older save failed"
    )
  })

  it("turns routing on for Auto before a session exists, keeps the pick in the draft, and shows it after remount", async () => {
    const save = jest.fn(applySave)
    useSettingsStore.setState({
      settings: {
        defaultProvider: "anthropic",
        defaultModel: PROVIDERS.anthropic.defaultModel,
      } as unknown as AppSettings,
      save,
    })
    const first = renderPicker(null)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    await act(async () => {
      await waitForModelSelection(null)
    })
    expect(useSettingsStore.getState().settings?.autoRouting?.enabled).toBe(true)
    expect(useSettingsStore.getState().settings?.autoRouting?.defaultSelection).not.toBe("auto")
    expect(welcomeDraft()).toEqual({ model: "auto" })
    expect(mockedUpdateSession).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().settings?.defaultModel).toBe(
      PROVIDERS.anthropic.defaultModel
    )
    first.unmount()
    renderPicker(null)
    expect(screen.getByRole("button")).toHaveTextContent("Auto")
  })

  it("keeps a pre-session concrete pick in the draft while the default stays Auto", async () => {
    const save = jest.fn(applySave)
    useSettingsStore.setState({
      settings: {
        providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
        autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true, defaultSelection: "auto" },
      } as unknown as AppSettings,
      save,
    })
    const first = renderPicker(null)
    fireEvent.click(screen.getByRole("button"))
    const model = PROVIDERS.anthropic.models[0]
    fireEvent.click(screen.getByRole("option", { name: new RegExp(model.id) }))
    await act(async () => {
      await waitForModelSelection(null)
    })
    expect(save).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().settings?.autoRouting?.defaultSelection).toBe("auto")
    expect(welcomeDraft()).toEqual({ model: model.id, providerOverride: "anthropic" })
    first.unmount()
    renderPicker(null)
    expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
  })

  it("shows the Auto default for an unpinned session but keeps concrete session choices", () => {
    useSettingsStore.setState({
      settings: {
        autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true, defaultSelection: "auto" },
      } as unknown as AppSettings,
    })
    const first = renderPicker({ ...session, model: undefined })
    expect(screen.getByRole("button")).toHaveTextContent("Auto")
    first.unmount()
    renderPicker(session)
    expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
  })

  it("stops displaying a saved Auto selection when routing is disabled", async () => {
    useSettingsStore.setState({
      settings: {
        defaultProvider: "anthropic",
        defaultModel: PROVIDERS.anthropic.defaultModel,
        autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true },
      } as unknown as AppSettings,
      save: jest.fn(async () => undefined),
    })
    renderPicker({ ...session, model: "auto" })
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    await act(() => waitForModelSelection(session.id))
    expect(screen.getByRole("button")).toHaveTextContent("Auto")
    act(() => {
      useSettingsStore.setState((state) => ({
        settings: {
          ...state.settings!,
          autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: false },
        },
      }))
    })
    expect(screen.getByRole("button")).not.toHaveTextContent("Auto")
  })

  it("shows the Auto badge only when the session explicitly selects Auto", () => {
    useSettingsStore.setState({ settings: { autoRouting: { enabled: true } } as never })
    const { container } = renderPicker({
      ...session,
      model: "auto",
      providerOverride: undefined,
    })
    // The badge is the only primary-tinted chip in the trigger.
    expect(container.querySelector(".text-primary")).not.toBeNull()
  })

  it("omits the badge for a concrete model even when Auto is available", () => {
    useSettingsStore.setState({ settings: { autoRouting: { enabled: true } } as never })
    const { container } = renderPicker()
    expect(container.querySelector(".text-primary")).toBeNull()
  })

  it("selecting the Auto row enables routing and stores a session-level selection", async () => {
    const save = jest.fn(applySave)
    useSettingsStore.setState({ settings: { autoRouting: { enabled: false } } as never, save })
    renderPicker()
    fireEvent.click(screen.getByRole("button")) // open the popover
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
    await waitFor(() =>
      expect(useSettingsStore.getState().settings?.autoRouting?.enabled).toBe(true)
    )
    await waitFor(() =>
      expect(mockedUpdateSession).toHaveBeenCalledWith(
        "ses_1",
        expect.objectContaining({ model: "auto", providerOverride: undefined })
      )
    )
  })

  it("starts from the existing default Auto policy when no Auto block is stored", async () => {
    const save = jest.fn(applySave)
    useSettingsStore.setState({ settings: {} as never, save })
    renderPicker()
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))

    await waitFor(() =>
      expect(useSettingsStore.getState().settings?.autoRouting).toMatchObject({
        enabled: true,
        defaultSelection: "manual",
        strategy: "reliability",
      })
    )
  })

  it("closes the live desktop session after selecting Auto and swallows close failures", async () => {
    const save = jest.fn(async () => undefined)
    mockHostProfile.mockReturnValue("desktop")
    mockCloseSession.mockRejectedValueOnce(new Error("already closed"))
    useSettingsStore.setState({ settings: { autoRouting: { enabled: false } } as never, save })
    renderPicker()
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))

    await waitFor(() => expect(mockCloseSession).toHaveBeenCalledWith("ses_1"))
    expect(mockedUpdateSession).toHaveBeenCalledWith(
      "ses_1",
      expect.objectContaining({ model: "auto", providerOverride: undefined })
    )
  })

  it("switching to a concrete model leaves Auto available globally", () => {
    const save = jest.fn(async () => undefined)
    useSettingsStore.setState({ settings: { autoRouting: { enabled: true } } as never, save })
    renderPicker()
    fireEvent.click(screen.getByRole("button"))
    const target = PROVIDERS.anthropic.models.find((model) => model.id !== session.model)?.id
    if (!target) return
    fireEvent.click(screen.getAllByText(target)[0])
    expect(save).not.toHaveBeenCalled()
  })
})

describe("live model switch", () => {
  function renderPicker(
    session: ChatSession,
    controls?: { setModel?: (model: string) => Promise<void>; resetRuntime?: () => Promise<void> }
  ) {
    return render(
      <NextIntlClientProvider locale="en" messages={{}}>
        <TooltipProvider>
          {controls ? (
            <ChatScopeProvider sessionId={session.id} {...controls}>
              <ModelPicker session={session} />
            </ChatScopeProvider>
          ) : (
            <ModelPicker session={session} />
          )}
        </TooltipProvider>
      </NextIntlClientProvider>
    )
  }

  const anthropicSession: ChatSession = {
    id: "ses_live",
    title: "t",
    kind: "direct",
    model: PROVIDERS.anthropic.defaultModel,
    providerOverride: "anthropic",
    createdAt: 0,
    updatedAt: 0,
  }

  beforeEach(() => {
    mockedUpdateSession.mockClear()
    mockSetSessionModel.mockClear()
    mockCloseSession.mockClear()
    mockHostProfile.mockReturnValue("desktop")
    // Two enabled built-ins so the list offers an off-provider (openai) row too.
    act(() => {
      useSettingsStore.setState({
        settings: {
          defaultProvider: "anthropic",
          defaultModel: PROVIDERS.anthropic.defaultModel,
          providerSettings: {
            anthropic: { enabled: true, apiKey: "sk-ant" },
            openai: { enabled: true, apiKey: "sk-openai" },
          },
        } as never,
      })
    })
  })

  afterEach(() => {
    mockHostProfile.mockReturnValue("web-standalone")
    act(() => {
      useSettingsStore.setState({ settings: undefined as never })
    })
  })

  it("drives the live SDK setModel when staying on the Anthropic provider", async () => {
    const target = PROVIDERS.anthropic.models.find((m) => m.id !== anthropicSession.model)?.id
    if (!target) return // catalog has a single model — nothing to switch to
    renderPicker(anthropicSession)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getAllByText(target)[0])
    await waitFor(() =>
      expect(mockedUpdateSession).toHaveBeenCalledWith(
        "ses_live",
        expect.objectContaining({ model: target, providerOverride: "anthropic" })
      )
    )
    await waitFor(() => expect(mockSetSessionModel).toHaveBeenCalledWith("ses_live", target))
    expect(mockCloseSession).not.toHaveBeenCalled()
  })

  it("uses the pane-owned handle callbacks for model switches and runtime resets", async () => {
    const setModel = jest.fn(async () => undefined)
    const resetRuntime = jest.fn(async () => undefined)
    const target = PROVIDERS.anthropic.models.find((m) => m.id !== anthropicSession.model)?.id
    if (!target) return
    renderPicker(anthropicSession, { setModel, resetRuntime })
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getAllByText(target)[0])
    await waitFor(() => expect(setModel).toHaveBeenCalledWith(target))
    expect(mockSetSessionModel).not.toHaveBeenCalled()

    const openAiTarget = PROVIDERS.openai.models[0]?.id
    if (!openAiTarget) return
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getAllByText(openAiTarget)[0])
    await waitFor(() => expect(resetRuntime).toHaveBeenCalledTimes(1))
    expect(mockCloseSession).not.toHaveBeenCalled()
  })

  it("closes the session (no in-place setModel) when changing provider", async () => {
    const openaiModel = PROVIDERS.openai.defaultModel
    renderPicker(anthropicSession)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getAllByText(openaiModel)[0])
    await waitFor(() =>
      expect(mockedUpdateSession).toHaveBeenCalledWith(
        "ses_live",
        expect.objectContaining({ providerOverride: "openai" })
      )
    )
    // Provider change → the live session is on the wrong dispatch path, so we
    // close it (next send re-dispatches on openai) rather than an in-place swap.
    expect(mockSetSessionModel).not.toHaveBeenCalled()
    await waitFor(() => expect(mockCloseSession).toHaveBeenCalledWith("ses_live"))
  })

  it("live-switches (setModel, no close) when changing model within a non-Anthropic provider", async () => {
    const openaiSession: ChatSession = {
      ...anthropicSession,
      model: PROVIDERS.openai.defaultModel,
      providerOverride: "openai",
    }
    const target = PROVIDERS.openai.models.find((m) => m.id !== openaiSession.model)?.id
    if (!target) return // single-model catalog — nothing to switch to
    renderPicker(openaiSession)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getAllByText(target)[0])
    await waitFor(() =>
      expect(mockedUpdateSession).toHaveBeenCalledWith(
        "ses_live",
        expect.objectContaining({ model: target, providerOverride: "openai" })
      )
    )
    // Same provider → in-place live switch on the ai-sdk loop, session kept.
    await waitFor(() => expect(mockSetSessionModel).toHaveBeenCalledWith("ses_live", target))
    expect(mockCloseSession).not.toHaveBeenCalled()
  })

  it("skips the live call in a standalone browser, which has no sidecar to drive", () => {
    mockHostProfile.mockReturnValue("web-standalone")
    const target = PROVIDERS.anthropic.models.find((m) => m.id !== anthropicSession.model)?.id
    if (!target) return
    renderPicker(anthropicSession)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getAllByText(target)[0])
    expect(mockSetSessionModel).not.toHaveBeenCalled()
  })

  it.each(["mobile-companion", "cloud-companion", "headless"] as const)(
    "drives the live setModel from a %s shell, whose host owns or reaches the sidecar",
    async (profile) => {
      // The regression: `isTauri()` gated this call, so a paired phone wrote
      // the override to the session row and the RUNNING session kept the old
      // model. `claude_session_control` is an execution-target command now,
      // and the picker asks the host profile instead of the webview kind.
      mockHostProfile.mockReturnValue(profile)
      const target = PROVIDERS.anthropic.models.find((m) => m.id !== anthropicSession.model)?.id
      if (!target) return
      renderPicker(anthropicSession)
      fireEvent.click(screen.getByRole("button"))
      fireEvent.click(screen.getAllByText(target)[0])
      await waitFor(() =>
        expect(mockSetSessionModel).toHaveBeenCalledWith(anthropicSession.id, target)
      )
      expect(mockCloseSession).not.toHaveBeenCalled()
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
    }
  )
})

describe("an external agent's own models", () => {
  const session: ChatSession = {
    id: "ses_ext",
    title: "t",
    kind: "direct",
    model: "claude-sonnet-4-5",
    createdAt: 0,
    updatedAt: 0,
  }

  function renderPicker(s: ChatSession | null = session) {
    return render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker session={s} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
  }

  beforeEach(() => {
    mockedUpdateSession.mockClear()
    mockedUpdateAgentModel.mockClear()
    mockAgentModels.select.mockClear()
    ;(toast.error as jest.Mock).mockClear()
    mockAgentModels.agentId = "pi-1"
    mockAgentModels.agentName = "Pi"
    mockAgentModels.externalSessionId = "sess-1"
    mockAgentModels.status = "ready"
    mockAgentModels.canRefresh = true
    mockAgentModels.loading = false
    mockAgentModels.surface = {
      choices: [
        { modelId: "anthropic/agent-sonnet", name: "Agent Sonnet" },
        { modelId: "openai/agent-gpt", name: "Agent GPT" },
      ],
      currentModelId: "anthropic/agent-sonnet",
      write: { kind: "config-option", optionId: "model" },
    }
    act(() => {
      useSettingsStore.setState({
        settings: { defaultModel: "claude-sonnet-4-5", defaultProvider: "anthropic" } as never,
      })
    })
  })

  afterEach(() => {
    mockAgentModels.agentId = null
    mockAgentModels.agentName = null
    mockAgentModels.surface = null
    mockAgentModels.status = "idle"
    mockAgentModels.canRefresh = false
    act(() => useSettingsStore.setState({ settings: undefined as never }))
    act(() => useExternalAgentStore.setState({ agents: {}, connectionStatus: {} } as never))
  })

  const commandItems = () =>
    Array.from(document.querySelectorAll('[data-slot="command-item"]')) as HTMLElement[]

  describe("when the agent contributes no models", () => {
    beforeEach(() => {
      mockAgentModels.surface = null
      mockAgentModels.status = "idle"
    })

    it("says the agent is offline rather than showing an unchanged list", () => {
      // Picking an agent and seeing the identical provider list reads as "that
      // did nothing". Offline is one action away from being fixed.
      mockAgentModels.externalSessionId = null
      act(() => {
        useExternalAgentStore.setState({
          agents: { "pi-1": { id: "pi-1", name: "Pi" } },
          connectionStatus: { "pi-1": "disconnected" },
        } as never)
      })
      renderPicker()
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      expect(screen.getByText(/is not connected/i)).toBeInTheDocument()
    })

    it("does not guess at the connection of an agent this client does not hold", () => {
      // A configuration the paired Host owns is not in this client's store.
      mockAgentModels.status = "unsupported"
      renderPicker()
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      expect(screen.queryByText(/is not connected/i)).toBeNull()
      expect(screen.getByText(/Pi reported no models/i)).toBeInTheDocument()
    })

    it("names the agent and its default on the chip, never a Cognia provider model", () => {
      renderPicker()
      const trigger = screen.getByRole("button", { name: /switch model/i })
      expect(trigger).toHaveTextContent("Pi · default")
      expect(trigger).not.toHaveTextContent(/sonnet/i)
    })

    it("names the model this conversation picked before the agent has said", () => {
      renderPicker({
        ...session,
        model: "kimi-code/k3",
        providerOverride: externalAgentProviderId("pi-1"),
      })
      expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent(
        "kimi-code/k3"
      )
    })

    // On a phone paired to a headless Host the agent runs there, and this
    // client learns its models from the Host's report after a turn.
    describe("on a paired Host's lane", () => {
      beforeEach(() => {
        mockAgentModels.agentId = "eac_1"
        mockAgentModels.agentName = "Kimi Code"
        mockAgentModels.externalSessionId = null
        mockAgentModels.status = "deferred"
        mockAgentModels.canRefresh = false
      })

      it("says the models arrive after the first message instead of asking forever", () => {
        mockAgentModels.refresh.mockClear()
        renderPicker()
        expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent(
          "Kimi Code · default"
        )
        fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
        expect(screen.getByText(/appear after the first message/i)).toBeInTheDocument()
        expect(screen.queryByText(/reading/i)).toBeNull()
        // Asking again has nobody to ask, so there is no control for it.
        expect(screen.queryByRole("button", { name: /refresh models/i })).toBeNull()
        expect(mockAgentModels.refresh).not.toHaveBeenCalled()
        // Only the row for the agent's own default, selected, its id unprinted.
        const items = commandItems()
        expect(items).toHaveLength(1)
        expect(items[0]).toHaveTextContent("Default model")
        expect(items[0]).not.toHaveTextContent("__agent-default__")
        expect(items[0]?.querySelector("svg.opacity-100")).not.toBeNull()
      })
    })

    it("offers refresh before a session exists", () => {
      mockAgentModels.externalSessionId = null
      act(() => {
        useExternalAgentStore.setState({
          agents: { "pi-1": { id: "pi-1", name: "Pi" } },
          connectionStatus: { "pi-1": "connected" },
        } as never)
      })
      renderPicker()
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      expect(screen.getByRole("button", { name: /refresh models/i })).toBeEnabled()
      expect(screen.queryByText(/first turn/i)).not.toBeInTheDocument()
    })

    it("says the agent reported none only when it was actually asked", () => {
      mockAgentModels.externalSessionId = "sess-1"
      mockAgentModels.status = "unsupported"
      act(() => {
        useExternalAgentStore.setState({ connectionStatus: { "pi-1": "connected" } })
      })
      renderPicker()
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      expect(screen.getByText(/reported no models/i)).toBeInTheDocument()
    })

    it("offers no built-in provider model and no Auto routing in place of the agent's own", () => {
      renderPicker()
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      // The agent's own default is the only row: nothing from a provider.
      expect(commandItems().map((node) => node.textContent)).toEqual([
        expect.stringContaining("Default model"),
      ])
      expect(screen.queryByText("Routing")).toBeNull()
      expect(screen.queryByText(/no providers configured/i)).toBeNull()
    })

    it("says it is reading the models while it is", () => {
      mockAgentModels.loading = true
      renderPicker()
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      expect(screen.getByText("Reading Pi's models…")).toBeInTheDocument()
      mockAgentModels.loading = false
    })
  })

  it("re-asks the agent as the list opens, so a session opened since is seen", () => {
    // The agent opens its session on the first turn and no store says so. A
    // picker mounted before that turn resolved `null` once and, with nothing
    // re-running it, reported "nothing open" for the rest of the conversation.
    mockAgentModels.refresh.mockClear()
    renderPicker()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(mockAgentModels.refresh).toHaveBeenCalled()
  })

  it("refreshes models inside the open list and prevents duplicate refresh while loading", () => {
    const { rerender } = renderPicker()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    mockAgentModels.refresh.mockClear()
    fireEvent.click(screen.getByRole("button", { name: /refresh models/i }))
    expect(mockAgentModels.refresh).toHaveBeenCalledTimes(1)
    mockAgentModels.loading = true
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker session={session} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("button", { name: /refresh models/i })).toBeDisabled()
    mockAgentModels.loading = false
  })

  it("reports model discovery failures with a retry control", () => {
    mockAgentModels.surface = null
    mockAgentModels.status = "error"
    renderPicker()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(screen.getByText(/could not load models/i)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /refresh models/i })).toBeEnabled()
  })

  it("shows the agent's current model on the trigger, because that is what runs", () => {
    renderPicker()
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent("Agent Sonnet")
  })

  it("says nothing extra once the agent has actually listed models", () => {
    renderPicker()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(screen.queryByText(/is not connected/i)).toBeNull()
    expect(screen.queryByText(/reported no models/i)).toBeNull()
  })

  it("lists only the agent's own models, with the one running ticked", () => {
    // Listing the configured providers under the agent offered Claude to Kimi
    // Code, with the provider default ticked as if it were the one running.
    renderPicker()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(commandItems().map((node) => node.textContent)).toEqual([
      expect.stringContaining("Agent Sonnet"),
      expect.stringContaining("Agent GPT"),
    ])
    expect(screen.queryByText("Routing")).toBeNull()
    // Headed by the agent's name, with its current model ticked.
    expect(screen.getAllByText("Pi").length).toBeGreaterThan(0)
    const [running, other] = commandItems()
    expect(running.querySelector("svg.opacity-100")).not.toBeNull()
    expect(other.querySelector("svg.opacity-100")).toBeNull()
  })

  it("draws the agent's reported capabilities with the built-in rows' glyphs", () => {
    mockAgentModels.surface = {
      ...mockAgentModels.surface!,
      choices: [
        {
          modelId: "anthropic/agent-sonnet",
          name: "Agent Sonnet",
          capabilities: { contextWindow: 200_000, reasoning: true, vision: true },
        },
        { modelId: "openai/agent-gpt", name: "Agent GPT" },
      ],
    }
    renderPicker()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const [reported, silent] = commandItems()
    expect(within(reported).getByTitle("Context window")).toHaveTextContent("200K")
    expect(within(reported).getByLabelText("Reasoning")).toBeInTheDocument()
    expect(within(reported).getByLabelText("Vision")).toBeInTheDocument()
    // A model the agent said nothing about gets no metadata, never a "no".
    expect(within(silent).queryByTitle("Context window")).toBeNull()
    expect(within(silent).queryByLabelText("Reasoning")).toBeNull()
  })

  it("prefers the pending pick over a seeded surface's current model, and says when it applies", () => {
    // A seeded surface (a Host's report, or a catalog before the first turn)
    // only changes with the next turn, so the pick is what will run.
    mockAgentModels.surface = {
      ...mockAgentModels.surface!,
      write: { kind: "session-seed" },
    }
    renderPicker({
      ...session,
      model: "openai/agent-gpt",
      providerOverride: externalAgentProviderId("pi-1"),
    })
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent("Agent GPT")
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    expect(screen.getByText(/applied on the next message/i)).toBeInTheDocument()
  })

  it("restores the provider list and selection when the conversation leaves the agent", () => {
    const { rerender } = renderPicker({
      ...session,
      model: "claude-opus-4-8",
      providerOverride: "anthropic",
    })
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent("Agent Sonnet")

    mockAgentModels.agentId = null
    mockAgentModels.surface = null
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker
            session={{ ...session, model: "claude-opus-4-8", providerOverride: "anthropic" }}
          />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
    const trigger = screen.getByRole("button", { name: /switch model/i })
    expect(trigger).toHaveTextContent(/opus 4\.8/i)
    fireEvent.click(trigger)
    expect(
      commandItems().some((node) => node.textContent?.includes(PROVIDERS.anthropic.defaultModel))
    ).toBe(true)
    expect(screen.getByText("Routing")).toBeInTheDocument()
  })

  it("does not name an agent's model on the built-in lane", () => {
    // The row still holds the Kimi pick (it is replayed if the chat goes back
    // to Kimi), but the built-in turn runs the provider default, so the chip
    // says that.
    mockAgentModels.agentId = null
    mockAgentModels.surface = null
    renderPicker({
      ...session,
      model: "kimi-code/k3",
      providerOverride: externalAgentProviderId("eac_1"),
    })
    const trigger = screen.getByRole("button", { name: /switch model/i })
    expect(trigger).not.toHaveTextContent("kimi-code/k3")
    expect(trigger).toHaveAccessibleName(`Switch model: ${trigger.textContent?.trim()}`)
  })

  it("keeps a welcome-screen plugin model in the draft for the first conversation", async () => {
    const previousSave = useSettingsStore.getState().save
    const save = jest.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ save })
    try {
      renderPicker(null)
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      fireEvent.click(screen.getByText("Agent GPT"))
      // Into the draft's per-agent picks the first send writes onto the row,
      // never the app defaults, and never the built-in lane's model.
      await waitFor(() =>
        expect(welcomeDraft().externalAgentModels).toEqual({
          "pi-1": { kind: "native", modelId: "openai/agent-gpt" },
        })
      )
      expect(save).not.toHaveBeenCalled()
      expect(welcomeDraft().model).toBeUndefined()
    } finally {
      useSettingsStore.setState({ save: previousSave })
    }
  })

  it("routes a pick of an agent model to the agent, not to a session override alone", async () => {
    renderPicker()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const target = Array.from(document.querySelectorAll('[data-slot="command-item"]')).find(
      (node) => node.textContent?.includes("Agent GPT")
    ) as HTMLElement
    fireEvent.click(target)

    expect(mockAgentModels.select).toHaveBeenCalledWith("openai/agent-gpt")
    // The id is persisted so `applyModelToSession` replays it on the next
    // session, in the conversation's per-agent column. The built-in lane's
    // `model` / `providerOverride` are never touched by an agent pick.
    await waitFor(() =>
      expect(mockedUpdateAgentModel).toHaveBeenCalledWith("ses_ext", "pi-1", {
        kind: "native",
        modelId: "openai/agent-gpt",
      })
    )
  })

  it("does not persist a model the agent refused", async () => {
    // The row is replayed by `applyModelToSession` on every session the agent
    // opens, so a rejected id written anyway is re-requested forever while the
    // chip, rolled back, shows the model that is actually running.
    mockAgentModels.select.mockRejectedValueOnce(new Error("Pi rejected the model"))
    renderPicker()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const target = Array.from(document.querySelectorAll('[data-slot="command-item"]')).find(
      (node) => node.textContent?.includes("Agent GPT")
    ) as HTMLElement
    fireEvent.click(target)

    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(mockedUpdateSession).not.toHaveBeenCalled()
    expect(mockedUpdateAgentModel).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent("Agent Sonnet")
  })

  it("keeps a pick made with no conversation in the welcome draft, not the app default", async () => {
    mockAgentModels.agentId = null
    mockAgentModels.surface = null
    const save = jest.fn()
    act(() =>
      useSettingsStore.setState({
        settings: {
          providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
        },
        save,
      } as never)
    )
    const other = PROVIDERS.anthropic.models.find(
      (model) => model.id !== PROVIDERS.anthropic.defaultModel
    )!

    renderPicker(null)
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const target = Array.from(document.querySelectorAll('[data-slot="command-item"]')).find(
      (node) => node.textContent?.includes(other.id)
    ) as HTMLElement
    fireEvent.click(target)
    await act(async () => {
      await waitForModelSelection(null)
    })

    expect(welcomeDraft()).toEqual({ model: other.id, providerOverride: "anthropic" })
    expect(save).not.toHaveBeenCalled()
    expect(mockedUpdateSession).not.toHaveBeenCalled()
  })

  it("drops the draft when the model the default resolves to is picked", async () => {
    mockAgentModels.agentId = null
    mockAgentModels.surface = null
    act(() =>
      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings,
          providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
          defaultProvider: "anthropic",
          defaultModel: PROVIDERS.anthropic.defaultModel,
        },
      } as never)
    )
    act(() =>
      useNewChatDraftStore
        .getState()
        .setNewChatDraft({ model: "claude-other", providerOverride: "anthropic" })
    )

    renderPicker(null)
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    const target = Array.from(document.querySelectorAll('[data-slot="command-item"]')).find(
      (node) => node.textContent?.includes(PROVIDERS.anthropic.defaultModel)
    ) as HTMLElement
    fireEvent.click(target)
    await act(async () => {
      await waitForModelSelection(null)
    })

    expect(welcomeDraft()).toEqual({})
  })

  // With a character on the welcome (ADR-0270 §7), what the conversation
  // starts on without a pick is the character's model, so that is the model a
  // pick drops back to — not the app default.
  describe("with a character on the welcome", () => {
    const characterModel = () =>
      PROVIDERS.anthropic.models.find((m) => m.id !== PROVIDERS.anthropic.defaultModel)!
    const pickModel = async (id: string) => {
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      const target = Array.from(document.querySelectorAll('[data-slot="command-item"]')).find(
        (node) => node.textContent?.includes(id)
      ) as HTMLElement
      fireEvent.click(target)
      await act(async () => {
        await waitForModelSelection(null)
      })
    }

    beforeEach(() => {
      mockAgentModels.agentId = null
      mockAgentModels.surface = null
      act(() =>
        useSettingsStore.setState({
          settings: {
            ...useSettingsStore.getState().settings,
            providerSettings: { anthropic: { enabled: true, apiKey: "sk-ant" } },
            defaultProvider: "anthropic",
            defaultModel: PROVIDERS.anthropic.defaultModel,
            autoRouting: undefined,
          },
        } as never)
      )
      mockPickerCharacter = {
        id: "c_ada",
        model: characterModel().id,
        providerId: "anthropic",
      } as never
      act(() => useNewChatDraftStore.getState().setNewChatDraft({ characterId: "c_ada" }))
    })
    afterEach(() => {
      mockPickerCharacter = undefined
    })

    it("drops the pick when the character's own model is picked again", async () => {
      act(() =>
        useNewChatDraftStore.getState().setNewChatDraft({
          model: PROVIDERS.anthropic.defaultModel,
          providerOverride: "anthropic",
        })
      )
      renderPicker(null)
      await pickModel(characterModel().id)
      expect(welcomeDraft()).toEqual({ characterId: "c_ada" })
    })

    it("keeps the app default as a pick, since the character would not start on it", async () => {
      renderPicker(null)
      await pickModel(PROVIDERS.anthropic.defaultModel)
      expect(welcomeDraft()).toEqual({
        characterId: "c_ada",
        model: PROVIDERS.anthropic.defaultModel,
        providerOverride: "anthropic",
      })
    })

    it("keeps Auto as a pick even when Auto is the default, since the character's model wins", async () => {
      const save = jest.fn(applySave)
      useSettingsStore.setState((state) => ({
        settings: {
          ...state.settings!,
          autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true, defaultSelection: "auto" },
        },
        save,
      }))
      renderPicker(null)
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      fireEvent.click(screen.getByRole("option", { name: /^Auto/ }))
      await act(async () => {
        await waitForModelSelection(null)
      })
      expect(welcomeDraft()).toEqual({ characterId: "c_ada", model: "auto" })
    })
  })

  it("retires a saved external choice so later saved changes are authoritative", async () => {
    mockAgentModels.surface!.write = { kind: "session-seed" }
    const a = {
      ...session,
      externalAgentModels: {
        "pi-1": { kind: "native" as const, modelId: "anthropic/agent-sonnet" },
      },
    }
    const b = {
      ...a,
      externalAgentModels: { "pi-1": { kind: "native" as const, modelId: "openai/agent-gpt" } },
    }
    const { rerender } = renderPicker(a)
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    fireEvent.click(screen.getByText("Agent GPT"))
    await waitFor(() => expect(mockedUpdateAgentModel).toHaveBeenCalled())
    const tree = (value: ChatSession) => (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker session={value} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
    rerender(tree(b))
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent("Agent GPT")
    rerender(tree(a))
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent("Agent Sonnet")
  })

  it("holds the send barrier until live external model application and persistence finish", async () => {
    let release!: () => void
    let releaseWrite!: () => void
    mockedUpdateAgentModel.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseWrite = resolve
        })
    )
    mockAgentModels.select.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    renderPicker()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    fireEvent.click(screen.getByText("Agent GPT"))
    expect(mockAgentModels.select).toHaveBeenCalled()
    let ready = false
    const waiting = waitForModelSelection(session.id).then(() => {
      ready = true
    })
    await act(async () => {
      await Promise.resolve()
    })
    const readyBeforeApply = ready
    await act(async () => {
      release()
    })
    await waitFor(() => expect(mockedUpdateAgentModel).toHaveBeenCalled())
    const readyBeforeWrite = ready
    await act(async () => {
      releaseWrite()
      await waiting
    })
    expect(readyBeforeApply).toBe(false)
    expect(readyBeforeWrite).toBe(false)
    expect(ready).toBe(true)
    expect(mockedUpdateAgentModel).toHaveBeenCalled()
  })

  it("serializes external model applies and ignores a superseded failure", async () => {
    let rejectFirst!: (error: Error) => void
    mockAgentModels.select.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject
        })
    )
    mockAgentModels.surface!.write = { kind: "config-option", optionId: "model" }
    renderPicker()
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    fireEvent.click(screen.getByText("Agent GPT"))
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    fireEvent.click(screen.getByRole("option", { name: /Agent Sonnet/ }))
    const callsBeforeFirstFinished = mockAgentModels.select.mock.calls.length
    await act(async () => {
      rejectFirst(new Error("old selection failed"))
      await waitForModelSelection(session.id)
    })
    expect(callsBeforeFirstFinished).toBe(1)
    expect(mockAgentModels.select.mock.calls.map((args) => args[0])).toEqual([
      "openai/agent-gpt",
      "anthropic/agent-sonnet",
    ])
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent("Agent Sonnet")
  })

  it("reconciles when the saved row skips the intermediate optimistic choice", async () => {
    mockAgentModels.surface!.write = { kind: "session-seed" }
    const { rerender } = renderPicker(session)
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    fireEvent.click(screen.getByText("Agent GPT"))
    await act(async () => {
      await waitForModelSelection(session.id)
    })
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker
            session={{
              ...session,
              updatedAt: 2,
              externalAgentModels: {
                "pi-1": { kind: "native", modelId: "anthropic/agent-sonnet" },
              },
            }}
          />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent("Agent Sonnet")
  })

  it("releases the send barrier on a lane switch and ignores late external persistence", async () => {
    let finish!: () => void
    mockAgentModels.select.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const { rerender } = renderPicker(session)
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    fireEvent.click(screen.getByText("Agent GPT"))
    mockAgentModels.agentId = null
    mockAgentModels.surface = null
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker session={session} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
    await act(async () => {
      await waitForModelSelection(session.id)
    })
    await act(async () => {
      finish()
      await Promise.resolve()
    })
    expect(mockedUpdateAgentModel).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("accepts a new selection after the same Host configuration changes revision", async () => {
    const runtime = useAgentRuntimeStore.getState()
    const host = { kind: "host" as const, configId: "pi-1", revision: "r1", lifecycleGeneration: 1 }
    runtime.rememberSessionChoices([{ id: session.id, runtimeRef: host }])
    let finishOld!: () => void
    mockAgentModels.select.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishOld = resolve
        })
    )
    renderPicker(session)
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    fireEvent.click(screen.getByRole("option", { name: /Agent GPT/ }))
    act(() =>
      runtime.rememberSessionChoices([
        { id: session.id, runtimeRef: { ...host, revision: "r2", lifecycleGeneration: 2 } },
      ])
    )
    await act(async () => {
      await waitForModelSelection(session.id)
    })
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    fireEvent.click(screen.getByRole("option", { name: /Agent Sonnet/ }))
    await act(async () => {
      await waitForModelSelection(session.id)
      finishOld()
      await Promise.resolve()
    })
    expect(mockedUpdateAgentModel).toHaveBeenCalledTimes(1)
    expect(mockedUpdateAgentModel).toHaveBeenCalledWith(session.id, "pi-1", {
      kind: "native",
      modelId: "anthropic/agent-sonnet",
    })
    act(() => runtime.rememberSessionChoices([{ id: session.id }]))
  })

  it("keeps an intentional selection saving when only the picker unmounts", async () => {
    let finish!: () => void
    mockAgentModels.select.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const { unmount } = renderPicker(session)
    fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
    fireEvent.click(screen.getByText("Agent GPT"))
    unmount()
    await act(async () => {
      finish()
      await waitForModelSelection(session.id)
    })
    expect(mockedUpdateAgentModel).toHaveBeenCalledWith(session.id, "pi-1", {
      kind: "native",
      modelId: "openai/agent-gpt",
    })
  })

  describe("Cognia models through the gateway", () => {
    const anthropic = {
      providerId: "anthropic",
      providerName: "Anthropic",
      models: [
        { id: "claude-opus-5", name: "Claude Opus 5", supportsTools: true },
        { id: "claude-text", name: "Claude Text", supportsTools: false },
        { id: "claude-batch", name: "Claude Batch", supportsStreaming: false },
      ],
    }
    const cognia = {
      kind: "cognia" as const,
      binding: { providerId: "anthropic", modelId: "claude-opus-5" },
    }

    beforeEach(() => {
      mockCogniaModels.agentId = "pi-1"
      mockCogniaModels.lane = "local"
      mockCogniaModels.status = "ready"
      mockCogniaModels.providers = [anthropic]
      mockCogniaModels.reason = null
      mockCogniaModels.refresh.mockClear()
    })

    afterEach(() => {
      mockCogniaModels.agentId = null
      mockCogniaModels.lane = null
      mockCogniaModels.status = "idle"
      mockCogniaModels.providers = []
      mockCogniaModels.reason = null
      forgetAgentModelSurface()
    })

    it("lists them in their own section under the agent's own models", () => {
      renderPicker()
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      expect(screen.getByText("Cognia models")).toBeInTheDocument()
      expect(screen.getByText(/applies from the next message/i)).toBeInTheDocument()
      expect(commandItems().map((node) => node.textContent)).toEqual([
        expect.stringContaining("Agent Sonnet"),
        expect.stringContaining("Agent GPT"),
        expect.stringContaining("Claude Opus 5"),
        expect.stringContaining("Claude Text"),
        expect.stringContaining("Claude Batch"),
      ])
    })

    it("disables a model the gateway would refuse, saying why", () => {
      renderPicker()
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      const [, , runnable, noTools, noStreaming] = commandItems()
      expect(runnable).not.toHaveAttribute("data-disabled", "true")
      expect(noTools).toHaveAttribute("data-disabled", "true")
      expect(noTools).toHaveTextContent("No tool calling")
      expect(noStreaming).toHaveAttribute("data-disabled", "true")
      expect(noStreaming).toHaveTextContent("No streaming")
    })

    it("writes a Cognia pick to the conversation's per-agent choice only", async () => {
      renderPicker({ ...session, externalAgentModels: { codex: { kind: "native" } } })
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      fireEvent.click(screen.getByText("Claude Opus 5"))
      await waitFor(() =>
        expect(mockedUpdateAgentModel).toHaveBeenCalledWith("ses_ext", "pi-1", cognia)
      )
      expect(mockAgentModels.select).not.toHaveBeenCalled()
      // The chip names it straight away, with the route on hover.
      const trigger = screen.getByRole("button", { name: /switch model/i })
      expect(trigger).toHaveTextContent("Claude Opus 5")
      expect(screen.getByTitle("Pi → Anthropic/Claude Opus 5 via Cognia")).toBeInTheDocument()
      expect(screen.getByLabelText("Cognia model")).toBeInTheDocument()
    })

    it("keeps a Cognia pick made before the conversation exists in the welcome draft", async () => {
      const previousSave = useSettingsStore.getState().save
      const save = jest.fn().mockResolvedValue(undefined)
      useSettingsStore.setState({ save })
      try {
        renderPicker(null)
        fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
        fireEvent.click(screen.getByText("Claude Opus 5"))
        await waitFor(() => expect(welcomeDraft().externalAgentModels).toEqual({ "pi-1": cognia }))
        expect(save).not.toHaveBeenCalled()
      } finally {
        useSettingsStore.setState({ save: previousSave })
      }
    })

    it("names a stored Cognia choice on the chip, never the built-in lane's pick", () => {
      renderPicker({
        ...session,
        model: "claude-sonnet-4-5",
        providerOverride: "anthropic",
        externalAgentModels: { "pi-1": cognia },
      })
      const trigger = screen.getByRole("button", { name: /switch model/i })
      expect(trigger).toHaveTextContent("Claude Opus 5")
      fireEvent.click(trigger)
      const opus = commandItems().find((node) => node.textContent?.includes("Claude Opus 5"))
      expect(opus?.querySelector("svg.opacity-100")).not.toBeNull()
    })

    it("offers the agent's last native list while a Cognia model runs, and switches back", async () => {
      // The gateway task is what is open, so the agent itself lists nothing.
      mockAgentModels.surface = null
      mockAgentModels.status = "unsupported"
      recordReportedAgentModelSurface("pi-1", "ses_ext", "native-1", {
        models: {
          choices: [{ modelId: "kimi-k2", name: "Kimi K2" }],
          currentModelId: "kimi-k2",
          write: { kind: "config-option", optionId: "model" },
        },
        thinking: EMPTY_THINKING_SURFACE,
      })
      renderPicker({ ...session, externalAgentModels: { "pi-1": cognia } })
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      expect(screen.getByText(/applied on the next message/i)).toBeInTheDocument()
      fireEvent.click(screen.getByText("Kimi K2"))
      await waitFor(() =>
        expect(mockedUpdateAgentModel).toHaveBeenCalledWith("ses_ext", "pi-1", {
          kind: "native",
          modelId: "kimi-k2",
        })
      )
      // Nothing live to write to: the next native turn applies it.
      expect(mockAgentModels.select).not.toHaveBeenCalled()
    })

    it("switches a conversation that began on a Cognia model back to the agent's default", async () => {
      // No native turn ever ran, so neither the agent nor this machine has a
      // list of its own models. The default row is the way back.
      mockAgentModels.surface = null
      mockAgentModels.status = "deferred"
      renderPicker({ ...session, externalAgentModels: { "pi-1": cognia } })
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      fireEvent.click(screen.getByText("Default model"))
      await waitFor(() =>
        expect(mockedUpdateAgentModel).toHaveBeenCalledWith("ses_ext", "pi-1", { kind: "native" })
      )
      expect(mockAgentModels.select).not.toHaveBeenCalled()
      expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent(
        "Pi · default"
      )
    })

    it.each([
      ["host-update-required", /update the paired host/i],
      ["unsupported-runtime", /its engine has no isolated gateway launch/i],
      ["no-eligible-models", /no configured provider can serve pi/i],
      ["account-locked", /account is locked/i],
      ["public-https-required", /public https/i],
    ])("shows the section disabled when the answer is %s", (reason, text) => {
      mockCogniaModels.status = "unavailable"
      mockCogniaModels.reason = reason
      mockCogniaModels.providers = []
      renderPicker()
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      expect(screen.getByText("Cognia models")).toBeInTheDocument()
      expect(screen.getByText(text)).toBeInTheDocument()
      expect(commandItems()).toHaveLength(2)
    })

    it("re-asks the Host for its Cognia models as the list opens", () => {
      mockCogniaModels.lane = "host"
      mockAgentModels.canRefresh = false
      renderPicker()
      fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
      expect(mockCogniaModels.refresh).toHaveBeenCalled()
    })
  })
})

// Picker persistence intentionally outlives a popover; settle it before resetting mocks.
afterEach(async () => {
  await act(async () => {
    await Promise.all(
      [null, "ses_1", "ses_live"].map((id) => waitForModelSelection(id).catch(() => undefined))
    )
  })
})

describe("an org member's shared Host (P6g)", () => {
  const personAgents: PersonAgentsManifest = {
    allowedAgents: [{ runtimeId: "claude-agent-acp", available: true, providers: ["deepseek"] }],
    defaultAgent: "claude-agent-acp",
    execution: "sandboxed",
    models: { deepseek: ["ark-deepseek-v4.1-flash", "ark-deepseek-pro"], moonshot: ["kimi-k3"] },
    usage: null,
  }
  const member = (agents: PersonAgentsManifest = personAgents) =>
    act(() =>
      setRuntimeSnapshot({
        target: null,
        vaultState: "unlocked",
        connectionState: "online",
        host: {
          compatible: true,
          operations: ["host_state_submit"],
          grants: [],
          personPartition: true,
          personAgents: agents,
        },
      })
    )
  const memberSession: ChatSession = {
    id: "ses_member",
    title: "t",
    kind: "direct",
    model: "ark-deepseek-v4.1-flash",
    providerOverride: "deepseek",
    createdAt: 0,
    updatedAt: 0,
  }
  const renderPicker = (session: ChatSession | null) =>
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker session={session} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )

  beforeEach(() => {
    mockedUpdateSession.mockClear()
    mockSetSessionModel.mockClear()
    mockCloseSession.mockClear()
    mockEnqueueHostStateIntent.mockReset().mockResolvedValue({ id: 1 })
    mockHostProfile.mockReturnValue("desktop")
    act(() => {
      useSettingsStore.setState({
        settings: {
          defaultProvider: "anthropic",
          defaultModel: PROVIDERS.anthropic.defaultModel,
          autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true },
          providerSettings: { anthropic: { enabled: true }, openai: { enabled: true } },
        } as never,
        save: jest.fn(async () => undefined),
      })
    })
  })

  afterEach(() => {
    mockEnqueueHostStateIntent.mockReset().mockResolvedValue(null)
    mockHostProfile.mockReturnValue("web-standalone")
    act(() => {
      __resetRuntimeSnapshotForTesting()
      useSettingsStore.setState({ settings: undefined as never })
    })
  })

  it("offers only what the org serves this conversation's agent, with no Auto row", () => {
    member()
    renderPicker(memberSession)
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByText("Your organization's models")).toBeInTheDocument()
    expect(screen.getAllByText("ark-deepseek-pro").length).toBeGreaterThan(0)
    // Chat-only providers are not the agent's, and this device's own are not
    // the org's.
    expect(screen.queryByText("kimi-k3")).toBeNull()
    expect(screen.queryByText(PROVIDERS.openai.defaultModel)).toBeNull()
    expect(screen.queryByText("Auto")).toBeNull()
  })

  it("names each org model as the org's deployment does, else as this app's catalog does", () => {
    member({
      ...personAgents,
      defaultAgent: null,
      models: { ...personAgents.models, anthropic: [PROVIDERS.anthropic.defaultModel] },
      modelNames: { deepseek: { "ark-deepseek-v4.1-flash": "DeepSeek V4.1 Flash" } },
    })
    renderPicker(memberSession)
    // The chip names the conversation's model too.
    expect(screen.getByRole("button")).toHaveTextContent("DeepSeek V4.1 Flash")
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getAllByText("DeepSeek V4.1 Flash").length).toBeGreaterThan(0)
    // No name from the deployment: the id, or the catalog's name for a known one.
    expect(screen.getAllByText("ark-deepseek-pro").length).toBeGreaterThan(0)
    const catalogName = PROVIDERS.anthropic.models.find(
      (model) => model.id === PROVIDERS.anthropic.defaultModel
    )!.name
    expect(screen.getAllByText(catalogName).length).toBeGreaterThan(0)
  })

  it("offers tool-less chat every model the org serves", () => {
    member({ ...personAgents, defaultAgent: null })
    renderPicker(memberSession)
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getAllByText("kimi-k3").length).toBeGreaterThan(0)
    expect(screen.getAllByText("ark-deepseek-pro").length).toBeGreaterThan(0)
  })

  it("sends a pick to the Host as the conversation's next model, not to an engine on this device", async () => {
    member()
    renderPicker(memberSession)
    fireEvent.click(screen.getByRole("button"))
    fireEvent.click(screen.getAllByText("ark-deepseek-pro")[0])
    await waitFor(() =>
      expect(mockEnqueueHostStateIntent).toHaveBeenCalledWith({
        sessionId: "ses_member",
        action: { kind: "session.model", provider: "deepseek", model: "ark-deepseek-pro" },
      })
    )
    await waitForModelSelection("ses_member")
    // This device's copy of the row follows, so the chip and the next send agree
    // before the Host's own row arrives.
    expect(mockedUpdateSession).toHaveBeenCalledTimes(1)
    expect(mockedUpdateSession).toHaveBeenCalledWith(
      "ses_member",
      expect.objectContaining({ model: "ark-deepseek-pro", providerOverride: "deepseek" })
    )
    expect(mockSetSessionModel).not.toHaveBeenCalled()
    expect(mockCloseSession).not.toHaveBeenCalled()
    // The pick shows until the Host's row arrives with it.
    expect(screen.getByRole("button")).toHaveTextContent("ark-deepseek-pro")
  })

  it("names the org model a new conversation will start on", () => {
    member()
    renderPicker(null)
    expect(screen.getByRole("button")).toHaveTextContent("ark-deepseek-v4.1-flash")
  })

  it("says so when the org serves nothing for this conversation", () => {
    member({ ...personAgents, models: {} })
    renderPicker(memberSession)
    fireEvent.click(screen.getByRole("button"))
    expect(
      screen.getByText(
        "Your organization serves no models for this conversation on this Host. Ask an admin to add a model key."
      )
    ).toBeInTheDocument()
  })
})

it("names the Character's model and provider when the session inherits them", () => {
  mockPickerCharacter = { model: "character-deepseek", providerId: "deepseek" } as never
  try {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker
            session={{
              id: "character-model",
              kind: "direct",
              title: "Character",
              createdAt: 0,
              updatedAt: 0,
              characterId: "character",
            }}
          />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent(
      "character-deepseek"
    )
  } finally {
    mockPickerCharacter = undefined
  }
})

it("inherits the Character's model when session.model is 'auto' and Auto routing is disabled", () => {
  mockPickerCharacter = { model: "character-sonnet", providerId: "anthropic" } as never
  useSettingsStore.setState({
    settings: {
      defaultModel: "app-default-model",
      defaultProvider: "anthropic",
      autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: false, defaultSelection: "auto" },
    } as AppSettings,
  })
  try {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker
            session={{
              id: "char-auto-off",
              kind: "direct",
              title: "Character",
              model: "auto",
              createdAt: 0,
              updatedAt: 0,
              characterId: "character",
            }}
          />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("button", { name: /switch model/i })).toHaveTextContent(
      "character-sonnet"
    )
  } finally {
    mockPickerCharacter = undefined
  }
})

it("reverts optimistic selection and reports error when paired Host rejects session.model", async () => {
  mockEnqueueHostStateIntent.mockResolvedValueOnce({ id: "row-reject" })
  mockAwaitHostStateIntentSettlement.mockResolvedValueOnce({
    outcome: "rejected",
    code: "model_not_allowed",
  })
  useSettingsStore.setState({
    settings: {
      defaultProvider: "anthropic",
      defaultModel: PROVIDERS.anthropic.defaultModel,
      providerSettings: {
        anthropic: { enabled: true, apiKey: "k1" },
        openai: { enabled: true, apiKey: "k2" },
      },
    } as unknown as AppSettings,
  })
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TooltipProvider>
        <ModelPicker
          session={{
            id: "host-reject",
            kind: "direct",
            title: "Host",
            model: PROVIDERS.anthropic.defaultModel,
            providerOverride: "anthropic",
            createdAt: 0,
            updatedAt: 0,
          }}
        />
      </TooltipProvider>
    </NextIntlClientProvider>
  )
  fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
  const openaiModel = PROVIDERS.openai.models[0]
  fireEvent.click(screen.getAllByText(openaiModel.name)[0])
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("model_not_allowed"))
  )
  await waitForModelSelection("host-reject")
  expect(screen.getByRole("button", { name: /switch model/i })).not.toHaveTextContent(
    openaiModel.name
  )
})

it("clears stale accountId and notifies context handoff when switching across providers", async () => {
  mockHostProfile.mockReturnValue("desktop")
  mockEnqueueHostStateIntent.mockResolvedValue(null)
  mockedUpdateSession.mockClear()
  ;(toast.info as jest.Mock).mockClear()
  useSettingsStore.setState({
    settings: {
      defaultProvider: "anthropic",
      defaultModel: PROVIDERS.anthropic.defaultModel,
      providerSettings: {
        anthropic: { enabled: true, apiKey: "k1" },
        openai: { enabled: true, apiKey: "k2" },
      },
    } as unknown as AppSettings,
  })
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TooltipProvider>
        <ModelPicker
          session={{
            id: "cross-prov",
            kind: "direct",
            title: "Cross",
            model: PROVIDERS.anthropic.defaultModel,
            providerOverride: "anthropic",
            accountId: "claude-acct-1",
            engineSession: { engine: "claude-agent-sdk", nativeId: "sdk-live-1" },
            createdAt: 0,
            updatedAt: 0,
          }}
        />
      </TooltipProvider>
    </NextIntlClientProvider>
  )
  fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
  const openaiModel = PROVIDERS.openai.models[0]
  fireEvent.click(screen.getAllByText(openaiModel.name)[0])
  await waitForModelSelection("cross-prov")
  expect(mockedUpdateSession).toHaveBeenCalledWith("cross-prov", {
    model: openaiModel.id,
    providerOverride: "openai",
    accountId: undefined,
  })
  expect(toast.info).toHaveBeenCalledWith(expect.stringContaining("fresh engine session"))
})

it("allows resetting a pinned session back to its inherited default", async () => {
  mockEnqueueHostStateIntent.mockResolvedValue(null)
  mockedUpdateSession.mockClear()
  useSettingsStore.setState({
    settings: {
      defaultProvider: "anthropic",
      defaultModel: PROVIDERS.anthropic.defaultModel,
      providerSettings: {
        anthropic: { enabled: true, apiKey: "k1" },
        openai: { enabled: true, apiKey: "k2" },
      },
    } as unknown as AppSettings,
  })
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TooltipProvider>
        <ModelPicker
          session={{
            id: "reset-inherit",
            kind: "direct",
            title: "Pinned",
            model: PROVIDERS.openai.models[0].id,
            providerOverride: "openai",
            createdAt: 0,
            updatedAt: 0,
          }}
        />
      </TooltipProvider>
    </NextIntlClientProvider>
  )
  fireEvent.click(screen.getByRole("button", { name: /switch model/i }))
  fireEvent.click(screen.getByText("Use inherited default"))
  await waitForModelSelection("reset-inherit")
  expect(mockedUpdateSession).toHaveBeenCalledWith("reset-inherit", {
    model: undefined,
    providerOverride: undefined,
  })
})

describe("WP-2 unconfigured and sole-provider default rendering", () => {
  afterEach(() => {
    act(() => {
      useSettingsStore.setState({ settings: undefined as never })
    })
  })

  it("renders honest unconfigured prompt instead of Claude Sonnet when zero providers are configured", () => {
    useSettingsStore.setState({
      settings: {
        providerSettings: {},
        customProviders: [],
      } as unknown as AppSettings,
    })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker session={null} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
    const trigger = screen.getByRole("button")
    expect(trigger).toHaveTextContent(enMessages.chat.composer.modelPicker.noModelConfigured)
    expect(trigger.textContent).not.toContain("Claude")
  })

  it("asks for a choice when two providers are ready and neither is the default", () => {
    useSettingsStore.setState({
      settings: {
        providerSettings: {
          openai: { enabled: true, apiKey: "sk-openai" },
          deepseek: { enabled: true, apiKey: "sk-deepseek" },
        },
        customProviders: [],
      } as unknown as AppSettings,
    })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker session={null} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("button")).toHaveTextContent(
      enMessages.chat.composer.modelPicker.chooseModel
    )
  })

  it("derives the sole ready OpenAI provider default in memory without mutating persisted settings", () => {
    const save = jest.fn(async () => undefined)
    useSettingsStore.setState({
      settings: {
        providerSettings: {
          openai: { enabled: true, apiKey: "sk-openai" },
        },
        customProviders: [],
      } as unknown as AppSettings,
      save,
    })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker session={null} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
    const trigger = screen.getByRole("button")
    const openaiDefaultName =
      PROVIDERS.openai.models.find((m) => m.id === PROVIDERS.openai.defaultModel)?.name ??
      PROVIDERS.openai.defaultModel
    expect(trigger).toHaveTextContent(openaiDefaultName)
    expect(trigger.textContent).not.toContain("Claude")
    expect(save).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().settings?.defaultProvider).toBeUndefined()
  })
})

describe("an alias as the conversation's model", () => {
  const strings = enMessages.chat.composer.modelPicker
  const session: ChatSession = {
    id: "ses_alias",
    title: "t",
    kind: "direct",
    model: PROVIDERS.anthropic.defaultModel,
    providerOverride: "anthropic",
    createdAt: 0,
    updatedAt: 0,
  }
  const seed = (over: Partial<AppSettings> = {}) =>
    useSettingsStore.setState({
      settings: {
        defaultProvider: "anthropic",
        defaultModel: PROVIDERS.anthropic.defaultModel,
        providerSettings: {
          anthropic: { enabled: true, apiKey: "sk-ant" },
          openai: { enabled: true, apiKey: "sk-openai" },
        },
        modelMappings: [
          {
            id: "m1",
            alias: "work",
            enabled: true,
            distribution: "priority",
            providers: [{ providerId: "openai", modelId: PROVIDERS.openai.defaultModel }],
          },
        ],
        ...over,
      } as unknown as AppSettings,
    })
  const renderPicker = (row: ChatSession | null) =>
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TooltipProvider>
          <ModelPicker session={row} />
        </TooltipProvider>
      </NextIntlClientProvider>
    )
  const chip = () => screen.getByRole("button", { name: /switch model/i })

  beforeEach(() => {
    mockEnqueueHostStateIntent.mockResolvedValue(null)
    mockedUpdateSession.mockClear()
    mockSetSessionModel.mockClear()
    mockCloseSession.mockClear()
    mockHostProfile.mockReturnValue("desktop")
    seed()
  })
  afterEach(() => {
    mockHostProfile.mockReturnValue("web-standalone")
    act(() => useSettingsStore.setState({ settings: undefined as never }))
  })

  it("is stored without a provider, and the running engine starts over", async () => {
    ;(toast.info as jest.Mock).mockClear()
    renderPicker({
      ...session,
      engineSession: { engine: "claude-agent-sdk", nativeId: "sdk-live-1" },
    } as ChatSession)
    fireEvent.click(chip())
    expect(screen.getByText(strings.aliases)).toBeInTheDocument()
    fireEvent.click(screen.getByText("work"))
    expect(chip()).toHaveTextContent("work")
    await act(() => waitForModelSelection(session.id))
    const [id, patch] = mockedUpdateSession.mock.calls[0]
    expect(id).toBe(session.id)
    expect(patch).toMatchObject({ model: "work" })
    expect(patch.providerOverride).toBeUndefined()
    // The alias decides the provider when the next turn is sent.
    expect(mockCloseSession).toHaveBeenCalledWith(session.id)
    expect(mockSetSessionModel).not.toHaveBeenCalled()
    // The notice about a new engine session names a provider, and there is none.
    expect(toast.info).not.toHaveBeenCalled()
  })

  it("is named and ticked as itself, not as the model it starts with", () => {
    renderPicker({ ...session, model: "work", providerOverride: undefined })
    expect(chip()).toHaveTextContent("work")
    fireEvent.click(chip())
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("work")
  })

  it.each([
    ["switched off", { enabled: false }],
    ["renamed", { alias: "office" }],
  ])("says so on the chip and in the list once the alias is %s", (_case, change) => {
    const [mapping] = useSettingsStore.getState().settings!.modelMappings!
    seed({ modelMappings: [{ ...mapping, ...change }] })
    renderPicker({ ...session, model: "work", providerOverride: undefined })
    expect(chip()).toHaveTextContent("work")
    expect(chip()).toHaveAttribute("aria-description", strings.nothingOffersIt)
    fireEvent.click(chip())
    expect(screen.getByText(strings.nothingOffersIt)).toBeInTheDocument()
  })

  it("says so too when the agent or the app default named the alias", () => {
    seed({ modelMappings: [] })
    const own = { ...session, model: undefined, providerOverride: undefined }
    mockPickerCharacter = { id: "c", name: "C", model: "work" } as never
    const agent = renderPicker({ ...own, characterId: "c" })
    expect(chip()).toHaveAttribute("aria-description", strings.nothingOffersIt)
    agent.unmount()

    mockPickerCharacter = undefined
    seed({ modelMappings: [], defaultProvider: undefined, defaultModel: "work" })
    renderPicker(own)
    expect(chip()).toHaveAttribute("aria-description", strings.nothingOffersIt)
  })

  it.each([
    ["its provider is off", { providerSettings: { openai: { enabled: false } } }],
    [
      "the data policy keeps work local",
      { autoRouting: { dataPolicy: { locality: "local-only" } } },
    ],
  ])("says that it cannot run while %s", (_case, over) => {
    seed(over as never)
    renderPicker({ ...session, model: "work", providerOverride: undefined })
    expect(chip()).toHaveAttribute("aria-description", strings.aliasCannotRun)
    fireEvent.click(chip())
    expect(screen.getByRole("option", { selected: true })).toHaveAttribute("aria-disabled", "true")
  })

  it("names a provider this device does not have, and no problem before the settings load", () => {
    const row = { ...session, model: "relay-large", providerOverride: "custom-1" }
    const view = renderPicker(row)
    expect(chip()).toHaveAttribute(
      "aria-description",
      "custom-1 is turned off or missing on this device."
    )
    view.unmount()
    act(() => useSettingsStore.setState({ settings: undefined as never }))
    renderPicker(row)
    expect(chip()).not.toHaveAttribute("aria-description")
  })

  it("says nothing about an alias that works or a model picked at its provider", () => {
    for (const row of [
      { ...session, model: "work", providerOverride: undefined },
      { ...session, model: "unlisted-model", providerOverride: "openai" },
    ]) {
      const view = renderPicker(row)
      expect(chip()).not.toHaveAttribute("aria-description")
      view.unmount()
    }
  })

  it("starts the engine over when a model of the alias's own provider replaces it", async () => {
    renderPicker({ ...session, model: "work", providerOverride: undefined })
    fireEvent.click(chip())
    fireEvent.click(screen.getAllByText(PROVIDERS.openai.models[0].name)[0])
    await act(() => waitForModelSelection(session.id))
    expect(mockCloseSession).toHaveBeenCalledWith(session.id)
    expect(mockSetSessionModel).not.toHaveBeenCalled()
  })

  it("goes into the welcome draft, unless it is the default there already", async () => {
    const first = renderPicker(null)
    fireEvent.click(chip())
    fireEvent.click(screen.getByText("work"))
    await act(() => waitForModelSelection(null))
    expect(welcomeDraft()).toEqual({ model: "work" })
    first.unmount()

    seed({ defaultProvider: undefined, defaultModel: "work" })
    renderPicker(null)
    expect(chip()).toHaveTextContent("work")
    fireEvent.click(chip())
    fireEvent.click(screen.getByRole("option", { selected: true }))
    await act(() => waitForModelSelection(null))
    expect(welcomeDraft()).toEqual({})
  })

  it("is not offered to an external agent, which runs its own models", () => {
    Object.assign(mockAgentModels, { agentId: "kimi", agentName: "Kimi Code" })
    try {
      renderPicker(session)
      fireEvent.click(screen.getByRole("button"))
      expect(screen.queryByText("work")).toBeNull()
    } finally {
      Object.assign(mockAgentModels, { agentId: null, agentName: null })
    }
  })
})
