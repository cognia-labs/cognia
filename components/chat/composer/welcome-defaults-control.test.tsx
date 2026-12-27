/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import type { AgentRuntimeDescriptor } from "@/lib/ai/agent/runtime-catalog/types"
import { builtinRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useChatStore } from "@/stores/chat"
import { resetNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { useProjectStore } from "@/stores/project/project-store"
import { useSettingsStore } from "@/stores/settings"
import type { AppSettings } from "@cognia/agent-config-types"
import { WelcomeDefaultsControl } from "./welcome-defaults-control"

const mockToastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => mockToastError(...args) } }))

const mockChooseNewThreadRuntimeRef = jest.fn()
jest.mock("@/lib/agent/session-runtime-choice", () => ({
  ...jest.requireActual<object>("@/lib/agent/session-runtime-choice"),
  chooseNewThreadRuntimeRef: (...args: unknown[]) => mockChooseNewThreadRuntimeRef(...args),
}))

const RUNTIMES = [
  { key: "builtin:claude-agent-sdk", name: "Claude Code" },
  { key: "external:codex", name: "Codex" },
] as unknown as AgentRuntimeDescriptor[]
jest.mock("@/hooks/agent/use-agent-runtime-catalog", () => ({
  useAgentRuntimeCatalog: () => ({ runtimes: RUNTIMES }),
}))

const PRESETS = [
  { id: "standard", name: "Standard" },
  { id: "minimal", name: "Minimal" },
]
jest.mock("@/hooks/agent/use-preset-catalog", () => ({ usePresetCatalog: () => PRESETS }))

const CLAUDE_CODE = builtinRuntimeRef("claude-agent-sdk")
const CODEX = { kind: "external", agentId: "codex" } as const

// Radix Popover needs these pointer primitives in jsdom.
beforeAll(() => {
  if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = () => false
  if (!Element.prototype.setPointerCapture) Element.prototype.setPointerCapture = () => {}
  if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = () => {}
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
})

const realSave = useSettingsStore.getState().save
type SettingsPatch = Partial<AppSettings> | ((current: AppSettings) => Partial<AppSettings>)
const mockSaved = jest.fn()
const mockSave = jest.fn(async (update: SettingsPatch) => {
  const patch =
    typeof update === "function" ? update(useSettingsStore.getState().settings!) : update
  mockSaved(patch)
  useSettingsStore.setState((state) => ({ settings: { ...state.settings!, ...patch } }))
})

beforeEach(() => {
  mockToastError.mockReset()
  mockChooseNewThreadRuntimeRef.mockReset()
  mockSave.mockClear()
  mockSaved.mockClear()
  resetNewChatDraft()
  useChatStore.getState().clear()
  useProjectStore.setState({ activeProjectId: "p1" })
  useExternalAgentStore.setState({
    agents: { codex: { id: "codex", name: "Codex", enabled: true } },
  } as never)
  useAgentRuntimeStore.setState({
    runtimeRef: CLAUDE_CODE,
    projectRuntimeRefs: {},
    defaultComposition: { presetId: "standard" },
  })
  useSettingsStore.setState({
    settings: { defaultModel: "claude-sonnet-5-5", defaultProvider: "anthropic" } as AppSettings,
    save: mockSave as never,
  })
})

afterAll(() => {
  useSettingsStore.setState({ save: realSave })
})

const draft = () => useNewChatDraftStore.getState().draft
const pick = (
  patch: Parameters<ReturnType<typeof useNewChatDraftStore.getState>["setNewChatDraft"]>[0]
) => act(() => useNewChatDraftStore.getState().setNewChatDraft(patch))

function openPanel() {
  fireEvent.click(screen.getByTestId("welcome-defaults"))
  return screen.getByTestId("welcome-defaults-panel")
}

