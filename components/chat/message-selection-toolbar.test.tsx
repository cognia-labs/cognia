/** @jest-environment jsdom */
import { createRef } from "react"
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"

import enChat from "@/i18n/messages/en/chat.json"
import enToolbar from "@/i18n/messages/en/selectionToolbar.json"
import type { SelectionRunState } from "@/hooks/chat/use-selection-action-run"
import { useChatStore } from "@/stores/chat/chat-store"
import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"
import {
  MessageSelectionToolbar,
  messageRowsInRange,
  useTranscriptSelection,
} from "./message-selection-toolbar"

const mockCreate = jest.fn()
jest.mock("@/lib/db/resource-workbench-sessions", () => ({
  createResourceWorkbenchSession: (...a: unknown[]) => mockCreate(...(a as [])),
}))

const setSessionOverride = jest.fn()
jest.mock("@/stores/context-workbench/context-workbench-store", () => ({
  useContextWorkbenchStore: { getState: () => ({ setSessionOverride }) },
}))

const revealSidechat = jest.fn()
jest.mock("@/stores/artifact/artifact-dock-layout-store", () => ({
  useArtifactDockLayoutStore: { getState: () => ({ revealSidechat }) },
}))

const mockBuildExcerpt = jest.fn()
jest.mock("@/lib/chat/selection/message-excerpt", () => ({
  buildMessageExcerptSelection: (...a: unknown[]) => mockBuildExcerpt(...(a as [])),
}))

const mockSetPref = jest.fn(async () => undefined)
jest.mock("@/lib/tauri/store", () => ({
  getPref: jest.fn(async () => null),
  setPref: (...a: unknown[]) => mockSetPref(...(a as [])),
}))

const mockRun = jest.fn()
const mockStop = jest.fn()
const mockClose = jest.fn()
let mockRunState: SelectionRunState = { status: "idle" }
jest.mock("@/hooks/chat/use-selection-action-run", () => ({
  useSelectionActionRun: () => ({
    state: mockRunState,
    run: mockRun,
    stop: mockStop,
    close: mockClose,
  }),
}))

// Radix's radio group does not route a jsdom click or Enter to `onValueChange`
// (the menu closes without selecting), so the menu is reduced to what this
// component relies on: items that report their value to the group.
jest.mock("@/components/ui/dropdown-menu", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  const Group = React.createContext<(value: string) => void>(() => undefined)
  const pass = ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
  return {
    DropdownMenu: pass,
    DropdownMenuTrigger: pass,
    DropdownMenuContent: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("div", { role: "menu" }, children),
    DropdownMenuLabel: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("div", null, children),
    DropdownMenuRadioGroup: ({
      children,
      onValueChange,
    }: {
      children?: React.ReactNode
      onValueChange: (value: string) => void
    }) => React.createElement(Group.Provider, { value: onValueChange }, children),
    DropdownMenuRadioItem: function RadioItem({
      children,
      value,
    }: {
      children?: React.ReactNode
      value: string
    }) {
      const change = React.useContext(Group)
      return React.createElement(
        "button",
        {
          type: "button",
          role: "menuitemradio",
          "aria-checked": false,
          onClick: () => change(value),
        },
        children
      )
    },
  }
})

jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}))

const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    error: (...a: unknown[]) => toastError(...a),
    success: (...a: unknown[]) => toastSuccess(...a),
  },
}))

const copy = enChat.selection

/**
 * Put a real DOM selection over `node`'s text.
 *
 * jsdom implements Selection/Range well enough for the component's checks
 * (containment, collapsed, toString, intersectsNode). It has NO
 * `Range.getClientRects`, which the component guards for — throwing there would
 * abort a `selectionchange` listener over a button position.
 */
function selectText(node: Node) {
  const range = document.createRange()
  range.selectNodeContents(node)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  document.dispatchEvent(new Event("selectionchange"))
}

/** A transcript with two message rows and one non-message element. */
function transcript() {
  const host = document.createElement("div")
  host.innerHTML = `
    <div data-msg-id="m1"><p>the question about caching</p></div>
    <div data-msg-id="m2"><p>keep the cache warm between deploys</p></div>
    <div data-testid="divider">unread messages below</div>
  `
  document.body.appendChild(host)
  const ref = createRef<HTMLElement>()
  ;(ref as { current: HTMLElement | null }).current = host
  const row = (id: string) => host.querySelector(`[data-msg-id="${id}"] p`)!
  return { host, ref, row }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockRunState = { status: "idle" }
  mockCreate.mockResolvedValue({ id: "aside-1", title: "quoted" })
  mockBuildExcerpt.mockImplementation(async (input: { text: string }) => ({
    kind: "entity",
    entityKind: "message",
    entityId: "main-1#m2",
    title: input.text,
    snapshot: input.text,
    comment: "",
    capturedAt: 1,
    excerpt: { derivation: "quote", quote: input.text },
  }))
  window.getSelection()?.removeAllRanges()
  document.body.innerHTML = ""
  act(() => useChatStore.getState().clear())
  useComposerIntentStore.setState({ pendingBySession: {} })
})

