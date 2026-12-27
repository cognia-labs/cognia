/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, act, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const readMessageReferenceMock = jest.fn()
jest.mock("@/lib/chat/mentions/message-reference", () => {
  const actual = jest.requireActual("@/lib/chat/mentions/message-reference")
  return {
    ...actual,
    readMessageReference: (input: unknown) => readMessageReferenceMock(input),
  }
})
const toastErrorMock = jest.fn()
const toastInfoMock = jest.fn()
jest.mock("sonner", () => ({
  toast: { error: (m: string) => toastErrorMock(m), info: (m: string) => toastInfoMock(m) },
}))
const trackEventMock = jest.fn()
jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: (...a: unknown[]) => trackEventMock(...a),
}))

const refreshFreshnessMock = jest.fn()
jest.mock("@/lib/chat/mentions/selection-freshness", () => ({
  // Default-safe: most of this suite is about the chips, not about freshness,
  // and an unmocked call must resolve to "nothing changed" rather than
  // undefined.
  refreshSelectionFreshness: (s: readonly unknown[]) =>
    refreshFreshnessMock(s) ?? Promise.resolve({ selections: s, changed: false, unchecked: [] }),
}))
const snapshotMock = jest.fn()
const fingerprintMock = jest.fn()
jest.mock("@/lib/chat/mentions/entity-sources", () => {
  const actual = jest.requireActual("@/lib/chat/mentions/entity-sources")
  return {
    ...actual,
    getEntityMentionSource: () => ({
      entityKind: "memory",
      prefix: "memory:",
      snapshot: snapshotMock,
      fingerprint: fingerprintMock,
    }),
  }
})

const refreshExcerptMock = jest.fn()
jest.mock("@/lib/chat/selection/message-excerpt", () => ({
  refreshMessageExcerpt: (selection: unknown) => refreshExcerptMock(selection),
}))

const rebuildSetMock = jest.fn()
jest.mock("@/lib/chat/selection/message-set-reference", () => {
  const actual = jest.requireActual("@/lib/chat/selection/message-set-reference")
  return {
    ...actual,
    rebuildMessageSetReference: (selection: unknown) => rebuildSetMock(selection),
  }
})

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
  useFormatter: () => ({ dateTime: (value: Date) => value.toISOString() }),
}))

jest.mock("@/lib/files/download", () => ({ downloadFile: jest.fn() }))

import { ArtifactSelectionChips } from "./artifact-selection-chips"
import { ComposerSessionProvider } from "./composer-session-context"
import { useChatStore } from "@/stores/chat"
import { wrapUntrustedContent, wrapUntrustedRecord } from "@/lib/web/untrusted-content"
import { downloadFile } from "@/lib/files/download"

beforeEach(() => {
  act(() => useChatStore.getState().clear())
  jest.mocked(downloadFile).mockClear()
})

const sel = (over = {}) => ({
  kind: "artifact" as const,
  artifactId: "a1",
  title: "Snippet",
  snapshot: "const x = 1",
  comment: "rename",
  range: { startLine: 2, endLine: 4 },
  ...over,
})

