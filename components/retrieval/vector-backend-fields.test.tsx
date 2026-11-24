/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("@/lib/utils", () => ({
  ...jest.requireActual("@/lib/utils"),
  isTauri: jest.fn(() => true),
}))
jest.mock("@/lib/tauri/opener", () => ({
  revealInExplorer: jest.fn().mockResolvedValue(undefined),
}))
jest.mock("@cognia/vector/readiness", () => ({
  verifyVectorBackendReadiness: jest.fn(),
}))
jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))
jest.mock("@tauri-apps/api/path", () => ({
  appDataDir: jest.fn().mockResolvedValue("/data"),
  join: jest.fn(async (...parts: string[]) => parts.join("/")),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { invoke } from "@tauri-apps/api/core"
import { toast } from "sonner"
import { verifyVectorBackendReadiness } from "@cognia/vector/readiness"
import { revealInExplorer } from "@/lib/tauri/opener"
import { DEFAULT_RETRIEVAL_SETTINGS, type RetrievalSettings } from "@/types/retrieval/settings"
import {
  NativeBackendFields,
  VectorBackendFields,
  VectorBackendReadiness,
} from "./vector-backend-fields"

const mockedInvoke = invoke as jest.Mock
const mockedVerify = verifyVectorBackendReadiness as jest.Mock
const mockedToast = toast as unknown as { success: jest.Mock; error: jest.Mock }

beforeEach(() => jest.clearAllMocks())

describe("VectorBackendFields", () => {
  it.each([
    ["qdrant", "URL", "http://q", { qdrant: { url: "http://q" } }],
    ["weaviate", "URL", "https://w", { weaviate: { url: "https://w" } }],
    ["milvus", "Address", "m:19530", { milvus: { address: "m:19530" } }],
    ["pinecone", "Index name", "idx", { pinecone: { apiKey: "", indexName: "idx" } }],
  ] as const)("edits the %s connection fields", (backend, label, value, patch) => {
    const onPatch = jest.fn()
    render(<VectorBackendFields storage={{ vectorBackend: backend }} onPatch={onPatch} />)
    fireEvent.change(screen.getByLabelText(label), { target: { value } })
    expect(onPatch).toHaveBeenLastCalledWith(patch)
  })

  it("keeps secrets in password fields", () => {
    render(
      <VectorBackendFields
        storage={{ vectorBackend: "qdrant", qdrant: { url: "", apiKey: "k" } }}
        onPatch={jest.fn()}
      />
    )
    expect(screen.getByLabelText("API key (optional)")).toHaveAttribute("type", "password")
  })

  it("explains a retired embedded Chroma row and normalises it to server mode", () => {
    const onPatch = jest.fn()
    render(
      <VectorBackendFields
        storage={{ vectorBackend: "chroma", chroma: { mode: "embedded" } }}
        onPatch={onPatch}
      />
    )
    expect(screen.getByRole("status")).toHaveTextContent(/Embedded Chroma has been retired/)
    fireEvent.change(screen.getByLabelText("Server URL"), { target: { value: "http://c" } })
    expect(onPatch).toHaveBeenCalledWith({ chroma: { mode: "server", serverUrl: "http://c" } })
  })

  it("shows the local store controls for the native backend", () => {
    render(<VectorBackendFields storage={{ vectorBackend: "native" }} onPatch={jest.fn()} />)
    expect(screen.getByRole("button", { name: "Open data folder" })).toBeInTheDocument()
  })
})

describe("NativeBackendFields", () => {
  it("reveals the vectors file in the OS file manager", async () => {
    const user = userEvent.setup()
    render(<NativeBackendFields />)
    await user.click(screen.getByRole("button", { name: "Open data folder" }))
    await waitFor(() =>
      expect(revealInExplorer).toHaveBeenCalledWith("/data/cognia/vectors.sqlite")
    )
  })

  it("resets the store only after confirmation", async () => {
    const user = userEvent.setup()
    mockedInvoke.mockResolvedValue(undefined)
    render(<NativeBackendFields />)

    await user.click(screen.getByRole("button", { name: /reset vector store/i }))
    await screen.findByRole("alertdialog")
    await user.click(screen.getByRole("button", { name: /cancel/i }))
    expect(mockedInvoke).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: /reset vector store/i }))
    await screen.findByRole("alertdialog")
    await user.click(screen.getByRole("button", { name: /confirm reset/i }))
    await waitFor(() => expect(mockedInvoke).toHaveBeenCalledWith("vector_reset_store"))
    expect(mockedToast.success).toHaveBeenCalled()
  })

  it("reports a failed reset", async () => {
    const user = userEvent.setup()
    mockedInvoke.mockRejectedValue(new Error("disk full"))
    render(<NativeBackendFields />)
    await user.click(screen.getByRole("button", { name: /reset vector store/i }))
    await screen.findByRole("alertdialog")
    await user.click(screen.getByRole("button", { name: /confirm reset/i }))
    await waitFor(() =>
      expect(mockedToast.error).toHaveBeenCalledWith(expect.stringContaining("disk full"))
    )
  })
})

describe("VectorBackendReadiness", () => {
  const qdrant: RetrievalSettings = {
    ...DEFAULT_RETRIEVAL_SETTINGS,
    storage: { vectorBackend: "qdrant", qdrant: { url: "http://localhost:6334", apiKey: "q" } },
  }

  it("saves first, then probes the store through its retrieval credential id", async () => {
    const user = userEvent.setup()
    const persist = jest.fn(async () => true)
    mockedVerify.mockResolvedValue({ state: "operational" })
    render(<VectorBackendReadiness settings={qdrant} saving={false} persistSettings={persist} />)

    await user.click(screen.getByRole("button", { name: /save and test connection/i }))

    await waitFor(() =>
      expect(screen.getByTestId("retrieval-vector-readiness")).toHaveTextContent("Operational")
    )
    expect(persist).toHaveBeenCalled()
    // No embedding key is needed to test reachability.
    expect(mockedVerify).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "qdrant",
        configId: "retrieval-qdrant",
        qdrantUrl: "http://localhost:6334",
      })
    )
  })

  it("does not probe when the save failed", async () => {
    const user = userEvent.setup()
    render(
      <VectorBackendReadiness
        settings={qdrant}
        saving={false}
        persistSettings={async () => false}
      />
    )
    await user.click(screen.getByRole("button", { name: /save and test connection/i }))
    await waitFor(() => expect(mockedVerify).not.toHaveBeenCalled())
    expect(screen.queryByTestId("retrieval-vector-readiness")).toBeNull()
  })

  it("is disabled until the backend's required fields are filled", () => {
    render(
      <VectorBackendReadiness
        settings={{ ...DEFAULT_RETRIEVAL_SETTINGS, storage: { vectorBackend: "qdrant" } }}
        saving={false}
        persistSettings={async () => true}
      />
    )
    expect(screen.getByRole("button", { name: /save and test connection/i })).toBeDisabled()
    expect(screen.getByText(/complete the required backend fields/i)).toBeInTheDocument()
  })
})
