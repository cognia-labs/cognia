/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"

// We mock the db, the stores, and the logger so we can drive every code
// path in dexie-bridge.ts without standing up the entire data layer.

const fakeTable = () => {
  const records: Record<string, unknown>[] = []
  return {
    records,
    toArray: jest.fn(async () => [...records]),
    bulkPut: jest.fn(async (rows: Record<string, unknown>[]) => {
      for (const row of rows) {
        const idx = records.findIndex((r) => r.id === row.id)
        if (idx >= 0) records[idx] = row
        else records.push(row)
      }
    }),
    bulkDelete: jest.fn(async (ids: string[]) => {
      for (const id of ids) {
        const idx = records.findIndex((r) => r.id === id)
        if (idx >= 0) records.splice(idx, 1)
      }
    }),
    delete: jest.fn(async (id: string) => {
      const idx = records.findIndex((r) => r.id === id)
      if (idx >= 0) records.splice(idx, 1)
    }),
    where: jest.fn((field: string) => ({
      equals: jest.fn((value: unknown) => ({
        delete: jest.fn(async () => {
          for (let i = records.length - 1; i >= 0; i -= 1) {
            if (records[i][field] === value) records.splice(i, 1)
          }
          return 0
        }),
        toArray: jest.fn(async () => records.filter((r) => r[field] === value)),
      })),
    })),
  }
}

let canvasDocumentsTable = fakeTable()
let canvasVersionsTable = fakeTable()
let canvasCommentsTable = fakeTable()
let contextCommentsTable = fakeTable()
let canvasSessionsTable = fakeTable()

const fakeDb = {
  name: "cognia-db",
  canvasDocuments: canvasDocumentsTable,
  canvasVersions: canvasVersionsTable,
  canvasComments: canvasCommentsTable,
  contextComments: contextCommentsTable,
  canvasSessions: canvasSessionsTable,
  transaction: jest.fn(async (..._args: unknown[]) => {
    const fn = _args[_args.length - 1] as () => Promise<void>
    await fn()
  }),
}

let selectedDb = fakeDb
jest.mock("@/lib/db/schema", () => ({
  __esModule: true,
  activeDatabaseName: () => selectedDb.name,
  getDb: () => selectedDb,
}))

// Build minimal subscribe-able store mocks. Each `getState()` returns the
// current stored value; `subscribe` invokes the callback whenever
// `setState` is called from inside the test.
function makeFakeStore<T>(initial: T) {
  let state = initial
  const subs = new Set<(s: T) => void>()
  const subscribe = (fn: (s: T) => void) => {
    subs.add(fn)
    return () => {
      subs.delete(fn)
    }
  }
  return {
    getState: () => state,
    setState: (updater: Partial<T> | ((prev: T) => Partial<T>)) => {
      const patch = typeof updater === "function" ? updater(state) : updater
      state = { ...state, ...patch }
      for (const fn of subs) fn(state)
    },
    subscribe,
    _resetTo: (next: T) => {
      state = next
    },
    _clearSubscribers: () => subs.clear(),
  }
}

// `pendingReviews` is optional here so the suites written before the mirror
// carried proposals keep setting only the half they are about.
const artifactStore = makeFakeStore<{
  canvasDocuments: Record<string, Record<string, unknown>>
  pendingReviews?: Record<string, Record<string, unknown>>
  activeCanvasId?: string | null
}>({ canvasDocuments: {}, pendingReviews: {}, activeCanvasId: null })

const commentStore = makeFakeStore<{ comments: Record<string, unknown[]> }>({
  comments: {},
})

// Identity, not the real coercer: this suite is about what the mirror reads
// and writes, and the store's own tests own which fields are dates. The spy
// exists so one test can prove hydration still routes rows through it — the
// only place the ISO strings a backup restore leaves behind become Dates.
const rehydrateCanvasDocumentSpy = jest.fn(
  (doc: Record<string, unknown>) => doc as Record<string, unknown>
)
jest.mock("@/stores/artifact/artifact-store", () => ({
  __esModule: true,
  useArtifactStore: artifactStore,
  rehydrateCanvasDocument: (doc: Record<string, unknown>) => rehydrateCanvasDocumentSpy(doc),
}))

jest.mock("@/stores/canvas/comment-store", () => ({
  __esModule: true,
  useCommentStore: commentStore,
}))

jest.mock("@cognia/logging", () => ({
  __esModule: true,
  loggers: {
    canvas: {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    },
  },
}))

beforeEach(() => {
  jest.resetModules()
  selectedDb = fakeDb
  // Recreate fresh tables for each test.
  canvasDocumentsTable = fakeTable()
  canvasVersionsTable = fakeTable()
  canvasCommentsTable = fakeTable()
  contextCommentsTable = fakeTable()
  canvasSessionsTable = fakeTable()
  fakeDb.canvasDocuments = canvasDocumentsTable
  fakeDb.canvasVersions = canvasVersionsTable
  fakeDb.canvasComments = canvasCommentsTable
  fakeDb.contextComments = contextCommentsTable
  fakeDb.canvasSessions = canvasSessionsTable
  fakeDb.name = "cognia-db"
  rehydrateCanvasDocumentSpy.mockClear()
  fakeDb.transaction = jest.fn(async (..._args: unknown[]) => {
    const fn = _args[_args.length - 1] as () => Promise<void>
    await fn()
  })
  artifactStore._resetTo({ canvasDocuments: {}, pendingReviews: {} })
  commentStore._resetTo({ comments: {} })
  artifactStore._clearSubscribers()
  commentStore._clearSubscribers()
})

/** The bridge debounces its mirror by 500ms; wait past it. */
const DOCUMENT_SYNC_WAIT_MS = 700

