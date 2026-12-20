/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, act } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

// Keep the artifact store light: stub the plugin hook surface + project store.
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => new Proxy({}, { get: () => jest.fn() }),
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => ({ activeProjectId: null }) },
}))

// Resolve the dynamically-imported DiffEditor synchronously to a stub (the
// real next/dynamic defers, so the stub would never mount during the test).
jest.mock("next/dynamic", () => ({
  __esModule: true,
  default: () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { useEffect } = require("react") as typeof import("react")
    const DiffEditorStub = ({
      original,
      modified,
      options,
      onMount,
    }: {
      original: string
      modified: string
      options?: Record<string, unknown>
      onMount?: (editor: unknown, monaco: unknown) => void
    }) => {
      // Hand the view a fake diff editor so hunk reveals can be observed.
      useEffect(() => {
        onMount?.(
          {
            getModel: () => null,
            setModel: () => {},
            getModifiedEditor: () =>
              (globalThis as { __modifiedEditor?: unknown }).__modifiedEditor,
          },
          {}
        )
      }, [onMount])
      return (
        <div
          data-testid="diff-editor"
          data-original={original}
          data-modified={modified}
          data-options={JSON.stringify(options ?? {})}
        />
      )
    }
    DiffEditorStub.displayName = "DiffEditorStub"
    return DiffEditorStub
  },
}))

// No Artifact App provider unless a test installs one.
const portRef: { current: unknown } = { current: null }
jest.mock("@/hooks/modules/use-port", () => ({ usePort: () => portRef.current }))

import { toast } from "sonner"
import { ArtifactReviewView } from "./artifact-review-view"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import type { Artifact } from "@cognia/plugin-contract/types/artifact/artifact"

function seedArtifact(content = "a\nb\nc\nd"): Artifact {
  return useArtifactStore.getState().createArtifact({
    sessionId: "s1",
    messageId: "m1",
    type: "code",
    title: "Snippet",
    content,
    language: "javascript",
  })
}

beforeEach(() => {
  act(() => {
    useArtifactStore.setState({
      artifacts: {},
      activeArtifactIdBySession: {},
      artifactVersions: {},
      pendingReviews: {},
    })
  })
})

