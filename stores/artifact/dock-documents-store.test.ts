/** @jest-environment jsdom */
import {
  persistedDockDocuments,
  selectActiveDockDocument,
  useDockDocumentsStore,
  type DockDocumentTab,
} from "./dock-documents-store"
import { registerDocsProvider } from "@/lib/docs-providers/registry"
import { flushPendingPersistWrites } from "@/stores/persist-storage"

const tab = (id = "d1"): DockDocumentTab => ({
  id,
  providerId: "lark",
  resourceKind: "doc",
  resourceId: "abcdefghijklmnop1234",
  url: "",
  title: "Report",
  view: "snapshot",
  openedAt: Date.now(),
})
it("persists only the matching copy's non-identifying capture provenance", () => {
  const remoteDocument = {
    v: 1,
    captureId: "46bc6e38-e2f3-4afc-88d7-998581a43532",
    connectionScoped: true,
    providerId: "lark",
    resourceKind: "doc",
    resourceId: tab().resourceId,
    url: "",
    title: "Report",
    fetchedAt: 1,
    completeness: { status: "complete" },
  }
  const saved = {
    bySession: {
      s: {
        documents: [
          {
            ...tab(),
            snapshotRef: { kind: "asset", assetId: "asset" },
            remoteDocument: { ...remoteDocument, connectionRef: "private", identityKey: "private" },
          },
        ],
        activeDocumentTabId: "d1",
        lastUsedAt: Date.now(),
      },
    },
  }
  const restored = persistedDockDocuments(saved)
  expect(restored.bySession.s.documents[0].remoteDocument).toEqual(remoteDocument)
  expect(JSON.stringify(restored)).not.toMatch(/connectionRef|identityKey|private/)
  saved.bySession.s.documents[0].remoteDocument.resourceId = "another-resource"
  expect(persistedDockDocuments(saved).bySession.s.documents[0]).not.toHaveProperty(
    "remoteDocument"
  )
})

beforeEach(() => {
  localStorage.clear()
  useDockDocumentsStore.setState({ bySession: {} })
})

it("restores a namespaced saved snapshot even while its plugin is unavailable, without trusting its URL", () => {
  const providerId = "plugin:persist/docs"
  const url = "https://docs.example.test/report"
  const saved = {
    bySession: {
      s: {
        documents: [
          {
            ...tab(),
            providerId,
            url,
            snapshotRef: { kind: "asset", assetId: "saved" },
            connectionRef: "private",
            text: "private",
          },
        ],
        activeDocumentTabId: "d1",
        lastUsedAt: Date.now(),
      },
    },
  }
  const unavailable = persistedDockDocuments(saved).bySession.s.documents[0]
  expect(unavailable).toMatchObject({ providerId, url: "", snapshotRef: { assetId: "saved" } })
  expect(unavailable).not.toHaveProperty("connectionRef")
  expect(unavailable).not.toHaveProperty("text")
  const dispose = registerDocsProvider({
    id: providerId,
    mentionPrefix: "persist.docs:",
    kinds: ["doc"],
    hosts: ["web"],
    urlOrigins: ["https://docs.example.test"],
    listAccounts: async () => [],
    matchRef: (address) => ({ kind: "doc", id: tab().resourceId, url: address }),
    fetch: jest.fn(),
  })
  expect(persistedDockDocuments(saved).bySession.s.documents[0].url).toBe(url)
  saved.bySession.s.documents[0].url = "javascript:alert(1)"
  expect(persistedDockDocuments(saved).bySession.s.documents[0].url).toBe("")
  dispose()
})

