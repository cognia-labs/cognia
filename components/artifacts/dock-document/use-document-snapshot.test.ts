/** @jest-environment jsdom */
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  __clearDocsProvidersForTests,
  registerDocsProvider,
  getDocsProvider as lookupDocsProvider,
} from "@/lib/docs-providers/registry"
import { act, renderHook, waitFor } from "@testing-library/react"
import { useDocumentSnapshot } from "./use-document-snapshot"
import { getDocsProvider } from "@/lib/docs-providers"
import {
  DocsProviderError,
  type DocsProvider,
  type RemoteDocContent,
} from "@/lib/docs-providers/types"
import { getSessionAsset } from "@/lib/db/session-assets"
import {
  bindDockDocument,
  closeDockDocument,
  documentMemory,
  subscribeDockDocumentLifecycle,
  updateDocumentMemory,
  useDockDocumentCache,
} from "@/lib/artifacts/dock-documents"
import { useDockDocumentsStore, type DockDocumentTab } from "@/stores/artifact/dock-documents-store"
import { useChatStore } from "@/stores/chat"
import { createDbTestFixture } from "@/lib/db/test-fixture"
const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
afterAll(fixture.dispose)
import { useKeptCopySource } from "@/hooks/chat/use-remote-doc-kept-copy-source"
import {
  resolveKeptCopyConnection,
  recordKeptCopySourceFailure,
} from "@/lib/docs-providers/kept-copy-source"
jest.mock("@/hooks/chat/use-remote-doc-kept-copy-source", () => ({
  useKeptCopySource: jest.fn(() => ({ status: "unknown", canReopen: true })),
}))
jest.mock("@/lib/docs-providers/kept-copy-source", () => ({
  ...jest.requireActual("@/lib/docs-providers/kept-copy-source"),
  resolveKeptCopyConnection: jest.fn(),
  recordKeptCopySourceFailure: jest.fn(async () => {}),
}))

