/**
 * @jest-environment jsdom
 */
import { useState } from "react"
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { FolderTreeIcon, SparklesIcon } from "lucide-react"

import { TooltipProvider } from "@/components/ui/tooltip"
import { activeUiModules } from "@/components/modules/registry"
import { __resetModuleSlotsForTests } from "@/components/modules/slots"
import { PluginExtensionSlot } from "@/components/plugins/plugin-extension-slot"
import {
  clearAllMockExtensions,
  registerMockExtension,
} from "@/components/plugins/test-utils/register-mock-extension"

import { EmptyChatState, SectionHeading, type StarterSample } from "./empty-state"

// The modules filling `welcome.section` through their UI manifest's `slots`
// (read at import time too, hence a factory-owned mock).
jest.mock("@/components/modules/registry", () => ({
  activeUiModules: jest.fn(() => []),
}))
const mockActiveUiModules = activeUiModules as unknown as jest.Mock

// The real slot, watched: an empty point renders nothing, so whether it is
// mounted at all (which is what wakes `onView:` plugins) shows only here.
jest.mock("@/components/plugins/plugin-extension-slot", () => {
  const actual = jest.requireActual("@/components/plugins/plugin-extension-slot")
  return { ...actual, PluginExtensionSlot: jest.fn(actual.PluginExtensionSlot) }
})
const mockPluginSlot = PluginExtensionSlot as unknown as jest.Mock
const mountedPoints = () =>
  mockPluginSlot.mock.calls.map(([props]) => (props as { point: string }).point)