describe("ArtifactSelectionChips", () => {
  it("renders nothing when there are no selections", () => {
    const { container } = render(<ArtifactSelectionChips />)
    expect(container.firstChild).toBeNull()
  })

  it("renders one chip per staged selection", () => {
    act(() => {
      useChatStore.getState().addContextSelection(sel({ title: "one" }))
      useChatStore
        .getState()
        .addContextSelection(sel({ title: "two", range: { startLine: 9, endLine: 9 } }))
    })
    render(<ArtifactSelectionChips />)
    expect(screen.getAllByTestId("artifact-selection-chip")).toHaveLength(2)
  })

  it("removes a chip via its remove button", () => {
    act(() => useChatStore.getState().addContextSelection(sel()))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByRole("button", { name: /removeSelectionAria/ }))
    expect(useChatStore.getState().contextSelections).toHaveLength(0)
  })

  it("marks the lead chip as the edit target and promotes another on click", () => {
    act(() => {
      useChatStore.getState().addContextSelection(sel({ title: "one", artifactId: "a1" }))
      useChatStore.getState().addContextSelection(sel({ title: "two", artifactId: "a2" }))
    })
    render(<ArtifactSelectionChips />)

    // Only the first selection becomes the send's edit target. Every chip used
    // to look identical, so the other artifact silently could never receive a
    // revision proposal — the drop was recorded in a `debug` log alone.
    const chips = screen.getAllByTestId("artifact-selection-chip")
    expect(chips[0]).toHaveAttribute("data-edit-target", "true")
    expect(chips[1]).not.toHaveAttribute("data-edit-target")

    fireEvent.click(screen.getByTestId("artifact-selection-promote"))

    expect(
      useChatStore
        .getState()
        .contextSelections.map((s) => (s.kind === "artifact" ? s.artifactId : s.kind))
    ).toEqual(["a2", "a1"])
  })

  it("shows no edit-target badge for a lone selection", () => {
    act(() => useChatStore.getState().addContextSelection(sel()))
    render(<ArtifactSelectionChips />)
    // With nothing to choose between, the badge is noise.
    expect(screen.getByTestId("artifact-selection-chip")).not.toHaveAttribute("data-edit-target")
  })

  // A revision proposal needs an artifact to diff against, so the other kinds
  // ride along as context only. Offering them the badge or the promote control
  // would promise a round trip that cannot happen.
  it("never offers the edit target to a non-artifact selection", () => {
    act(() => {
      useChatStore.getState().addContextSelection({
        kind: "file",
        relPath: "src/router.ts",
        title: "router.ts",
        snapshot: "export function route() {}",
        comment: "",
      })
      useChatStore.getState().addContextSelection(sel({ artifactId: "a1" }))
    })
    render(<ArtifactSelectionChips />)

    const chips = screen.getAllByTestId("artifact-selection-chip")
    expect(chips[0]).toHaveAttribute("data-selection-kind", "file")
    expect(chips[1]).toHaveAttribute("data-selection-kind", "artifact")
    // One artifact staged: unambiguous, so no badge on anything — and above all
    // the file chip (index 0) must not claim it.
    expect(chips[0]).not.toHaveAttribute("data-edit-target")
    expect(screen.queryByTestId("artifact-selection-promote")).toBeNull()
  })

  it("badges the first artifact even when a file chip is staged ahead of it", () => {
    act(() => {
      useChatStore.getState().addContextSelection({
        kind: "web",
        url: "https://example.com/docs",
        title: "Docs",
        snapshot: "…",
        comment: "",
      })
      useChatStore.getState().addContextSelection(sel({ artifactId: "a1" }))
      useChatStore.getState().addContextSelection(sel({ artifactId: "a2" }))
    })
    render(<ArtifactSelectionChips />)

    const chips = screen.getAllByTestId("artifact-selection-chip")
    expect(chips[0]).not.toHaveAttribute("data-edit-target")
    expect(chips[1]).toHaveAttribute("data-edit-target", "true")
    expect(chips[2]).not.toHaveAttribute("data-edit-target")
    // Only the trailing artifact can be promoted — the web chip cannot.
    expect(screen.getAllByTestId("artifact-selection-promote")).toHaveLength(1)
  })

  it("labels a whole-artifact reference as such instead of faking a line range", () => {
    // The dock tab's "reference in chat" stages lines 1..N, which rendered as
    // `(1-3)` and read like a hand-picked excerpt.
    act(() =>
      useChatStore
        .getState()
        .addContextSelection(sel({ snapshot: "a\nb\nc", range: { startLine: 1, endLine: 3 } }))
    )
    render(<ArtifactSelectionChips />)
    expect(screen.getByTestId("artifact-selection-chip")).toHaveTextContent(
      "selectionChipWholeLabel"
    )
  })

  it("labels a system selection with both source app and window title", () => {
    act(() =>
      useChatStore.getState().addContextSelection({
        kind: "external",
        candidateId: "candidate-1",
        sourceApp: "TextEdit",
        sourceTitle: "Draft",
        origin: "accessibility",
        truncated: false,
        title: "Draft",
        snapshot: "selected text",
        comment: "",
      })
    )
    render(<ArtifactSelectionChips />)
    expect(screen.getByTestId("artifact-selection-chip")).toHaveTextContent(
      "selectionChipExternalLabel"
    )
  })

  it("marks a truncated system selection in its chip", () => {
    act(() =>
      useChatStore.getState().addContextSelection({
        kind: "external",
        candidateId: "candidate-2",
        sourceApp: "TextEdit",
        sourceTitle: "Large draft",
        origin: "accessibility",
        truncated: true,
        title: "Large draft",
        snapshot: "selected text",
        comment: "",
      })
    )
    render(<ArtifactSelectionChips />)
    expect(screen.getByTestId("artifact-selection-chip")).toHaveTextContent(
      "selectionChipExternalTruncatedLabel"
    )
  })

  it.each([
    [{ generated: { by: "Cognia" }, truncated: true }, "selectionChipExternalGeneratedLabel"],
    [{ origin: "clipboard" as const }, "selectionChipExternalClipboardLabel"],
    [
      { origin: "clipboard" as const, truncated: true },
      "selectionChipExternalClipboardTruncatedLabel",
    ],
  ])("tells generated and copied text from a selection (%j)", (extra, label) => {
    act(() =>
      useChatStore.getState().addContextSelection({
        kind: "external",
        candidateId: "candidate-3",
        sourceApp: "TextEdit",
        origin: "accessibility",
        truncated: false,
        title: "Draft",
        snapshot: "text",
        comment: "",
        ...extra,
      })
    )
    render(<ArtifactSelectionChips />)
    expect(screen.getByTestId("artifact-selection-chip")).toHaveTextContent(label)
  })

  it("attributes a plugin selection to the plugin's own source label", () => {
    act(() =>
      useChatStore.getState().addContextSelection({
        kind: "plugin",
        pluginId: "cognia-repowiki",
        sourceLabel: "wiki page",
        title: "Plugin runtime",
        snapshot: "body",
        comment: "",
        ref: "wiki:repo#runtime",
      })
    )
    render(<ArtifactSelectionChips />)
    const chip = screen.getByTestId("artifact-selection-chip")
    expect(chip).toHaveAttribute("data-selection-kind", "plugin")
    expect(chip).toHaveTextContent("selectionChipPluginLabel")
  })

  it("labels a pinned desktop control, and a pinned window as a window", () => {
    const reference = {
      platform: "macos" as const,
      app: { pid: 42, name: "Mail" },
      window: { title: "Inbox" },
      isWindow: false,
      bounds: { x: 0, y: 0, width: 1, height: 1 },
      locator: "ael1:abc",
      fingerprint: "6f131ffc4056fe1b",
      capturedAt: 1,
    }
    act(() => {
      useChatStore.getState().addContextSelection({
        kind: "desktopElement",
        referenceId: "r1",
        reference,
        title: "Send — Mail",
        snapshot: "Kind: control",
        comment: "",
      })
      useChatStore.getState().addContextSelection({
        kind: "desktopElement",
        referenceId: "r2",
        reference: { ...reference, isWindow: true, locator: "ael1:win" },
        title: "Inbox — Mail",
        snapshot: "Kind: window",
        comment: "",
      })
    })
    render(<ArtifactSelectionChips />)
    const [control, window] = screen.getAllByTestId("artifact-selection-chip")
    expect(control).toHaveAttribute("data-selection-kind", "desktopElement")
    expect(control).toHaveTextContent('selectionChipDesktopElementLabel:{"title":"Send — Mail"}')
    expect(window).toHaveTextContent('selectionChipDesktopWindowLabel:{"title":"Inbox — Mail"}')
  })

  it("renders bare (no container) and falls back to the label when no comment", () => {
    act(() => useChatStore.getState().addContextSelection(sel({ comment: "" })))
    const { container } = render(<ArtifactSelectionChips bare />)
    // Bare mode renders chips directly without the padded wrapper div.
    expect(container.querySelector(".pt-2")).toBeNull()
    expect(screen.getByTestId("artifact-selection-chip")).toBeInTheDocument()
  })

  it("stages the pane's OWN selections, and removes by an index into them", () => {
    // `remove` takes an INDEX, so reading a different slice than the one being
    // written dropped whichever selection happened to sit at that index in the
    // other conversation.
    act(() => {
      useChatStore.getState().setActiveSession("ses_focused")
      useChatStore.getState().addContextSelection(sel({ title: "Focused only" }))
      useChatStore
        .getState()
        .addContextSelection(sel({ title: "Background A", artifactId: "bg-a" }), "ses_background")
      useChatStore
        .getState()
        .addContextSelection(sel({ title: "Background B", artifactId: "bg-b" }), "ses_background")
    })

    render(
      <ComposerSessionProvider value="ses_background">
        <ArtifactSelectionChips />
      </ComposerSessionProvider>
    )
    const chips = screen.getAllByTestId("artifact-selection-chip")
    expect(chips).toHaveLength(2)

    fireEvent.click(screen.getByRole("button", { name: /removeSelectionAria.*Background A/ }))
    const state = useChatStore.getState()
    expect(state.sessions["ses_background"]?.contextSelections.map((c) => c.title)).toEqual([
      "Background B",
    ])
    expect(state.contextSelections.map((c) => c.title)).toEqual(["Focused only"])
  })
})

