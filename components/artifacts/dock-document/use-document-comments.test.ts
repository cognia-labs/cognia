/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { getDocsProvider } from "@/lib/docs-providers"
import { DocsProviderError, type DocsProvider } from "@/lib/docs-providers/types"
import {
  bindDockDocument,
  documentMemory,
  subscribeDockDocumentLifecycle,
  useDockDocumentCache,
} from "@/lib/artifacts/dock-documents"
import { useDockDocumentsStore, type DockDocumentTab } from "@/stores/artifact/dock-documents-store"
import { useChatStore } from "@/stores/chat"
import { useKeptCopySource } from "@/hooks/chat/use-remote-doc-kept-copy-source"
import { useDocumentComments } from "./use-document-comments"

jest.mock("@/lib/docs-providers", () => ({ getDocsProvider: jest.fn() }))
jest.mock("@/hooks/use-host-profile", () => ({ useHostProfile: () => "desktop" }))
jest.mock("@/hooks/chat/use-remote-doc-kept-copy-source", () => ({
  useKeptCopySource: jest.fn(() => ({ status: "unknown", canReopen: true })),
}))

const tab: DockDocumentTab = {
  id: "d-comments",
  providerId: "google",
  resourceKind: "doc",
  resourceId: "1AbC_dEfGhIjKlMnOpQrStUvWxYz012345",
  url: "https://docs.google.com/document/d/1AbC_dEfGhIjKlMnOpQrStUvWxYz012345/edit",
  title: "Design Doc",
  view: "comments",
  openedAt: 1,
}
const binding = { accountId: "g_1", authorizationEpoch: "2" }
const account = { id: "g_1", label: "ada@example.com", authorizationEpoch: "2" }

let provider: DocsProvider

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(useKeptCopySource).mockReturnValue({ status: "unknown", canReopen: true })
  useDockDocumentsStore.setState({ bySession: {} })
  useDockDocumentCache.setState({ byId: {} })
  useChatStore.setState({ sessions: { s: { id: "s" } } as never, activeSessionId: "s" })
  useDockDocumentsStore.getState().put("s", tab)
  provider = {
    id: "google",
    hosts: ["tauri"],
    kinds: ["doc", "sheet"],
    mentionPrefix: "gdoc:",
    matchRef: () => null,
    listAccounts: jest.fn(async () => [account]),
    fetch: jest.fn(),
    listComments: jest.fn(async () => ({
      documentRevision: "rev-12",
      sourceUrl: tab.url,
      fetchedAt: 100,
      threads: [
        {
          id: "c1",
          status: "open" as const,
          isWhole: false,
          content: "Please check section 2",
          anchor: {
            kind: "text-range" as const,
            precision: "exact" as const,
            state: "active" as const,
            startIndex: 10,
            endIndex: 20,
            quote: "Section 2",
          },
          replies: [],
          canReply: true,
        },
      ],
      capabilities: {
        canRead: true,
        canCreate: true,
        canReply: true,
        canResolve: true,
        canSuggest: true,
        writeScopeMissing: false,
        anchorPrecision: "text-range" as const,
      },
    })),
    createComment: jest.fn(async () => ({
      operation: "create-comment" as const,
      commentId: "c2",
      documentRevision: "rev-13",
      bodyStatus: "not-requested" as const,
      commentStatus: "applied" as const,
      commentUpdateState: "ALL_SAVED" as const,
      partialSuccess: false,
    })),
    replyToComment: jest.fn(async () => ({
      operation: "reply" as const,
      commentId: "c1",
      replyId: "r1",
      bodyStatus: "not-requested" as const,
      commentStatus: "applied" as const,
      partialSuccess: false,
    })),
    setCommentResolved: jest.fn(async () => ({
      operation: "resolve" as const,
      commentId: "c1",
      bodyStatus: "not-requested" as const,
      commentStatus: "applied" as const,
      partialSuccess: false,
    })),
    suggestEdit: jest.fn(async () => ({
      operation: "suggest-edit" as const,
      documentRevision: "rev-14",
      bodyStatus: "applied" as const,
      commentStatus: "failed" as const,
      commentUpdateState: "ALL_FAILED_UNKNOWN_REASON" as const,
      partialSuccess: true,
      warning: "Comment failed",
    })),
  }
  jest.mocked(getDocsProvider).mockReturnValue(provider)
})

afterEach(() => subscribeDockDocumentLifecycle()())