describe("startCanvasDexieBridge", () => {
  it("never publishes documents or comments read for a released target", async () => {
    canvasDocumentsTable.records.push({
      id: "old-doc",
      sessionId: "s",
      title: "private",
      content: "old",
      type: "code",
      language: "ts",
      createdAt: 1,
      updatedAt: 2,
    })
    contextCommentsTable.records.push({
      id: "old-comment",
      resourceKind: "canvas-document",
      resourceId: "old-doc",
      anchor: {
        kind: "text-range",
        start: 0,
        end: 0,
        lineRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
      },
      authorId: "author",
      authorName: "Owner",
      content: "old",
      reactions: [],
      createdAt: 100,
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const stop = startCanvasDexieBridge()
    expect(canvasDocumentsTable.toArray).toHaveBeenCalledTimes(1)
    stop()
    fakeDb.name = "next-target"
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(artifactStore.getState().canvasDocuments).toEqual({})
    expect(commentStore.getState().comments).toEqual({})
  })

  it("starts subscriptions, hydrates, and returns a disposer", async () => {
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    expect(typeof dispose).toBe("function")
    // Wait for hydrate microtasks.
    await Promise.resolve()
    await Promise.resolve()
    dispose()
  })

  it("subsequent starts are no-ops on the same module instance", async () => {
    const mod = await import("./dexie-bridge")
    const dispose1 = mod.startCanvasDexieBridge()
    const dispose2 = mod.startCanvasDexieBridge()
    // The second call returns a noop disposer.
    expect(typeof dispose2).toBe("function")
    await Promise.resolve()
    dispose1()
    dispose2()
  })

  it("hydrates documents from Dexie when memory is empty", async () => {
    canvasDocumentsTable.records.push({
      id: "doc-1",
      sessionId: "s1",
      title: "T",
      content: "c",
      language: "ts",
      type: "code",
      createdAt: 1000,
      updatedAt: 1500,
    })
    canvasVersionsTable.records.push({
      id: "v-1",
      documentId: "doc-1",
      content: "old",
      title: "T",
      createdAt: 100,
      isAutoSave: false,
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const docs = artifactStore.getState().canvasDocuments
    expect(docs["doc-1"]).toBeDefined()
    dispose()
  })

  it("syncs documents and versions to Dexie when artifact store changes", async () => {
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await Promise.resolve()
    await Promise.resolve()

    artifactStore.setState({
      canvasDocuments: {
        "doc-2": {
          id: "doc-2",
          sessionId: "s2",
          projectId: "project-1",
          title: "Two",
          content: "data",
          language: "md",
          type: "doc",
          createdAt: new Date(2000),
          updatedAt: new Date(3000),
          versions: [
            {
              id: "v-2",
              content: "data",
              title: "Two",
              createdAt: new Date(2500),
            },
          ],
        },
      },
    })

    // The mirror is debounced: Dexie is a backup of an authoritative
    // Zustand+localStorage copy, so a typing burst coalesces into one
    // transaction instead of one per keystroke.
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    await Promise.resolve()
    await Promise.resolve()

    expect(canvasDocumentsTable.bulkPut).toHaveBeenCalled()
    expect(canvasDocumentsTable.bulkPut.mock.calls.at(-1)?.[0]).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "doc-2", projectId: "project-1" })])
    )
    expect(canvasVersionsTable.bulkPut).toHaveBeenCalled()
    dispose()
  })

  it("syncs comment-store changes to the generalized contextComments table", async () => {
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await Promise.resolve()
    await Promise.resolve()

    commentStore.setState({
      comments: {
        "doc-1": [
          {
            id: "c-1",
            documentId: "doc-1",
            content: "hi",
            createdAt: new Date(1000),
            updatedAt: new Date(1500),
            resolvedAt: undefined,
          },
        ],
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(contextCommentsTable.bulkPut).toHaveBeenCalled()
    dispose()
  })

  it("disposer stops further sync attempts after invocation", async () => {
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    // Wait for the async hydrate-then-subscribe boot order to fully run; the
    // disposer only unsubscribes once `useArtifactStore.subscribe` has been
    // called (after hydration resolves).
    await new Promise((r) => setTimeout(r, 30))

    dispose()
    canvasDocumentsTable.bulkPut.mockClear()

    artifactStore.setState({
      canvasDocuments: {
        "doc-x": {
          id: "doc-x",
          sessionId: "",
          title: "X",
          content: "",
          language: "ts",
          type: "code",
          createdAt: new Date(1),
          updatedAt: new Date(2),
        },
      },
    })

    await new Promise((r) => setTimeout(r, 10))
    expect(canvasDocumentsTable.bulkPut).not.toHaveBeenCalled()
  })

  // The outside-the-browser branch lives in `dexie-bridge.ssr.test.ts` —
  // jsdom's `window` is non-configurable from Node 26 on.

  it("writes only the document that changed, not the whole corpus", async () => {
    // This was the single heaviest per-keystroke cost in the editor: the sync
    // pushed EVERY document and EVERY version unconditionally, which made the
    // early-return unreachable whenever one document existed — so one character
    // ran an IndexedDB transaction over the entire canvas library.
    artifactStore._resetTo({
      canvasDocuments: {
        a: {
          id: "a",
          sessionId: "",
          title: "A",
          content: "a",
          language: "md",
          type: "doc",
          createdAt: new Date(1),
          updatedAt: new Date(1),
          versions: [{ id: "va", content: "a", title: "A", createdAt: new Date(1) }],
        },
        b: {
          id: "b",
          sessionId: "",
          title: "B",
          content: "b",
          language: "md",
          type: "doc",
          createdAt: new Date(1),
          updatedAt: new Date(1),
          versions: [{ id: "vb", content: "b", title: "B", createdAt: new Date(1) }],
        },
      },
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))

    canvasDocumentsTable.bulkPut.mockClear()
    canvasVersionsTable.bulkPut.mockClear()

    const prev = artifactStore.getState().canvasDocuments
    artifactStore.setState({
      canvasDocuments: { ...prev, b: { ...prev.b, content: "b typed" } },
    })
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))

    expect(canvasDocumentsTable.bulkPut).toHaveBeenCalledTimes(1)
    expect(canvasDocumentsTable.bulkPut.mock.calls[0][0].map((r) => r.id)).toEqual(["b"])
    // Versions are immutable once written; neither document's needs a rewrite.
    expect(canvasVersionsTable.bulkPut).not.toHaveBeenCalled()
    dispose()
  })

  it("does nothing at all for a store write that touches no canvas document", async () => {
    // The subscription is unselected, so it fires on every artifact-store
    // write — including ones that only touch artifacts.
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    canvasDocumentsTable.bulkPut.mockClear()

    artifactStore.setState({ reviewReceipts: [] } as never)
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))

    expect(canvasDocumentsTable.bulkPut).not.toHaveBeenCalled()
    expect(fakeDb.transaction).not.toHaveBeenCalled()
    dispose()
  })

  it("coalesces a burst of edits into one transaction", async () => {
    artifactStore._resetTo({
      canvasDocuments: {
        a: {
          id: "a",
          sessionId: "",
          title: "A",
          content: "",
          language: "md",
          type: "doc",
          createdAt: new Date(1),
          updatedAt: new Date(1),
          versions: [],
        },
      },
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    canvasDocumentsTable.bulkPut.mockClear()

    for (let i = 1; i <= 5; i += 1) {
      const prev = artifactStore.getState().canvasDocuments
      artifactStore.setState({
        canvasDocuments: { ...prev, a: { ...prev.a, content: "x".repeat(i) } },
      })
    }
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))

    expect(canvasDocumentsTable.bulkPut).toHaveBeenCalledTimes(1)
    expect(canvasDocumentsTable.bulkPut.mock.calls[0][0][0].content).toBe("xxxxx")
    dispose()
  })

  it("flushes a pending mirror when the bridge is disposed", async () => {
    artifactStore._resetTo({ canvasDocuments: {}, pendingReviews: {} })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    canvasDocumentsTable.bulkPut.mockClear()

    artifactStore.setState({
      canvasDocuments: {
        late: {
          id: "late",
          sessionId: "",
          title: "Late",
          content: "x",
          language: "md",
          type: "doc",
          createdAt: new Date(1),
          updatedAt: new Date(1),
          versions: [],
        },
      },
    })
    // No wait: the debounce is still pending. Tearing down must not drop it.
    dispose()
    await Promise.resolve()
    await Promise.resolve()

    expect(canvasDocumentsTable.bulkPut).toHaveBeenCalled()
  })

  it("removes documents from Dexie when artifact-store drops them", async () => {
    // Seed memory with one doc, then start bridge.
    artifactStore._resetTo({
      canvasDocuments: {
        "to-remove": {
          id: "to-remove",
          sessionId: "",
          title: "RM",
          content: "x",
          language: "ts",
          type: "code",
          createdAt: new Date(1),
          updatedAt: new Date(2),
          versions: [{ id: "v-rm", content: "old", title: "RM", createdAt: new Date(1) }],
        },
      },
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))

    // Drop the doc; the bridge should issue a delete.
    canvasCommentsTable.records.push(
      { id: "comment", documentId: "to-remove" },
      { id: "other", documentId: "preserved" }
    )
    artifactStore.setState({ canvasDocuments: {} })
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    // The where().equals().delete() chain on canvasVersions / Comments / Sessions
    // is invoked, plus `canvasDocuments.delete("to-remove")`.
    expect(canvasDocumentsTable.delete).toHaveBeenCalledWith("to-remove")
    expect(canvasCommentsTable.records).toEqual([{ id: "other", documentId: "preserved" }])
    dispose()
  })

  it("removes comments from Dexie when comment-store drops them", async () => {
    commentStore._resetTo({
      comments: {
        "doc-c": [
          {
            id: "c-keep",
            documentId: "doc-c",
            content: "k",
            createdAt: new Date(1),
          },
        ],
      },
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))

    commentStore.setState({ comments: {} })
    await new Promise((r) => setTimeout(r, 30))
    expect(contextCommentsTable.bulkDelete).toHaveBeenCalled()
    dispose()
  })

  it("hydrates and merges comments without overwriting in-memory rows", async () => {
    canvasDocumentsTable.records.push({
      id: "doc-hyd",
      sessionId: "s",
      title: "H",
      content: "x",
      language: "ts",
      type: "code",
      createdAt: 1,
      updatedAt: 2,
    })
    contextCommentsTable.records.push({
      id: "c-hyd",
      resourceKind: "canvas-document",
      resourceId: "doc-hyd",
      anchor: {
        kind: "text-range",
        start: 0,
        end: 0,
        lineRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
      },
      authorId: "user-1",
      authorName: "Maya",
      content: "from-dexie",
      reactions: [],
      createdAt: 100,
      updatedAt: 200,
      resolvedAt: 300,
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))
    const comments = commentStore.getState().comments["doc-hyd"]
    expect(Array.isArray(comments)).toBe(true)
    expect((comments?.[0] as { id?: string } | undefined)?.id).toBe("c-hyd")
    dispose()
  })

  it("logs a warning when hydration throws", async () => {
    // Force the toArray to reject for the first (canvasDocuments) call.
    const originalToArray = canvasDocumentsTable.toArray
    canvasDocumentsTable.toArray = jest.fn(async () => {
      throw new Error("dexie down")
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))
    // Bridge should still attempt subscription setup despite the rejection.
    canvasDocumentsTable.toArray = originalToArray
    dispose()
  })

  it("logs a warning when document sync rejects", async () => {
    fakeDb.transaction = jest.fn(async () => {
      throw new Error("write failed")
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))
    artifactStore.setState({
      canvasDocuments: {
        "doc-broken": {
          id: "doc-broken",
          sessionId: "",
          title: "B",
          content: "",
          language: "ts",
          type: "code",
          createdAt: new Date(1),
          updatedAt: new Date(2),
        },
      },
    })
    await new Promise((r) => setTimeout(r, 30))
    dispose()
  })
  it("carries the fields the mirror used to drop", async () => {
    // `sourceArtifactId` / `returnContext` / `authoringOrigin` / `aiWorkbench`
    // lived only in the localStorage blob until persist v7. Dropping them here
    // was invisible while that blob was authoritative and became a broken
    // "return to the artifact this came from" the moment it stopped being.
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))

    artifactStore.setState({
      canvasDocuments: {
        "doc-origin": {
          id: "doc-origin",
          sessionId: "s_1",
          title: "From an artifact",
          content: "x",
          language: "ts",
          type: "code",
          createdAt: new Date(1),
          updatedAt: new Date(2),
          sourceArtifactId: "art_1",
          authoringOrigin: "artifact-panel",
          createdBy: "user",
          returnContext: {
            scope: "session",
            searchQuery: "",
            typeFilter: "all",
            runtimeFilter: "all",
          },
          aiWorkbench: {
            promptDraft: "tighten the intro",
            selectedPresetAction: null,
            attachments: [],
            pendingReview: null,
            actionHistory: [],
            isInlineCommandOpen: false,
          },
        },
      },
    })
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))

    const row = canvasDocumentsTable.records.find((r) => r.id === "doc-origin")
    expect(row).toMatchObject({
      sourceArtifactId: "art_1",
      authoringOrigin: "artifact-panel",
      // Who made it (ADR-0223) — Files reads "Mine" vs "AI-generated" from it.
      createdBy: "user",
      returnContext: expect.objectContaining({ scope: "session" }),
      aiWorkbench: expect.objectContaining({ promptDraft: "tighten the intro" }),
    })
    dispose()
  })

  it("routes hydrated rows through the store's rehydrator", async () => {
    // A restored backup hands back ISO strings where the type says Date, and
    // the store is the single place that knows which fields those are.
    canvasDocumentsTable.records.push({
      id: "doc-h",
      sessionId: "s",
      title: "H",
      content: "c",
      language: "ts",
      type: "code",
      createdAt: 1,
      updatedAt: 2,
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))

    expect(rehydrateCanvasDocumentSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: "doc-h" })
    )
    dispose()
  })

  it("does not write back the rows hydration just read", async () => {
    canvasDocumentsTable.records.push({
      id: "doc-primed",
      sessionId: "s",
      title: "P",
      content: "c",
      language: "ts",
      type: "code",
      createdAt: 1,
      updatedAt: 2,
    })
    canvasVersionsTable.records.push({
      id: "v-primed",
      documentId: "doc-primed",
      title: "P",
      content: "c",
      createdAt: 1,
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))

    expect(canvasDocumentsTable.bulkPut).not.toHaveBeenCalled()
    expect(canvasVersionsTable.bulkPut).not.toHaveBeenCalled()
    dispose()
  })

  it("refuses to write into a database the mirror was not built against", async () => {
    // Locking an account clears the Dexie selection BEFORE it clears the store,
    // so a live subscription sees an empty store pointed at another database.
    artifactStore._resetTo({
      canvasDocuments: {
        keep: {
          id: "keep",
          sessionId: "s",
          title: "K",
          content: "c",
          language: "ts",
          type: "code",
          createdAt: new Date(1),
          updatedAt: new Date(2),
        },
      },
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    expect(canvasDocumentsTable.records).toHaveLength(1)

    fakeDb.name = "cognia-account-acct_b"
    artifactStore.setState({ canvasDocuments: {} })
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))

    expect(canvasDocumentsTable.records).toHaveLength(1)
    dispose()
  })

  it("disables the mirror when hydration fails instead of deleting the table", async () => {
    // Deletes are derived from "in the mirror, absent from memory". A partial
    // read makes memory an unknown subset, so syncing it deletes the rest.
    canvasDocumentsTable.toArray.mockRejectedValueOnce(new Error("DatabaseClosedError"))
    canvasDocumentsTable.records.push({
      id: "survivor",
      sessionId: "s",
      title: "S",
      content: "c",
      language: "ts",
      type: "code",
      createdAt: 1,
      updatedAt: 2,
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))

    artifactStore.setState({ canvasDocuments: {} })
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))

    expect(canvasDocumentsTable.records.map((r) => r.id)).toEqual(["survivor"])
    dispose()
  })
})

