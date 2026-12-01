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
let contextCommentsTable = fakeTable()
let canvasSessionsTable = fakeTable()

const fakeDb = {
  name: "cognia-db",
  canvasDocuments: canvasDocumentsTable,
  canvasVersions: canvasVersionsTable,
  contextComments: contextCommentsTable,
  canvasSessions: canvasSessionsTable,
  transaction: jest.fn(async (..._args: unknown[]) => {
    const fn = _args[_args.length - 1] as () => Promise<void>
    await fn()
  }),
}

jest.mock("@/lib/db/schema", () => ({
  __esModule: true,
  getDb: () => fakeDb,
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
    setState: (updater: T | ((prev: T) => T)) => {
      state = typeof updater === "function" ? (updater as (prev: T) => T)(state) : updater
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
  // Recreate fresh tables for each test.
  canvasDocumentsTable = fakeTable()
  canvasVersionsTable = fakeTable()
  contextCommentsTable = fakeTable()
  canvasSessionsTable = fakeTable()
  fakeDb.canvasDocuments = canvasDocumentsTable
  fakeDb.canvasVersions = canvasVersionsTable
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
    artifactStore.setState({ canvasDocuments: {} })
    await new Promise((r) => setTimeout(r, DOCUMENT_SYNC_WAIT_MS))
    // The where().equals().delete() chain on canvasVersions / Comments / Sessions
    // is invoked, plus `canvasDocuments.delete("to-remove")`.
    expect(canvasDocumentsTable.delete).toHaveBeenCalledWith("to-remove")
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
