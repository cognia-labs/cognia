/**
 * @jest-environment jsdom
 */
import { createRef, useState } from "react"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { MoreHorizontalIcon, PuzzleIcon, WandSparklesIcon } from "lucide-react"

jest.mock("motion/react", () => jest.requireActual("../../__mocks__/motion-react.js"))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key,
  useFormatter: () => ({
    number: (value: number, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat("en-US", options).format(value),
  }),
}))

import {
  MORE_ACTION_ID,
  resolveAvailableActions,
  type SelectionActionDescriptor,
} from "./selection-toolbar-actions"
import {
  SelectionToolbarCapsule,
  type SelectionToolbarCapsuleProps,
  type SelectionToolbarMenu,
} from "./selection-toolbar-capsule"
import type { SelectionToolbarGeometryHandles } from "./use-selection-toolbar-geometry"

const translate = {
  children: [
    { id: "translate:zh-CN", title: "Chinese", selected: false },
    { id: "translate:ja", title: "Japanese", selected: true },
  ],
}
const STABLE = resolveAvailableActions({
  types: [],
  candidate: {},
  contextualEnabled: true,
}).map((action) => (action.hasLocalePicker ? { ...action, ...translate } : action))
const REWRITE: SelectionActionDescriptor = {
  id: "cognia:rewrite",
  icon: WandSparklesIcon,
  label: "Rewrite",
  destination: "utilityModel",
  mode: "run",
  priority: 50,
  children: [
    { id: "cognia:rewrite:improve", title: "Improve" },
    { id: "cognia:rewrite:concise", title: "Concise" },
  ],
}
const PLUGIN: SelectionActionDescriptor = {
  id: "acme.tools:summarize",
  icon: PuzzleIcon,
  label: "Summarize",
  destination: "pluginResult",
  mode: "run",
  priority: 50,
  attribution: "Acme Tools",
}
const MORE: SelectionActionDescriptor = {
  id: MORE_ACTION_ID,
  icon: MoreHorizontalIcon,
  label: "More",
  destination: "draft",
  mode: "local",
  priority: 0,
  isMore: true,
}

const geometry = (placement: "above" | "below" = "above"): SelectionToolbarGeometryHandles => ({
  shellRef: createRef<HTMLDivElement>(),
  capsuleRef: createRef<HTMLDivElement>(),
  panelRef: createRef<HTMLElement>(),
  ghostRef: createRef<HTMLDivElement>(),
  placement,
  shown: true,
  remeasure: jest.fn(),
})

function Harness({ props }: { props: SelectionToolbarCapsuleProps }) {
  const [menu, setMenu] = useState<SelectionToolbarMenu | null>(props.menu)
  return (
    <SelectionToolbarCapsule
      {...props}
      menu={menu}
      onMenuChange={(next) => {
        props.onMenuChange(next)
        setMenu(next)
      }}
    />
  )
}

function capsule(overrides: Partial<SelectionToolbarCapsuleProps> = {}) {
  const props: SelectionToolbarCapsuleProps = {
    geometry: geometry(),
    source: { origin: "accessibility", text: "selected text", truncated: false },
    actions: STABLE,
    describe: (action) => `leads to ${action.destination}`,
    phase: { kind: "idle" },
    menu: null,
    onMenuChange: jest.fn(),
    hovered: null,
    onHoverChange: jest.fn(),
    onAction: jest.fn(),
    onCancel: jest.fn(),
    onRetry: jest.fn(),
    onOpenMemory: jest.fn(),
    onStopSpeech: jest.fn(),
    chords: { "selection.copy": "alt+shift+1" },
    isMac: true,
    targetLocale: "ja",
    reduceMotion: false,
    ...overrides,
  }
  const view = render(<Harness props={props} />)
  return {
    props,
    ...view,
    update: (next: Partial<SelectionToolbarCapsuleProps>) =>
      view.rerender(<Harness props={{ ...props, ...next }} />),
  }
}
const row = () => screen.getByRole("toolbar", { name: "title" })
const button = (name: string) => screen.getByRole("button", { name })
const item = (name: string) => screen.getByRole("menuitem", { name })
const pending = (state: Partial<{ waiting: boolean; committed: boolean; slow: boolean }> = {}) => ({
  kind: "pending" as const,
  action: "remember",
  waiting: false,
  committed: false,
  slow: false,
  ...state,
})

