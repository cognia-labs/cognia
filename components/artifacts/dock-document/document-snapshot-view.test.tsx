/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { DocumentSnapshotView } from "./document-snapshot-view"
import { useDocumentSnapshot } from "./use-document-snapshot"
import type { DockDocumentTab } from "@/stores/artifact/dock-documents-store"
import { useKeptCopySource } from "@/hooks/chat/use-remote-doc-kept-copy-source"
import { updateDocumentMemory, useDockDocumentCache } from "@/lib/artifacts/dock-documents"
jest.mock("@/hooks/chat/use-remote-doc-kept-copy-source", () => ({
  useKeptCopySource: jest.fn(() => ({ status: "unknown", canReopen: true })),
}))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({ dateTime: () => "time" }),
}))
jest.mock("./use-document-snapshot", () => ({ useDocumentSnapshot: jest.fn() }))
jest.mock("@/components/chat/message-parts/file-part-preview", () => ({
  FilePartPreview: ({
    filename,
    presentation,
    hideDownloadFallback,
  }: {
    filename: string
    presentation: string
    hideDownloadFallback: boolean
  }) => (
    <div
      role="document"
      aria-label={filename}
      data-presentation={presentation}
      data-hide-download={String(hideDownloadFallback)}
    />
  ),
}))
jest.mock("./document-grid-view", () => ({
  DocumentGridView: ({ text }: { text: string }) => <div role="table">{text}</div>,
}))
jest.mock("@/components/docs-providers/docs-provider-notice", () => ({
  DocsProviderNotice: () => null,
}))
const tab: DockDocumentTab = {
  id: "d",
  providerId: "lark",
  resourceKind: "doc",
  resourceId: "abcdefghijklmnop1234",
  url: "",
  title: "Report",
  view: "snapshot",
  openedAt: 1,
}
beforeEach(() => {
  useDockDocumentCache.setState({ byId: {} })
  jest.mocked(useKeptCopySource).mockReturnValue({ status: "unknown", canReopen: true })
  URL.createObjectURL = jest.fn(() => "blob:snapshot")
  URL.revokeObjectURL = jest.fn()
  ;(useDocumentSnapshot as jest.Mock).mockReturnValue({
    state: "ready",
    reach: { available: true },
    refresh: jest.fn(),
    content: {
      title: "Report",
      text: "# Hello",
      format: "markdown",
      fetchedAt: 1,
      origin: "sent",
      completeness: { status: "complete" },
    },
  })
})
it("uses the existing document attachment renderer and revokes body URLs", async () => {
  const { unmount } = render(<DocumentSnapshotView sessionId="s" tab={tab} />)
  await act(async () => {})
  expect(screen.getByRole("document", { name: "Report.md" })).toHaveAttribute(
    "data-presentation",
    "document"
  )
  expect(screen.getByRole("document")).toHaveAttribute("data-hide-download", "true")
  expect(screen.getByText("sentAt")).toBeInTheDocument()
  unmount()
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:snapshot")
})
it.each(["source-disconnected", "source-deleted", "not-on-this-device"] as const)(
  "disables live actions for %s without hiding the snapshot",
  async (status) => {
    jest.mocked(useKeptCopySource).mockReturnValue({ status, canReopen: false })
    render(
      <DocumentSnapshotView
        sessionId="s"
        tab={{ ...tab, url: "https://a.feishu.cn/docx/abcdefghijklmnop1234" }}
      />
    )
    await act(async () => {})
    expect(screen.getByText(`sourceStatus.${status}`)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "refresh" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "openLive" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "openSystem" })).toBeDisabled()
    expect(screen.getByRole("document")).toBeVisible()
  }
)
it("shows explicit named account choices without silently selecting one", () => {
  const refresh = jest.fn()
  ;(useDocumentSnapshot as jest.Mock).mockReturnValue({
    state: "idle",
    reach: { available: true },
    refresh,
    accounts: [{ id: "a", label: "Alice", authorizationEpoch: "e" }],
  })
  render(<DocumentSnapshotView sessionId="s" tab={tab} />)
  expect(refresh).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Alice" }))
  expect(refresh).toHaveBeenCalledWith({ accountId: "a", authorizationEpoch: "e" })
})
it("disables refresh on unavailable hosts while retaining a CSV snapshot", () => {
  ;(useDocumentSnapshot as jest.Mock).mockReturnValue({
    state: "partial",
    reach: { available: false },
    refresh: jest.fn(),
    refreshFailed: true,
    error: "network",
    content: {
      title: "Report",
      text: "a,b\n1,2",
      format: "csv",
      fetchedAt: 1,
      origin: "sent",
      truncated: true,
      completeness: { status: "partial", reasons: ["budget"] },
    },
  })
  render(<DocumentSnapshotView sessionId="s" tab={tab} />)
  expect(screen.getByRole("button", { name: "refresh" })).toBeDisabled()
  expect(screen.getByRole("table")).toBeInTheDocument()
  expect(screen.getByText("refreshFailed")).toBeInTheDocument()
  expect(screen.getByText("truncated")).toBeInTheDocument()
})

it("shows Attach only for a verified latest snapshot and invokes it explicitly", async () => {
  const state = jest.mocked(useDocumentSnapshot).mock.results[0]?.value ?? {
    state: "ready",
    reach: { available: true },
    refresh: jest.fn(),
  }
  const attachToChat = jest.fn(async () => true)
  jest
    .mocked(useDocumentSnapshot)
    .mockReturnValue({ ...state, canAttach: true, attachToChat } as never)
  const { rerender } = render(<DocumentSnapshotView sessionId="s" tab={tab} />)
  expect(attachToChat).not.toHaveBeenCalled()
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "attachToChat" })))
  expect(attachToChat).toHaveBeenCalledTimes(1)
  jest
    .mocked(useDocumentSnapshot)
    .mockReturnValue({ ...state, canAttach: false, attachToChat } as never)
  rerender(<DocumentSnapshotView sessionId="s" tab={tab} />)
  expect(screen.queryByRole("button", { name: "attachToChat" })).not.toBeInTheDocument()
})

it("uses a plugin's manifest name and the existing unavailable state for its saved snapshot", () => {
  const current = jest.mocked(useDocumentSnapshot).mock.results[0]?.value ?? {
    state: "ready",
    reach: { available: true },
    refresh: jest.fn(),
  }
  jest.mocked(useDocumentSnapshot).mockReturnValue({
    ...current,
    provider: { label: "Acme Documents" },
    error: "notConfigured",
  } as never)
  render(<DocumentSnapshotView sessionId="s" tab={{ ...tab, providerId: "plugin:acme/docs" }} />)
  expect(screen.getByText(/Acme Documents/)).toBeInTheDocument()
  expect(screen.getByRole("alert")).toHaveTextContent("errors.notConfigured")
})

it("displays the matched excerpt for a jumped comment anchor and lets the user clear it", async () => {
  updateDocumentMemory(tab.id, {
    highlightedAnchor: {
      commentId: "c1",
      anchor: {
        kind: "block",
        precision: "exact",
        state: "active",
        blockId: "blk_1",
        label: "blk_1",
        quote: "Hello",
      },
    },
  })
  render(<DocumentSnapshotView sessionId="s" tab={tab} />)
  await act(async () => {})
  expect(screen.getByTestId("snapshot-anchor-banner")).toHaveTextContent("# Hello")
  fireEvent.click(screen.getByRole("button", { name: "comments.anchorBanner.dismiss" }))
  expect(screen.queryByTestId("snapshot-anchor-banner")).not.toBeInTheDocument()
})