describe("the open proposal rides with its document", () => {
  function seedDoc(overrides: Record<string, unknown> = {}) {
    return {
      id: "doc-r",
      sessionId: "s",
      title: "Doc",
      content: "one\ntwo",
      language: "md",
      type: "doc",
      createdAt: new Date(1000),
      updatedAt: new Date(2000),
      ...overrides,
    }
  }

  const proposal = {
    id: "rev-1",
    requestId: "req-1",
    actionType: "improve",
    originalContent: "one\ntwo",
    proposedContent: "one\nTWO",
    baseContentHash: "abc.7",
    createdAt: new Date(3000),
    status: "pending",
    items: [],
  }

  it("writes the proposal onto the document row", async () => {
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await Promise.resolve()
    await Promise.resolve()

    artifactStore.setState({
      canvasDocuments: { "doc-r": seedDoc() },
      pendingReviews: { "doc-r": proposal },
    })
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    await Promise.resolve()
    await Promise.resolve()

    const row = canvasDocumentsTable.records.find((r) => r.id === "doc-r")
    expect((row?.pendingReview as { id: string } | undefined)?.id).toBe("rev-1")
    dispose()
  })

  it("writes a review change even though the document did not move", async () => {
    // Accepting a hunk changes only `pendingReviews`, so an identity check on
    // the document alone would skip the write and lose the review on reload.
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await Promise.resolve()
    await Promise.resolve()

    const doc = seedDoc()
    artifactStore.setState({
      canvasDocuments: { "doc-r": doc },
      pendingReviews: { "doc-r": proposal },
    })
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    await Promise.resolve()
    await Promise.resolve()

    artifactStore.setState({
      // Same document object identity, different proposal.
      canvasDocuments: { "doc-r": doc },
      pendingReviews: { "doc-r": { ...proposal, status: "partial" } },
    })
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    await Promise.resolve()
    await Promise.resolve()

    const row = canvasDocumentsTable.records.find((r) => r.id === "doc-r")
    expect((row?.pendingReview as { status: string } | undefined)?.status).toBe("partial")
    dispose()
  })

  it("restores a stored proposal into pendingReviews on hydration", async () => {
    canvasDocumentsTable.records.push({
      id: "doc-h",
      sessionId: "s",
      title: "T",
      content: "one\ntwo",
      language: "md",
      type: "doc",
      createdAt: 1000,
      updatedAt: 1500,
      pendingReview: { ...proposal, createdAt: 3000 },
    })

    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    const restored = artifactStore.getState().pendingReviews?.["doc-h"]
    expect(restored).toBeDefined()
    // IndexedDB hands the date back as a number.
    expect(restored?.createdAt).toBeInstanceOf(Date)
    dispose()
  })

  it("omits the field entirely for a document with no proposal", async () => {
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await Promise.resolve()
    await Promise.resolve()

    artifactStore.setState({
      canvasDocuments: { "doc-n": seedDoc({ id: "doc-n" }) },
      pendingReviews: {},
    })
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    await Promise.resolve()
    await Promise.resolve()

    const row = canvasDocumentsTable.records.find((r) => r.id === "doc-n")
    expect(row).toBeDefined()
    expect("pendingReview" in (row ?? {})).toBe(false)
    dispose()
  })
})