describe("the row", () => {
  it("names every action, its chord and where it leads (ST66)", () => {
    const { props } = capsule()
    expect(within(row()).getAllByRole("button")).toHaveLength(7)
    expect(button("copy")).toHaveAttribute("aria-keyshortcuts", "alt+shift+1")
    expect(button("explain")).toHaveAccessibleDescription("leads to draft")
    expect(button("explain")).toHaveAttribute("title", "leads to draft")
    fireEvent.click(button("explain"))
    expect(props.onAction).toHaveBeenCalledWith("explain")
  })

  it("spells out only the action under the pointer", () => {
    const onHoverChange = jest.fn()
    capsule({ hovered: "copy", onHoverChange })
    expect(button("copy")).toHaveTextContent("copy")
    expect(button("copy").querySelector("kbd")).toHaveTextContent("1")
    expect(button("explain")).toHaveTextContent("")
    fireEvent.pointerEnter(button("explain"))
    fireEvent.pointerLeave(row())
    expect(onHoverChange.mock.calls).toEqual([["explain"], [null]])
  })

  // The row changed width on the way to the arrow, which slid off the pointer, and
  // the click translated instead of offering the languages.
  it("does not move the language arrow away from a pointer that goes to it", () => {
    const onHoverChange = jest.fn()
    const { props } = capsule({ hovered: "ask", onHoverChange })
    const arrow = button("chooseLanguage")
    // Across the gap between the two buttons, which belongs to the row.
    fireEvent.pointerLeave(button("ask"), { relatedTarget: row() })
    fireEvent.pointerLeave(button("ask").parentElement!, { relatedTarget: row() })
    fireEvent.pointerEnter(arrow, { relatedTarget: row() })
    expect(onHoverChange).not.toHaveBeenCalled()
    fireEvent.click(arrow)
    expect(props.onMenuChange).toHaveBeenCalledWith({ parentId: "translate", nested: false })
    expect(props.onAction).not.toHaveBeenCalled()
    fireEvent.pointerLeave(row(), { relatedTarget: document.body })
    expect(onHoverChange.mock.calls).toEqual([[null]])
  })

  it("is one tab stop the arrows move along (ST42)", () => {
    capsule({ actions: [...STABLE.slice(0, 3), MORE] })
    const stops = () =>
      within(row())
        .getAllByRole("button")
        .filter((entry) => entry.tabIndex === 0)
    expect(stops()).toEqual([button("copy")])
    act(() => button("copy").focus())
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key })
    press("ArrowRight")
    expect(button("explain")).toHaveFocus()
    expect(stops()).toEqual([button("explain")])
    press("End")
    expect(button("More")).toHaveFocus()
    press("ArrowRight")
    expect(button("copy")).toHaveFocus()
    press("ArrowLeft")
    press("ArrowLeft")
    expect(button("chooseLanguage")).toHaveFocus()
    press("Home")
    expect(button("copy")).toHaveFocus()
  })

  it("takes the focus only for a user who summoned it", () => {
    const { update } = capsule()
    expect(document.body).toHaveFocus()
    update({ keyboard: true })
    expect(button("copy")).toHaveFocus()
  })

  it("marks where a plugin's or this selection's own actions begin", () => {
    const [openLink] = resolveAvailableActions({
      types: ["url"],
      candidate: {},
      contextualEnabled: true,
    }).slice(-1)
    capsule({ actions: [STABLE[0], openLink, PLUGIN, MORE] })
    expect(row().querySelectorAll("span[aria-hidden].w-px")).toHaveLength(3)
  })

  it("shows what it is about to act on when that is in doubt (ST21)", () => {
    const { update } = capsule()
    expect(row()).not.toHaveTextContent("origins")
    update({
      source: { origin: "ocr", text: "  l0rem\n ipsum ", truncated: false },
    })
    expect(row()).toHaveTextContent("origins.ocrl0rem ipsum")
    update({ source: { origin: "clipboard", text: "x".repeat(500), truncated: true } })
    expect(row()).toHaveTextContent(`origins.clipboard${"x".repeat(80)}truncated`)
  })
})