describe("useTranscriptSelection", () => {
  it("reports the selection and the message it was made in", () => {
    const { ref, row } = transcript()
    const { result } = renderHook(() => useTranscriptSelection(ref))
    act(() => selectText(row("m2")))
    expect(result.current).toMatchObject({
      text: "keep the cache warm between deploys",
      messageIds: ["m2"],
    })
  })

  it("names every message a selection runs across, in order", () => {
    const { host, ref, row } = transcript()
    const range = document.createRange()
    range.setStart(row("m1").firstChild!, 4)
    range.setEnd(row("m2").firstChild!, 8)
    const { result } = renderHook(() => useTranscriptSelection(ref))
    act(() => {
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      document.dispatchEvent(new Event("selectionchange"))
    })
    expect(result.current?.messageIds).toEqual(["m1", "m2"])
    expect(messageRowsInRange(host, range).map((row) => row.dataset.msgId)).toEqual(["m1", "m2"])
  })

  it("ignores a selection outside the container", () => {
    const { ref } = transcript()
    const outside = document.createElement("div")
    outside.textContent = "the composer, not a message"
    document.body.appendChild(outside)
    const { result } = renderHook(() => useTranscriptSelection(ref))
    act(() => selectText(outside))
    expect(result.current).toBeNull()
  })

  it("ignores a selection too short to be deliberate", () => {
    const { host, ref } = transcript()
    host.textContent = "a"
    const { result } = renderHook(() => useTranscriptSelection(ref))
    act(() => selectText(host))
    expect(result.current).toBeNull()
  })

  // The three-character floor refused everyday two-character words.
  it.each(["AI", "变量"])("accepts the two-character word %s", (word) => {
    const { host, ref } = transcript()
    host.textContent = word
    const { result } = renderHook(() => useTranscriptSelection(ref))
    act(() => selectText(host))
    expect(result.current?.text).toBe(word)
  })

  // A drag reports every pointer move; each read walks the rows (ST89).
  it("reads once at once and then at most once a frame, ending on the last selection", () => {
    const frames: FrameRequestCallback[] = []
    const raf = jest
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => frames.push(callback))
    try {
      const { host, ref, row } = transcript()
      const { result } = renderHook(() => useTranscriptSelection(ref))
      const reads = jest.spyOn(host, "querySelectorAll")
      act(() => {
        selectText(row("m1"))
        for (let i = 0; i < 20; i += 1) selectText(row("m2"))
      })
      expect(result.current?.messageIds).toEqual(["m1"])
      act(() => frames.shift()!(0))
      expect(result.current?.messageIds).toEqual(["m2"])
      const rowReads = () =>
        reads.mock.calls.filter(([selector]) => selector === "[data-msg-id]").length
      expect(rowReads()).toBe(2)
      // Nothing changed since: the next frame reads nothing and asks for no other.
      act(() => frames.shift()!(0))
      expect(rowReads()).toBe(2)
      expect(frames).toHaveLength(0)
    } finally {
      raf.mockRestore()
    }
  })
})

describe("messageRowsInRange", () => {
  it("keeps the outermost of nested rows, comparing each row once", () => {
    const host = document.createElement("div")
    for (let i = 0; i < 200; i += 1) {
      const row = document.createElement("div")
      row.dataset.msgId = `m${i}`
      row.innerHTML = `<div data-msg-id="m${i}"><p>text ${i}</p></div>`
      host.append(row)
    }
    const range = document.createRange()
    range.selectNodeContents(host)
    const contains = jest.spyOn(Node.prototype, "contains")
    try {
      const rows = messageRowsInRange(host, range)
      expect(rows).toHaveLength(200)
      expect(rows.every((row) => row.parentElement === host)).toBe(true)
      // Quadratic before: every row against every other.
      expect(contains.mock.calls.length).toBeLessThanOrEqual(400)
    } finally {
      contains.mockRestore()
    }
  })
})