describe("entity chips", () => {
  const entity = (over = {}) => ({
    kind: "entity" as const,
    entityKind: "issue" as const,
    entityId: "iss_1",
    title: "Fix the broker race",
    subtitle: "COG-14 · in_progress",
    snapshot: "body",
    comment: "",
    capturedAt: 1_000,
    ...over,
  })

  it("labels the chip with the localized kind noun and the record's own title", () => {
    act(() => useChatStore.getState().addContextSelection(entity()))
    render(
      <ComposerSessionProvider value={null}>
        <ArtifactSelectionChips />
      </ComposerSessionProvider>
    )
    // The kind is translated; the title is the user's own text and is not.
    expect(screen.getByText(/selectionChipEntityLabel/)).toHaveTextContent("Fix the broker race")
    expect(screen.getByText(/selectionChipEntityLabel/)).toHaveTextContent("issue")
  })

  it("renders one chip per referenced record", () => {
    act(() => {
      useChatStore.getState().addContextSelection(entity())
      useChatStore
        .getState()
        .addContextSelection(
          entity({ entityKind: "memory", entityId: "m1", title: "Prefers pnpm" })
        )
    })
    render(
      <ComposerSessionProvider value={null}>
        <ArtifactSelectionChips />
      </ComposerSessionProvider>
    )
    expect(screen.getAllByText(/selectionChipEntityLabel/)).toHaveLength(2)
  })

  it("keeps two records of different kinds apart even when their ids collide", () => {
    // The React key is `entity:<kind>:<id>` — ids are only unique within a kind.
    act(() => {
      useChatStore.getState().addContextSelection(entity({ entityKind: "issue", entityId: "x" }))
      useChatStore.getState().addContextSelection(entity({ entityKind: "plan", entityId: "x" }))
    })
    render(
      <ComposerSessionProvider value={null}>
        <ArtifactSelectionChips />
      </ComposerSessionProvider>
    )
    expect(screen.getAllByText(/selectionChipEntityLabel/)).toHaveLength(2)
  })

  it("never claims an entity chip is the artifact edit target", () => {
    // Only an artifact can receive a revision proposal; a staged record has
    // nothing for the hunks to diff against.
    act(() => {
      useChatStore.getState().addContextSelection(entity())
      useChatStore.getState().addContextSelection(sel())
      useChatStore.getState().addContextSelection(sel({ artifactId: "a2" }))
    })
    render(
      <ComposerSessionProvider value={null}>
        <ArtifactSelectionChips />
      </ComposerSessionProvider>
    )
    const badges = screen.getAllByText(/editTargetBadge/)
    expect(badges).toHaveLength(1)
  })
})