describe("the ghost row", () => {
  const ghosts = (handles: SelectionToolbarGeometryHandles) =>
    Array.from(handles.ghostRef.current!.querySelectorAll<HTMLElement>("[data-ghost-row]"))
  const current = (handles: SelectionToolbarGeometryHandles) =>
    ghosts(handles).filter((entry) => entry.hasAttribute("data-ghost-current"))

  it("covers every hover state and points at the one the row is going to", () => {
    const handles = geometry()
    const { update } = capsule({ geometry: handles })
    expect(ghosts(handles).map((entry) => entry.dataset.ghostRow)).toEqual([
      "",
      ...STABLE.map(({ id }) => id),
    ])
    expect(current(handles).map((entry) => entry.dataset.ghostRow)).toEqual([""])
    update({ hovered: "translate" })
    expect(current(handles).map((entry) => entry.dataset.ghostRow)).toEqual(["translate"])
    update({ phase: { kind: "speaking" } })
    expect(current(handles)).toEqual([])
  })

  it("holds everything the row does, or the window would clip it", () => {
    const handles = geometry()
    capsule({
      geometry: handles,
      source: { origin: "ocr", text: "l0rem", truncated: true },
    })
    for (const ghost of ghosts(handles)) {
      expect(ghost).toHaveTextContent("origins.ocr")
      expect(ghost).toHaveTextContent("truncated")
    }
  })
})