describe("MessageSelectionToolbar", () => {
  function renderToolbar(props: { allowAside?: boolean } = {}) {
    const parts = transcript()
    const view = render(
      <MessageSelectionToolbar sessionId="main-1" containerRef={parts.ref} {...props} />
    )
    return { ...parts, ...view }
  }

  it("stays hidden until something is selected", () => {
    renderToolbar()
    expect(screen.queryByTestId("message-selection-toolbar")).not.toBeInTheDocument()
  })

  it("offers every action for a selection in a message", async () => {
    const { row } = renderToolbar()
    act(() => selectText(row("m2")))
    const toolbar = await screen.findByRole("toolbar", { name: copy.toolbarLabel })
    for (const name of [copy.reference, copy.askInAside, copy.summarize, copy.explain]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument()
    }
    expect(toolbar).toBeInTheDocument()
  })

  it("stages the selection as a chip in this conversation's composer", async () => {
    const { row } = renderToolbar()
    act(() => selectText(row("m2")))
    fireEvent.click(await screen.findByRole("button", { name: copy.reference }))

    await waitFor(() =>
      expect(mockBuildExcerpt).toHaveBeenCalledWith({
        sessionId: "main-1",
        messageIds: ["m2"],
        text: "keep the cache warm between deploys",
        excerpt: { derivation: "quote", quote: "keep the cache warm between deploys" },
      })
    )
    await waitFor(() =>
      expect(useChatStore.getState().sessions["main-1"]?.contextSelections).toHaveLength(1)
    )
    expect(toastSuccess).toHaveBeenCalled()
    expect(window.getSelection()?.isCollapsed).toBe(true)
  })

  it("says so when the reference could not be built", async () => {
    mockBuildExcerpt.mockResolvedValueOnce(null)
    const { row } = renderToolbar()
    act(() => selectText(row("m2")))
    fireEvent.click(await screen.findByRole("button", { name: copy.reference }))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(copy.referenceError))
  })

  it("cannot reference text that is not in any message", async () => {
    const { host } = renderToolbar()
    act(() => selectText(host.querySelector('[data-testid="divider"]')!))
    expect(await screen.findByRole("button", { name: copy.reference })).toBeDisabled()
  })

  // The quote used to be dispatched as an event before the aside's composer
  // mounted, so it reached no one. It is now a pending intent the composer
  // consumes once it hydrates.
  it("opens an aside and stages the quote for its composer to pick up", async () => {
    act(() => useChatStore.setState({ activeSessionId: "main-1" }))
    const { row } = renderToolbar()
    act(() => selectText(row("m2")))
    fireEvent.click(await screen.findByRole("button", { name: copy.askInAside }))

    await waitFor(() =>
      expect(mockCreate).toHaveBeenCalledWith(
        { kind: "session", sessionId: "main-1" },
        "keep the cache warm between deploys"
      )
    )
    await waitFor(() =>
      expect(useComposerIntentStore.getState().pendingBySession["aside-1"]).toMatchObject({
        prompt: "> keep the cache warm between deploys\n\n",
      })
    )
    expect(setSessionOverride).toHaveBeenCalledWith(expect.any(String), "aside-1")
    expect(revealSidechat).toHaveBeenCalled()
  })

  it("does not bring the dock forward for a pane that is not focused", async () => {
    act(() => useChatStore.setState({ activeSessionId: "someone-else" }))
    const { row } = renderToolbar()
    act(() => selectText(row("m2")))
    fireEvent.click(await screen.findByRole("button", { name: copy.askInAside }))
    await waitFor(() => expect(setSessionOverride).toHaveBeenCalled())
    expect(revealSidechat).not.toHaveBeenCalled()
  })

  it("offers no aside inside an aside", async () => {
    const { row } = renderToolbar({ allowAside: false })
    act(() => selectText(row("m2")))
    await screen.findByRole("button", { name: copy.reference })
    expect(screen.queryByRole("button", { name: copy.askInAside })).toBeNull()
  })

  it.each([
    ["summarize", copy.summarize],
    ["explain", copy.explain],
  ] as const)("runs %s on the selection", async (action, name) => {
    const { row } = renderToolbar()
    act(() => selectText(row("m2")))
    fireEvent.click(await screen.findByRole("button", { name }))
    expect(mockRun).toHaveBeenCalledWith({
      action,
      quote: "keep the cache warm between deploys",
      sessionId: "main-1",
      messageIds: ["m2"],
      // Only an explanation reads around the passage.
      ...(action === "explain"
        ? { position: { rendered: "keep the cache warm between deploys", offset: 0 } }
        : {}),
    })
  })

  it("translates into the chosen language and remembers the choice", async () => {
    const { row } = renderToolbar()
    act(() => selectText(row("m2")))
    expect(await screen.findByRole("button", { name: copy.chooseLanguage })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("menuitemradio", { name: enToolbar.languages.fr }))
    expect(mockSetPref).toHaveBeenCalledWith("selectionToolbar.translateLocale", "fr")
    expect(mockRun).toHaveBeenCalledWith(
      expect.objectContaining({ action: "translate", targetLocale: "fr" })
    )
  })

  it("stages a result under the text it was generated from, then closes the panel", async () => {
    const { row, rerender, ref } = renderToolbar()
    act(() => selectText(row("m2")))
    fireEvent.click(await screen.findByRole("button", { name: copy.summarize }))
    const request = mockRun.mock.calls[0]![0]
    mockRunState = { status: "done", request, text: "Warm caches, briefly.", parts: 1 }
    rerender(<MessageSelectionToolbar sessionId="main-1" containerRef={ref} />)

    fireEvent.click(await screen.findByTestId("message-selection-result-reference"))
    await waitFor(() =>
      expect(mockBuildExcerpt).toHaveBeenCalledWith({
        sessionId: "main-1",
        messageIds: ["m2"],
        text: "Warm caches, briefly.",
        excerpt: { derivation: "summary", quote: "keep the cache warm between deploys" },
      })
    )
    await waitFor(() => expect(mockClose).toHaveBeenCalled())
  })

  it("keeps the capsule out of the way of its own answer", async () => {
    const { row, rerender, ref } = renderToolbar()
    act(() => selectText(row("m2")))
    fireEvent.click(await screen.findByRole("button", { name: copy.explain }))
    const request = mockRun.mock.calls[0]![0]
    mockRunState = { status: "running", request, text: "", progress: null }
    rerender(<MessageSelectionToolbar sessionId="main-1" containerRef={ref} />)
    await screen.findByTestId("message-selection-result")
    expect(screen.queryByRole("toolbar", { name: copy.toolbarLabel })).toBeNull()
  })

  // Compared by their words, a second "cache" elsewhere counted as the same
  // selection and its capsule never showed (ST72).
  it("comes back for the same words selected somewhere else", async () => {
    const { row, rerender, ref } = renderToolbar()
    const pick = (id: string, from: number) => {
      const range = document.createRange()
      range.setStart(row(id).firstChild!, from)
      range.setEnd(row(id).firstChild!, from + 4)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      document.dispatchEvent(new Event("selectionchange"))
    }
    const text = (id: string) => row(id).textContent!
    act(() => pick("m1", text("m1").indexOf("cach")))
    fireEvent.click(await screen.findByRole("button", { name: copy.explain }))
    const request = mockRun.mock.calls[0]![0]
    mockRunState = { status: "done", request, text: "An answer.", parts: 1 }
    rerender(<MessageSelectionToolbar sessionId="main-1" containerRef={ref} />)
    await screen.findByTestId("message-selection-result")
    expect(screen.queryByRole("toolbar", { name: copy.toolbarLabel })).toBeNull()

    act(() => pick("m2", text("m2").indexOf("cach")))
    expect(await screen.findByRole("toolbar", { name: copy.toolbarLabel })).toBeInTheDocument()
    expect(screen.getByTestId("message-selection-result")).toBeInTheDocument()
  })

  // The pane keeps the toolbar mounted when it shows another conversation (ST73).
  it("ends the answer and the selection with their conversation", async () => {
    const { row, rerender, ref } = renderToolbar()
    act(() => selectText(row("m2")))
    fireEvent.click(await screen.findByRole("button", { name: copy.explain }))
    const request = mockRun.mock.calls[0]![0]
    mockRunState = { status: "done", request, text: "An answer.", parts: 1 }
    rerender(<MessageSelectionToolbar sessionId="main-1" containerRef={ref} />)
    await screen.findByTestId("message-selection-result")

    rerender(<MessageSelectionToolbar sessionId="main-2" containerRef={ref} />)
    await waitFor(() => expect(screen.queryByTestId("message-selection-result")).toBeNull())
    expect(screen.queryByRole("toolbar", { name: copy.toolbarLabel })).toBeNull()
  })

  it("disables Summarize, Explain, and Translate with a waiting notice while a touched reply is still streaming (#27)", async () => {
    const { row } = renderToolbar()
    row("m2").closest("[data-msg-id]")!.setAttribute("data-msg-streaming", "true")
    act(() => selectText(row("m2")))

    expect(await screen.findByTestId("message-selection-streaming-wait")).toHaveTextContent(
      copy.waitingForStream
    )
    expect(screen.getByRole("button", { name: copy.summarize })).toBeDisabled()
    expect(screen.getByRole("button", { name: copy.explain })).toBeDisabled()
    expect(screen.getByRole("button", { name: copy.translate })).toBeDisabled()
    expect(screen.getByRole("button", { name: copy.chooseLanguage })).toBeDisabled()
    // Reference still works on a streaming selection.
    expect(screen.getByRole("button", { name: copy.reference })).not.toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: copy.explain }))
    expect(mockRun).not.toHaveBeenCalled()

    // Once streaming completes and React removes `data-msg-streaming`, the
    // MutationObserver unlocks the actions without requiring re-selection (#27).
    act(() => {
      row("m2").closest("[data-msg-id]")!.removeAttribute("data-msg-streaming")
    })
    await waitFor(() =>
      expect(screen.getByRole("button", { name: copy.explain })).not.toBeDisabled()
    )
    expect(screen.queryByTestId("message-selection-streaming-wait")).toBeNull()
  })
})