describe("WelcomeDefaultsControl", () => {
  it("renders nothing while every choice is the default", () => {
    const { container } = render(<WelcomeDefaultsControl />)
    expect(container).toBeEmptyDOMElement()

    // A permission pick equal to the default is not a choice of its own.
    act(() => useChatStore.getState().setPermissionMode("default"))
    expect(container).toBeEmptyDOMElement()
  })

  it("appears once a pick differs, and lists each one", () => {
    render(<WelcomeDefaultsControl />)
    pick({
      runtimeRef: CODEX,
      model: "claude-opus-5-5",
      providerOverride: "anthropic",
      thinkingLevel: "high",
      composition: { presetId: "minimal" },
      externalAgentModels: { codex: { kind: "native", modelId: "gpt-6.1-sol" } },
    })
    act(() => useChatStore.getState().setPermissionMode("plan"))

    expect(screen.getByTestId("welcome-defaults")).toHaveAttribute("data-count", "6")
    const panel = openPanel()
    expect(within(panel).getByText("Only for this conversation")).toBeInTheDocument()
    expect(
      within(screen.getByTestId("welcome-defaults-row-runtime")).getByText("Codex")
    ).toBeInTheDocument()
    expect(screen.getByTestId("welcome-defaults-row-model")).toBeInTheDocument()
    expect(
      within(screen.getByTestId("welcome-defaults-row-agent:codex")).getByText("gpt-6.1-sol")
    ).toBeInTheDocument()
    expect(
      within(screen.getByTestId("welcome-defaults-row-effort")).getByText("High")
    ).toBeInTheDocument()
    expect(
      within(screen.getByTestId("welcome-defaults-row-permission")).getByText("Plan")
    ).toBeInTheDocument()
    expect(
      within(screen.getByTestId("welcome-defaults-row-mode")).getByText("Minimal")
    ).toBeInTheDocument()
  })

  it("makes the engine the workspace's default and drops it from the draft", async () => {
    render(<WelcomeDefaultsControl />)
    pick({ runtimeRef: CODEX, thinkingLevel: "high" })
    openPanel()

    fireEvent.click(screen.getByTestId("welcome-defaults-set-runtime"))

    await waitFor(() => expect(draft()).toEqual({ thinkingLevel: "high" }))
    expect(mockChooseNewThreadRuntimeRef).toHaveBeenCalledWith(CODEX, "p1")
  })

  it("keeps the model on this conversation, whose agent may have one of its own", async () => {
    render(<WelcomeDefaultsControl />)
    pick({ model: "claude-opus-5-5", providerOverride: "anthropic" })
    openPanel()

    fireEvent.click(screen.getByTestId("welcome-defaults-set-model"))

    await waitFor(() => expect(screen.queryByTestId("welcome-defaults")).toBeNull())
    expect(draft()).toEqual({ model: "claude-opus-5-5", providerOverride: "anthropic" })
  })

  it("makes a model the default and switches Auto off when Auto was the default", async () => {
    useSettingsStore.setState((state) => ({
      settings: {
        ...state.settings!,
        autoRouting: { enabled: true, defaultSelection: "auto" } as AppSettings["autoRouting"],
      },
    }))
    render(<WelcomeDefaultsControl />)
    pick({ model: "claude-opus-5-5", providerOverride: "anthropic" })
    openPanel()

    fireEvent.click(screen.getByTestId("welcome-defaults-set-model"))

    await waitFor(() => expect(screen.queryByTestId("welcome-defaults")).toBeNull())
    expect(mockSaved).toHaveBeenCalledWith({
      defaultModel: "claude-opus-5-5",
      defaultProvider: "anthropic",
      autoRouting: { enabled: true, defaultSelection: "manual" },
    })
  })

  it("makes Auto the default by turning routing on", async () => {
    render(<WelcomeDefaultsControl />)
    pick({ model: "auto" })
    openPanel()
    expect(
      within(screen.getByTestId("welcome-defaults-row-model")).getByText("Auto")
    ).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("welcome-defaults-set-model"))

    await waitFor(() => expect(screen.queryByTestId("welcome-defaults")).toBeNull())
    expect(mockSaved).toHaveBeenCalledWith({
      autoRouting: expect.objectContaining({ enabled: true, defaultSelection: "auto" }),
    })
  })

  it("keeps other agents' picks when one agent's model becomes the default", async () => {
    useSettingsStore.setState((state) => ({
      settings: {
        ...state.settings!,
        externalAgentModelDefaults: { pi: { kind: "native", modelId: "p/a" } },
      },
    }))
    render(<WelcomeDefaultsControl />)
    pick({
      externalAgentModels: {
        codex: { kind: "native", modelId: "gpt-6.1-sol" },
        pi: { kind: "native", modelId: "p/b" },
      },
    })
    openPanel()

    fireEvent.click(screen.getByTestId("welcome-defaults-set-agent:codex"))

    await waitFor(() =>
      expect(draft()).toEqual({ externalAgentModels: { pi: { kind: "native", modelId: "p/b" } } })
    )
    expect(useSettingsStore.getState().settings?.externalAgentModelDefaults).toEqual({
      pi: { kind: "native", modelId: "p/a" },
      codex: { kind: "native", modelId: "gpt-6.1-sol" },
    })
  })

  it("sets every pick as the default at once", async () => {
    render(<WelcomeDefaultsControl />)
    pick({ thinkingLevel: "high", composition: { presetId: "minimal" } })
    act(() => useChatStore.getState().setPermissionMode("plan"))
    openPanel()

    fireEvent.click(screen.getByTestId("welcome-defaults-set-all"))

    await waitFor(() => expect(screen.queryByTestId("welcome-defaults")).toBeNull())
    expect(useSettingsStore.getState().settings).toMatchObject({
      defaultThinkingLevel: "high",
      permissionMode: "plan",
    })
    expect(useAgentRuntimeStore.getState().defaultComposition).toEqual({ presetId: "minimal" })
    expect(draft()).toEqual({})
  })

  it("offers no 'set all' for a single pick", () => {
    render(<WelcomeDefaultsControl />)
    pick({ thinkingLevel: "high" })
    openPanel()
    expect(screen.queryByTestId("welcome-defaults-set-all")).toBeNull()
  })

  it("says so and keeps the pick when the default cannot be saved", async () => {
    mockSave.mockRejectedValueOnce(new Error("disk full"))
    render(<WelcomeDefaultsControl />)
    pick({ thinkingLevel: "high" })
    openPanel()

    fireEvent.click(screen.getByTestId("welcome-defaults-set-effort"))

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Couldn't save the default", {
        description: "disk full",
      })
    )
    expect(draft()).toEqual({ thinkingLevel: "high" })
  })

  it("lists nothing for a focused conversation's permission", () => {
    act(() => {
      useChatStore.getState().setActiveSession("s1")
      useChatStore.getState().setPermissionMode("plan")
    })
    const { container } = render(<WelcomeDefaultsControl />)
    expect(container).toBeEmptyDOMElement()
  })
})