describe("ArtifactReviewView", () => {
  it("explains itself when there is no pending review instead of rendering nothing", () => {
    const a = seedArtifact()
    render(<ArtifactReviewView artifact={a} panelMode="desktop" />)

    // This panel is permanently registered on the artifact surface, so the
    // Review activity is reachable whether or not a proposal exists. Returning
    // null handed the user a blank panel with no hint of what it was for.
    expect(screen.getByTestId("artifact-review-empty")).toBeInTheDocument()
    expect(screen.getByText("empty")).toBeInTheDocument()
    expect(screen.getByText("emptyDescription")).toBeInTheDocument()
    expect(screen.queryByTestId("diff-editor")).not.toBeInTheDocument()
  })

  it("renders the Monaco DiffEditor and one row per hunk on desktop", () => {
    const a = seedArtifact()
    act(() => {
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
    })
    render(<ArtifactReviewView artifact={a} panelMode="desktop" />)
    const diff = screen.getByTestId("diff-editor")
    expect(diff).toHaveAttribute("data-original", "a\nb\nc\nd")
    expect(diff).toHaveAttribute("data-modified", "A\nb\nc\nD")
    expect(screen.getAllByTestId("review-hunk-item").length).toBeGreaterThanOrEqual(2)
  })

  it("uses the inline diff fallback on mobile (no Monaco)", () => {
    const a = seedArtifact()
    act(() => {
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
    })
    render(<ArtifactReviewView artifact={a} panelMode="mobile" />)
    expect(screen.queryByTestId("diff-editor")).not.toBeInTheDocument()
    expect(screen.getByTestId("artifact-review-view")).toBeInTheDocument()
    // The virtualized line diff, wrapped for a narrow screen.
    expect(screen.getByTestId("artifact-review-inline-diff")).toHaveAttribute("data-wrap", "true")
  })

  it("folds unchanged regions and adapts to narrow space in the Monaco diff", () => {
    const a = seedArtifact()
    act(() => {
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
    })
    render(<ArtifactReviewView artifact={a} panelMode="desktop" />)
    const options = JSON.parse(screen.getByTestId("diff-editor").getAttribute("data-options")!)
    expect(options.hideUnchangedRegions).toEqual({ enabled: true })
    expect(options.useInlineViewWhenSpaceIsLimited).toBe(true)
    expect(options.renderSideBySide).toBe(true)
  })

  it("reveals a hunk in the modified editor from its line range", () => {
    const modified = { revealLineInCenter: jest.fn(), setPosition: jest.fn() }
    ;(globalThis as { __modifiedEditor?: unknown }).__modifiedEditor = modified
    const a = seedArtifact()
    act(() => {
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
    })
    render(<ArtifactReviewView artifact={a} panelMode="desktop" />)
    const reveals = screen.getAllByTestId("review-hunk-reveal")
    // Second hunk replaces line 4 ("d" → "D").
    fireEvent.click(reveals[reveals.length - 1])
    expect(modified.revealLineInCenter).toHaveBeenCalledWith(4)
    expect(modified.setPosition).toHaveBeenCalledWith({ lineNumber: 4, column: 1 })
    delete (globalThis as { __modifiedEditor?: unknown }).__modifiedEditor
  })

  it("apply is disabled until a hunk is accepted, then applies accepted hunks", () => {
    const a = seedArtifact()
    act(() => {
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
    })
    render(<ArtifactReviewView artifact={a} panelMode="desktop" />)

    const applyBtn = screen.getByText("applyAccepted").closest("button")!
    expect(applyBtn).toBeDisabled()

    // Accept the first hunk.
    const acceptButtons = screen.getAllByText("accept")
    fireEvent.click(acceptButtons[0])
    expect(applyBtn).not.toBeDisabled()

    fireEvent.click(applyBtn)
    // Proposal cleared; only the accepted hunk applied.
    expect(useArtifactStore.getState().pendingReviews[a.id]).toBeUndefined()
    expect(useArtifactStore.getState().artifacts[a.id].content).toBe("A\nb\nc\nd")
  })

  describe("an artifact installed as an Artifact App (ADR-0261)", () => {
    afterEach(() => {
      portRef.current = null
    })
    const fakePort = (canPublish: boolean) => ({
      subscribe: () => () => undefined,
      canPublish: jest.fn(() => canPublish),
      publishReviewed: jest.fn(async () => "published" as const),
    })

    it("offers no combined action when the app cannot take a publication", () => {
      const a = seedArtifact()
      act(() => useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nd"))
      portRef.current = fakePort(false)
      render(<ArtifactReviewView artifact={a} panelMode="desktop" />)
      expect(screen.queryByTestId("artifact-review-apply-and-publish")).toBeNull()
    })

    it("applies, then publishes the reviewed change from the version it was based on", async () => {
      const a = seedArtifact()
      act(() => useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nd"))
      const port = fakePort(true)
      portRef.current = port
      render(<ArtifactReviewView artifact={a} panelMode="desktop" />)
      fireEvent.click(screen.getAllByText("accept")[0])
      await act(async () => {
        fireEvent.click(screen.getByTestId("artifact-review-apply-and-publish"))
      })
      expect(useArtifactStore.getState().artifacts[a.id].content).toBe("A\nb\nc\nd")
      const applied = useArtifactStore.getState().artifacts[a.id].version
      expect(port.publishReviewed).toHaveBeenCalledWith(a.id, a.version, applied)
      expect(applied).toBeGreaterThan(a.version)
      expect(toast.success).toHaveBeenCalledWith("publishedToApp")
    })
  })

  it("'reject all' clears the proposal without changing content", () => {
    const a = seedArtifact()
    act(() => {
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
    })
    render(<ArtifactReviewView artifact={a} panelMode="desktop" />)
    fireEvent.click(screen.getByText("rejectAll"))
    expect(useArtifactStore.getState().pendingReviews[a.id]).toBeUndefined()
    expect(useArtifactStore.getState().artifacts[a.id].content).toBe("a\nb\nc\nd")
  })

  it("shows the stale banner and disables apply when the baseline moved", () => {
    const a = seedArtifact()
    act(() => {
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
      // Accept a hunk, then move the baseline → stale.
      const review = useArtifactStore.getState().pendingReviews[a.id]
      useArtifactStore.getState().setReviewItemStatus(a.id, review.items[0].id, "accepted")
      useArtifactStore.getState().updateArtifact(a.id, { content: "manual\nedit" })
    })
    render(<ArtifactReviewView artifact={a} panelMode="desktop" />)
    expect(screen.getByTestId("review-stale-banner")).toBeInTheDocument()
    expect(screen.getByText("applyAccepted").closest("button")!).toBeDisabled()
  })

  it("shows the empty state when a proposal has no hunks", () => {
    const a = seedArtifact()
    act(() => {
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
      const review = useArtifactStore.getState().pendingReviews[a.id]
      useArtifactStore.setState({
        pendingReviews: { [a.id]: { ...review, items: [] } },
      })
    })
    render(<ArtifactReviewView artifact={a} panelMode="desktop" />)
    expect(screen.getByText("empty")).toBeInTheDocument()
    expect(screen.queryAllByTestId("review-hunk-item")).toHaveLength(0)
  })

  it("re-diff carries the proposal over a manual edit elsewhere instead of offering to undo it (C10)", () => {
    const a = seedArtifact("header\nkeep\nold")
    act(() => {
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "header\nkeep\nnew")
      useArtifactStore.getState().updateArtifact(a.id, { content: "manual\nkeep\nold" })
    })
    render(<ArtifactReviewView artifact={a} panelMode="desktop" />)
    fireEvent.click(screen.getByText("reDiff"))
    const review = useArtifactStore.getState().pendingReviews[a.id]
    expect(review.isStale).toBeFalsy()
    expect(review.originalContent).toBe("manual\nkeep\nold")
    expect(review.proposedContent).toBe("manual\nkeep\nnew")
    // One hunk: the proposal's own change. The manual "header" edit is not on offer.
    expect(review.items.map((item) => item.proposedText)).toEqual(["new"])
  })

  it("re-diff resolves a proposal the content already matches (C10)", () => {
    const success = jest.spyOn(toast, "success").mockImplementation(() => "t")
    const a = seedArtifact()
    act(() => {
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "already saved manually")
      useArtifactStore.getState().updateArtifact(a.id, { content: "already saved manually" })
    })
    render(<ArtifactReviewView artifact={a} panelMode="desktop" />)
    expect(screen.getByTestId("review-stale-banner")).toBeVisible()
    fireEvent.click(screen.getByText("reDiff"))
    expect(useArtifactStore.getState().pendingReviews[a.id]).toBeUndefined()
    expect(success).toHaveBeenCalledWith("reDiffAlreadyApplied")
    expect(
      useArtifactStore
        .getState()
        .peekReviewReceipts("s1")
        .filter((receipt) => receipt.artifactId === a.id)
    ).toEqual([expect.objectContaining({ artifactId: a.id, outcome: "applied" })])
    success.mockRestore()
  })

  it("re-diff keeps a fully conflicting proposal stale and says why (C10)", () => {
    const warning = jest.spyOn(toast, "warning").mockImplementation(() => "t")
    const a = seedArtifact()
    act(() => {
      useArtifactStore.getState().proposeArtifactUpdate(a.id, "A\nb\nc\nD")
      useArtifactStore.getState().updateArtifact(a.id, { content: "x\ny\nz\nw" })
    })
    render(<ArtifactReviewView artifact={a} panelMode="desktop" />)
    fireEvent.click(screen.getByText("reDiff"))
    expect(useArtifactStore.getState().pendingReviews[a.id].isStale).toBe(true)
    expect(warning).toHaveBeenCalledWith("reDiffConflicted")
    warning.mockRestore()
  })
})
