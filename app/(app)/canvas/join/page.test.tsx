/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const push = jest.fn()
let searchParams = new URLSearchParams("")
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => searchParams,
}))

const setSelectedGuild = jest.fn()
jest.mock("@/stores/ui", () => ({
  useUIStore: <T,>(selector: (s: { setSelectedGuild: typeof setSelectedGuild }) => T): T =>
    selector({ setSelectedGuild }),
}))

const setActiveProject = jest.fn()
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: {
    getState: () => ({
      setActiveProject,
    }),
  },
}))

const mockFetchRemote = jest.fn()
jest.mock("@/lib/canvas/collaboration/canvas-transport", () => ({
  fetchRemoteCanvasDocument: (...args: unknown[]) => mockFetchRemote(...args),
}))

const documents: Record<
  string,
  { id: string; projectId?: string; title?: string; content?: string; language?: string }
> = {}
const setActiveCanvas = jest.fn()
const updateCanvasDocument = jest.fn()
const upsertRemoteCanvasDocument = jest.fn(
  (doc: {
    id: string
    projectId: string
    title: string
    content: string
    language: string
    updatedAt?: Date
  }) => {
    documents[doc.id] = doc
    return doc
  }
)
const storeApi = {
  get canvasDocuments() {
    return documents
  },
  getCanvasDocumentForWorkspace: (id: string, projectId?: string) => {
    const doc = documents[id]
    if (!doc) return null
    if (projectId && doc.projectId && doc.projectId !== projectId) return null
    return doc
  },
  setActiveCanvas,
  updateCanvasDocument,
  upsertRemoteCanvasDocument,
}
jest.mock("@/stores/artifact/artifact-store", () => ({
  useArtifactStore: Object.assign(
    <T,>(selector?: (s: typeof storeApi) => T) => (selector ? selector(storeApi) : storeApi),
    { getState: () => storeApi }
  ),
}))

