import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { ReactNode } from "react"
import { externalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"
import { useChatStore } from "@/stores/chat/chat-store"
import { ComposerPresetChip } from "./preset-chip"
import { DataAdapterProvider } from "@/lib/data-hooks/context"
import type { DataAdapter } from "@/lib/data-hooks/types"
import type { ChatSession, Character, Skill, SystemPromptPreset } from "@cognia/agent-config-types"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

// The sheet owns the conflict dialog; here it only needs to report whether the
// chip asked for it.
const mockLoadSettings = jest.fn()
jest.mock("@/components/chat/session-settings-sheet", () => {
  const body = {
    SessionSettingsSheet: ({ open }: { open: boolean }) => (
      <div data-testid="session-settings-sheet" data-open={open ? "true" : "false"} />
    ),
  }
  return {
    __esModule: true,
    get SessionSettingsSheet() {
      mockLoadSettings()
      return body.SessionSettingsSheet
    },
  }
})

const mockChooseModel = jest.fn(async (_id: string, _patch: Record<string, unknown>) => undefined)
jest.mock("@/lib/chat/session-model-choice", () => ({
  chooseSessionModel: (id: string, patch: Record<string, unknown>) => mockChooseModel(id, patch),
}))

const mockChooseMode = jest.fn(async () => "local")
jest.mock("@/lib/agent/session-runtime-choice", () => ({
  chooseSessionComposition: (...args: []) => mockChooseMode(...args),
  compositionFromModeId: (presetId: string) => ({ presetId }),
}))
const STABLE_EMPTY_CHARACTERS: Character[] = []
const STABLE_EMPTY_SKILLS: Skill[] = []
const STABLE_EMPTY_PRESETS: SystemPromptPreset[] = []

function makeAdapter(overrides: Partial<DataAdapter> = {}): DataAdapter {
  return {
    useCharacters: () => STABLE_EMPTY_CHARACTERS,
    useCharacter: () => undefined,
    useSkillsByIds: () => STABLE_EMPTY_SKILLS,
    usePresets: () => STABLE_EMPTY_PRESETS,
    clearMessages: jest.fn(async () => undefined),
    updateSession: jest.fn(async () => undefined),
    recordPresetUsage: jest.fn(async () => undefined),
    ...overrides,
  }
}

function withAdapter(adapter: DataAdapter) {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <DataAdapterProvider adapter={adapter}>{children}</DataAdapterProvider>
  )
  Wrapper.displayName = "PresetChipTestWrapper"
  return Wrapper
}

const mkSession = (overrides: Partial<ChatSession> = {}): ChatSession => ({
  id: "ses_1",
  title: "Untitled",
  kind: "direct",
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
})

const presets: SystemPromptPreset[] = [
  {
    id: "p1",
    name: "pill-preset-one",
    content: "You are terse.",
    agentModeId: "research",
    model: "claude-sonnet-5",
    providerId: "relay",
    isBuiltIn: false,
    isDefault: false,
    isFavorite: false,
    sortOrder: 0,
    usageCount: 0,
    createdAt: 0,
    updatedAt: 0,
  },
]

// Radix tooltips throw without a provider — app/layout mounts one in production.
const renderUI = (ui: Parameters<typeof render>[0]) =>
  render(<TooltipProvider>{ui}</TooltipProvider>)

