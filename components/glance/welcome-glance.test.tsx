/**
 * @jest-environment jsdom
 */

import { act, fireEvent, render, renderHook, screen } from "@testing-library/react"

jest.mock("@/hooks/glance/use-welcome-glance", () => ({ useWelcomeGlance: jest.fn() }))
jest.mock("@/hooks/ui/use-media-query", () => ({
  ...jest.requireActual("@/hooks/ui/use-media-query"),
  usePrefersReducedMotion: jest.fn(() => false),
}))
// The editor has its own suite; here only whether the overview opens it.
jest.mock("./welcome-glance-editor", () => ({
  WelcomeGlanceEditorDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="welcome-glance-editor-dialog" /> : null,
}))

import { usePrefersReducedMotion } from "@/hooks/ui/use-media-query"

import { useWelcomeGlance, type UseWelcomeGlanceResult } from "@/hooks/glance/use-welcome-glance"
import { DEFAULT_GLANCE_HOME_SETTINGS } from "@/lib/glance/home-layout"
import type { HomeFleetSummary } from "@/lib/glance/home-view"
import { DEFAULT_GLANCE_PANEL_SETTINGS } from "@/lib/glance/presets"
import { GLANCE_SNAPSHOT_VERSION, type GlanceSnapshotV1 } from "@/lib/glance/snapshot"
import type { GlanceLayoutEntry } from "@cognia/plugin-contract/types/glance/layout"

import { useWelcomeGlanceSlots, WelcomeGlanceOverview } from "./welcome-glance"

const welcomeGlanceMock = useWelcomeGlance as jest.Mock
const reducedMotionMock = usePrefersReducedMotion as jest.Mock

function makeSnapshot(): GlanceSnapshotV1 {
  return {
    version: GLANCE_SNAPSHOT_VERSION,
    epoch: 0,
    revision: 0,
    generatedAt: 1_000,
    config: DEFAULT_GLANCE_PANEL_SETTINGS,
    workspace: null,
    when: {} as GlanceSnapshotV1["when"],
    actions: [],
    fleet: null,
    usage: null,
    quota: null,
    agenda: null,
    activity: null,
    recents: null,
  }
}

function makeGlance({
  entries = [],
  summary = null,
  fleetShown = false,
  register = jest.fn(() => jest.fn()),
}: {
  entries?: GlanceLayoutEntry[]
  summary?: HomeFleetSummary | null
  fleetShown?: boolean
  register?: jest.Mock
} = {}): UseWelcomeGlanceResult {
  return {
    settings: DEFAULT_GLANCE_HOME_SETTINGS,
    glance: {
      snapshot: makeSnapshot(),
      platform: "desktop",
      width: "standard",
      now: 1_000,
      send: jest.fn(async () => null),
      route: jest.fn(),
    },
    entries,
    summary,
    fleetShown,
    pluginCatalog: [],
    trayEntries: null,
    phoneEntries: null,
    save: jest.fn(async () => null),
    register,
  }
}

const entry = (id: GlanceLayoutEntry["id"], size: GlanceLayoutEntry["size"] = "standard") => ({
  id,
  size,
  hidden: false,
})

let scrollIntoView: jest.Mock
beforeEach(() => {
  jest.clearAllMocks()
  reducedMotionMock.mockReturnValue(false)
  scrollIntoView = jest.fn()
  Element.prototype.scrollIntoView = scrollIntoView
})