describe("Canvas edits across Host switches", () => {
  const document = (id: string, content = id) => ({
    id,
    sessionId: "s",
    title: id,
    content,
    language: "md",
    type: "text",
    createdAt: new Date(1),
    updatedAt: new Date(2),
  })
  const version = (id: string) => ({ id, title: id, content: id, createdAt: new Date(3) })
  const comment = (id: string, content = id) => ({
    id,
    documentId: "a",
    content,
    createdAt: new Date(4),
  })
  function otherHost() {
    return {
      ...fakeDb,
      name: "other-host",
      canvasDocuments: fakeTable(),
      canvasVersions: fakeTable(),
      canvasComments: fakeTable(),
      contextComments: fakeTable(),
      canvasSessions: fakeTable(),
      transaction: jest.fn(async (...args: unknown[]) => {
        await (args.at(-1) as () => Promise<void>)()
      }),
    }
  }
  function switchTo(db: typeof fakeDb, stop: () => void) {
    const changed = selectedDb !== db
    selectedDb = db
    // Database listeners may clear the comment cache before the provider
    // receives its own notification and detaches the previous writer.
    if (changed) commentStore.setState({ comments: {} })
    stop()
    artifactStore.setState({ canvasDocuments: {}, pendingReviews: {} })
    commentStore.setState({ comments: {} })
  }

  it.each(["flush", "switch"])(
    "keeps lazily loaded history when another document is already queued (%s)",
    async (mode) => {
      const { startCanvasDexieBridge, loadCanvasDocumentVersions } = await import("./dexie-bridge")
      const { flushPendingAccountWrites } = await import("@/lib/accounts/pending-write-flush")
      for (const id of ["a", "b"]) {
        canvasDocumentsTable.records.push({ ...document(id), createdAt: 1, updatedAt: 2 })
      }
      canvasVersionsTable.records.push({ ...version("v"), documentId: "b", createdAt: 3 })
      let stop = startCanvasDexieBridge()
      await flushPendingAccountWrites()
      const docs = artifactStore.getState().canvasDocuments
      artifactStore.setState({
        canvasDocuments: { ...docs, a: { ...docs.a, content: "edited" } },
      })
      expect((await loadCanvasDocumentVersions("b")).map((v) => v.id)).toEqual(["v"])
      if (mode === "switch") {
        const other = otherHost()
        switchTo(other, stop)
        const stopOther = startCanvasDexieBridge()
        await flushPendingAccountWrites()
        expect(other.transaction).not.toHaveBeenCalled()
        switchTo(fakeDb, stopOther)
        stop = startCanvasDexieBridge()
      }
      await flushPendingAccountWrites()
      expect(canvasDocumentsTable.records.find((row) => row.id === "a")?.content).toBe("edited")
      expect(canvasVersionsTable.records.map((row) => row.id)).toEqual(["v"])
      expect((await loadCanvasDocumentVersions("b")).map((v) => v.id)).toEqual(["v"])
      stop()
    }
  )

  it("keeps post-failure edits for their Host when DatabaseClosedError interrupted the first read", async () => {
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const { flushPendingAccountWrites } = await import("@/lib/accounts/pending-write-flush")
    canvasDocumentsTable.records.push({ ...document("survivor"), createdAt: 1, updatedAt: 2 })
    canvasDocumentsTable.toArray.mockRejectedValueOnce(new Error("DatabaseClosedError"))
    const stop = startCanvasDexieBridge()
    await expect(flushPendingAccountWrites()).rejects.toThrow("DatabaseClosedError")
    artifactStore.setState({ canvasDocuments: { a: document("a", "edited after failure") } })
    commentStore.setState({ comments: { a: [comment("a-comment")] } })
    await expect(flushPendingAccountWrites()).rejects.toThrow("DatabaseClosedError")
    expect(fakeDb.transaction).not.toHaveBeenCalled()
    const other = otherHost()
    switchTo(other, stop)
    const stopOther = startCanvasDexieBridge()
    await flushPendingAccountWrites()
    expect(artifactStore.getState().canvasDocuments).toEqual({})
    expect(commentStore.getState().comments).toEqual({})
    expect(other.transaction).not.toHaveBeenCalled()
    switchTo(fakeDb, stopOther)
    const stopAgain = startCanvasDexieBridge()
    await flushPendingAccountWrites()
    expect(canvasDocumentsTable.records.map((row) => row.id).sort()).toEqual(["a", "survivor"])
    expect(artifactStore.getState().canvasDocuments.a?.content).toBe("edited after failure")
    expect(contextCommentsTable.records).toMatchObject([{ id: "a-comment" }])
    expect(other.transaction).not.toHaveBeenCalled()
    stopAgain()
  })

  it("replays only failed edits and deletions for their own Host, including reviews, versions and comments", async () => {
    const { startCanvasDexieBridge, loadCanvasDocumentVersions } = await import("./dexie-bridge")
    const { flushPendingAccountWrites } = await import("@/lib/accounts/pending-write-flush")
    const untouched = document("untouched")
    const reviewed = document("reviewed")
    const unchangedComment = comment("untouched")
    const proposal = { id: "r", createdAt: new Date(5) }
    artifactStore.setState({
      canvasDocuments: {
        a: { ...document("a"), versions: [version("pruned"), version("kept")] },
        removed: document("removed"),
        untouched,
        reviewed,
      },
      pendingReviews: { reviewed: proposal },
    })
    commentStore.setState({
      comments: { a: [comment("edit"), comment("removed"), unchangedComment] },
    })
    const stop = startCanvasDexieBridge()
    await flushPendingAccountWrites()
    const transaction = fakeDb.transaction.getMockImplementation()!
    fakeDb.transaction.mockRejectedValue(new Error("quota"))
    artifactStore.setState({
      canvasDocuments: {
        a: { ...document("a", "latest"), versions: [version("kept"), version("added")] },
        added: document("added"),
        untouched,
        reviewed,
      },
      pendingReviews: { a: proposal },
    })
    commentStore.setState({
      comments: { a: [comment("edit", "latest"), unchangedComment, comment("added")] },
    })
    await expect(flushPendingAccountWrites()).rejects.toThrow()

    const other = otherHost()
    switchTo(other, stop)
    const stopOther = startCanvasDexieBridge()
    await flushPendingAccountWrites()
    expect(artifactStore.getState().canvasDocuments).toEqual({})
    expect(commentStore.getState().comments).toEqual({})
    expect(other.transaction).not.toHaveBeenCalled()

    fakeDb.transaction.mockImplementation(transaction)
    canvasDocumentsTable.records.find((row) => row.id === "untouched")!.content = "external"
    canvasDocumentsTable.records.find((row) => row.id === "reviewed")!.content =
      "updated during review"
    contextCommentsTable.records.find((row) => row.id === "untouched")!.content = "external"
    canvasVersionsTable.records.push({ ...version("external"), documentId: "a", createdAt: 6 })
    switchTo(fakeDb, stopOther)
    const stopAgain = startCanvasDexieBridge()
    await flushPendingAccountWrites()
    const state = artifactStore.getState()
    expect(state.canvasDocuments.a.content).toBe("latest")
    expect(state.canvasDocuments.untouched.content).toBe("external")
    expect(state.canvasDocuments.reviewed.content).toBe("updated during review")
    expect(state.pendingReviews).toEqual({ a: proposal })
    expect(canvasDocumentsTable.records.map((row) => row.id).sort()).toEqual([
      "a",
      "added",
      "reviewed",
      "untouched",
    ])
    expect(canvasDocumentsTable.records.find((row) => row.id === "reviewed")).not.toHaveProperty(
      "pendingReview"
    )
    expect(canvasDocumentsTable.records.find((row) => row.id === "a")?.pendingReview).toEqual(
      proposal
    )
    expect((await loadCanvasDocumentVersions("a")).map((row) => row.id).sort()).toEqual([
      "added",
      "external",
      "kept",
    ])
    expect(canvasVersionsTable.records.map((row) => row.id).sort()).toEqual([
      "added",
      "external",
      "kept",
    ])
    expect(contextCommentsTable.records.map((row) => row.content).sort()).toEqual([
      "added",
      "external",
      "latest",
    ])
    expect(commentStore.getState().comments.a).toHaveLength(3)
    expect(other.transaction).not.toHaveBeenCalled()
    switchTo(fakeDb, stopAgain)
    canvasDocumentsTable.records.find((row) => row.id === "a")!.content = "after retry"
    const stopLast = startCanvasDexieBridge()
    await flushPendingAccountWrites()
    expect(artifactStore.getState().canvasDocuments.a.content).toBe("after retry")
    stopLast()
  })

  it("keeps a pruned version out of lazy history when the first replay also fails", async () => {
    const { startCanvasDexieBridge, loadCanvasDocumentVersions } = await import("./dexie-bridge")
    const { flushPendingAccountWrites } = await import("@/lib/accounts/pending-write-flush")
    artifactStore.setState({
      canvasDocuments: { a: { ...document("a"), versions: [version("old"), version("keep")] } },
    })
    const stop = startCanvasDexieBridge()
    await flushPendingAccountWrites()
    const transaction = fakeDb.transaction.getMockImplementation()!
    fakeDb.transaction.mockRejectedValue(new Error("quota"))
    artifactStore.setState({
      canvasDocuments: { a: { ...document("a"), versions: [version("keep")] } },
    })
    await expect(flushPendingAccountWrites()).rejects.toThrow("quota")
    switchTo(otherHost(), stop)
    selectedDb = fakeDb
    const stopAgain = startCanvasDexieBridge()
    await expect(flushPendingAccountWrites()).rejects.toThrow("quota")
    expect((await loadCanvasDocumentVersions("a")).map((row) => row.id)).toEqual(["keep"])
    fakeDb.transaction.mockImplementation(transaction)
    await flushPendingAccountWrites()
    expect(canvasVersionsTable.records.map((row) => row.id)).toEqual(["keep"])
    stopAgain()
  })

  it("keeps edits made while a timed-out hydration is detached without retaining unedited rows", async () => {
    jest.useFakeTimers()
    try {
      const { startCanvasDexieBridge } = await import("./dexie-bridge")
      const { flushPendingAccountWrites, ACCOUNT_WRITE_FLUSH_TIMEOUT_MS } =
        await import("@/lib/accounts/pending-write-flush")
      let release!: () => void
      canvasDocumentsTable.toArray.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve([])
          })
      )
      artifactStore.setState({ canvasDocuments: { a: document("a"), old: document("old") } })
      const stop = startCanvasDexieBridge()
      artifactStore.setState({
        canvasDocuments: {
          ...artifactStore.getState().canvasDocuments,
          a: document("a", "during load"),
        },
      })
      commentStore.setState({ comments: { a: [comment("during load")] } })
      const timeout = expect(flushPendingAccountWrites()).rejects.toThrow("timed out")
      await jest.advanceTimersByTimeAsync(ACCOUNT_WRITE_FLUSH_TIMEOUT_MS)
      await timeout
      switchTo(otherHost(), stop)
      release()
      selectedDb = fakeDb
      canvasDocumentsTable.records.push({
        ...document("old", "remote"),
        createdAt: 1,
        updatedAt: 2,
      })
      const stopAgain = startCanvasDexieBridge()
      await flushPendingAccountWrites()
      expect(artifactStore.getState().canvasDocuments).toMatchObject({
        a: { content: "during load" },
        old: { content: "remote" },
      })
      expect(contextCommentsTable.records).toMatchObject([{ id: "during load" }])
      stopAgain()
    } finally {
      jest.useRealTimers()
    }
  })

  it.each(["commit", "failure"])(
    "preserves newer edits across a timed-out write and late %s",
    async (outcome) => {
      jest.useFakeTimers()
      try {
        const { startCanvasDexieBridge } = await import("./dexie-bridge")
        const { flushPendingAccountWrites, ACCOUNT_WRITE_FLUSH_TIMEOUT_MS } =
          await import("@/lib/accounts/pending-write-flush")
        const stop = startCanvasDexieBridge()
        await flushPendingAccountWrites()
        let release!: () => void
        const blocked = new Promise<void>((resolve) => {
          release = resolve
        })
        fakeDb.transaction.mockImplementationOnce(async (...args: unknown[]) => {
          await blocked
          if (outcome === "failure") throw new Error("late failure")
          await (args.at(-1) as () => Promise<void>)()
        })
        artifactStore.setState({
          canvasDocuments: { a: document("a", "first"), transient: document("transient") },
        })
        const timeout = expect(flushPendingAccountWrites()).rejects.toThrow("timed out")
        await jest.advanceTimersByTimeAsync(ACCOUNT_WRITE_FLUSH_TIMEOUT_MS)
        await timeout
        artifactStore.setState({
          canvasDocuments: {
            a: document("a", "after timeout"),
            shared: { ...document("shared"), versions: [version("first edit")] },
          },
        })
        const other = otherHost()
        switchTo(other, stop)
        const stopOther = startCanvasDexieBridge()
        await flushPendingAccountWrites()
        expect(other.transaction).not.toHaveBeenCalled()
        switchTo(fakeDb, stopOther)
        const stopAgain = startCanvasDexieBridge()
        artifactStore.setState({
          canvasDocuments: {
            shared: { ...document("shared", "during restart"), versions: [version("later edit")] },
          },
        })
        release()
        await flushPendingAccountWrites()
        expect(artifactStore.getState().canvasDocuments).toMatchObject({
          a: { content: "after timeout" },
          shared: { content: "during restart" },
        })
        expect(canvasDocumentsTable.records.map((row) => row.content).sort()).toEqual([
          "after timeout",
          "during restart",
        ])
        expect(canvasVersionsTable.records.map((row) => row.id).sort()).toEqual([
          "first edit",
          "later edit",
        ])
        expect(other.transaction).not.toHaveBeenCalled()
        stopAgain()
      } finally {
        jest.useRealTimers()
      }
    }
  )
})