describe("message span control", () => {
  const msgSel = (over = {}) => ({
    kind: "entity" as const,
    entityKind: "message" as const,
    entityId: "s1#m1",
    capturedAt: 1_000,
    title: "Restacking",
    snapshot: "assistant: run /stack restack",
    comment: "",
    ...over,
  })

  beforeEach(() => {
    readMessageReferenceMock.mockReset()
    toastErrorMock.mockReset()
    toastInfoMock.mockReset()
    readMessageReferenceMock.mockResolvedValue({
      text: "user: before\n\nassistant: anchor\n\nuser: after",
      span: { before: 1, after: 1 },
      fingerprint: "w1",
    })
  })

  // Only a message reference has neighbours to reach for.
  it("offers the control on a message chip and on nothing else", () => {
    act(() => {
      useChatStore.getState().addContextSelection(msgSel())
      useChatStore
        .getState()
        .addContextSelection(msgSel({ entityKind: "memory", entityId: "mem1" }))
    })
    render(<ArtifactSelectionChips />)
    expect(screen.getAllByTestId("context-selection-widen")).toHaveLength(1)
  })

  it("widens both sides by one and re-reads the body", async () => {
    act(() => useChatStore.getState().addContextSelection(msgSel()))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-widen"))
    await waitFor(() =>
      expect(useChatStore.getState().contextSelections[0].span).toEqual({ before: 1, after: 1 })
    )
    expect(readMessageReferenceMock).toHaveBeenCalledWith({
      sessionId: "s1",
      messageId: "m1",
      span: { before: 1, after: 1 },
    })
    expect(useChatStore.getState().contextSelections[0].snapshot).toContain("assistant: anchor")
    // The version is of the turns the body now holds, read with it.
    expect(
      (useChatStore.getState().contextSelections[0] as { fingerprint?: string }).fingerprint
    ).toBe("w1")
  })

  // B03: the label counts what the body holds. A conversation that ends after
  // the anchor reaches one side only, and the chip says so.
  it("records the span the body actually reaches", async () => {
    readMessageReferenceMock.mockResolvedValue({
      text: "user: before\n\nassistant: anchor",
      span: { before: 1, after: 0 },
      fingerprint: "w1",
    })
    act(() => useChatStore.getState().addContextSelection(msgSel()))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-widen"))
    await waitFor(() =>
      expect(useChatStore.getState().contextSelections[0].span).toEqual({ before: 1, after: 0 })
    )
  })

  it("leaves the chip as it is and says why when no further turn can join", async () => {
    readMessageReferenceMock.mockResolvedValue({
      text: "assistant: anchor",
      span: { before: 0, after: 0 },
      fingerprint: "w0",
    })
    act(() => useChatStore.getState().addContextSelection(msgSel()))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-widen"))
    await waitFor(() => expect(toastInfoMock).toHaveBeenCalledWith("selectionSpanLimit"))
    expect(useChatStore.getState().contextSelections[0].span).toBeUndefined()
    expect(useChatStore.getState().contextSelections[0].snapshot).toBe(
      "assistant: run /stack restack"
    )
  })

  // A body carrying someone else's tool output must keep its preamble when it
  // is rebuilt, not only when it is first staged.
  it("re-wraps the widened body as untrusted content", async () => {
    act(() => useChatStore.getState().addContextSelection(msgSel()))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-widen"))
    await waitFor(() =>
      expect(useChatStore.getState().contextSelections[0].snapshot).not.toBe(
        "user: before\n\nassistant: anchor\n\nuser: after"
      )
    )
    expect(useChatStore.getState().contextSelections[0].snapshot).toContain("[Untrusted content")
  })

  it("stops offering the control once the span is at its ceiling", () => {
    act(() =>
      useChatStore.getState().addContextSelection(msgSel({ span: { before: 10, after: 10 } }))
    )
    render(<ArtifactSelectionChips />)
    expect(screen.queryByTestId("context-selection-widen")).toBeNull()
  })

  // A chip that silently kept its old, narrower body while claiming a wider
  // span is the failure this guards.
  it("says so and leaves the chip alone when the message is gone", async () => {
    readMessageReferenceMock.mockResolvedValue(null)
    act(() => useChatStore.getState().addContextSelection(msgSel()))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-widen"))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    expect(useChatStore.getState().contextSelections[0].span).toBeUndefined()
    expect(useChatStore.getState().contextSelections[0].snapshot).toBe(
      "assistant: run /stack restack"
    )
  })

  it("counts the turns in the label once widened", () => {
    act(() =>
      useChatStore.getState().addContextSelection(msgSel({ span: { before: 2, after: 1 } }))
    )
    render(<ArtifactSelectionChips />)
    expect(screen.getByTestId("artifact-selection-chip").textContent).toContain(
      "selectionChipMessageSpanLabel"
    )
    expect(screen.getByTestId("artifact-selection-chip").textContent).toContain('"count":4')
  })
})