describe("WelcomeGlanceOverview", () => {
  it("registers itself while mounted, so the snapshot builds only then", () => {
    const unregister = jest.fn()
    const register = jest.fn(() => unregister)
    const { unmount } = render(<WelcomeGlanceOverview glance={makeGlance({ register })} />)
    expect(register).toHaveBeenCalledTimes(1)
    expect(unregister).not.toHaveBeenCalled()
    unmount()
    expect(unregister).toHaveBeenCalledTimes(1)
  })

  it("draws the speaking modules in the grid under a Glance heading", () => {
    render(
      <WelcomeGlanceOverview
        glance={makeGlance({ entries: [entry("agenda"), entry("usage", "expanded")] })}
      />
    )
    expect(screen.getByRole("region", { name: "Glance" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Glance" })).toBeInTheDocument()
    const stack = screen.getByTestId("glance-stack")
    expect(stack).toHaveAttribute("data-variant", "grid")
    const cards = Array.from(stack.querySelectorAll<HTMLElement>("[data-slot=glance-card]"))
    expect(cards.map((card) => card.dataset.glanceEntry)).toEqual(["agenda", "usage"])
    expect(screen.queryByTestId("welcome-glance-quiet")).not.toBeInTheDocument()
  })

  it("says so quietly when no module has anything to say, keeping Customize in reach", () => {
    render(<WelcomeGlanceOverview glance={makeGlance()} />)
    expect(screen.queryByTestId("glance-stack")).not.toBeInTheDocument()
    expect(screen.getByTestId("welcome-glance-quiet")).toHaveTextContent(
      "Nothing to show right now."
    )
    expect(screen.getByRole("button", { name: "Customize" })).toBeInTheDocument()
  })

  it("opens the layout editor from Customize", () => {
    render(<WelcomeGlanceOverview glance={makeGlance()} />)
    expect(screen.queryByTestId("welcome-glance-editor-dialog")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Customize" }))
    expect(screen.getByTestId("welcome-glance-editor-dialog")).toBeInTheDocument()
  })
})

describe("useWelcomeGlanceSlots", () => {
  it("has no summary with nothing to report", () => {
    welcomeGlanceMock.mockReturnValue(makeGlance())
    const { result } = renderHook(() => useWelcomeGlanceSlots())
    expect(result.current.summary).toEqual([])
  })

  it("words what needs the user and what runs", () => {
    welcomeGlanceMock.mockReturnValue(makeGlance({ summary: { needs: 2, running: 3 } }))
    const { result } = renderHook(() => useWelcomeGlanceSlots())
    expect(result.current.summary.map(({ id, label }) => [id, label])).toEqual([
      ["needs", "2 things need you"],
      ["running", "3 tasks running"],
    ])
  })

  it("leaves out a half with nothing in it", () => {
    welcomeGlanceMock.mockReturnValue(makeGlance({ summary: { needs: 0, running: 2 } }))
    const { result } = renderHook(() => useWelcomeGlanceSlots())
    expect(result.current.summary.map((part) => part.id)).toEqual(["running"])
  })

  it("is plain text while the fleet card is not in the grid", () => {
    welcomeGlanceMock.mockReturnValue(
      makeGlance({ summary: { needs: 2, running: 2 }, fleetShown: false })
    )
    const { result } = renderHook(() => useWelcomeGlanceSlots())
    for (const part of result.current.summary) {
      expect(part.onSelect).toBeUndefined()
      expect(part.hint).toBeUndefined()
    }
  })

  function Harness() {
    const { overview, summary } = useWelcomeGlanceSlots()
    return (
      <div>
        {summary.map((part) => (
          <button
            key={part.id}
            type="button"
            onClick={(event) => part.onSelect?.(event.currentTarget)}
          >
            {part.label}
          </button>
        ))}
        {overview}
      </div>
    )
  }

  it("brings the fleet card into view and focuses it", () => {
    welcomeGlanceMock.mockReturnValue(
      makeGlance({
        entries: [entry("fleet"), entry("agenda")],
        summary: { needs: 2, running: 0 },
        fleetShown: true,
      })
    )
    render(<Harness />)
    const part = screen.getByRole("button", { name: "2 things need you" })
    act(() => part.click())
    const card = document.querySelector<HTMLElement>("[data-glance-entry=fleet]")
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView.mock.contexts[0]).toBe(card)
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "nearest" })
    expect(card).toHaveFocus()
  })

  it("jumps without smooth scrolling under reduced motion", () => {
    reducedMotionMock.mockReturnValue(true)
    welcomeGlanceMock.mockReturnValue(
      makeGlance({ entries: [entry("fleet")], summary: { needs: 0, running: 2 }, fleetShown: true })
    )
    render(<Harness />)
    act(() => screen.getByRole("button", { name: "2 tasks running" }).click())
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "auto", block: "nearest" })
  })

  it("offers the hint on a selectable part", () => {
    welcomeGlanceMock.mockReturnValue(
      makeGlance({ entries: [entry("fleet")], summary: { needs: 2, running: 0 }, fleetShown: true })
    )
    const { result } = renderHook(() => useWelcomeGlanceSlots())
    expect(result.current.summary[0].hint).toBe("Show in Glance")
  })

  it("scrolls the overview nearest to the summary when two welcomes are drawn", () => {
    welcomeGlanceMock.mockReturnValue(
      makeGlance({ entries: [entry("fleet")], summary: { needs: 2, running: 0 }, fleetShown: true })
    )
    function Split() {
      const { overview, summary } = useWelcomeGlanceSlots()
      const part = summary[0]
      return (
        <>
          <div data-testid="left">{overview}</div>
          <div data-testid="right">
            <button type="button" onClick={(event) => part.onSelect?.(event.currentTarget)}>
              {part.label}
            </button>
            {overview}
          </div>
        </>
      )
    }
    render(<Split />)
    act(() => screen.getByRole("button", { name: "2 things need you" }).click())
    const right = screen
      .getByTestId("right")
      .querySelector<HTMLElement>("[data-glance-entry=fleet]")
    expect(scrollIntoView.mock.contexts[0]).toBe(right)
    expect(right).toHaveFocus()
  })

  it("does nothing once the overview is gone", () => {
    welcomeGlanceMock.mockReturnValue(
      makeGlance({ entries: [entry("fleet")], summary: { needs: 2, running: 0 }, fleetShown: true })
    )
    const { result } = renderHook(() => useWelcomeGlanceSlots())
    const origin = document.createElement("button")
    document.body.append(origin)
    result.current.summary[0].onSelect?.(origin)
    expect(scrollIntoView).not.toHaveBeenCalled()
    origin.remove()
  })
})