describe("ComposerPresetChip", () => {
  it("self-hides when there are no presets", () => {
    const Wrapper = withAdapter(makeAdapter())
    renderUI(
      <Wrapper>
        <ComposerPresetChip session={mkSession()} />
      </Wrapper>
    )
    expect(screen.queryByTestId("chat-header-preset-pill")).toBeNull()
  })

  it("wears the host's chip styling and applies a conflict-free preset in place", async () => {
    const updateSession = jest.fn(async () => undefined)
    const recordPresetUsage = jest.fn(async () => undefined)
    const Wrapper = withAdapter(
      makeAdapter({ usePresets: () => presets, updateSession, recordPresetUsage })
    )
    renderUI(
      <Wrapper>
        <ComposerPresetChip
          session={mkSession({ systemPrompt: undefined, model: undefined })}
          className="toolbar-chip"
        />
      </Wrapper>
    )
    const pill = screen.getByTestId("chat-header-preset-pill")
    expect(pill).toHaveClass("toolbar-chip")
    expect(mockLoadSettings).not.toHaveBeenCalled()
    fireEvent.click(pill)
    const preset = await screen.findByText("pill-preset-one")
    expect(mockLoadSettings).toHaveBeenCalled()
    fireEvent.click(preset)
    await waitFor(() => expect(updateSession).toHaveBeenCalledTimes(1))
    const [id, patch] = updateSession.mock.calls[0] as unknown as [string, Record<string, unknown>]
    expect(id).toBe("ses_1")
    expect(patch).toMatchObject({
      activePresetId: "p1",
      systemPrompt: "You are terse.",
    })
    await waitFor(() =>
      expect(mockChooseModel).toHaveBeenCalledWith("ses_1", {
        model: "claude-sonnet-5",
        providerOverride: "relay",
      })
    )
    await waitFor(() =>
      expect(mockChooseMode).toHaveBeenCalledWith("ses_1", { presetId: "research" })
    )
    await waitFor(() => expect(recordPresetUsage).toHaveBeenCalledWith("p1"))
    expect(screen.queryByTestId("session-settings-sheet")).not.toBeInTheDocument()
  })

  it("does not take an external agent's own model for a conflict", async () => {
    mockChooseModel.mockClear()
    const Wrapper = withAdapter(makeAdapter({ usePresets: () => presets }))
    renderUI(
      <Wrapper>
        <ComposerPresetChip
          session={mkSession({
            model: "gpt-5",
            providerOverride: externalAgentProviderId("codex"),
          })}
        />
      </Wrapper>
    )
    fireEvent.click(screen.getByTestId("chat-header-preset-pill"))
    fireEvent.click(await screen.findByText("pill-preset-one"))
    await waitFor(() => expect(mockChooseModel).toHaveBeenCalled())
    expect(screen.queryByTestId("session-settings-sheet")).not.toBeInTheDocument()
  })

  it("routes a conflicting pick to the settings sheet instead of overwriting", async () => {
    const updateSession = jest.fn(async () => undefined)
    const Wrapper = withAdapter(makeAdapter({ usePresets: () => presets, updateSession }))
    renderUI(
      <Wrapper>
        <ComposerPresetChip
          session={mkSession({ systemPrompt: "Existing prompt", model: "other" })}
        />
      </Wrapper>
    )
    fireEvent.click(screen.getByTestId("chat-header-preset-pill"))
    fireEvent.click(await screen.findByText("pill-preset-one"))
    await waitFor(() =>
      expect(screen.getByTestId("session-settings-sheet")).toHaveAttribute("data-open", "true")
    )
    expect(updateSession).not.toHaveBeenCalled()
  })

  it("opens the conflict sheet for a skill-only conflict", async () => {
    const updateSession = jest.fn(async () => undefined)
    const picks = [{ ...presets[0]!, skillIds: ["B"] }]
    const Wrapper = withAdapter(makeAdapter({ usePresets: () => picks, updateSession }))
    useChatStore.getState().setEphemeralSkillIds(["A"], "ses_1")
    renderUI(
      <Wrapper>
        <ComposerPresetChip session={mkSession()} />
      </Wrapper>
    )
    fireEvent.click(screen.getByTestId("chat-header-preset-pill"))
    fireEvent.click(await screen.findByText("pill-preset-one"))
    await waitFor(() =>
      expect(screen.getByTestId("session-settings-sheet")).toHaveAttribute("data-open", "true")
    )
    expect(updateSession).not.toHaveBeenCalled()
  })

  it("is inert while a turn streams", () => {
    const Wrapper = withAdapter(makeAdapter({ usePresets: () => presets }))
    renderUI(
      <Wrapper>
        <ComposerPresetChip session={mkSession()} disabled />
      </Wrapper>
    )
    expect(screen.getByTestId("chat-header-preset-pill")).toBeDisabled()
  })
})