describe("stale snapshots", () => {
  const staleSel = (over = {}) => ({
    kind: "entity" as const,
    entityKind: "memory" as const,
    entityId: "mem1",
    title: "Prefers pnpm",
    snapshot: "the approved body",
    comment: "",
    capturedAt: 1_000,
    fingerprint: "v1",
    ...over,
  })

  beforeEach(() => {
    refreshFreshnessMock
      .mockReset()
      .mockResolvedValue({ selections: [], changed: false, unchecked: [] })
    snapshotMock.mockReset().mockResolvedValue("fresh body")
    fingerprintMock.mockReset().mockResolvedValue("v2")
    toastErrorMock.mockReset()
  })

  it("shows no refresh control on a chip that still matches", () => {
    act(() => useChatStore.getState().addContextSelection(staleSel()))
    render(<ArtifactSelectionChips />)
    expect(screen.queryByTestId("context-selection-refresh")).toBeNull()
  })

  it("offers a refresh control once the chip is marked stale", () => {
    act(() => useChatStore.getState().addContextSelection(staleSel({ stale: true })))
    render(<ArtifactSelectionChips />)
    expect(screen.getByTestId("context-selection-refresh")).toBeInTheDocument()
    expect(screen.getByTestId("artifact-selection-chip")).toHaveAttribute("data-stale", "true")
  })

  // Two moments a chip can go stale without this pane hearing about it: the
  // record was edited in another window, or on another surface of this one.
  it("re-checks on mount and again when the window regains focus", async () => {
    act(() => useChatStore.getState().addContextSelection(staleSel()))
    render(<ArtifactSelectionChips />)
    await waitFor(() => expect(refreshFreshnessMock).toHaveBeenCalledTimes(1))
    act(() => {
      window.dispatchEvent(new Event("focus"))
    })
    await waitFor(() => expect(refreshFreshnessMock).toHaveBeenCalledTimes(2))
  })

  it("writes back only the selections whose staleness actually flipped", async () => {
    act(() => useChatStore.getState().addContextSelection(staleSel()))
    const staged = useChatStore.getState().contextSelections
    refreshFreshnessMock.mockResolvedValue({
      selections: [{ ...staged[0], stale: true }],
      changed: true,
      unchecked: [],
    })
    render(<ArtifactSelectionChips />)
    await waitFor(() =>
      expect((useChatStore.getState().contextSelections[0] as { stale?: boolean }).stale).toBe(true)
    )
  })

  // The badge is a render product; the event is emitted where the stale flag is
  // written so it fires once per transition, not once per render or per focus.
  it("emits chat.reference.stale_shown once per stale transition", async () => {
    act(() => useChatStore.getState().addContextSelection(staleSel()))
    const staged = useChatStore.getState().contextSelections
    refreshFreshnessMock.mockResolvedValue({
      selections: [{ ...staged[0], stale: true }],
      changed: true,
      unchecked: [],
    })
    render(<ArtifactSelectionChips />)
    await waitFor(() =>
      expect(trackEventMock).toHaveBeenCalledWith("chat.reference.stale_shown", {
        entityKind: "memory",
      })
    )
    expect(trackEventMock).toHaveBeenCalledTimes(1)

    // A second check that keeps it stale is not a new showing.
    act(() => {
      window.dispatchEvent(new Event("focus"))
    })
    await waitFor(() => expect(refreshFreshnessMock).toHaveBeenCalledTimes(2))
    expect(trackEventMock).toHaveBeenCalledTimes(1)
  })

  it("does not emit stale_shown for a chip that was already stale", async () => {
    act(() => useChatStore.getState().addContextSelection(staleSel({ stale: true })))
    const staged = useChatStore.getState().contextSelections
    refreshFreshnessMock.mockResolvedValue({ selections: staged, changed: false })
    render(<ArtifactSelectionChips />)
    await waitFor(() => expect(refreshFreshnessMock).toHaveBeenCalledTimes(1))
    expect(trackEventMock).not.toHaveBeenCalledWith("chat.reference.stale_shown", expect.anything())
  })

  it("re-reads the body and the fingerprint when refresh is clicked", async () => {
    act(() => useChatStore.getState().addContextSelection(staleSel({ stale: true })))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-refresh"))
    await waitFor(() =>
      expect(useChatStore.getState().contextSelections[0].snapshot).toContain("fresh body")
    )
    const next = useChatStore.getState().contextSelections[0] as {
      fingerprint?: string
      stale?: boolean
    }
    expect(next.fingerprint).toBe("v2")
    expect(next.stale).toBeUndefined()
  })

  // Not a property of the source, so not the source's to discard.
  it("keeps the user's comment across a refresh", async () => {
    act(() =>
      useChatStore.getState().addContextSelection(staleSel({ stale: true, comment: "check this" }))
    )
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-refresh"))
    await waitFor(() =>
      expect(useChatStore.getState().contextSelections[0].snapshot).toContain("fresh body")
    )
    expect(useChatStore.getState().contextSelections[0].comment).toBe("check this")
  })

  // B05: the version is read before the body, so an edit landing between the
  // two can only make the chip read stale — never pair the old body with the
  // new version.
  it("reads the version before the body", async () => {
    const order: string[] = []
    fingerprintMock.mockReset().mockImplementation(async () => {
      order.push("fingerprint")
      return "v2"
    })
    snapshotMock.mockReset().mockImplementation(async () => {
      order.push("snapshot")
      return "fresh body"
    })
    act(() => useChatStore.getState().addContextSelection(staleSel({ stale: true })))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-refresh"))
    await waitFor(() =>
      expect(useChatStore.getState().contextSelections[0].snapshot).toContain("fresh body")
    )
    expect(order).toEqual(["fingerprint", "snapshot"])
  })

  // `source.snapshot` knows nothing about spans; refreshing through it narrowed
  // a widened chip back to one message while the label still said N turns.
  it("re-reads a widened message reference at its span", async () => {
    readMessageReferenceMock.mockReset().mockResolvedValue({
      text: "user: a\n\nassistant: b",
      span: { before: 1, after: 0 },
      fingerprint: "w2",
    })
    act(() =>
      useChatStore.getState().addContextSelection(
        staleSel({
          entityKind: "message",
          entityId: "s1#m1",
          stale: true,
          span: { before: 1, after: 0 },
          sourceSessionId: "s1",
          comment: "keep",
        })
      )
    )
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-refresh"))
    await waitFor(() =>
      expect(readMessageReferenceMock).toHaveBeenCalledWith({
        sessionId: "s1",
        messageId: "m1",
        span: { before: 1, after: 0 },
      })
    )
    await waitFor(() =>
      expect(useChatStore.getState().contextSelections[0].snapshot).toContain("assistant: b")
    )
    expect(snapshotMock).not.toHaveBeenCalled()
    const next = useChatStore.getState().contextSelections[0] as {
      sourceSessionId?: string
      fingerprint?: string
      stale?: boolean
    }
    expect(next.sourceSessionId).toBe("s1")
    expect(next.fingerprint).toBe("w2")
    expect(next.stale).toBeUndefined()
    expect(useChatStore.getState().contextSelections[0].comment).toBe("keep")
    expect(useChatStore.getState().contextSelections[0].span).toEqual({ before: 1, after: 0 })
  })

  // Gone, not merely changed. Leaving the old body and saying so beats
  // replacing it with nothing.
  it("keeps the existing copy when the record can no longer be read", async () => {
    snapshotMock.mockResolvedValue(null)
    act(() => useChatStore.getState().addContextSelection(staleSel({ stale: true })))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-refresh"))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    expect(useChatStore.getState().contextSelections[0].snapshot).toBe("the approved body")
  })
})

