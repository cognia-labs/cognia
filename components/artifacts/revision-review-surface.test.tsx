/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent } from "@testing-library/react"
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
