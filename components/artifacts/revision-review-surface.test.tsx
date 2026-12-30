/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import type { CanvasPendingReview } from "@cognia/plugin-contract/types/artifact/artifact"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

jest.mock("sonner", () => ({
  toast: {
    success: jest.fn(),
    warning: jest.fn(),
  },
}))

jest.mock("@/hooks/git/use-monaco-active-theme", () => ({
  useMonacoActiveTheme: () => ({ themeId: "cognia-light", registerMonaco: jest.fn() }),
}))

jest.mock("next/dynamic", () => ({
  __esModule: true,
  default: () => {
    const DiffStub = () => <div data-testid="mock-diff-editor" />
    return DiffStub
  },
}))

import { RevisionReviewSurface } from "./revision-review-surface"

function makeReview(overrides?: Partial<CanvasPendingReview>): CanvasPendingReview {
  return {
    id: "rev-1",
    requestId: "req-1",
    actionType: "improve",
    originalContent: "line 1\nline 2",
    proposedContent: "line 1\nline 2 updated",
    status: "pending",
    isStale: false,
    createdAt: new Date(),
    items: [
      {
        id: "hunk-1",
        range: { startLine: 2, endLine: 2 },
        originalText: "line 2",
        proposedText: "line 2 updated",
        diffLines: [
          { type: "removed", content: "line 2" },
          { type: "added", content: "line 2 updated" },
        ],
        changeType: "replace",
        actionType: "improve",
        status: "accepted",
      },
    ],
    ...overrides,
  }
}

describe("RevisionReviewSurface", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it("renders emptyFallback when review is null", () => {
    render(
      <RevisionReviewSurface
        review={null}
        mobile={false}
        testId="surface"
        staleBannerTestId="stale"
        inlineDiffTestId="inline"
        emptyFallback={<div data-testid="empty-slot">none</div>}
        onSetItemStatus={jest.fn()}
        onApply={jest.fn()}
        onReject={jest.fn()}
        onRediff={() => ({ kind: "missing" })}
      />
    )
    expect(screen.getByTestId("empty-slot")).toBeInTheDocument()
  })

  it.each([false, true])(
    "shows the effect of accepting all hunks on title and properties, mobile %s",
    (mobile) => {
      render(
        <RevisionReviewSurface
          review={makeReview({
            proposedTitle: "Restored",
            proposedMetadata: { technology: "internal-property" },
          })}
          mobile={mobile}
          testId="surface"
          staleBannerTestId="stale"
          inlineDiffTestId="inline"
          onSetItemStatus={jest.fn()}
          onApply={jest.fn()}
          onReject={jest.fn()}
          onRediff={() => ({ kind: "missing" })}
        />
      )
      expect(screen.getByText(/fullReviewTitle.*Restored/)).toBeInTheDocument()
      expect(screen.getByText("fullReviewProperties")).toBeInTheDocument()
      expect(screen.queryByText(/internal-property/)).not.toBeInTheDocument()
    }
  )

  it.each([false, true])(
    "brings the diff into view without interrupting keyboard review, mobile %s",
    async (mobile) => {
      const user = userEvent.setup()
      const onApply = jest.fn()
      const onReject = jest.fn()
      const reveal = jest.spyOn(Element.prototype, "scrollIntoView")
      try {
        render(
          <RevisionReviewSurface
            review={makeReview({ proposedTitle: "Restored" })}
            mobile={mobile}
            testId="surface"
            staleBannerTestId="stale"
            inlineDiffTestId="inline"
            onSetItemStatus={jest.fn()}
            onApply={onApply}
            onReject={onReject}
            onRediff={() => ({ kind: "missing" })}
          />
        )
        const jump = screen.getByRole("button", { name: /revealInDiff/ })
        jump.focus()
        await user.keyboard("{Enter}")
        const diff = mobile
          ? screen.getByRole("region", { name: "title" })
          : screen.getByTestId("mock-diff-editor")
        const shown = reveal.mock.contexts.find(
          (node) => node instanceof Element && node.contains(diff)
        )
        expect(shown).toBeInTheDocument()
        expect(shown).not.toContainElement(jump)
        expect(screen.getByTestId("surface")).toHaveClass("overflow-y-auto")
        expect(jump).toHaveFocus()
        await user.tab()
        const preview = screen.getByRole("button", { name: "viewChanges" })
        expect(preview).toHaveFocus()
        await user.keyboard("{Enter}")
        expect(preview).toHaveAttribute("aria-expanded", "true")
        expect(preview.closest('[data-slot="scroll-area"]')).toHaveClass("wrap-anywhere")
        for (const name of ["accept", "reject", "rejectAll"]) {
          await user.tab()
          expect(screen.getByRole("button", { name })).toHaveFocus()
        }
        await user.keyboard("{Enter}")
        expect(onReject).toHaveBeenCalledTimes(1)
        await user.tab()
        expect(screen.getByRole("button", { name: "applyAccepted" })).toHaveFocus()
        await user.keyboard("{Enter}")
        expect(onApply).toHaveBeenCalledWith("title")
      } finally {
        reveal.mockRestore()
      }
    }
  )

  it("renders stale banner and reports rediff outcomes via toast", () => {
    const onRediff = jest.fn(() => ({ kind: "already-applied" as const }))
    render(
      <RevisionReviewSurface
        review={makeReview({ isStale: true })}
        mobile
        testId="surface"
        staleBannerTestId="stale-banner"
        inlineDiffTestId="inline-diff"
        onSetItemStatus={jest.fn()}
        onApply={jest.fn()}
        onReject={jest.fn()}
        onRediff={onRediff}
      />
    )

    expect(screen.getByTestId("stale-banner")).toBeInTheDocument()
    expect(screen.getByTestId("inline-diff")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "reDiff" }))
    expect(onRediff).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith("reDiffAlreadyApplied")
  })
})
