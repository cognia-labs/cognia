/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { ChatSession } from "@cognia/agent-config-types"

import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { __resetBreakerForTesting } from "@/lib/router-fusion/gate/breaker"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { useChatFusionModeStore } from "@/stores/chat/fusion-mode-store"

import { COMPOSER_TOOLBAR_CHIP } from "@/lib/chat/composer-skin"
import { FusionModeChip } from "./fusion-mode-chip"

let mockTauri = true
jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  isTauri: () => mockTauri,
}))

let mockSettings: unknown = null
jest.mock("@/stores/settings", () => ({
  useSettingsStore: <T,>(selector: (state: { settings: unknown }) => T) =>
    selector({ settings: mockSettings }),
}))

const ON = { routerFusion: { enabled: true, surfaces: { chat: true } } }
const OFF_MASTER = { routerFusion: { enabled: false, surfaces: { chat: true } } }
const PAUSED = {
  routerFusion: {
    enabled: true,
    surfaces: { chat: true },
    trippedSurfaces: { chat: { trippedAt: 1, reason: "db_unavailable" } },
  },
}

const session = { id: "s1", title: "t", createdAt: 1, updatedAt: 1 } as ChatSession

const LOOP: AgentRuntimeRef = { kind: "builtin", engine: "ai-sdk" }
const CLAUDE_CODE: AgentRuntimeRef = { kind: "builtin", engine: "claude-agent-sdk" }
const CODEX: AgentRuntimeRef = { kind: "external", agentId: "codex-1" }
const GEMINI: AgentRuntimeRef = { kind: "external", agentId: "gemini-1" }
const HOST: AgentRuntimeRef = {
  kind: "host",
  configId: "cfg",
  revision: "r1",
  lifecycleGeneration: 1,
}

// Radix tooltips throw without a provider — app/layout mounts one in production.
const renderChip = (ui: React.ReactElement) => render(<TooltipProvider>{ui}</TooltipProvider>)

beforeEach(() => {
  mockTauri = true
  mockSettings = ON
  __resetBreakerForTesting()
  localStorage.clear()
  useChatFusionModeStore.setState({ modes: {} })
  useExternalAgentStore.setState({
    agents: {
      "codex-1": { id: "codex-1", protocol: "codex-app-server" },
      "gemini-1": { id: "gemini-1", protocol: "acp" },
    } as never,
  })
})