jest.mock("@/lib/docs-providers", () => ({ getDocsProvider: jest.fn() }))
jest.mock("@/hooks/use-host-profile", () => ({ useHostProfile: () => "desktop" }))
jest.mock("@/lib/db/session-assets", () => ({
  getSessionAsset: jest.fn(),
  getSessionAssetMetadata: jest.fn(),
}))
// The asset watcher's live query: undefined = still loading, null = removed.
let mockLiveAsset: unknown = undefined
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => mockLiveAsset }))
jest.mock("@cognia/ocr/blob-utils", () => ({
  readBlobAsArrayBuffer: jest.fn(async () => new ArrayBuffer(0)),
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
const binding = { accountId: "a", authorizationEpoch: "v1" }
const account = { id: "a", label: "Alice", authorizationEpoch: "v1" }
let notifyAccounts: () => void
let provider: DocsProvider
const content = (text = "fresh", extra = {}): RemoteDocContent => ({
  ref: { providerId: "lark", kind: "doc", id: tab.resourceId, title: "Report" },
  title: "Report",
  text,
  format: "text",
  ...extra,
})
beforeEach(async () => {
  // The stub below claims the built-in Lark id.
  __clearDocsProvidersForTests()
  await fixture.restore()
  jest.mocked(useKeptCopySource).mockReturnValue({ status: "unknown", canReopen: true })
  jest.mocked(resolveKeptCopyConnection).mockReset()
  jest.mocked(recordKeptCopySourceFailure).mockClear()
  useDockDocumentsStore.setState({ bySession: {} })
  useDockDocumentCache.setState({ byId: {} })
  useChatStore.setState({ sessions: { s: { id: "s" } } as never, activeSessionId: "s" })
  useDockDocumentsStore.getState().put("s", tab)
  provider = {
    id: "lark",
    hosts: ["tauri"],
    kinds: ["doc"],
    mentionPrefix: "lark:",
    matchRef: () => null,
    listAccounts: jest.fn(async () => [account]),
    fetch: jest.fn(async () => content()),
    subscribeAccounts: (listener) => {
      notifyAccounts = listener
      return jest.fn()
    },
  }
  ;(getDocsProvider as jest.Mock).mockReturnValue(provider)
  ;(getSessionAsset as jest.Mock).mockReset()
  mockLiveAsset = undefined
})
afterEach(() => subscribeDockDocumentLifecycle()())
it.each(["source-disconnected", "source-deleted", "not-on-this-device"] as const)(
  "never fetches a blocked kept source (%s)",
  async (status) => {
    jest.mocked(useKeptCopySource).mockReturnValue({ status, canReopen: false })
    const { result } = renderHook(() => useDocumentSnapshot("s", tab))
    await act(async () => {
      await result.current.refresh(binding)
    })
    expect(provider.fetch).not.toHaveBeenCalled()
  }
)
it.each(["notFound", "noPermission"] as const)(
  "uses a restored connection and records only the provider's %s outcome",
  async (code) => {
    jest.mocked(useKeptCopySource).mockReturnValue({ status: "available", canReopen: true })
    jest
      .mocked(resolveKeptCopyConnection)
      .mockResolvedValue({ id: "restored", revision: 7 } as never)
    jest
      .mocked(provider.listAccounts)
      .mockResolvedValue([{ id: "restored", label: "Same account", authorizationEpoch: "7" }])
    const failure = new DocsProviderError(code)
    jest.mocked(provider.fetch).mockRejectedValue(failure)
    const provenance = {
      v: 1 as const,
      captureId: "46bc6e38-e2f3-4afc-88d7-998581a43532",
      connectionScoped: true as const,
      providerId: tab.providerId,
      resourceKind: tab.resourceKind,
      resourceId: tab.resourceId,
      url: "",
      title: tab.title,
      fetchedAt: 1,
      completeness: { status: "complete" as const },
    }
    const scoped = { ...tab, remoteDocument: provenance }
    useDockDocumentsStore.getState().put("s", scoped)
    const { result } = renderHook(() => useDocumentSnapshot("s", scoped))
    await act(async () => {
      await result.current.refresh({ accountId: "unrelated", authorizationEpoch: "other" })
    })
    expect(provider.fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ accountId: "restored", expectedAuthorizationEpoch: "7" })
    )
    expect(recordKeptCopySourceFailure).toHaveBeenCalledWith(provenance, failure)
  }
)

it("requires a named account click even when there is only one account", async () => {
  const { result } = renderHook(() => useDocumentSnapshot("s", tab))
  await act(async () => {
    await result.current.refresh()
  })
  expect(result.current.accounts).toEqual([account])
  expect(provider.listAccounts).toHaveBeenCalledWith({
    credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
  })
  expect(provider.fetch).not.toHaveBeenCalled()
  await act(async () => {
    await result.current.refresh(binding)
  })
  expect(result.current.content?.text).toBe("fresh")
  expect(provider.fetch).toHaveBeenCalledWith(
    expect.objectContaining({ accountBinding: binding }),
    expect.objectContaining({
      accountId: "a",
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      expectedAuthorizationEpoch: "v1",
      signal: expect.any(AbortSignal),
    })
  )
})
it("re-verifies the epoch before fetching", async () => {
  bindDockDocument(tab.id, binding)
  ;(provider.listAccounts as jest.Mock).mockResolvedValue([
    { ...account, authorizationEpoch: "v2" },
  ])
  const { result } = renderHook(() => useDocumentSnapshot("s", tab))
  await act(async () => {
    await result.current.refresh()
  })
  expect(provider.fetch).not.toHaveBeenCalled()
  expect(result.current.error).toBe("notAuthorized")
})
it.each(["account", "close", "session", "tab", "unmount"])(
  "drops a late response after %s and aborts its signal",
  async (event) => {
    let resolve!: (value: RemoteDocContent) => void
    ;(provider.fetch as jest.Mock).mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    bindDockDocument(tab.id, binding)
    const { result, unmount } = renderHook(() => useDocumentSnapshot("s", tab))
    let pending!: Promise<void>
    act(() => {
      pending = result.current.refresh()
    })
    await waitFor(() => expect(provider.fetch).toHaveBeenCalled())
    const signal = (provider.fetch as jest.Mock).mock.calls[0][1].signal as AbortSignal
    await act(async () => {
      if (event === "account") {
        // A revocation: the bound epoch no longer verifies.
        ;(provider.listAccounts as jest.Mock).mockResolvedValue([
          { ...account, authorizationEpoch: "v2" },
        ])
        notifyAccounts()
        await Promise.resolve()
      } else if (event === "close") closeDockDocument("s", tab.id)
      else if (event === "session") useChatStore.setState({ activeSessionId: "other" })
      else if (event === "tab") useDockDocumentsStore.getState().put("s", { ...tab, id: "other" })
      else unmount()
    })
    await act(async () => {
      resolve(content("late"))
      await pending
    })
    expect(signal.aborted).toBe(true)
    expect(useDockDocumentCache.getState().byId[tab.id]?.latest).toBeUndefined()
  }
)
it("keeps the sent asset unchanged during refresh and failure, with a sent/latest toggle", async () => {
  const sentTab = { ...tab, snapshotRef: { kind: "asset" as const, assetId: "asset" } }
  useDockDocumentsStore.getState().put("s", sentTab)
  ;(getSessionAsset as jest.Mock).mockResolvedValue({
    filename: "Report.txt",
    mediaType: "text/plain",
    createdAt: 123,
    extractedContent: { status: "ready", segments: [{ text: "sent body" }] },
  })
  bindDockDocument(tab.id, binding)
  const { result } = renderHook(() => useDocumentSnapshot("s", sentTab))
  await waitFor(() => expect(result.current.content?.text).toBe("sent body"))
  await act(async () => {
    await result.current.refresh()
  })
  expect(result.current.content?.text).toBe("fresh")
  expect(result.current.sent?.text).toBe("sent body")
  act(() => result.current.setShowLatest(false))
  expect(result.current.content?.text).toBe("sent body")
  ;(provider.fetch as jest.Mock).mockRejectedValue(new DocsProviderError("network"))
  await act(async () => {
    await result.current.refresh()
  })
  expect(result.current.refreshFailed).toBe(true)
  expect(result.current.sent?.text).toBe("sent body")
  expect(useDockDocumentsStore.getState().bySession.s.documents[0].snapshotRef).toEqual({
    kind: "asset",
    assetId: "asset",
  })
})
it.each([
  ["partial", content("body", { completeness: { status: "partial", reasons: ["budget"] } })],
  ["empty", content("")],
] as const)("reports %s", async (state, value) => {
  bindDockDocument(tab.id, binding)
  ;(provider.fetch as jest.Mock).mockResolvedValue(value)
  const { result } = renderHook(() => useDocumentSnapshot("s", tab))
  await act(async () => {
    await result.current.refresh()
  })
  expect(result.current.state).toBe(state)
  expect(provider.fetch).toHaveBeenCalledTimes(1)
})
it("reports errors without a previous body", async () => {
  bindDockDocument(tab.id, binding)
  ;(provider.fetch as jest.Mock).mockRejectedValue(new DocsProviderError("noPermission"))
  const { result } = renderHook(() => useDocumentSnapshot("s", tab))
  await act(async () => {
    await result.current.refresh()
  })
  expect(result.current.state).toBe("error")
  expect(result.current.error).toBe("noPermission")
})

it("reports an empty provider error as an empty document", async () => {
  bindDockDocument(tab.id, binding)
  ;(provider.fetch as jest.Mock).mockRejectedValue(new DocsProviderError("empty"))
  const { result } = renderHook(() => useDocumentSnapshot("s", tab))
  await act(async () => {
    await result.current.refresh()
  })
  expect(result.current.state).toBe("empty")
})

it("can choose a different account after resolving a sent asset", async () => {
  const sentTab = { ...tab, snapshotRef: { kind: "asset" as const, assetId: "asset" } }
  useDockDocumentsStore.getState().put("s", sentTab)
  ;(getSessionAsset as jest.Mock).mockResolvedValue({
    filename: "Report.txt",
    mediaType: "text/plain",
    createdAt: 123,
    extractedContent: { status: "ready", segments: [{ text: "sent body" }] },
  })
  ;(provider.listAccounts as jest.Mock).mockResolvedValue([
    account,
    { id: "b", label: "Bob", authorizationEpoch: "v2" },
  ])
  bindDockDocument(tab.id, binding)
  const { result } = renderHook(() => useDocumentSnapshot("s", sentTab))
  await waitFor(() => expect(result.current.sent?.text).toBe("sent body"))
  await act(async () => {
    await result.current.refresh({ accountId: "b", authorizationEpoch: "v2" })
  })
  await waitFor(() => expect(result.current.latest?.text).toBe("fresh"))
  expect(result.current.sent?.text).toBe("sent body")
  expect(provider.fetch).toHaveBeenCalledWith(
    expect.objectContaining({ accountBinding: { accountId: "b", authorizationEpoch: "v2" } }),
    expect.anything()
  )
})
it("serves inline content without any provider request", () => {
  documentMemory(tab.id)
  updateDocumentMemory(tab.id, {
    seed: {
      title: "Report",
      text: "seed",
      format: "text",
      origin: "staged",
      fetchedAt: 1,
      completeness: { status: "complete" },
    },
  })
  const { result } = renderHook(() => useDocumentSnapshot("s", tab))
  expect(result.current.content?.text).toBe("seed")
  expect(provider.fetch).not.toHaveBeenCalled()
})

it("drops a sent snapshot whose asset was removed from the conversation and does not reload it", async () => {
  const sentTab = { ...tab, snapshotRef: { kind: "asset" as const, assetId: "asset" } }
  useDockDocumentsStore.getState().put("s", sentTab)
  ;(getSessionAsset as jest.Mock).mockResolvedValue({
    filename: "Report.txt",
    mediaType: "text/plain",
    createdAt: 123,
    revision: 1,
    extractedContent: { status: "ready", segments: [{ text: "sent body" }] },
  })
  mockLiveAsset = { revision: 1 }
  const { result, rerender } = renderHook(() => useDocumentSnapshot("s", sentTab))
  await waitFor(() => expect(result.current.content?.text).toBe("sent body"))
  expect(getSessionAsset).toHaveBeenCalledTimes(1)
  mockLiveAsset = null
  rerender()
  await waitFor(() => expect(result.current.content).toBeUndefined())
  expect(result.current.sourceRemoved).toBe(true)
  expect(documentMemory(tab.id).sent).toBeUndefined()
  expect(getSessionAsset).toHaveBeenCalledTimes(1)
})

it("reloads the sent snapshot when its asset revision changes", async () => {
  const sentTab = { ...tab, snapshotRef: { kind: "asset" as const, assetId: "asset" } }
  useDockDocumentsStore.getState().put("s", sentTab)
  const asset = (revision: number, text: string) => ({
    filename: "Report.txt",
    mediaType: "text/plain",
    createdAt: 123,
    revision,
    extractedContent: { status: "ready", segments: [{ text }] },
  })
  ;(getSessionAsset as jest.Mock).mockResolvedValue(asset(1, "v1"))
  mockLiveAsset = { revision: 1 }
  const { result, rerender } = renderHook(() => useDocumentSnapshot("s", sentTab))
  await waitFor(() => expect(result.current.content?.text).toBe("v1"))
  ;(getSessionAsset as jest.Mock).mockResolvedValue(asset(2, "v2"))
  mockLiveAsset = { revision: 2 }
  rerender()
  await waitFor(() => expect(result.current.content?.text).toBe("v2"))
})

it("a failed re-verification clears what the revoked account read", async () => {
  bindDockDocument(tab.id, binding)
  const { result } = renderHook(() => useDocumentSnapshot("s", tab))
  await act(async () => {
    await result.current.refresh()
  })
  expect(result.current.content?.text).toBe("fresh")
  ;(provider.listAccounts as jest.Mock).mockResolvedValue([
    { ...account, authorizationEpoch: "v2" },
  ])
  await act(async () => {
    await result.current.refresh()
  })
  expect(documentMemory(tab.id).binding).toBeUndefined()
  expect(documentMemory(tab.id).latest).toBeUndefined()
  expect(result.current.content).toBeUndefined()
  expect(result.current.error).toBe("notAuthorized")
})

import { onComposerDocumentRequest } from "@/lib/chat/composer-document-request"
it("auto-fetches an explicitly bound picker preview once, after epoch verification", async () => {
  bindDockDocument(tab.id, binding)
  const { result, rerender } = renderHook(() => useDocumentSnapshot("s", tab))
  await waitFor(() => expect(result.current.content?.text).toBe("fresh"))
  expect(provider.listAccounts).toHaveBeenCalled()
  expect(provider.fetch).toHaveBeenCalledTimes(1)
  expect(provider.fetch).toHaveBeenCalledWith(
    expect.objectContaining({ accountBinding: binding }),
    expect.objectContaining({ expectedAuthorizationEpoch: "v1" })
  )
  rerender()
  await act(async () => {})
  expect(provider.fetch).toHaveBeenCalledTimes(1)
})
it("resolves a provider-owned legacy binding before the preview and then pins the revision", async () => {
  provider.resolveLegacyAccount = jest.fn(async (stored) =>
    stored.accountId === "legacy" ? account : null
  )
  bindDockDocument(tab.id, { accountId: "legacy", authorizationEpoch: "old-native-nonce" })
  const { result } = renderHook(() => useDocumentSnapshot("s", tab))
  await waitFor(() => expect(result.current.content?.text).toBe("fresh"))
  expect(provider.fetch).toHaveBeenCalledWith(
    expect.objectContaining({ accountBinding: binding }),
    expect.objectContaining({
      accountId: account.id,
      expectedAuthorizationEpoch: account.authorizationEpoch,
    })
  )
  expect(provider.resolveLegacyAccount).toHaveBeenCalledWith(
    { accountId: "legacy", authorizationEpoch: "old-native-nonce" },
    { credentialContext: { localAuthorization: LOCAL_PERSON_RUN } }
  )
  expect(documentMemory(tab.id).binding).toEqual(binding)
})
it("turns a failed binding resolution into a retryable preview error, not an unhandled rejection", async () => {
  provider.resolveLegacyAccount = jest.fn(async () => {
    throw new Error("host keyring unavailable")
  })
  bindDockDocument(tab.id, { accountId: "legacy", authorizationEpoch: "old-native-nonce" })
  const { result } = renderHook(() => useDocumentSnapshot("s", tab))
  await waitFor(() => expect(result.current.error).toBe("network"))
  expect(result.current.state).toBe("error")
  expect(provider.fetch).not.toHaveBeenCalled()
  jest.mocked(provider.resolveLegacyAccount).mockResolvedValue(account)
  await act(async () => {
    await expect(result.current.refresh()).resolves.toBeUndefined()
  })
  expect(result.current.content?.text).toBe("fresh")
})
it("refuses a bound picker preview after the account epoch changed", async () => {
  bindDockDocument(tab.id, binding)
  jest.mocked(provider.listAccounts).mockResolvedValue([{ ...account, authorizationEpoch: "v2" }])
  const { result } = renderHook(() => useDocumentSnapshot("s", tab))
  await waitFor(() => expect(result.current.error).toBe("notAuthorized"))
  expect(provider.fetch).not.toHaveBeenCalled()
})
it("only explicit Attach requests stage a fetched preview and recheck its binding", async () => {
  const stage = jest.fn(),
    stop = onComposerDocumentRequest("s", stage)
  bindDockDocument(tab.id, binding)
  const { result } = renderHook(() => useDocumentSnapshot("s", tab))
  await waitFor(() => expect(result.current.canAttach).toBe(true))
  expect(stage).not.toHaveBeenCalled()
  await act(async () => {
    expect(await result.current.attachToChat()).toBe(true)
  })
  expect(stage).toHaveBeenCalledWith(
    expect.objectContaining({ id: tab.resourceId, accountBinding: binding })
  )
  jest.mocked(provider.listAccounts).mockResolvedValue([{ ...account, authorizationEpoch: "v2" }])
  await act(async () => {
    expect(await result.current.attachToChat()).toBe(false)
  })
  expect(stage).toHaveBeenCalledTimes(1)
  stop()
})

it("retries a failed picker read on a new explicit Preview without an automatic retry loop", async () => {
  jest.mocked(provider.fetch).mockRejectedValueOnce(new DocsProviderError("network"))
  bindDockDocument(tab.id, binding)
  const { result } = renderHook(() => useDocumentSnapshot("s", tab))
  await waitFor(() => expect(result.current.error).toBe("network"))
  expect(provider.fetch).toHaveBeenCalledTimes(1)
  act(() => bindDockDocument(tab.id, binding))
  await waitFor(() => expect(result.current.content?.text).toBe("fresh"))
  expect(provider.fetch).toHaveBeenCalledTimes(2)
})

it.each(["dispose", "replace"])(
  "aborts a snapshot read and retains a kept copy on provider %s",
  async (change) => {
    let finish!: (value: RemoteDocContent) => void
    let signal!: AbortSignal
    provider.fetch = jest.fn(async (_ref, options) => {
      signal = options.signal!
      return new Promise<RemoteDocContent>((resolve) => {
        finish = resolve
      })
    })
    let dispose = registerDocsProvider(provider)
    jest.mocked(getDocsProvider).mockImplementation(lookupDocsProvider)
    updateDocumentMemory(tab.id, {
      seed: {
        title: "Kept",
        text: "user copy",
        format: "text",
        fetchedAt: 1,
        origin: "sent",
        completeness: { status: "complete" },
      },
    })
    const { result, unmount } = renderHook(() => useDocumentSnapshot("s", tab))
    let pending!: Promise<void>
    act(() => {
      pending = result.current.refresh(binding)
    })
    await waitFor(() => expect(signal).toBeDefined())
    act(() => {
      dispose()
      if (change === "replace")
        dispose = registerDocsProvider({ ...provider, fetch: async () => content("replacement") })
    })
    expect(signal.aborted).toBe(true)
    await act(async () => {
      await pending
      finish(content("late"))
    })
    expect(result.current.content?.text).toBe("user copy")
    expect(result.current.latest).toBeUndefined()
    if (change === "dispose") expect(result.current.error).toBe("notConfigured")
    unmount()
    dispose()
  }
)

it("finishes loading a kept asset even if the provider disappears during its read", async () => {
  const dispose = registerDocsProvider(provider)
  jest.mocked(getDocsProvider).mockImplementation(lookupDocsProvider)
  const sentTab = { ...tab, snapshotRef: { kind: "asset" as const, assetId: "saved" } }
  useDockDocumentsStore.getState().put("s", sentTab)
  let finish!: (asset: unknown) => void
  const pending = new Promise((resolve) => {
    finish = resolve
  })
  jest.mocked(getSessionAsset).mockReturnValue(pending as ReturnType<typeof getSessionAsset>)
  const { result } = renderHook(() => useDocumentSnapshot("s", sentTab))
  await waitFor(() => expect(getSessionAsset).toHaveBeenCalled())
  act(() => dispose())
  await act(async () =>
    finish({
      filename: "Report.txt",
      mediaType: "text/plain",
      createdAt: 123,
      revision: 1,
      extractedContent: { status: "ready", segments: [{ text: "kept body" }] },
    })
  )
  await waitFor(() => expect(result.current.content?.text).toBe("kept body"))
  expect(result.current.error).toBe("notConfigured")
})

it("distinguishes refreshOutcome failed with staleCacheShown from cached ready state (#19)", async () => {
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
    updateDocumentMemory(tab.id, {
      sent: {
        title: "Report",
        text: "cached body",
        format: "text",
        fetchedAt: 1,
        origin: "sent",
        completeness: { status: "complete" },
      },
    })
    jest.mocked(provider.fetch).mockRejectedValueOnce(new DocsProviderError("network"))

    const { result } = renderHook(() => useDocumentSnapshot("s", tab))
    expect(result.current.state).toBe("ready")
    expect(result.current.refreshOutcome).toBe("idle")

    await act(async () => {
      await result.current.refresh(undefined, { trigger: "manual" })
    })

    // Cached content stays readable (`state === "ready"`), while the refresh outcome
    // and telemetry explicitly report failure with `staleCacheShown: true`.
    expect(result.current.state).toBe("ready")
    expect(result.current.refreshFailed).toBe(true)
    expect(result.current.refreshOutcome).toBe("failed")
    expect(result.current.refreshTrigger).toBe("manual")
    await waitFor(() =>
      expect(captured).toContainEqual({
        name: "right_panel.attempt.settled",
        attributes: expect.objectContaining({
          entry: "manual-refresh",
          panelCategory: "document",
          warmth: "warm",
          outcome: "failed",
          reasonCode: "network",
          staleCacheShown: true,
        }),
      })
    )
  } finally {
    configureBehaviorEventExporters([])
    configureBehaviorTelemetrySettings(null)
  }
})