// D05: a copy that could not be checked against its record must not look like
// one that was.
describe("unverified snapshots", () => {
  const memory = (over = {}) => ({
    kind: "entity" as const,
    entityKind: "memory" as const,
    entityId: "mem1",
    title: "Prefers pnpm",
    snapshot: "the checked body",
    comment: "",
    capturedAt: Date.UTC(2026, 11, 13, 8, 30),
    fingerprint: "v1",
    ...over,
  })

  beforeEach(() => {
    refreshFreshnessMock
      .mockReset()
      .mockResolvedValue({ selections: [], changed: false, unchecked: [] })
    snapshotMock.mockReset().mockResolvedValue("fresh body")
    fingerprintMock.mockReset().mockResolvedValue("v2")
    toastErrorMock.mockReset()
  })

  it("shows nothing on a chip whose version was checked", async () => {
    act(() => useChatStore.getState().addContextSelection(memory()))
    render(<ArtifactSelectionChips />)
    await waitFor(() => expect(refreshFreshnessMock).toHaveBeenCalled())
    expect(screen.queryByTestId("context-selection-unverified")).toBeNull()
    expect(screen.queryByTestId("context-selection-refresh")).toBeNull()
  })

  it("marks a chip with no version as unverified, says when it was taken, and offers a re-check", () => {
    act(() => useChatStore.getState().addContextSelection(memory({ fingerprint: undefined })))
    render(<ArtifactSelectionChips />)
    expect(screen.getByTestId("context-selection-unverified")).toHaveTextContent(
      "selectionUnverifiedBadge"
    )
    const chip = screen.getByTestId("artifact-selection-chip")
    expect(chip).toHaveAttribute("data-unverified", "true")
    expect(chip.getAttribute("title")).toContain("selectionUnverifiedHint")
    expect(chip.getAttribute("title")).toContain("2026-12-13T08:30:00.000Z")
    expect(screen.getByTestId("context-selection-refresh")).toHaveAttribute(
      "title",
      "recheckSelectionHint"
    )
  })

  it("marks a chip whose last check could not run as unverified", async () => {
    act(() => useChatStore.getState().addContextSelection(memory()))
    const staged = useChatStore.getState().contextSelections
    refreshFreshnessMock.mockResolvedValue({
      selections: staged,
      changed: false,
      unchecked: [staged[0]],
    })
    render(<ArtifactSelectionChips />)
    expect(await screen.findByTestId("context-selection-unverified")).toBeInTheDocument()
  })

  it("keeps the checked copy when a refresh can only read one it cannot check", async () => {
    // The version read fails (the host is out of reach): the body that comes
    // back cannot vouch for the record.
    fingerprintMock.mockRejectedValue(new Error("host unreachable"))
    act(() => useChatStore.getState().addContextSelection(memory({ stale: true })))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-refresh"))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        expect.stringContaining("selectionRefreshUnverified")
      )
    )
    const kept = useChatStore.getState().contextSelections[0] as {
      snapshot: string
      fingerprint?: string
    }
    expect(kept.snapshot).toBe("the checked body")
    expect(kept.fingerprint).toBe("v1")
  })

  it("drops the mark once a re-check reads a checked copy", async () => {
    act(() => useChatStore.getState().addContextSelection(memory()))
    const staged = useChatStore.getState().contextSelections
    refreshFreshnessMock.mockResolvedValueOnce({
      selections: staged,
      changed: false,
      unchecked: [staged[0]],
    })
    render(<ArtifactSelectionChips />)
    fireEvent.click(await screen.findByTestId("context-selection-refresh"))
    await waitFor(() =>
      expect(useChatStore.getState().contextSelections[0].snapshot).toContain("fresh body")
    )
    expect(screen.queryByTestId("context-selection-unverified")).toBeNull()
  })

  it("names when an entity copy was taken in its preview", async () => {
    act(() => useChatStore.getState().addContextSelection(memory()))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByRole("button", { name: /previewSelectionAria/ }))
    expect(
      await screen.findByText(/selectionCapturedAt:\{"time":"2026-12-13T08:30:00.000Z"\}/)
    ).toBeInTheDocument()
  })
})