it("drops ephemeral tabs and all authority/body fields from durable descriptors", () => {
  useDockDocumentsStore.getState().put("s", tab())
  flushPendingPersistWrites()
  expect(JSON.parse(localStorage.getItem("cognia-dock-documents-v1")!).state.bySession).toEqual({})
  useDockDocumentsStore.getState().put("s", {
    ...tab("sent"),
    snapshotRef: { kind: "asset", assetId: "a", messageId: "m" },
    accountId: "secret-account",
    authorizationEpoch: "epoch",
    text: "private body",
  } as DockDocumentTab)
  flushPendingPersistWrites()
  const saved = localStorage.getItem("cognia-dock-documents-v1")!
  expect(saved).toContain('"assetId":"a"')
  for (const secret of ["secret-account", "epoch", "private body"])
    expect(saved).not.toContain(secret)
})
it("owns the active pointer and chooses a surviving document on close", () => {
  const store = useDockDocumentsStore.getState()
  store.put("s", tab())
  store.put("s", tab("d2"))
  store.activate("s", "d1")
  expect(selectActiveDockDocument(useDockDocumentsStore.getState(), "s")?.id).toBe("d1")
  store.activate("s", "absent")
  store.remove("s", "d1")
  expect(selectActiveDockDocument(useDockDocumentsStore.getState(), "s")?.id).toBe("d2")
  store.removeSession("s")
  expect(selectActiveDockDocument(useDockDocumentsStore.getState(), "s")).toBeNull()
})
it.each([
  null,
  [],
  "garbage",
  { bySession: [] },
  { bySession: { s: { documents: [null, {}], lastUsedAt: Date.now() } } },
])("rejects malformed persisted input %p", (value) => {
  expect(persistedDockDocuments(value)).toEqual({ bySession: {} })
})
it("has no migrate step and validates every merge", () => {
  const options = useDockDocumentsStore.persist.getOptions()
  const state = {
    bySession: {
      s: {
        documents: [{ ...tab(), snapshotRef: { kind: "asset", assetId: "a" } }],
        activeDocumentTabId: "missing",
        lastUsedAt: Date.now(),
      },
    },
  }
  expect(options.migrate).toBeUndefined()
  expect(
    options.merge!(state, useDockDocumentsStore.getState()).bySession.s.activeDocumentTabId
  ).toBe("d1")
  expect(
    options.merge!(
      { bySession: { s: { documents: ["garbage"] } } },
      useDockDocumentsStore.getState()
    ).bySession
  ).toEqual({})
})
it("prunes at 30 days and 200 sessions", () => {
  const bySession = Object.fromEntries(
    Array.from({ length: 205 }, (_, i) => [
      `s${i}`,
      {
        documents: [{ ...tab(), snapshotRef: { kind: "asset", assetId: "a" } }],
        activeDocumentTabId: "d1",
        lastUsedAt: Date.now() - i,
      },
    ])
  )
  bySession.old = { ...bySession.s0, lastUsedAt: Date.now() - 31 * 86400000 }
  const result = persistedDockDocuments({ bySession }).bySession
  expect(Object.keys(result)).toHaveLength(200)
  expect(result.old).toBeUndefined()
})
it("keeps runtime actions callable after hydrating whitelisted descriptors", async () => {
  flushPendingPersistWrites()
  localStorage.setItem(
    "cognia-dock-documents-v1",
    JSON.stringify({
      version: 1,
      state: {
        bySession: {
          s: {
            documents: [{ ...tab(), snapshotRef: { kind: "asset", assetId: "a" } }],
            activeDocumentTabId: "d1",
            lastUsedAt: Date.now(),
          },
        },
        put: "untrusted persisted action",
      },
    })
  )
  await useDockDocumentsStore.persist.rehydrate()
  expect(selectActiveDockDocument(useDockDocumentsStore.getState(), "s")?.id).toBe("d1")
  useDockDocumentsStore.getState().put("s", tab("next"))
  expect(selectActiveDockDocument(useDockDocumentsStore.getState(), "s")?.id).toBe("next")
})

it("preserves the comments view across persistence hydration", () => {
  const restored = persistedDockDocuments({
    bySession: {
      s: {
        documents: [
          { ...tab("c1"), view: "comments", snapshotRef: { kind: "asset", assetId: "a" } },
        ],
        activeDocumentTabId: "c1",
        lastUsedAt: Date.now(),
      },
    },
  })
  expect(restored.bySession.s.documents[0].view).toBe("comments")
})