jest.mock("@cognia/logging", () => ({
  loggers: { canvas: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
}))

import CanvasJoinPage from "./page"

beforeEach(() => {
  push.mockClear()
  setActiveCanvas.mockClear()
  setActiveProject.mockClear()
  setSelectedGuild.mockClear()
  updateCanvasDocument.mockClear()
  upsertRemoteCanvasDocument.mockClear()
  mockFetchRemote.mockReset()
  mockFetchRemote.mockResolvedValue({ ok: false, reason: "not-found" })
  for (const key of Object.keys(documents)) delete documents[key]
})

function renderWith(search: string) {
  searchParams = new URLSearchParams(search)
  render(<CanvasJoinPage />)
}

describe("CanvasJoinPage", () => {
  it("opens a document this device has", async () => {
    documents["doc_1"] = { id: "doc_1", projectId: "ws_1" }
    renderWith("org=org_1&workspace=ws_1&document=doc_1")

    expect(await screen.findByTestId("canvas-join-open")).toBeInTheDocument()
    expect(screen.queryByTestId("canvas-join-error")).not.toBeInTheDocument()

    await userEvent.click(screen.getByTestId("canvas-join-open"))
    expect(setActiveCanvas).toHaveBeenCalledWith("doc_1")
    expect(setSelectedGuild).toHaveBeenCalledWith({ kind: "canvas" })
    expect(push).toHaveBeenCalledWith("/")
  })

  it("never opens Canvas for a link it could not honour", async () => {
    renderWith("session=eyJhIjoxfQ")
    await screen.findByTestId("canvas-join-error")
    expect(setSelectedGuild).not.toHaveBeenCalled()
    expect(setActiveCanvas).not.toHaveBeenCalled()
  })

  it("reports a malformed link", async () => {
    renderWith("org=org_1&workspace=ws_1")
    expect(await screen.findByTestId("canvas-join-error")).toHaveTextContent(/not a valid/i)
  })

  it("reports a bare visit with no link at all", async () => {
    renderWith("")
    expect(await screen.findByTestId("canvas-join-error")).toHaveTextContent(/does not name/i)
  })

  it("says so when the document is not on this device", async () => {
    // Reporting success and opening an empty document would be worse than
    // saying the document is not here.
    renderWith("org=org_1&workspace=ws_1&document=doc_missing")

    expect(await screen.findByTestId("canvas-join-error")).toHaveTextContent(/not on this device/i)
    expect(screen.queryByTestId("canvas-join-open")).not.toBeInTheDocument()
  })

  it("shows the document it is opening", async () => {
    documents["doc_1"] = { id: "doc_1", projectId: "ws_1" }
    renderWith("org=org_1&workspace=ws_1&document=doc_1")
    expect(await screen.findByText("doc_1")).toBeInTheDocument()
  })

  it("loads an authorized remote document on a cold device and switches workspace on open (W01)", async () => {
    mockFetchRemote.mockResolvedValue({
      ok: true,
      document: {
        id: "doc_remote",
        orgId: "org_1",
        workspaceId: "ws_2",
        title: "Shared Spec",
        language: "markdown",
        content: "# Remote text",
        updatedAt: 1_700_000_000_000,
      },
    })
    renderWith("org=org_1&workspace=ws_2&document=doc_remote")

    const openBtn = await screen.findByTestId("canvas-join-open")
    expect(mockFetchRemote).toHaveBeenCalledWith({
      orgId: "org_1",
      workspaceId: "ws_2",
      documentId: "doc_remote",
    })
    expect(upsertRemoteCanvasDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "doc_remote",
        projectId: "ws_2",
        title: "Shared Spec",
        content: "# Remote text",
      })
    )

    await userEvent.click(openBtn)
    expect(setActiveProject).toHaveBeenCalledWith("ws_2")
    expect(setActiveCanvas).toHaveBeenCalledWith("doc_remote")
    expect(setSelectedGuild).toHaveBeenCalledWith({ kind: "canvas" })
    expect(push).toHaveBeenCalledWith("/")
  })

  it("reports forbidden access distinctly when the server denies membership (W01)", async () => {
    mockFetchRemote.mockResolvedValue({ ok: false, reason: "forbidden" })
    renderWith("org=org_1&workspace=ws_2&document=doc_secret")
    expect(await screen.findByTestId("canvas-join-error")).toHaveTextContent(/do not have access/i)
    expect(screen.queryByTestId("canvas-join-open")).not.toBeInTheDocument()
  })

  it("sanitizes invalid remote updatedAt and unknown language values before upsert (W01)", async () => {
    mockFetchRemote.mockResolvedValue({
      ok: true,
      document: {
        id: "doc_weird",
        orgId: "org_1",
        workspaceId: "ws_2",
        title: "Odd Meta",
        language: "cobol-99",
        content: "hello",
        updatedAt: Number.NaN,
      },
    })
    renderWith("org=org_1&workspace=ws_2&document=doc_weird")
    await screen.findByTestId("canvas-join-open")
    expect(upsertRemoteCanvasDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "doc_weird",
        language: "plaintext",
        updatedAt: expect.any(Date),
      })
    )
    const passedDate = upsertRemoteCanvasDocument.mock.calls[0][0].updatedAt as Date
    expect(Number.isNaN(passedDate.getTime())).toBe(false)
  })

  it("verifies a legacy local document without projectId remotely before modifying workspace ownership (F18)", async () => {
    documents["doc_legacy"] = { id: "doc_legacy", title: "Local Draft", content: "mine" }
    mockFetchRemote.mockResolvedValue({ ok: false, reason: "not-found" })
    renderWith("org=org_1&workspace=ws_evil&document=doc_legacy")

    expect(await screen.findByTestId("canvas-join-error")).toHaveTextContent(/not on this device/i)
    expect(mockFetchRemote).toHaveBeenCalledWith({
      orgId: "org_1",
      workspaceId: "ws_evil",
      documentId: "doc_legacy",
    })
    expect(screen.queryByTestId("canvas-join-open")).not.toBeInTheDocument()
    expect(updateCanvasDocument).not.toHaveBeenCalled()
    expect(upsertRemoteCanvasDocument).not.toHaveBeenCalled()
    expect(documents["doc_legacy"].projectId).toBeUndefined()
  })

  it("rejects remote documents whose workspace does not match the share link (F18)", async () => {
    documents["doc_legacy"] = { id: "doc_legacy", title: "Local Draft", content: "mine" }
    mockFetchRemote.mockResolvedValue({
      ok: true,
      document: {
        id: "doc_legacy",
        orgId: "org_1",
        workspaceId: "ws_other",
        title: "Remote",
        language: "markdown",
        content: "remote",
        updatedAt: 1_700_000_000_000,
      },
    })
    renderWith("org=org_1&workspace=ws_expected&document=doc_legacy")

    expect(await screen.findByTestId("canvas-join-error")).toBeInTheDocument()
    expect(upsertRemoteCanvasDocument).not.toHaveBeenCalled()
    expect(documents["doc_legacy"].projectId).toBeUndefined()
  })
})