it("prompts for an explicit account choice when unbound and loads comments after binding", async () => {
  const { result } = renderHook(() => useDocumentComments("s", tab))
  await act(async () => {
    await result.current.refresh()
  })
  expect(result.current.accounts).toEqual([account])
  expect(provider.listComments).not.toHaveBeenCalled()

  await act(async () => {
    await result.current.refresh(binding)
  })
  expect(result.current.state).toBe("ready")
  expect(result.current.remoteRevision).toBe("rev-12")
  expect(result.current.result?.threads).toHaveLength(1)
  expect(provider.listComments).toHaveBeenCalledWith(
    expect.objectContaining({ id: tab.resourceId, accountBinding: binding }),
    expect.objectContaining({
      accountId: "g_1",
      expectedAuthorizationEpoch: "2",
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      status: "all",
    })
  )
})

it("records dual-status partial-success receipts and refreshes after mutations", async () => {
  bindDockDocument(tab.id, binding)
  const { result } = renderHook(() => useDocumentComments("s", tab))
  await waitFor(() => expect(result.current.state).toBe("ready"))

  jest.mocked(provider.listComments!).mockResolvedValueOnce({
    documentRevision: "rev-14",
    sourceUrl: tab.url,
    fetchedAt: 200,
    threads: [],
    capabilities: {
      canRead: true,
      canCreate: true,
      canReply: true,
      canResolve: true,
      canSuggest: true,
      writeScopeMissing: false,
      anchorPrecision: "text-range",
    },
  })

  await act(async () => {
    await result.current.suggestEdit({
      startIndex: 10,
      endIndex: 14,
      insertText: "Updated",
      commentContent: "Explain change",
    })
  })
  expect(result.current.lastReceipt).toMatchObject({
    operation: "suggest-edit",
    bodyStatus: "applied",
    commentStatus: "failed",
    partialSuccess: true,
  })
  expect(documentMemory(tab.id).remoteRevision).toBe("rev-14")
  expect(provider.listComments).toHaveBeenCalledTimes(2)
})

it("surfaces provider write errors without dropping existing comments", async () => {
  bindDockDocument(tab.id, binding)
  jest.mocked(provider.createComment!).mockRejectedValueOnce(new DocsProviderError("noPermission"))
  const { result } = renderHook(() => useDocumentComments("s", tab))
  await waitFor(() => expect(result.current.state).toBe("ready"))

  await act(async () => {
    await result.current.createComment({ content: "Blocked" })
  })
  expect(result.current.actionError).toBe("noPermission")
  expect(result.current.result?.threads).toHaveLength(1)
})

it("reports unsupported when a provider does not implement listComments", () => {
  provider.listComments = undefined
  const { result } = renderHook(() => useDocumentComments("s", tab))
  expect(result.current.state).toBe("unsupported")
})

it("still persists remoteRevision and records provider completion if the user switches tabs mid-mutation (#17)", async () => {
  const { configureBehaviorEventExporters } = await import("@/lib/telemetry/events/track-event")
  const { DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS, configureBehaviorTelemetrySettings } =
    await import("@/lib/telemetry/events/settings")
  const captured: Array<{ name: string; attributes: Record<string, unknown> }> = []
  configureBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    enabled: true,
    destinations: { local: false, remote: true },
    sampleRate: 1,
  })
  configureBehaviorEventExporters([
    {
      id: "capture",
      export: async (event) => {
        captured.push({ name: event.name, attributes: event.attributes })
      },
    },
  ])
  try {
    bindDockDocument(tab.id, binding)
    let resolveCreate!: (
      value: Awaited<ReturnType<NonNullable<DocsProvider["createComment"]>>>
    ) => void
    jest.mocked(provider.createComment!).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve
        })
    )

    const { result } = renderHook(() => useDocumentComments("s", tab))
    await waitFor(() => expect(result.current.state).toBe("ready"))

    let pending!: ReturnType<typeof result.current.createComment>
    act(() => {
      pending = result.current.createComment({ content: "Ship it" })
    })
    await waitFor(() => expect(provider.createComment).toHaveBeenCalledTimes(1))

    // Switch away to another tab before the provider receipt resolves.
    act(() => {
      useDockDocumentsStore.getState().put("s", { ...tab, id: "other-doc", view: "snapshot" })
      useDockDocumentsStore.getState().activate("s", "other-doc")
    })

    resolveCreate({
      operation: "create-comment",
      commentId: "c99",
      documentRevision: "rev-99",
      bodyStatus: "not-requested",
      commentStatus: "applied",
      commentUpdateState: "ALL_SAVED",
      partialSuccess: false,
    })

    const receipt = await pending
    expect(receipt?.commentId).toBe("c99")
    expect(documentMemory(tab.id).remoteRevision).toBe("rev-99")
    await waitFor(() =>
      expect(captured).toContainEqual({
        name: "right_panel.action.completed",
        attributes: expect.objectContaining({
          panelCategory: "document",
          actionKind: "comment",
          outcome: "succeeded",
          confirmationKind: "provider-receipt",
        }),
      })
    )
  } finally {
    configureBehaviorEventExporters([])
    configureBehaviorTelemetrySettings(null)
  }
})