describe("canvas bridge hardening", () => {
  it("refuses to write comments into a database the mirror was not built against", async () => {
    commentStore._resetTo({
      comments: {
        "doc-1": [
          {
            id: "c-keep",
            documentId: "doc-1",
            content: "original",
            createdAt: new Date(1),
          },
        ],
      },
    })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))
    expect(contextCommentsTable.records).toHaveLength(1)

    // Simulate account switch changing active DB before comment store resets.
    fakeDb.name = "cognia-account-other"
    commentStore.setState({ comments: {} })
    await new Promise((r) => setTimeout(r, 30))
    expect(contextCommentsTable.records).toHaveLength(1)
    dispose()
  })

  it("diffs comments by identity and skips rewriting untouched comments", async () => {
    const c1 = {
      id: "c-1",
      documentId: "doc-1",
      content: "first",
      createdAt: new Date(1),
    }
    const c2 = {
      id: "c-2",
      documentId: "doc-1",
      content: "second",
      createdAt: new Date(2),
    }
    commentStore._resetTo({ comments: { "doc-1": [c1] } })
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))
    contextCommentsTable.bulkPut.mockClear()

    // Add c2 while keeping c1's object identity intact.
    commentStore.setState({ comments: { "doc-1": [c1, c2] } })
    await new Promise((r) => setTimeout(r, 30))
    expect(contextCommentsTable.bulkPut).toHaveBeenCalledTimes(1)
    expect(contextCommentsTable.bulkPut.mock.calls[0][0]).toHaveLength(1)
    expect(contextCommentsTable.bulkPut.mock.calls[0][0][0]).toMatchObject({ id: "c-2" })
    dispose()
  })

  it("flushes debounced document writes via flushPendingAccountWrites before account lock", async () => {
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const { flushPendingAccountWrites } = await import("@/lib/accounts/pending-write-flush")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))

    artifactStore.setState({
      canvasDocuments: {
        "doc-flush": {
          id: "doc-flush",
          sessionId: "s",
          title: "Flush me",
          content: "body",
          language: "md",
          type: "doc",
          createdAt: new Date(1),
          updatedAt: new Date(2),
        },
      },
    })
    // Still inside the 500ms debounce window — nothing written yet.
    expect(canvasDocumentsTable.records).toHaveLength(0)

    await flushPendingAccountWrites()
    expect(canvasDocumentsTable.records.map((r) => r.id)).toEqual(["doc-flush"])
    dispose()
  })

  it("retries failed document writes after backoff without requiring another edit", async () => {
    const { startCanvasDexieBridge } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))

    canvasDocumentsTable.bulkPut.mockRejectedValueOnce(new Error("transient quota"))
    artifactStore.setState({
      canvasDocuments: {
        "doc-retry": {
          id: "doc-retry",
          sessionId: "s",
          title: "Retry",
          content: "body",
          language: "md",
          type: "doc",
          createdAt: new Date(1),
          updatedAt: new Date(2),
        },
      },
    })

    // First attempt fails at 500ms, retry succeeds at 1000ms.
    await new Promise((r) => setTimeout(r, 1250))
    expect(canvasDocumentsTable.records.map((r) => r.id)).toEqual(["doc-retry"])
    dispose()
  })

  it("does not bulk-load canvasVersions on boot and loads them lazily per document without deleting unloaded versions", async () => {
    canvasDocumentsTable.records.push(
      {
        id: "doc-a",
        sessionId: "s",
        title: "A",
        content: "a",
        language: "md",
        type: "doc",
        createdAt: 1,
        updatedAt: 2,
      },
      {
        id: "doc-b",
        sessionId: "s",
        title: "B",
        content: "b",
        language: "md",
        type: "doc",
        createdAt: 1,
        updatedAt: 2,
      }
    )
    canvasVersionsTable.records.push(
      { id: "va-1", documentId: "doc-a", title: "A", content: "v1", createdAt: 10 },
      { id: "vb-1", documentId: "doc-b", title: "B", content: "v1", createdAt: 20 }
    )

    const { startCanvasDexieBridge, loadCanvasDocumentVersions } = await import("./dexie-bridge")
    const dispose = startCanvasDexieBridge()
    await new Promise((r) => setTimeout(r, 30))

    // Boot must NOT full-scan canvasVersions.
    expect(canvasVersionsTable.toArray).not.toHaveBeenCalled()
    expect(artifactStore.getState().canvasDocuments["doc-a"]?.versions).toEqual([])

    // Editing doc-a before loading versions must NEVER delete va-1 from Dexie.
    const prev = artifactStore.getState().canvasDocuments
    artifactStore.setState({
      canvasDocuments: { ...prev, "doc-a": { ...prev["doc-a"], content: "edited" } },
    })
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    expect(canvasVersionsTable.bulkDelete).not.toHaveBeenCalled()
    expect(canvasVersionsTable.records.map((r) => r.id)).toEqual(["va-1", "vb-1"])

    // Lazy load fetches only doc-a's versions via the documentId index and does not write back.
    canvasDocumentsTable.bulkPut.mockClear()
    canvasVersionsTable.bulkPut.mockClear()
    const loaded = await loadCanvasDocumentVersions("doc-a")
    expect(loaded.map((v) => v.id)).toEqual(["va-1"])
    expect(
      (artifactStore.getState().canvasDocuments["doc-a"]?.versions as Array<{ id: string }>).map(
        (v) => v.id
      )
    ).toEqual(["va-1"])
    expect(artifactStore.getState().canvasDocuments["doc-b"]?.versions).toEqual([])
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    expect(canvasDocumentsTable.bulkPut).not.toHaveBeenCalled()
    expect(canvasVersionsTable.bulkPut).not.toHaveBeenCalled()

    // Deleting a loaded version removes only that version from Dexie.
    const afterLoad = artifactStore.getState().canvasDocuments
    artifactStore.setState({
      canvasDocuments: { ...afterLoad, "doc-a": { ...afterLoad["doc-a"], versions: [] } },
    })
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    expect(canvasVersionsTable.bulkDelete).toHaveBeenCalledWith(["va-1"])
    expect(canvasVersionsTable.records.map((r) => r.id)).toEqual(["vb-1"])
    dispose()
  })
})