describe("FusionModeChip", () => {
  it("[ACC:OFF-02] renders nothing while Router + Fusion is off or the settings are not read", () => {
    for (const settings of [null, OFF_MASTER]) {
      mockSettings = settings
      const view = renderChip(<FusionModeChip session={session} runtime={LOOP} />)
      expect(screen.queryByTestId("fusion-mode-chip")).toBeNull()
      view.unmount()
    }
  })

  it("renders nothing where the send path would ignore the choice", () => {
    const cases: Array<[ChatSession | null, AgentRuntimeRef, boolean]> = [
      [null, LOOP, true],
      // Another external agent and a paired Host's configuration run their own turns.
      [session, GEMINI, true],
      [session, HOST, true],
      [session, { kind: "external", agentId: "missing" }, true],
      [session, LOOP, false],
      [{ ...session, kind: "workflow-editor" } as ChatSession, LOOP, true],
    ]
    for (const [candidate, runtime, tauri] of cases) {
      mockTauri = tauri
      const view = renderChip(<FusionModeChip session={candidate} runtime={runtime} />)
      expect(screen.queryByTestId("fusion-mode-chip")).toBeNull()
      view.unmount()
    }
  })

  it("shows Auto as a glyph and records the conversation's choice", async () => {
    const user = userEvent.setup()
    renderChip(<FusionModeChip session={session} runtime={LOOP} />)
    const chip = screen.getByTestId("fusion-mode-chip")
    expect(chip).toHaveAttribute("data-mode", "auto")
    expect(chip).toHaveAccessibleName("Router + Fusion run mode: Auto")
    expect(chip).not.toHaveTextContent("Auto")

    await user.click(chip)
    const menu = await screen.findByTestId("fusion-mode-menu")
    expect(menu).toHaveTextContent(
      "Direct, unless a cascade or panel rule you approved matches the turn."
    )
    expect(menu).toHaveTextContent("Cascade and panel answers appear once they are verified.")
    expect(menu).not.toHaveTextContent("paused")
    await user.click(screen.getByTestId("fusion-mode-panel"))

    expect(useChatFusionModeStore.getState().modes).toEqual({ s1: "panel" })
    const labelled = screen.getByTestId("fusion-mode-chip")
    expect(labelled).toHaveAttribute("data-mode", "panel")
    expect(labelled).toHaveTextContent("Panel")
  })

  it("offers Cascade and Panel with chat routing off, where Auto is an ordinary turn", async () => {
    const user = userEvent.setup()
    // A fresh install: Router + Fusion on by default, chat routing off.
    mockSettings = {}
    useChatFusionModeStore.getState().setMode("s1", "direct")
    renderChip(<FusionModeChip session={session} runtime={LOOP} />)
    const chip = screen.getByTestId("fusion-mode-chip")
    // A stored Direct pin runs as Auto here, so it reads as Auto.
    expect(chip).toHaveAttribute("data-mode", "auto")
    await user.click(chip)
    const menu = await screen.findByTestId("fusion-mode-menu")
    expect(menu).toHaveTextContent("An ordinary turn.")
    expect(screen.queryByTestId("fusion-mode-direct")).toBeNull()
    expect(screen.getByTestId("fusion-mode-cascade")).toBeInTheDocument()
    expect(screen.getByTestId("fusion-mode-panel")).toBeInTheDocument()
  })

  it.each([
    [CLAUDE_CODE, "one read-only Claude Code turn", "Claude Code's own turn"],
    [CODEX, "one read-only Codex turn", "The Codex configuration's own turn"],
  ] as const)(
    "offers Cascade and Panel on %j, with the engine's terms",
    async (runtime, engine, auto) => {
      const user = userEvent.setup()
      renderChip(<FusionModeChip session={session} runtime={runtime} />)
      await user.click(screen.getByTestId("fusion-mode-chip"))
      const note = await screen.findByTestId("fusion-mode-engine-note")
      expect(note).toHaveTextContent(engine)
      expect(screen.getByTestId("fusion-mode-auto")).toHaveTextContent(auto)
      expect(note).toHaveTextContent("can read this workspace but not change it")
    }
  )

  it("keeps the engine note off Cognia's loop, whose roles are provider calls", async () => {
    const user = userEvent.setup()
    renderChip(<FusionModeChip session={session} runtime={LOOP} />)
    await user.click(screen.getByTestId("fusion-mode-chip"))
    await screen.findByTestId("fusion-mode-menu")
    expect(screen.queryByTestId("fusion-mode-engine-note")).toBeNull()
  })

  it("flags an explicit mode while chat is paused, since such a turn is refused", async () => {
    const user = userEvent.setup()
    mockSettings = PAUSED
    useChatFusionModeStore.getState().setMode("s1", "cascade")
    renderChip(<FusionModeChip session={session} runtime={LOOP} />)
    const chip = screen.getByTestId("fusion-mode-chip")
    expect(chip.className).toContain("text-warning")
    await user.click(chip)
    expect(await screen.findByTestId("fusion-mode-paused")).toHaveTextContent(
      "Cascade and Panel turns are refused until you re-arm it"
    )
  })

  // The toolbar's fold tier 2 glyphs every per-turn chip — a non-auto mode
  // still reads through the icon flag and the accessible name.
  it("drops a non-default mode's label but keeps the flag in glyph form", () => {
    useChatFusionModeStore.getState().setMode("s1", "cascade")
    renderChip(<FusionModeChip session={session} runtime={LOOP} glyph />)
    const chip = screen.getByTestId("fusion-mode-chip")
    expect(chip).toHaveAttribute("data-mode", "cascade")
    expect(chip).not.toHaveTextContent("Cascade")
    expect(chip).toHaveAccessibleName("Router + Fusion run mode: Cascade")
    expect(chip.className).toContain("w-7")
  })

  it("keeps the paused flag's tint under the toolbar's chip class", () => {
    mockSettings = PAUSED
    useChatFusionModeStore.getState().setMode("s1", "cascade")
    renderChip(
      <FusionModeChip session={session} runtime={LOOP} glyph className={COMPOSER_TOOLBAR_CHIP} />
    )
    const chip = screen.getByTestId("fusion-mode-chip")
    expect(chip.className).toContain("text-warning")
    expect(chip.className).not.toMatch(/(^|\s)text-muted-foreground(\s|$)/)
    expect(chip.className).toMatch(/(^|\s)px-0(\s|$)/)
  })

  it("offers Advisor and Plan-Execute on Cognia's AI SDK loop, and hides them on external engines", async () => {
    const user = userEvent.setup()
    const view = renderChip(<FusionModeChip session={session} runtime={LOOP} />)
    await user.click(screen.getByTestId("fusion-mode-chip"))
    expect(await screen.findByTestId("fusion-mode-advisor")).toHaveTextContent("Economic · Advisor")
    expect(screen.getByTestId("fusion-mode-plan_execute")).toHaveTextContent(
      "Balanced · Plan-Execute"
    )
    await user.click(screen.getByTestId("fusion-mode-plan_execute"))
    expect(useChatFusionModeStore.getState().modes).toEqual({ s1: "plan_execute" })
    expect(screen.getByTestId("fusion-mode-chip")).toHaveAttribute("data-mode", "plan_execute")
    view.unmount()

    // Switching the thread onto Claude Code hides in-turn coding collaboration
    // options and reads the stored plan_execute pin back as Auto.
    renderChip(<FusionModeChip session={session} runtime={CLAUDE_CODE} />)
    const claudeChip = screen.getByTestId("fusion-mode-chip")
    expect(claudeChip).toHaveAttribute("data-mode", "auto")
    await user.click(claudeChip)
    await screen.findByTestId("fusion-mode-menu")
    expect(screen.queryByTestId("fusion-mode-advisor")).toBeNull()
    expect(screen.queryByTestId("fusion-mode-plan_execute")).toBeNull()
  })

  it("supports independent one-click rollback of Plan-Execute without disabling Advisor", async () => {
    const user = userEvent.setup()
    mockSettings = {
      routerFusion: {
        enabled: true,
        surfaces: { chat: true },
        collaboration: { advisorEnabled: true, planExecuteEnabled: false },
      },
    }
    useChatFusionModeStore.getState().setMode("s1", "plan_execute")
    renderChip(<FusionModeChip session={session} runtime={LOOP} />)
    const chip = screen.getByTestId("fusion-mode-chip")
    // Stored plan_execute falls back to auto when its switch is off.
    expect(chip).toHaveAttribute("data-mode", "auto")
    await user.click(chip)
    await screen.findByTestId("fusion-mode-menu")
    expect(screen.getByTestId("fusion-mode-advisor")).toBeInTheDocument()
    expect(screen.queryByTestId("fusion-mode-plan_execute")).toBeNull()
  })

  it("cannot be opened while a turn is in flight", () => {
    renderChip(<FusionModeChip session={session} runtime={LOOP} disabled />)
    expect(screen.getByTestId("fusion-mode-chip")).toBeDisabled()
  })
})
