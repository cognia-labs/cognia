/**
 * @jest-environment jsdom
 *
 * The welcome composer's More menu, rendered for real (ADR-0270 §6): the
 * host's rows land in it, the voice controls leave the box for it, and a
 * running dictation holds it open — closing it would unmount the recorder.
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("@/lib/slash-commands/custom", () => ({
  loadCustomSlashCommands: jest.fn(async () => []),
}))
jest.mock("@/lib/search/search-service", () => ({
  search: jest.fn(),
  formatSearchResultsForLLM: jest.fn(),
}))
jest.mock("@/lib/shell/exec", () => ({
  executeShell: jest.fn(),
  formatShellResult: jest.fn(),
}))
// A stand-in recorder: a marker, and a button that starts "listening".
jest.mock("./composer/voice-controls", () => ({
  VoiceControls: (props: { onListeningChange?: (listening: boolean) => void }) => (
    <button
      type="button"
      data-testid="voice-controls"
      onClick={() => props.onListeningChange?.(true)}
    />
  ),
}))

import { fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Composer } from "./composer"
import { DataAdapterProvider } from "@/lib/data-hooks/context"
import type { DataAdapter } from "@/lib/data-hooks/types"
import { useChatStore } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import type { ComposerMoreItem } from "./composer/bottom-toolbar"

const adapter: DataAdapter = {
  useCharacters: () => undefined,
  useCharacter: () => undefined,
  useSkillsByIds: () => undefined,
  usePresets: () => undefined,
  clearMessages: jest.fn(async () => undefined),
  updateSession: jest.fn(async () => undefined),
  recordPresetUsage: jest.fn(async () => undefined),
}

const Wrapper = ({ children }: { children: ReactNode }) => (
  <DataAdapterProvider adapter={adapter}>
    <TooltipProvider>{children}</TooltipProvider>
  </DataAdapterProvider>
)
Wrapper.displayName = "WelcomeMoreWrapper"

function renderComposer(welcomeMore?: readonly ComposerMoreItem[], engineHidden?: boolean) {
  render(
    <Wrapper>
      <Composer
        session={null}
        placement="hero"
        onStartNewSession={async () => undefined}
        onOpenSettings={() => undefined}
        onSend={jest.fn(async () => undefined)}
        onStop={jest.fn(async () => undefined)}
        {...(welcomeMore ? { welcomeMore } : {})}
        {...(engineHidden ? { engineHidden } : {})}
      />
    </Wrapper>
  )
}

const restoreDb = setupDbTestFixture()

beforeEach(async () => {
  await restoreDb()
  useChatStore.setState({ status: "idle", activeSessionId: null })
  useSettingsStore.setState((state) => ({
    settings: { ...(state.settings ?? {}), enterToSend: true } as never,
  }))
})

describe("Composer — the welcome's More menu (ADR-0270 §6)", () => {
  it("keeps the voice controls in the box when there is no welcome menu", () => {
    renderComposer()
    expect(screen.getByTestId("voice-controls")).toBeInTheDocument()
  })

  it("moves the voice controls into More, after the host's rows", () => {
    renderComposer([
      { id: "character", label: "Character", control: <button data-testid="row-character" /> },
    ])
    // Not in the box any more.
    expect(screen.queryByTestId("voice-controls")).toBeNull()
    fireEvent.click(screen.getByTestId("composer-toolbar-more"))
    const rows = screen.getAllByTestId("composer-toolbar-menu-row")
    const character = rows.findIndex((row) => row.contains(screen.getByTestId("row-character")))
    const voice = rows.findIndex((row) => row.contains(screen.getByTestId("voice-controls")))
    expect(character).toBeGreaterThanOrEqual(0)
    expect(voice).toBeGreaterThan(character)
    expect(rows[voice]).toHaveTextContent(/voice/i)
  })

  it("holds More open while a dictation runs, so the recorder is not unmounted", () => {
    renderComposer([])
    fireEvent.click(screen.getByTestId("composer-toolbar-more"))
    fireEvent.click(screen.getByTestId("voice-controls"))
    fireEvent.keyDown(screen.getByTestId("voice-controls"), { key: "Escape" })
    expect(screen.getByTestId("voice-controls")).toBeInTheDocument()
  })

  // ADR-0270 §5: a group chat's welcome passes `engineHidden` down to the row.
  it("draws the engine control on a direct welcome", () => {
    renderComposer([])
    expect(screen.getByTestId("agent-runtime-trigger")).toBeInTheDocument()
  })

  it("draws no engine control for a group chat's welcome", () => {
    renderComposer([], true)
    expect(screen.queryByTestId("agent-runtime-trigger")).toBeNull()
  })
})