describe("menus", () => {
  const withMore = { actions: [...STABLE.slice(0, 5), MORE], overflowActions: [REWRITE, PLUGIN] }

  it("opens from More, says so, and runs what is chosen", () => {
    const { props } = capsule(withMore)
    expect(button("More")).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(button("More"))
    expect(button("More")).toHaveAttribute("aria-expanded", "true")
    expect(item("Rewrite")).toHaveFocus()
    expect(item("Summarize")).toHaveTextContent("Acme Tools")
    expect(item("Summarize")).toHaveAccessibleDescription("leads to pluginResult")
    fireEvent.click(item("Summarize"))
    expect(props.onAction).toHaveBeenCalledWith("acme.tools:summarize")
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("goes a page deeper and returns to the row it came from (ST43)", () => {
    const { props } = capsule({ ...withMore, overflowActions: [PLUGIN, REWRITE] })
    fireEvent.click(button("More"))
    fireEvent.click(item("Rewrite"))
    expect(screen.getByRole("menu", { name: "Rewrite" })).toBeInTheDocument()
    expect(item("Improve")).toHaveFocus()
    fireEvent.click(item("back"))
    expect(item("Rewrite")).toHaveFocus()
    fireEvent.click(item("Rewrite"))
    fireEvent.click(item("Concise"))
    expect(props.onAction).toHaveBeenCalledWith("cognia:rewrite:concise")
  })

  it("opens the same choices for an action in the row, in More or named by a chord (ST39)", () => {
    const direct: SelectionToolbarMenu = { parentId: REWRITE.id, nested: false }
    for (const place of [
      { actions: [STABLE[0], REWRITE, MORE], overflowActions: [PLUGIN] },
      { actions: [STABLE[0], MORE], overflowActions: [PLUGIN, REWRITE] },
    ]) {
      const { unmount } = capsule({ ...place, menu: direct })
      expect(item("Improve")).toHaveFocus()
      expect(screen.queryByRole("menuitem", { name: "back" })).not.toBeInTheDocument()
      unmount()
    }
  })

  it("chooses a language from the row or from More, starting on the usual one (ST41)", () => {
    const { props, unmount } = capsule()
    fireEvent.click(button("chooseLanguage"))
    expect(button("chooseLanguage")).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByRole("menuitemradio", { name: "Japanese" })).toBeChecked()
    expect(screen.getByRole("menuitemradio", { name: "Japanese" })).toHaveFocus()
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Chinese" }))
    expect(props.onAction).toHaveBeenCalledWith("translate:zh-CN")
    unmount()

    const more = capsule({ actions: [STABLE[0], MORE], overflowActions: [STABLE[2]] })
    fireEvent.click(button("More"))
    fireEvent.click(item("translate"))
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Japanese" }))
    expect(more.props.onAction).toHaveBeenCalledWith("translate:ja")
  })

  it("gives the focus back to the button it came from", () => {
    const { rerender, props } = capsule(withMore)
    fireEvent.click(button("More"))
    expect(item("Rewrite")).toHaveFocus()
    fireEvent.click(button("More"))
    expect(button("More")).toHaveFocus()
    rerender(<Harness props={props} />)
    expect(button("More")).toHaveAttribute("tabindex", "0")
  })
})

describe("while something runs and after it", () => {
  it("shows it on the button first, and no button can be pressed twice", () => {
    const { props } = capsule({ phase: pending() })
    for (const entry of within(row()).getAllByRole("button")) expect(entry).toBeDisabled()
    fireEvent.click(button("copy"))
    expect(props.onAction).not.toHaveBeenCalled()
  })

  it("names what is running and offers to cancel it, wherever it was started (ST44)", () => {
    const { props, update } = capsule({
      actions: [STABLE[0], MORE],
      overflowActions: [REWRITE],
      phase: { ...pending({ waiting: true }), action: "cognia:rewrite:improve" },
    })
    expect(screen.getByRole("status")).toHaveTextContent("pending.running:Rewrite")
    fireEvent.click(button("pending.cancel"))
    expect(props.onCancel).toHaveBeenCalledTimes(1)

    update({ phase: { ...pending({ waiting: true }), action: "gone" } })
    expect(screen.getByRole("status")).toHaveTextContent("pending.unnamed")
  })

  it("does not offer to cancel what can only be waited for (ST48)", () => {
    capsule({ phase: pending({ waiting: true, committed: true, slow: true }) })
    expect(screen.getByRole("status")).toHaveTextContent("pending.slow:remember")
    expect(screen.queryByRole("button", { name: "pending.cancel" })).not.toBeInTheDocument()
  })

  it("explains a failure and offers another try only when that can help", () => {
    const error = { kind: "error" as const, action: "remember", reason: "No answer", retry: true }
    const { props, update } = capsule({ phase: error })
    expect(screen.getByRole("alert")).toHaveTextContent("No answer")
    fireEvent.click(button("retry"))
    expect(props.onRetry).toHaveBeenCalledTimes(1)
    update({ phase: { ...error, retry: false } })
    expect(screen.queryByRole("button", { name: "retry" })).not.toBeInTheDocument()
  })

  it("leads to what Remember wrote (ST63)", () => {
    const { props } = capsule({
      phase: { kind: "status", action: "remember", message: "Saved", memory: true },
    })
    expect(screen.getByRole("status")).toHaveTextContent("Saved")
    fireEvent.click(button("viewMemory"))
    expect(props.onOpenMemory).toHaveBeenCalledTimes(1)
  })

  it("turns into a player that can be stopped", () => {
    const { props, update } = capsule({ phase: { kind: "speaking", progress: 0.42 } })
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "42")
    expect(screen.getByText("42%")).toBeInTheDocument()
    fireEvent.click(button("stopSpeaking"))
    expect(props.onStopSpeech).toHaveBeenCalledTimes(1)
    update({ phase: { kind: "speaking" } })
    expect(screen.queryByText(/%/)).not.toBeInTheDocument()
  })

  it("keeps a keyboard user on the one thing to press", () => {
    const { update } = capsule({ keyboard: true })
    update({ keyboard: true, phase: pending({ waiting: true }) })
    expect(button("pending.cancel")).toHaveFocus()
    update({ keyboard: true, phase: { kind: "speaking" } })
    expect(button("stopSpeaking")).toHaveFocus()
    update({ keyboard: true, phase: { kind: "idle" } })
    expect(button("copy")).toHaveFocus()
  })
})

it("grows out of the selection, and out of the still box that is measured", () => {
  const handles = geometry("below")
  const { update } = capsule({ geometry: handles })
  const pill = screen.getByTestId("selection-toolbar-capsule")
  expect(pill.style.transformOrigin).toBe("top center")
  expect(handles.capsuleRef.current).toBe(pill.parentElement)
  update({ geometry: geometry("above") })
  expect(screen.getByTestId("selection-toolbar-capsule").style.transformOrigin).toBe(
    "bottom center"
  )
})

it("works the same without motion", () => {
  const { update } = capsule({ reduceMotion: true, hovered: "copy" })
  expect(button("copy")).toHaveTextContent("copy")
  update({ reduceMotion: true, phase: { kind: "ok", action: "copy" } })
  expect(button("copy").querySelector(".text-success")).toBeInTheDocument()
  update({ reduceMotion: true, phase: { kind: "speaking" } })
  expect(button("stopSpeaking")).toBeInTheDocument()
})