// next-intl: echo the key (and any values, in order) so assertions can target
// stable strings; stub the locale-aware date formatter used under the rich
// greeting.
const MOCK_NOW = new Date("2026-05-25T00:00:00Z")
const mockDateTime = jest.fn((value: number | Date) => `date:${Number(value)}`)
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}(${Object.values(values).join(", ")})` : key,
  useFormatter: () => ({ dateTime: mockDateTime }),
  // A stable render-time "now" (mirrors the component's useNow() usage).
  useNow: () => MOCK_NOW,
}))

// Keep real `motion` (jsdom-safe, as the featured-carousel test proves) but
// make reduced-motion controllable for branch coverage.
jest.mock("motion/react", () => {
  const actual = jest.requireActual("motion/react")
  return { ...actual, useReducedMotion: jest.fn(() => false) }
})

import { useReducedMotion } from "motion/react"
const mockUseReducedMotion = useReducedMotion as jest.Mock

afterEach(() => {
  mockUseReducedMotion.mockReturnValue(false)
  jest.clearAllMocks()
})

// The welcome's starters as `useWelcomeStarters` hands them over, with the
// key-echoing translator's strings.
const starterSet = (ids: readonly string[]): StarterSample[] =>
  ids.map((id) => ({
    key: id,
    icon: FolderTreeIcon,
    title: `samples.${id}Title`,
    prompt: `samples.${id}Prompt`,
  }))
const CODING = starterSet(["explore", "review", "draft", "tests"])

function baseProps() {
  return {
    onCreate: jest.fn(),
    onUseSample: jest.fn(),
    starters: CODING,
  }
}

describe("<EmptyChatState />", () => {
  it("renders the time-of-day greeting as the headline (no generic subtitle)", () => {
    render(<EmptyChatState {...baseProps()} />)
    // Heading is now the greeting slot (key echoed by the mocked translator).
    // The generic subtitle is gone — the composer's typewriter hints do that
    // work. An override subtitle still renders (see the override tests).
    expect(screen.getByRole("heading", { level: 2 }).textContent).toMatch(/^greeting\./)
    expect(screen.queryByText("subtitle")).not.toBeInTheDocument()
  })

  it("weaves the userName into the greeting via the named key", () => {
    render(<EmptyChatState {...baseProps()} userName="Max" />)
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("greeting.named")
  })

  // ── Welcome style (rich vs minimal) ───────────────────────────────────
  it("renders the ambient bloom in the rich style, as decoration", () => {
    render(<EmptyChatState {...baseProps()} welcomeStyle="rich" />)
    const bloom = screen.getByTestId("welcome-bloom")
    // Texture only — it repeats nothing the copy says, so it is aria-hidden
    // and absent from the accessibility tree entirely.
    expect(bloom).toBeInTheDocument()
    expect(bloom).toHaveAttribute("aria-hidden", "true")
  })

  it("marks both blooms as ambient glows that step aside over a wallpaper", () => {
    // A primary-tinted bloom shifts the backdrop behind the greeting by an
    // amount the wallpaper legibility guard cannot see; globals.css hides
    // `[data-ambient-glow]` inside an active wallpaper scope.
    const { container } = render(<EmptyChatState {...baseProps()} welcomeStyle="rich" />)
    expect(screen.getByTestId("welcome-bloom")).toHaveAttribute("data-ambient-glow")
    const glows = container.querySelectorAll("[data-ambient-glow]")
    expect(glows.length).toBeGreaterThanOrEqual(1)
    for (const glow of glows) expect(glow.className).toMatch(/blur-3xl/)
  })

  it("adapts the welcome to its pane width instead of the viewport width", () => {
    const { container } = render(<EmptyChatState {...baseProps()} welcomeStyle="rich" />)
    const scroller = container.firstElementChild

    // Split view keeps the browser viewport wide while each ChatPane is narrow.
    // The layout must therefore respond to its own container width; a viewport
    // `md:` class would misfire inside a narrow pane.
    expect(scroller).toHaveClass("@container")
    expect(screen.getByRole("heading", { level: 2 }).className).toContain("@lg:text-5xl")
  })

  it("sets the greeting in a medium display weight with tight tracking", () => {
    render(<EmptyChatState {...baseProps()} />)
    const heading = screen.getByRole("heading", { level: 2 })
    expect(heading).toHaveClass("font-medium", "tracking-[-0.03em]")
    expect(heading).not.toHaveClass("font-semibold")
  })

  it("centers the hero — no two-column split", () => {
    render(<EmptyChatState {...baseProps()} />)
    const hero = screen.getByTestId("welcome-hero")
    expect(hero.className).toContain("items-center")
    expect(hero.className).not.toMatch(/\bgrid\b/)
  })

  it("states today's date under the rich greeting", () => {
    render(<EmptyChatState {...baseProps()} welcomeStyle="rich" />)
    expect(screen.getByTestId("welcome-date")).toHaveTextContent(`date:${MOCK_NOW.getTime()}`)
    expect(mockDateTime).toHaveBeenCalledWith(MOCK_NOW, {
      weekday: "long",
      month: "long",
      day: "numeric",
    })
  })

  describe("summary after the date (ADR-0270 amendment A3)", () => {
    it("follows the date on one line, a selectable part as a button", async () => {
      const onSelect = jest.fn()
      render(
        <EmptyChatState
          {...baseProps()}
          welcomeStyle="rich"
          summary={[
            { id: "needs", label: "2 things need you", hint: "Show in Glance", onSelect },
            { id: "running", label: "1 task running" },
          ]}
        />
      )
      const line = screen.getByTestId("welcome-dateline")
      expect(line).toContainElement(screen.getByTestId("welcome-date"))
      expect(line).toHaveTextContent(`date:${MOCK_NOW.getTime()}·2 things need you·1 task running`)
      const needs = screen.getByRole("button", { name: "2 things need you" })
      expect(needs).toHaveAttribute("title", "Show in Glance")
      expect(
        screen.getByTestId("welcome-date").compareDocumentPosition(needs) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      await userEvent.click(needs)
      expect(onSelect).toHaveBeenCalledWith(needs)
      // A part without `onSelect` is plain text.
      expect(screen.queryByRole("button", { name: "1 task running" })).not.toBeInTheDocument()
      expect(screen.getByTestId("welcome-summary-running").tagName).toBe("SPAN")
    })

    it("draws no separator or summary when there is nothing to report", () => {
      render(<EmptyChatState {...baseProps()} welcomeStyle="rich" summary={[]} />)
      expect(screen.getByTestId("welcome-dateline")).toHaveTextContent(`date:${MOCK_NOW.getTime()}`)
      expect(screen.getByTestId("welcome-dateline")).not.toHaveTextContent("·")
    })

    it("is part of the rich style only", () => {
      render(
        <EmptyChatState
          {...baseProps()}
          welcomeStyle="minimal"
          summary={[{ id: "needs", label: "2 things need you" }]}
        />
      )
      expect(screen.queryByTestId("welcome-dateline")).not.toBeInTheDocument()
      expect(screen.queryByText("2 things need you")).not.toBeInTheDocument()
    })
  })

  it("leaves the date out of the minimal greeting", () => {
    render(<EmptyChatState {...baseProps()} welcomeStyle="minimal" />)
    expect(screen.queryByTestId("welcome-date")).not.toBeInTheDocument()
  })

  it("drops the ambient bloom in the minimal style", () => {
    render(<EmptyChatState {...baseProps()} welcomeStyle="minimal" />)
    expect(screen.queryByTestId("welcome-bloom")).not.toBeInTheDocument()
  })

  it("is minimal by default: no date, no bloom, the smaller greeting (ADR-0270 §6)", () => {
    render(<EmptyChatState {...baseProps()} />)
    expect(screen.queryByTestId("welcome-date")).not.toBeInTheDocument()
    expect(screen.queryByTestId("welcome-bloom")).not.toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 2 }).className).toContain("@lg:text-3xl")
  })

  it("shows the style switch only when onToggleStyle is provided, with the current style on", () => {
    const { rerender } = render(<EmptyChatState {...baseProps()} />)
    expect(screen.queryByTestId("welcome-style-switch")).not.toBeInTheDocument()
    rerender(<EmptyChatState {...baseProps()} onToggleStyle={jest.fn()} />)
    const group = screen.getByRole("radiogroup", { name: "style.toggleLabel" })
    expect(group).toBe(screen.getByTestId("welcome-style-switch"))
    // Both states are named, and the one in effect is the checked one — the
    // switch says what the page is, not what it would become.
    expect(screen.getByRole("radio", { name: "style.minimal" })).toBeChecked()
    expect(screen.getByRole("radio", { name: "style.rich" })).not.toBeChecked()
  })

  // The phone draws the switch too (ADR-0270 §12): a finger gets the 44px floor.
  it("raises each half of the switch to the touch floor under a coarse pointer", () => {
    render(<EmptyChatState {...baseProps()} onToggleStyle={jest.fn()} />)
    for (const id of ["welcome-style-minimal", "welcome-style-rich"]) {
      expect(screen.getByTestId(id)).toHaveClass("h-7", "pointer-coarse:h-11")
    }
  })

  it("switches to the other style and ignores a click on the current one", async () => {
    const onToggleStyle = jest.fn()
    const user = userEvent.setup()
    render(<EmptyChatState {...baseProps()} welcomeStyle="rich" onToggleStyle={onToggleStyle} />)
    expect(screen.getByTestId("welcome-style-rich")).toHaveAttribute("data-state", "on")
    await user.click(screen.getByTestId("welcome-style-rich"))
    expect(onToggleStyle).not.toHaveBeenCalled()
    await user.click(screen.getByTestId("welcome-style-minimal"))
    expect(onToggleStyle).toHaveBeenCalledWith("minimal")
  })

  it("renders the full minimal layout (brand, quick actions, outline New chat)", () => {
    render(
      <EmptyChatState
        {...baseProps()}
        welcomeStyle="minimal"
        quickActionsSlot={<div data-testid="quick-actions" />}
      />
    )
    // Minimal heading (no action line), brand, quick actions, and the New chat
    // button (outline variant) all render together.
    expect(screen.getByRole("heading", { level: 2 }).textContent).toMatch(/^greeting\./)
    expect(screen.getByTestId("quick-actions")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /newChat/ })).toBeInTheDocument()
  })

  // ── AI starter suggestion chips ───────────────────────────────────────
  it("renders model-suggested prompts as suggestion chips and fires onUseSample", async () => {
    const props = baseProps()
    const user = userEvent.setup()
    render(<EmptyChatState {...props} aiSamples={["Plan my week", "  ", "Draft an email"]} />)
    // Blank entries are filtered out; only the two real prompts become chips.
    const chips = screen.getByTestId("welcome-chips")
    expect(chips).toContainElement(screen.getByRole("button", { name: "Plan my week" }))
    expect(chips).toContainElement(screen.getByRole("button", { name: "Draft an email" }))
    await user.click(screen.getByRole("button", { name: "Plan my week" }))
    expect(props.onUseSample).toHaveBeenCalledWith("Plan my week")
  })

  // ── Dev-tool starter prompts ──────────────────────────────────────────
  it("always shows the starter prompts and fires onUseSample on click", async () => {
    const props = baseProps()
    const user = userEvent.setup()
    render(<EmptyChatState {...props} />)
    const starter = screen.getByRole("button", { name: /samples.exploreTitle/ })
    expect(starter).toHaveAttribute("data-slot", "button")
    await user.click(starter)
    expect(props.onUseSample).toHaveBeenCalledWith("samples.explorePrompt")
  })

  it("activates a starter card via Enter, Space, and ignores other keys", async () => {
    const props = baseProps()
    const user = userEvent.setup()
    render(<EmptyChatState {...props} />)
    const card = screen.getByRole("button", { name: /samples.reviewTitle/ })
    card.focus()
    await user.keyboard("{Enter}")
    await user.keyboard(" ")
    await user.keyboard("a")
    expect(props.onUseSample).toHaveBeenCalledTimes(2)
    expect(props.onUseSample).toHaveBeenCalledWith("samples.reviewPrompt")
  })

  // ── Section dismissal (tryPrompt) ─────────────────────────────────────
  it("shows ✕ on Try a prompt and fires onDismissSection", async () => {
    const onDismissSection = jest.fn()
    const user = userEvent.setup()
    render(<EmptyChatState {...baseProps()} onDismissSection={onDismissSection} />)
    const dismissers = screen.getAllByRole("button", { name: "dismiss" })
    expect(dismissers).toHaveLength(1)
    await user.click(dismissers[0])
    expect(onDismissSection).toHaveBeenCalledWith("tryPrompt")
  })

  it("omits the ✕ affordance when onDismissSection is absent", () => {
    render(<EmptyChatState {...baseProps()} />)
    expect(screen.queryByRole("button", { name: "dismiss" })).not.toBeInTheDocument()
  })

  it("hides the starter chips when hiddenSections.tryPrompt is set", () => {
    render(<EmptyChatState {...baseProps()} hiddenSections={{ tryPrompt: true }} />)
    expect(screen.queryByRole("button", { name: /samples.exploreTitle/ })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "dismiss" })).not.toBeInTheDocument()
  })

  // ── Surface-specific override (workflow editor chat tab) ─────────────
  it("renders override copy + starter cards in place of the generic ones", async () => {
    const props = baseProps()
    const user = userEvent.setup()
    const samples: StarterSample[] = [
      { key: "build", icon: SparklesIcon, title: "Scaffold a workflow", prompt: "Build it for me" },
      { key: "explain", icon: SparklesIcon, title: "Explain this workflow", prompt: "Explain it" },
    ]
    render(
      <EmptyChatState
        {...props}
        override={{
          title: "Build or refine this workflow",
          subtitle: "Describe a flow to scaffold",
          samples,
        }}
      />
    )
    // Custom heading / subtitle / starter chips replace the generic copy.
    expect(
      screen.getByRole("heading", { name: "Build or refine this workflow" })
    ).toBeInTheDocument()
    expect(screen.getByText("Describe a flow to scaffold")).toBeInTheDocument()
    // Generic dev-tool starters are gone; workflow starters are shown.
    expect(screen.queryByRole("button", { name: /samples.exploreTitle/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Scaffold a workflow/ }))
    expect(props.onUseSample).toHaveBeenCalledWith("Build it for me")
  })

  it("falls back to the greeting for override fields left undefined", () => {
    const samples: StarterSample[] = [
      { key: "build", icon: SparklesIcon, title: "Scaffold a workflow", prompt: "Build it" },
    ]
    // Only `samples` provided — heading/subtitle keep the generic copy.
    render(<EmptyChatState {...baseProps()} override={{ samples }} />)
    expect(screen.getByRole("heading", { level: 2 }).textContent).toMatch(/^greeting\./)
    expect(screen.queryByText("subtitle")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Scaffold a workflow/ })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /samples.exploreTitle/ })).not.toBeInTheDocument()
  })

  // ── Character exemplar prompts (ADR-0030) ─────────────────────────────
  it("renders character exemplar prompts and fires onUseSample on click", async () => {
    const props = baseProps()
    const user = userEvent.setup()
    render(<EmptyChatState {...props} characterSamples={["Explain recursion", "Draft a haiku"]} />)
    await user.click(screen.getByRole("button", { name: /Draft a haiku/ }))
    expect(props.onUseSample).toHaveBeenCalledWith("Draft a haiku")
  })

  it("lets a chosen character's examples take the built-in starters' place", () => {
    render(
      <EmptyChatState
        {...baseProps()}
        characterSamples={["Explain recursion"]}
        onDismissSection={jest.fn()}
      />
    )
    expect(screen.getByRole("button", { name: "Explain recursion" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /samples.exploreTitle/ })).not.toBeInTheDocument()
    // The ✕ dismisses the built-in set, which is not on screen.
    expect(screen.queryByRole("button", { name: "dismiss" })).not.toBeInTheDocument()
  })

  it("hides the character chips when characterSamples is empty or only blanks", () => {
    const { rerender } = render(<EmptyChatState {...baseProps()} characterSamples={[]} />)
    expect(screen.queryByRole("button", { name: /Explain recursion/ })).not.toBeInTheDocument()
    rerender(<EmptyChatState {...baseProps()} characterSamples={["   ", ""]} />)
    expect(screen.queryByRole("button", { name: /Explain recursion/ })).not.toBeInTheDocument()
  })

  it("activates a character prompt card via Enter / Space", async () => {
    const props = baseProps()
    const user = userEvent.setup()
    render(<EmptyChatState {...props} characterSamples={["Summarize this"]} />)
    const card = screen.getByRole("button", { name: /Summarize this/ })
    card.focus()
    await user.keyboard("{Enter}")
    await user.keyboard(" ")
    expect(props.onUseSample).toHaveBeenCalledTimes(2)
    expect(props.onUseSample).toHaveBeenCalledWith("Summarize this")
  })

  // ── A group chat's @-examples (ADR-0270 §6) ───────────────────────────
  it("turns the row into @-examples addressed to the group chat's members", async () => {
    const props = baseProps()
    const user = userEvent.setup()
    render(<EmptyChatState {...props} roomMembers={["Coder", " ", "Critic"]} />)
    const chips = screen.getByTestId("welcome-chips")
    // Three examples, one per template, addressed to the members in turn.
    expect(chips).toContainElement(
      screen.getByRole("button", { name: "roomSamples.approach(Coder)" })
    )
    expect(chips).toContainElement(
      screen.getByRole("button", { name: "roomSamples.review(Critic)" })
    )
    expect(chips).toContainElement(
      screen.getByRole("button", { name: "roomSamples.research(Coder)" })
    )
    expect(screen.queryByRole("button", { name: /samples.exploreTitle/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "roomSamples.review(Critic)" }))
    expect(props.onUseSample).toHaveBeenCalledWith("roomSamples.review(Critic)")
  })

  it("prefers a group chat's @-examples to a character's own", () => {
    render(<EmptyChatState {...baseProps()} roomMembers={["Ana"]} characterSamples={["Explain"]} />)
    expect(screen.getByRole("button", { name: "roomSamples.approach(Ana)" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Explain" })).not.toBeInTheDocument()
  })

  it("falls back to the built-in starters while a group chat has no member names", () => {
    render(<EmptyChatState {...baseProps()} roomMembers={["", "  "]} />)
    expect(screen.getByRole("button", { name: /samples.exploreTitle/ })).toBeInTheDocument()
  })

  it("keeps New chat as the primary action when the surface has no composer", async () => {
    const props = baseProps()
    const user = userEvent.setup()
    render(<EmptyChatState {...props} />)
    // No composer (the workflow-editor chat tab) — creating a session is the
    // only way in, so the button holds the composer's slot.
    const button = screen.getByRole("button", { name: /newChat/ })
    expect(screen.queryByTestId("welcome-actions")).not.toBeInTheDocument()
    await user.click(button)
    expect(props.onCreate).toHaveBeenCalled()
  })

  it("renders NO New chat button when a composer is present — the first send creates the session", () => {
    render(<EmptyChatState {...baseProps()} composerSlot={<div data-testid="hero-composer" />} />)
    // The composer already creates a session on its first send, so a second
    // button doing the same thing is redundant (and discards the draft).
    expect(screen.queryByRole("button", { name: /newChat/ })).not.toBeInTheDocument()
    expect(screen.queryByTestId("welcome-actions")).not.toBeInTheDocument()
  })

  it("parks the execution controls under the composer they configure", () => {
    render(
      <EmptyChatState
        {...baseProps()}
        composerSlot={<div data-testid="hero-composer" />}
        executionControlsSlot={<div data-testid="exec-controls" />}
      />
    )
    const actions = screen.getByTestId("welcome-actions")
    expect(actions).toContainElement(screen.getByTestId("exec-controls"))
    expect(screen.getByTestId("welcome-composer").compareDocumentPosition(actions)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
  })

  describe("composerDock (the phone home)", () => {
    function renderDocked(extra: Partial<Parameters<typeof EmptyChatState>[0]> = {}) {
      return render(
        <EmptyChatState
          {...baseProps()}
          welcomeStyle="minimal"
          composerDock
          composerSlot={<div data-testid="hero-composer" />}
          quickActionsSlot={<div data-testid="home-modules" />}
          {...extra}
        />
      )
    }

    it("pins the composer under the scrolling body instead of under the greeting", () => {
      renderDocked()
      const docked = screen.getByTestId("welcome-docked")
      const body = screen.getByTestId("welcome-body")
      const composer = screen.getByTestId("welcome-composer")
      // Body first, composer last: the composer never scrolls with the page.
      expect(Array.from(docked.children)).toEqual([body, composer])
      expect(body).toHaveClass("overflow-y-auto", "min-h-0")
      expect(body).not.toContainElement(screen.getByTestId("hero-composer"))
      expect(composer).toHaveClass("shrink-0")
      // The greeting and the home modules stay in the body.
      expect(body).toContainElement(screen.getByTestId("welcome-hero"))
      expect(body).toContainElement(screen.getByTestId("home-modules"))
      // No 4-line floor: the docked box is the conversation's box.
      expect(composer.className).not.toContain("min-h-24")
    })

    it("sits the body a third of the way down, collapsing to the top when it outgrows it", () => {
      renderDocked()
      const screenEl = screen.getByTestId("welcome-first-screen")
      const spacers = Array.from(screenEl.children).filter(
        (el) => el.getAttribute("aria-hidden") === "true"
      )
      expect(spacers.map((el) => el.className)).toEqual([
        expect.stringContaining("flex-[1_1_0%]"),
        expect.stringContaining("flex-[2_1_0%]"),
      ])
      for (const spacer of spacers) expect(spacer).toHaveClass("min-h-6")
    })

    it("keeps the execution controls on the composer's top edge", () => {
      renderDocked({ executionControlsSlot: <div data-testid="exec-controls" /> })
      const actions = screen.getByTestId("welcome-actions")
      expect(actions).toContainElement(screen.getByTestId("exec-controls"))
      expect(screen.getByTestId("welcome-body")).not.toContainElement(actions)
      expect(actions.compareDocumentPosition(screen.getByTestId("welcome-composer"))).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING
      )
      expect(screen.getAllByTestId("exec-controls")).toHaveLength(1)
    })

    it("leaves the layout alone without a composer to dock", () => {
      renderDocked({ composerSlot: undefined })
      expect(screen.queryByTestId("welcome-docked")).not.toBeInTheDocument()
      expect(screen.queryByTestId("welcome-body")).not.toBeInTheDocument()
    })

    it("is off by default: the composer stays under the greeting", () => {
      renderDocked({ composerDock: undefined })
      expect(screen.queryByTestId("welcome-docked")).not.toBeInTheDocument()
      expect(screen.getByTestId("welcome-first-screen")).toContainElement(
        screen.getByTestId("hero-composer")
      )
    })
  })

  it("keeps the execution controls beside New chat when there is no composer", () => {
    render(
      <EmptyChatState
        {...baseProps()}
        executionControlsSlot={<div data-testid="exec-controls" />}
      />
    )
    expect(screen.getByTestId("exec-controls")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /newChat/ })).toBeInTheDocument()
  })

  // `hideCreateAction` drops the demoted ghost. The mobile shell sets it: a
  // phone reaches a new conversation from the overflow menu, the quick-action
  // grid, and the composer itself, and this fourth control also discarded the
  // draft.
  it("drops the demoted New chat button when hideCreateAction is set", () => {
    render(
      <EmptyChatState
        {...baseProps()}
        composerSlot={<div data-testid="hero-composer" />}
        hideCreateAction
      />
    )
    expect(screen.getByTestId("hero-composer")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /newChat/ })).not.toBeInTheDocument()
    // Nothing left to hold, so the row and its gap go too.
    expect(screen.queryByTestId("welcome-actions")).not.toBeInTheDocument()
  })

  // ...unless the execution picker still needs a home. It is a real per-turn
  // choice with nowhere else to go on this surface.
  it("keeps the actions row for execution controls under hideCreateAction", () => {
    render(
      <EmptyChatState
        {...baseProps()}
        composerSlot={<div data-testid="hero-composer" />}
        executionControlsSlot={<div data-testid="exec-controls" />}
        hideCreateAction
      />
    )
    expect(screen.getByTestId("welcome-actions")).toBeInTheDocument()
    expect(screen.getByTestId("exec-controls")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /newChat/ })).not.toBeInTheDocument()
  })

  // The hero's own primary action answers to the same flag on surfaces that
  // render no composer at all.
  it("draws an existing empty conversation as the same welcome, with no composer and no New chat", () => {
    // ADR-0270 §6: one empty layout. The conversation's own composer sits
    // below it, and the conversation already exists.
    render(<EmptyChatState {...baseProps()} hideCreateAction characterSamples={["Explain"]} />)
    expect(screen.getByTestId("welcome-first-screen")).toBeInTheDocument()
    expect(screen.getByTestId("welcome-chips")).toContainElement(
      screen.getByRole("button", { name: "Explain" })
    )
    expect(screen.queryByTestId("welcome-composer")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /newChat/ })).not.toBeInTheDocument()
  })

  it("drops the hero New chat button when hideCreateAction is set with no composer", () => {
    render(<EmptyChatState {...baseProps()} hideCreateAction />)
    expect(screen.queryByRole("button", { name: /newChat/ })).not.toBeInTheDocument()
  })

  // ── Mobile home slots (hideSamples / header / quick actions) ──────────
  it("suppresses the dev-tool starter chips when hideSamples is set", () => {
    render(<EmptyChatState {...baseProps()} hideSamples />)
    expect(screen.queryByRole("button", { name: /samples.exploreTitle/ })).not.toBeInTheDocument()
    expect(screen.queryByTestId("welcome-chips")).not.toBeInTheDocument()
  })

  it("draws the starters it is given, in their order", async () => {
    // The list follows the context (`useWelcomeStarters`): a host-less phone
    // gets the general set, never "run `git diff`" (ADR-0270 §6).
    const props = baseProps()
    const user = userEvent.setup()
    render(
      <EmptyChatState {...props} starters={starterSet(["write", "organize", "research", "plan"])} />
    )
    const titles = screen
      .getAllByRole("button", { name: /^samples\./ })
      .map((button) => button.getAttribute("aria-label"))
    expect(titles).toEqual([
      "samples.writeTitle",
      "samples.organizeTitle",
      "samples.researchTitle",
      "samples.planTitle",
    ])
    await user.click(screen.getByRole("button", { name: "samples.planTitle" }))
    expect(props.onUseSample).toHaveBeenCalledWith("samples.planPrompt")
  })

  it("draws no starter row without starters", () => {
    render(<EmptyChatState {...baseProps()} starters={undefined} />)
    expect(screen.queryByTestId("welcome-chips")).not.toBeInTheDocument()
  })

  // ── More suggestions (ADR-0270 amendment A4) ──────────────────────────
  const SIX = starterSet(["explore", "review", "draft", "tool", "tests", "split"])

  it("shows the first four starters and puts the rest behind More suggestions", async () => {
    const props = baseProps()
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <EmptyChatState {...props} starters={SIX} onDismissSection={jest.fn()} />
      </TooltipProvider>
    )
    const chips = screen.getByTestId("welcome-chips")
    for (const id of ["explore", "review", "draft", "tool"])
      expect(chips).toContainElement(screen.getByRole("button", { name: `samples.${id}Title` }))
    for (const id of ["tests", "split"])
      expect(screen.queryByRole("button", { name: `samples.${id}Title` })).not.toBeInTheDocument()
    const more = screen.getByTestId("welcome-more-starters")
    expect(more).toHaveAccessibleName("moreSamples")
    // The chip sits after the starters and stays grouped beside ✕ so ✕ cannot wrap alone.
    const dismiss = screen.getByRole("button", { name: "dismiss" })
    const controls = screen.getByTestId("welcome-starter-controls")
    expect(controls).toContainElement(more)
    expect(controls).toContainElement(dismiss)
    expect(more.compareDocumentPosition(dismiss) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole("button", { name: "samples.exploreTitle" })).toHaveClass("px-3")

    await user.click(more)
    const items = await screen.findAllByRole("menuitem")
    expect(items.map((item) => item.textContent)).toEqual([
      "samples.testsTitlesamples.testsPrompt",
      "samples.splitTitlesamples.splitPrompt",
    ])
    await user.click(items[1])
    expect(props.onUseSample).toHaveBeenCalledWith("samples.splitPrompt")
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("leaves the focus where the pick put it, and returns it to the chip on Escape", async () => {
    const user = userEvent.setup()
    function Host() {
      return (
        <>
          <textarea aria-label="composer" />
          <EmptyChatState
            {...baseProps()}
            starters={SIX}
            onUseSample={(prompt) => {
              const composer = document.querySelector("textarea")!
              composer.value = prompt
              composer.focus()
            }}
          />
        </>
      )
    }
    render(
      <TooltipProvider>
        <Host />
      </TooltipProvider>
    )
    const more = screen.getByTestId("welcome-more-starters")
    await user.click(more)
    await user.click((await screen.findAllByRole("menuitem"))[0])
    // Filled after the menu closed, so the composer keeps the focus it took.
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "composer" })).toHaveValue("samples.testsPrompt")
    expect(screen.getByRole("textbox", { name: "composer" })).toHaveFocus()

    await user.click(more)
    await screen.findAllByRole("menuitem")
    await user.keyboard("{Escape}")
    expect(more).toHaveFocus()
  })

  it("has no More suggestions at four starters or fewer", () => {
    render(<EmptyChatState {...baseProps()} />)
    expect(screen.queryByTestId("welcome-more-starters")).not.toBeInTheDocument()
  })

  it("hides More suggestions with the row: dismissed, a character's examples, hideSamples", () => {
    const { rerender } = render(
      <EmptyChatState {...baseProps()} starters={SIX} hiddenSections={{ tryPrompt: true }} />
    )
    expect(screen.queryByTestId("welcome-more-starters")).not.toBeInTheDocument()
    rerender(<EmptyChatState {...baseProps()} starters={SIX} characterSamples={["Hi"]} />)
    expect(screen.queryByTestId("welcome-more-starters")).not.toBeInTheDocument()
    rerender(<EmptyChatState {...baseProps()} starters={SIX} hideSamples />)
    expect(screen.queryByTestId("welcome-more-starters")).not.toBeInTheDocument()
  })

  it("puts a caller's own starters on the row in place of the welcome's, all of them", () => {
    const samples: StarterSample[] = ["a", "b", "c", "d", "e"].map((id) => ({
      key: id,
      icon: SparklesIcon,
      title: `Workflow ${id}`,
      prompt: `Build ${id}`,
    }))
    render(<EmptyChatState {...baseProps()} starters={SIX} override={{ samples }} />)
    for (const id of ["a", "b", "c", "d", "e"])
      expect(screen.getByRole("button", { name: `Workflow ${id}` })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /samples\.exploreTitle/ })).not.toBeInTheDocument()
    expect(screen.queryByTestId("welcome-more-starters")).not.toBeInTheDocument()
  })

  it("renders headerExtraSlot above the greeting", () => {
    render(<EmptyChatState {...baseProps()} headerExtraSlot={<div data-testid="header-extra" />} />)
    const extra = screen.getByTestId("header-extra")
    const title = screen.getByRole("heading", { level: 2 })
    // headerExtraSlot precedes the greeting in document order.
    expect(extra.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("renders quickActionsSlot", () => {
    render(
      <EmptyChatState {...baseProps()} quickActionsSlot={<div data-testid="quick-actions" />} />
    )
    expect(screen.getByTestId("quick-actions")).toBeInTheDocument()
  })

  // ── Glance overview slot (ADR-0270 amendment A3) ──────────────────────
  it("renders overviewSlot below the fold, after the centered column", () => {
    render(<EmptyChatState {...baseProps()} overviewSlot={<div data-testid="stats" />} />)
    const stats = screen.getByTestId("stats")
    const chips = screen.getByTestId("welcome-chips")
    expect(chips.compareDocumentPosition(stats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("hangs the Glance overview on a band under the first screen", () => {
    render(
      <EmptyChatState
        {...baseProps()}
        welcomeStyle="rich"
        overviewSlot={<div data-testid="stats" />}
      />
    )
    const band = screen.getByTestId("welcome-dashboard")
    const firstScreen = screen.getByTestId("welcome-first-screen")
    expect(band).toContainElement(screen.getByTestId("welcome-overview-slot"))
    expect(firstScreen).not.toContainElement(screen.getByTestId("welcome-overview-slot"))
    // The band shares the composer column's measure, so every section below
    // the fold starts on the composer's left edge.
    expect(band.className).toContain("max-w-[46rem]")
    // The band follows the chips directly: the first screen never stretches to
    // the pane (that left a screen-tall gap under the chips). It sits on 2:3
    // spacers instead, the optical centre.
    expect(firstScreen.className).not.toContain("min-h-[calc")
    expect(firstScreen.className).not.toContain("flex-1")
    const page = firstScreen.parentElement!
    const upper = Array.from(page.children).filter(
      (child) => child.getAttribute("aria-hidden") === "true"
    )
    expect(upper.map((spacer) => spacer.className)).toEqual(["min-h-0 flex-[2_1_0%]"])
    expect(upper[0].compareDocumentPosition(firstScreen)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    // The band rides inside the lower 3/5 share, which is never shorter than
    // the band: its height (a loading overview) no longer moves the
    // composer until it outgrows that share.
    const lower = screen.getByTestId("welcome-lower")
    expect(lower).toHaveClass("flex-[3_1_0%]")
    expect(lower.className).not.toContain("min-h-0")
    expect(lower).toContainElement(band)
    expect(firstScreen.compareDocumentPosition(lower)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(firstScreen).toContainElement(screen.getByTestId("welcome-bloom"))
  })

  it("simply centres the first screen when nothing sits below it", () => {
    render(<EmptyChatState {...baseProps()} welcomeStyle="minimal" />)
    expect(screen.queryByTestId("welcome-dashboard")).not.toBeInTheDocument()
    const firstScreen = screen.getByTestId("welcome-first-screen")
    expect(firstScreen.className).toContain("flex-1")
    const spacers = Array.from(firstScreen.children).filter(
      (child) => child.getAttribute("aria-hidden") === "true"
    )
    expect(spacers.map((spacer) => spacer.className)).toEqual(["min-h-6 flex-1", "min-h-6 flex-1"])
  })

  // ── welcome.section plugin point (ADR-0270 amendment A5) ──────────────
  describe("the welcome.section plugin point (ADR-0270 amendment A5)", () => {
    afterEach(() => {
      clearAllMockExtensions()
      mockActiveUiModules.mockReturnValue([])
      __resetModuleSlotsForTests()
    })

    const Section = () => <section data-testid="plugin-section">plugin</section>
    const sectionSlot = () =>
      document.querySelector<HTMLElement>('[data-plugin-extension-slot="welcome.section"]')

    it("closes the rich welcome with the plugins' sections, under the overview", () => {
      registerMockExtension("welcome.section", Section)
      render(
        <EmptyChatState
          {...baseProps()}
          welcomeStyle="rich"
          pluginSection
          overviewSlot={<div data-testid="stats" />}
        />
      )
      const slot = sectionSlot()
      expect(slot).toContainElement(screen.getByTestId("plugin-section"))
      // A full-width band, on the overview's column.
      expect(slot).toHaveAttribute("data-form-factor", "block")
      expect(screen.getByTestId("welcome-dashboard")).toContainElement(slot)
      expect(
        screen.getByTestId("welcome-overview-slot").compareDocumentPosition(slot!) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    })

    it("draws a module's `slots` contribution there too", async () => {
      mockActiveUiModules.mockReturnValue([
        {
          id: "demo",
          slots: {
            "welcome.section": async () => ({
              default: ({ formFactor }: { formFactor: string }) => (
                <p>module section {formFactor}</p>
              ),
            }),
          },
        },
      ])
      render(<EmptyChatState {...baseProps()} welcomeStyle="rich" pluginSection />)
      const drawn = await screen.findByText("module section block")
      expect(screen.getByTestId("welcome-dashboard")).toContainElement(drawn)
    })

    it("gives the sections the band under the first screen when there is no overview", () => {
      registerMockExtension("welcome.section", Section)
      render(<EmptyChatState {...baseProps()} welcomeStyle="rich" pluginSection />)
      expect(screen.queryByTestId("welcome-overview-slot")).not.toBeInTheDocument()
      expect(screen.getByTestId("welcome-dashboard")).toContainElement(sectionSlot())
      // The first screen sits on the dashboard's 2:3 spacers, as with an overview.
      expect(screen.getByTestId("welcome-first-screen").className).not.toContain("flex-1")
    })

    it("keeps an empty point out of the layout, mounted only to wake its plugins", () => {
      render(<EmptyChatState {...baseProps()} welcomeStyle="rich" pluginSection />)
      expect(mountedPoints()).toContain("welcome.section")
      expect(sectionSlot()).toBeNull()
      // Nothing below the first screen, so it stays centred where it was.
      expect(screen.queryByTestId("welcome-dashboard")).not.toBeInTheDocument()
      expect(screen.getByTestId("welcome-first-screen").className).toContain("flex-1")
    })

    it("draws a section a plugin registers while the welcome is up without remounting the slot wrapper", () => {
      render(<EmptyChatState {...baseProps()} welcomeStyle="rich" pluginSection />)
      expect(screen.queryByTestId("plugin-section")).not.toBeInTheDocument()
      const firstScreen = screen.getByTestId("welcome-first-screen")
      const lowerBefore = firstScreen.nextElementSibling
      expect(lowerBefore).not.toBeNull()
      act(() => {
        registerMockExtension("welcome.section", Section)
      })
      const lowerAfter = screen.getByTestId("welcome-lower")
      expect(lowerAfter).toBe(lowerBefore)
      expect(screen.getByTestId("welcome-dashboard")).toContainElement(
        screen.getByTestId("plugin-section")
      )
    })

    it("never mounts the point on the minimal welcome", () => {
      registerMockExtension("welcome.section", Section)
      render(
        <EmptyChatState
          {...baseProps()}
          welcomeStyle="minimal"
          pluginSection
          overviewSlot={<div data-testid="stats" />}
        />
      )
      expect(screen.queryByTestId("plugin-section")).not.toBeInTheDocument()
      expect(mountedPoints()).not.toContain("welcome.section")
    })

    it("leaves it off a rich welcome the pane did not open it on", () => {
      registerMockExtension("welcome.section", Section)
      render(
        <EmptyChatState
          {...baseProps()}
          welcomeStyle="rich"
          overviewSlot={<div data-testid="stats" />}
        />
      )
      expect(screen.queryByTestId("plugin-section")).not.toBeInTheDocument()
      expect(mountedPoints()).not.toContain("welcome.section")
    })

    it("closes the phone's rich welcome too, under its Glance home", () => {
      registerMockExtension("welcome.section", Section)
      render(
        <EmptyChatState
          {...baseProps()}
          welcomeStyle="rich"
          pluginSection
          composerDock
          composerSlot={<div data-testid="hero-composer" />}
          quickActionsSlot={<div data-testid="home-modules" />}
        />
      )
      const section = screen.getByTestId("plugin-section")
      // It scrolls with the body; the docked composer stays put below.
      expect(screen.getByTestId("welcome-body")).toContainElement(section)
      expect(screen.getByTestId("welcome-composer")).not.toContainElement(section)
      expect(
        screen.getByTestId("home-modules").compareDocumentPosition(section) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      // Docked mobile keeps its 1:2 outer spacer ratio without stacking inner flex spacers.
      const firstScreen = screen.getByTestId("welcome-first-screen")
      expect(firstScreen.previousElementSibling?.className).toContain("flex-[1_1_0%]")
      expect(screen.getByTestId("welcome-lower").className).toContain("flex-[2_1_0%]")
      const innerSpacers = Array.from(firstScreen.children).filter(
        (child) =>
          child.getAttribute("aria-hidden") === "true" &&
          child.getAttribute("data-testid") !== "welcome-bloom"
      )
      expect(innerSpacers.map((spacer) => spacer.className)).toEqual(["min-h-6", "min-h-6"])
    })
  })

  describe("switching between rich and minimal", () => {
    /** Report the composer at `top`, as layout would. */
    function placeComposer(top: number) {
      jest
        .spyOn(screen.getByTestId("welcome-composer"), "getBoundingClientRect")
        .mockReturnValue({ top } as DOMRect)
    }
    function Harness() {
      const [style, setStyle] = useState<"rich" | "minimal">("minimal")
      return (
        <EmptyChatState
          {...baseProps()}
          welcomeStyle={style}
          onToggleStyle={(next) => {
            setStyle(next)
            // The new layout puts the composer 24px higher.
            placeComposer(379)
          }}
          composerSlot={<textarea aria-label="composer" />}
        />
      )
    }

    it("glides the first screen from where the composer was instead of snapping", async () => {
      const animate = jest.fn()
      HTMLElement.prototype.animate = animate
      try {
        render(<Harness />)
        placeComposer(403)
        await userEvent.click(screen.getByTestId("welcome-style-rich"))
        expect(animate).toHaveBeenCalledTimes(1)
        expect(animate.mock.contexts[0]).toBe(screen.getByTestId("welcome-first-screen"))
        expect(animate.mock.calls[0][0]).toEqual([
          { transform: "translateY(24px)" },
          { transform: "translateY(0)" },
        ])
      } finally {
        delete (HTMLElement.prototype as { animate?: unknown }).animate
      }
    })

    it("lands without a glide under reduced motion", async () => {
      mockUseReducedMotion.mockReturnValue(true)
      const animate = jest.fn()
      HTMLElement.prototype.animate = animate
      try {
        render(<Harness />)
        placeComposer(403)
        await userEvent.click(screen.getByTestId("welcome-style-rich"))
        expect(animate).not.toHaveBeenCalled()
      } finally {
        delete (HTMLElement.prototype as { animate?: unknown }).animate
      }
    })
  })

  it("omits the overview band entirely when no slot is passed", () => {
    render(<EmptyChatState {...baseProps()} />)
    expect(screen.queryByTestId("welcome-overview-slot")).not.toBeInTheDocument()
    expect(screen.queryByTestId("welcome-dashboard")).not.toBeInTheDocument()
  })
})

describe("<SectionHeading />", () => {
  it("renders trailing actions before the dismiss affordance", async () => {
    const onDismiss = jest.fn()
    const user = userEvent.setup()
    render(
      <SectionHeading
        label="Glance"
        actions={<button type="button">range</button>}
        dismissLabel="hide"
        onDismiss={onDismiss}
      />
    )
    const action = screen.getByRole("button", { name: "range" })
    const dismiss = screen.getByRole("button", { name: "hide" })
    expect(action.compareDocumentPosition(dismiss) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await user.click(dismiss)
    expect(onDismiss).toHaveBeenCalled()
  })

  it("renders bare when neither actions nor a dismiss handler is given", () => {
    render(<SectionHeading label="Glance" />)
    expect(screen.getByRole("heading", { level: 3, name: "Glance" })).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  // ── Reduced motion ────────────────────────────────────────────────────
  it("renders all groups with reduced motion enabled", () => {
    mockUseReducedMotion.mockReturnValue(true)
    render(<EmptyChatState {...baseProps()} />)
    expect(screen.getByRole("heading", { level: 2 }).textContent).toMatch(/^greeting\./)
    expect(screen.getByRole("button", { name: /samples.exploreTitle/ })).toBeInTheDocument()
  })
})

// ── The welcome screen's primary affordance ────────────────────────────────
describe("<EmptyChatState /> — hero composer", () => {
  it("renders the composer directly under the greeting when one is supplied", () => {
    render(<EmptyChatState {...baseProps()} composerSlot={<div data-testid="hero-composer" />} />)
    expect(screen.getByTestId("hero-composer")).toBeInTheDocument()
  })

  it("places it above the prompt chips — the box is what the page is for", () => {
    render(<EmptyChatState {...baseProps()} composerSlot={<div data-testid="hero-composer" />} />)
    const composer = screen.getByTestId("welcome-composer")
    const chips = screen.getByTestId("welcome-chips")
    // DOCUMENT_POSITION_FOLLOWING === the chips come after the composer.
    expect(composer.compareDocumentPosition(chips)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it("renders nothing extra when no composer is supplied", () => {
    render(<EmptyChatState {...baseProps()} />)
    expect(screen.queryByTestId("welcome-composer")).not.toBeInTheDocument()
  })

  // ADR-0270 amendment A2: on a first run the missing model takes the starter row.
  it("draws a starter-row notice in place of the chips", () => {
    render(
      <EmptyChatState
        {...baseProps()}
        composerSlot={<div data-testid="hero-composer" />}
        startersNoticeSlot={<div data-testid="connect-ways" />}
      />
    )
    const notice = screen.getByTestId("welcome-notice")
    expect(notice).toContainElement(screen.getByTestId("connect-ways"))
    expect(screen.queryByTestId("welcome-chips")).not.toBeInTheDocument()
    expect(screen.getByTestId("welcome-composer").compareDocumentPosition(notice)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
  })

  it("keeps the starter-row notice on a welcome with no composer of its own", () => {
    render(
      <EmptyChatState
        {...baseProps()}
        hideCreateAction
        startersNoticeSlot={<div data-testid="connect-ways" />}
      />
    )
    expect(screen.getByTestId("welcome-notice")).toContainElement(
      screen.getByTestId("connect-ways")
    )
    expect(screen.queryByTestId("welcome-chips")).not.toBeInTheDocument()
  })

  it("draws no notice row when there is nothing to say", () => {
    render(<EmptyChatState {...baseProps()} composerSlot={<div data-testid="hero-composer" />} />)
    expect(screen.queryByTestId("welcome-notice")).not.toBeInTheDocument()
  })
})