describe("excerpt chips", () => {
  const excerptSel = (over = {}) => ({
    kind: "entity" as const,
    entityKind: "message" as const,
    entityId: "s1#m1",
    title: "Keep the cache warm.",
    snapshot: "Keep the cache warm.",
    comment: "",
    capturedAt: 1_000,
    fingerprint: "v1",
    href: "/?session=s1&message=m1",
    sourceSessionId: "s1",
    excerpt: { derivation: "quote" as const, quote: "Keep the cache warm." },
    ...over,
  })

  beforeEach(() => {
    refreshFreshnessMock.mockReset().mockResolvedValue({ selections: [], changed: false })
    snapshotMock.mockReset().mockResolvedValue("the whole message")
    refreshExcerptMock.mockReset()
    toastErrorMock.mockReset()
  })

  it("says what was selected and what the body is", () => {
    act(() =>
      useChatStore.getState().addContextSelection(
        excerptSel({
          snapshot: "A summary.",
          excerpt: { derivation: "summary", quote: "Keep the cache warm." },
        })
      )
    )
    render(<ArtifactSelectionChips />)
    expect(screen.getByTestId("artifact-selection-chip")).toHaveTextContent(
      'selectionChipExcerptLabel:{"derivation":"summary","title":"Keep the cache warm."}'
    )
  })

  it("opens the complete summary without changing or removing its reference", async () => {
    const summary = "Full summary body.\nA second paragraph beyond the chip title."
    act(() =>
      useChatStore.getState().addContextSelection(
        excerptSel({
          snapshot: summary,
          excerpt: { derivation: "summary", quote: "Original text" },
        })
      )
    )
    render(<ArtifactSelectionChips />)
    const user = userEvent.setup()
    const trigger = screen.getByRole("button", { name: /previewSelectionAria/ })
    await user.click(trigger)
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveClass("h-[min(85dvh,720px)]", "w-[min(94vw,1200px)]", "gap-0", "p-0")
    expect(within(dialog).getByRole("heading")).toHaveFocus()
    expect(within(dialog).getByText(/Full summary body/)).toHaveTextContent("A second paragraph")
    expect(useChatStore.getState().contextSelections[0].snapshot).toBe(summary)
    await user.tab()
    const toolbar = within(dialog).getByRole("toolbar", { name: "previewToolbarAria" })
    expect(within(toolbar).getByRole("button", { name: "copy" })).toHaveFocus()
    await user.tab()
    expect(within(toolbar).getByRole("button", { name: "download" })).toHaveFocus()
    await user.tab()
    expect(within(toolbar).getByRole("button", { name: "close" })).toHaveFocus()
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(useChatStore.getState().contextSelections).toHaveLength(1)
    expect(trigger).toHaveFocus()
  })

  it.each([wrapUntrustedRecord, wrapUntrustedContent])(
    "previews only the summary body and preserves its model wrapper",
    async (wrap) => {
      const summary = "The actual summary.\nKeep this second line exactly."
      const snapshot = wrap(summary)
      act(() =>
        useChatStore
          .getState()
          .addContextSelection(
            excerptSel({ snapshot, excerpt: { derivation: "summary", quote: "Original text" } })
          )
      )
      render(<ArtifactSelectionChips />)
      const user = userEvent.setup()
      const writeText = jest.spyOn(navigator.clipboard, "writeText")
      await user.click(screen.getByRole("button", { name: /previewSelectionAria/ }))
      const dialog = screen.getByRole("dialog")
      expect(within(dialog).getByText(/The actual summary/).textContent).toBe(summary)
      expect(within(dialog).queryByText(/Untrusted.*content below/)).not.toBeInTheDocument()
      const toolbar = within(dialog).getByRole("toolbar", { name: "previewToolbarAria" })
      await user.click(within(toolbar).getByRole("button", { name: "copy" }))
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(summary))
      expect(within(toolbar).getByRole("button", { name: "copied" })).toBeInTheDocument()
      await user.click(within(toolbar).getByRole("button", { name: "download" }))
      expect(downloadFile).toHaveBeenLastCalledWith(
        "Keep the cache warm.txt",
        summary,
        "text/plain;charset=utf-8"
      )
      expect(useChatStore.getState().contextSelections[0].snapshot).toBe(snapshot)
      await user.click(within(toolbar).getByRole("button", { name: "close" }))
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    }
  )

  it("counts the messages a selection runs across", () => {
    act(() =>
      useChatStore.getState().addContextSelection(
        excerptSel({
          members: [
            { entityId: "s1#m1", title: "a" },
            { entityId: "s1#m2", title: "b" },
          ],
        })
      )
    )
    render(<ArtifactSelectionChips />)
    expect(screen.getByTestId("artifact-selection-chip")).toHaveTextContent(
      'selectionChipExcerptAcrossLabel:{"derivation":"quote","title":"Keep the cache warm.","count":2}'
    )
  })

  // A span counts whole turns; an excerpt is text inside one.
  it("offers no span control", () => {
    act(() => useChatStore.getState().addContextSelection(excerptSel()))
    render(<ArtifactSelectionChips />)
    expect(screen.queryByTestId("context-selection-widen")).toBeNull()
  })

  it("refreshes by re-locating the selection, never by re-reading the whole message", async () => {
    const current = excerptSel({ fingerprint: "v2" })
    refreshExcerptMock.mockResolvedValue({ kind: "current", selection: current })
    act(() => useChatStore.getState().addContextSelection(excerptSel({ stale: true })))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-refresh"))
    await waitFor(() =>
      expect(useChatStore.getState().contextSelections[0]).toMatchObject({ fingerprint: "v2" })
    )
    expect(snapshotMock).not.toHaveBeenCalled()
    expect(useChatStore.getState().contextSelections[0]).not.toHaveProperty("stale")
    expect(useChatStore.getState().contextSelections[0].snapshot).toBe("Keep the cache warm.")
  })

  it("says so and keeps the chip marked when the message no longer says it", async () => {
    refreshExcerptMock.mockResolvedValue({ kind: "changed" })
    act(() => useChatStore.getState().addContextSelection(excerptSel({ stale: true })))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-refresh"))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("selectionExcerptChanged"))
    expect(useChatStore.getState().contextSelections[0]).toMatchObject({ stale: true })
  })

  it("says the message is unavailable when it is gone", async () => {
    refreshExcerptMock.mockResolvedValue({ kind: "gone" })
    act(() => useChatStore.getState().addContextSelection(excerptSel({ stale: true })))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-refresh"))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        'selectionRefreshUnavailable:{"title":"Keep the cache warm."}'
      )
    )
  })
})

