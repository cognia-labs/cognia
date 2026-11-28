/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react"
import type { DockDocumentTab } from "@/stores/artifact/dock-documents-store"
import { jumpToDockDocumentAnchor } from "@/lib/artifacts/dock-documents"
import { useKeptCopySource } from "@/hooks/chat/use-remote-doc-kept-copy-source"
import { DocumentCommentsView } from "./document-comments-view"
import { useDocumentComments } from "./use-document-comments"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
  useFormatter: () => ({ dateTime: () => "Oct 1" }),
}))
jest.mock("./use-document-comments", () => ({ useDocumentComments: jest.fn() }))
jest.mock("@/hooks/chat/use-remote-doc-kept-copy-source", () => ({
  useKeptCopySource: jest.fn(() => ({ status: "unknown", canReopen: true })),
}))
jest.mock("@/components/docs-providers/docs-provider-notice", () => ({
  DocsProviderNotice: () => null,
}))
jest.mock("@/lib/artifacts/dock-documents", () => ({
  jumpToDockDocumentAnchor: jest.fn(),
  setDockDocumentView: jest.fn(),
}))

const tab: DockDocumentTab = {
  id: "d1",
  providerId: "google",
  resourceKind: "doc",
  resourceId: "doc_1",
  url: "https://docs.google.com/document/d/doc_1/edit",
  title: "Proposal",
  view: "comments",
  openedAt: 1,
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(useKeptCopySource).mockReturnValue({ status: "unknown", canReopen: true })
})

it("renders comment threads, stale anchor badges, dual-status partial-success receipts, and anchor jump", async () => {
  const replyToComment = jest.fn(async () => ({
    operation: "reply" as const,
    bodyStatus: "not-requested" as const,
    commentStatus: "applied" as const,
    partialSuccess: false,
  }))
  const setResolved = jest.fn(async () => null)
  const dismissReceipt = jest.fn()
  jest.mocked(useDocumentComments).mockReturnValue({
    state: "ready",
    provider: undefined,
    reach: { available: true } as never,
    remoteRevision: "rev-42",
    accounts: null,
    filter: "all",
    setFilter: jest.fn(),
    refresh: jest.fn(),
    createComment: jest.fn(async () => null),
    replyToComment,
    setResolved,
    suggestEdit: jest.fn(async () => null),
    busyAction: null,
    actionError: null,
    dismissReceipt,
    error: undefined,
    lastReceipt: {
      operation: "suggest-edit",
      bodyStatus: "applied",
      commentStatus: "failed",
      commentUpdateState: "ALL_FAILED_UNKNOWN_REASON",
      partialSuccess: true,
    },
    result: {
      documentRevision: "rev-42",
      fetchedAt: 1,
      capabilities: {
        canRead: true,
        canCreate: true,
        canReply: true,
        canResolve: true,
        canSuggest: true,
        writeScopeMissing: false,
        anchorPrecision: "text-range",
      },
      threads: [
        {
          id: "c1",
          status: "open",
          isWhole: false,
          authorName: "Ada",
          content: "Check section 2",
          canReply: true,
          anchor: {
            kind: "text-range",
            precision: "exact",
            state: "stale",
            label: "Overview [10..20]",
            quote: "Section 2 intro",
          },
          replies: [{ id: "r1", authorName: "Grace", content: "Updated" }],
        },
        {
          id: "c2",
          status: "open",
          isWhole: true,
          content: "Whole-doc note",
          canReply: false,
          anchor: { kind: "whole", precision: "whole", state: "active" },
          replies: [],
        },
      ],
    },
  })

  render(<DocumentCommentsView sessionId="s" tab={tab} />)

  expect(screen.getByTestId("comment-mutation-receipt")).toHaveTextContent(
    "comments.receipt.partialSuccess"
  )
  expect(screen.getByTestId("comment-mutation-receipt")).toHaveTextContent(
    "ALL_FAILED_UNKNOWN_REASON"
  )
  expect(screen.getByText("comments.anchorState.stale")).toBeInTheDocument()
  expect(screen.getByText("comments.replyDisabledWhole")).toBeInTheDocument()

  fireEvent.click(screen.getByRole("button", { name: "comments.locateInSnapshot" }))
  expect(jumpToDockDocumentAnchor).toHaveBeenCalledWith(
    "s",
    "d1",
    "c1",
    expect.objectContaining({ quote: "Section 2 intro" })
  )

  fireEvent.change(screen.getByPlaceholderText("comments.replyPlaceholder"), {
    target: { value: "Done!" },
  })
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "comments.replySubmit" }))
  })
  expect(replyToComment).toHaveBeenCalledWith({ commentId: "c1", content: "Done!" })

  fireEvent.click(screen.getByRole("button", { name: "comments.receipt.dismiss" }))
  expect(dismissReceipt).toHaveBeenCalled()
})

it("shows write-scope notice when writeScopeMissing is true and renders account chooser when unbound", () => {
  const refresh = jest.fn()
  jest.mocked(useDocumentComments).mockReturnValue({
    state: "ready",
    provider: undefined,
    reach: { available: true } as never,
    remoteRevision: undefined,
    accounts: [{ id: "acc1", label: "Ada", authorizationEpoch: "1" }],
    filter: "all",
    setFilter: jest.fn(),
    refresh,
    createComment: jest.fn(async () => null),
    replyToComment: jest.fn(async () => null),
    setResolved: jest.fn(async () => null),
    suggestEdit: jest.fn(async () => null),
    busyAction: null,
    actionError: null,
    lastReceipt: null,
    dismissReceipt: jest.fn(),
    error: undefined,
    result: {
      fetchedAt: 1,
      threads: [],
      capabilities: {
        canRead: true,
        canCreate: false,
        canReply: false,
        canResolve: false,
        canSuggest: false,
        writeScopeMissing: true,
        anchorPrecision: "block",
      },
    },
  })

  render(<DocumentCommentsView sessionId="s" tab={tab} />)
  expect(screen.getByText("comments.writeScopeMissing")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Ada" }))
  expect(refresh).toHaveBeenCalledWith({ accountId: "acc1", authorizationEpoch: "1" })
})