describe("combined message chips", () => {
  const members = [
    { entityId: "s1#m1", title: "user: Why is CI red?", href: "/?session=s1&message=m1" },
    { entityId: "s1#m2", title: "assistant: Lint fails.", href: "/?session=s1&message=m2" },
    { entityId: "s1#m3", title: "user: Fix it.", href: "/?session=s1&message=m3" },
  ]
  const setBody = wrapUntrustedRecord(
    [
      "1. user — /?session=s1&message=m1\nWhy is CI red?",
      "2. assistant — /?session=s1&message=m2\nLint fails.",
      "3. user — /?session=s1&message=m3\nFix it.",
    ].join("\n\n")
  )
  const setSel = (over = {}) => ({
    kind: "entity" as const,
    entityKind: "message" as const,
    entityId: "s1#m1",
    title: "user: Why is CI red?",
    snapshot: setBody,
    comment: "compare",
    capturedAt: 1_000,
    fingerprint: "v1\nv2\nv3",
    href: "/?session=s1&message=m1",
    sourceSessionId: "s1",
    members,
    ...over,
  })

  beforeEach(() => {
    refreshFreshnessMock.mockReset().mockResolvedValue({ selections: [], changed: false })
    snapshotMock.mockReset().mockResolvedValue("only the first message")
    rebuildSetMock.mockReset()
    toastErrorMock.mockReset()
    toastInfoMock.mockReset()
  })

  it("counts the messages and names the first, with no span control", () => {
    act(() => useChatStore.getState().addContextSelection(setSel()))
    render(<ArtifactSelectionChips />)
    expect(screen.getByTestId("artifact-selection-chip")).toHaveTextContent(
      'selectionChipMessagesLabel:{"count":3,"title":"user: Why is CI red?"}'
    )
    expect(screen.queryByTestId("context-selection-widen")).toBeNull()
  })

  // B06: taking one out used to rebuild the chip from the store, swapping every
  // other member for its current wording. What is kept is what was staged.
  it("lists its messages and takes one out without re-reading the rest", async () => {
    act(() => useChatStore.getState().addContextSelection(setSel()))
    render(<ArtifactSelectionChips />)

    fireEvent.click(screen.getByTestId("context-selection-members"))
    const list = await screen.findByTestId("context-selection-member-list")
    expect(list).toHaveTextContent("assistant: Lint fails.")
    refreshFreshnessMock.mockClear()
    fireEvent.click(
      screen.getByRole("button", {
        name: 'selectionMemberRemoveAria:{"title":"assistant: Lint fails."}',
      })
    )

    await waitFor(() =>
      expect(
        (useChatStore.getState().contextSelections[0] as { members?: unknown[] }).members
      ).toHaveLength(2)
    )
    const next = useChatStore.getState().contextSelections[0] as {
      snapshot: string
      fingerprint?: string
      comment: string
    }
    expect(next.snapshot).toContain("Why is CI red?")
    expect(next.snapshot).toContain("2. user — /?session=s1&message=m3\nFix it.")
    expect(next.snapshot).not.toContain("Lint fails.")
    expect(next.fingerprint).toBe("v1\nv3")
    expect(next.comment).toBe("compare")
    expect(rebuildSetMock).not.toHaveBeenCalled()
    // What is left is checked again, as a chip of its own.
    await waitFor(() => expect(refreshFreshnessMock).toHaveBeenCalled())
    expect(useChatStore.getState().contextSelections).toHaveLength(1)
  })

  it("becomes a single-message chip when one message is left", async () => {
    act(() =>
      useChatStore.getState().addContextSelection(
        setSel({
          members: members.slice(0, 2),
          snapshot: wrapUntrustedRecord(
            "1. user — /?session=s1&message=m1\nWhy is CI red?\n\n2. assistant — /?session=s1&message=m2\nLint fails."
          ),
          fingerprint: "v1\nv2",
        })
      )
    )
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-members"))
    await screen.findByTestId("context-selection-member-list")
    fireEvent.click(
      screen.getByRole("button", {
        name: 'selectionMemberRemoveAria:{"title":"user: Why is CI red?"}',
      })
    )
    await waitFor(() =>
      expect(
        (useChatStore.getState().contextSelections[0] as { members?: unknown[] }).members
      ).toBeUndefined()
    )
    const only = useChatStore.getState().contextSelections[0] as {
      entityId: string
      snapshot: string
      fingerprint?: string
    }
    expect(only.entityId).toBe("s1#m2")
    expect(only.snapshot).toContain("assistant: Lint fails.")
    expect(only.fingerprint).toBe("v2")
  })

  it("says so and keeps the chip when its body cannot be split", async () => {
    act(() => useChatStore.getState().addContextSelection(setSel({ snapshot: "rewritten" })))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-members"))
    await screen.findByTestId("context-selection-member-list")
    fireEvent.click(
      screen.getByRole("button", {
        name: 'selectionMemberRemoveAria:{"title":"user: Fix it."}',
      })
    )
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        'selectionRefreshUnavailable:{"title":"user: Why is CI red?"}'
      )
    )
    expect(
      (useChatStore.getState().contextSelections[0] as { members?: unknown[] }).members
    ).toHaveLength(3)
  })

  // Through the message source it would read only the first message.
  it("refreshes by reading every message again", async () => {
    rebuildSetMock.mockResolvedValue({
      selection: setSel({ fingerprint: "v2", snapshot: "fresh" }),
      skipped: [],
    })
    act(() => useChatStore.getState().addContextSelection(setSel({ stale: true })))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-refresh"))
    await waitFor(() =>
      expect(useChatStore.getState().contextSelections[0]).toMatchObject({
        fingerprint: "v2",
        snapshot: "fresh",
      })
    )
    expect(rebuildSetMock).toHaveBeenCalledWith(expect.objectContaining({ members }))
    expect(snapshotMock).not.toHaveBeenCalled()
    expect(toastInfoMock).not.toHaveBeenCalled()
  })

  it("says how many messages a refresh left out", async () => {
    rebuildSetMock.mockResolvedValue({
      selection: setSel({ fingerprint: "v2", snapshot: "fresh", members: members.slice(0, 2) }),
      skipped: ["m3"],
    })
    act(() => useChatStore.getState().addContextSelection(setSel({ stale: true })))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-refresh"))
    await waitFor(() =>
      expect(toastInfoMock).toHaveBeenCalledWith(
        'selectionRefreshDropped:{"title":"user: Why is CI red?","count":1}'
      )
    )
    expect(
      (useChatStore.getState().contextSelections[0] as { members?: unknown[] }).members
    ).toHaveLength(2)
  })

  it("says so when none of its messages can be read any more", async () => {
    rebuildSetMock.mockResolvedValue({ selection: null, skipped: ["m1", "m2", "m3"] })
    act(() => useChatStore.getState().addContextSelection(setSel({ stale: true })))
    render(<ArtifactSelectionChips />)
    fireEvent.click(screen.getByTestId("context-selection-refresh"))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        'selectionRefreshUnavailable:{"title":"user: Why is CI red?"}'
      )
    )
    expect(useChatStore.getState().contextSelections[0]).toMatchObject({ stale: true })
  })
})
