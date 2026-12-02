import { render, screen, fireEvent, act } from "@testing-library/react"

import { useFilesUploadConflictStore } from "@/stores/files-library/files-upload-conflict-store"

import { FilesUploadConflictDialog } from "./files-upload-conflict-dialog"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

describe("FilesUploadConflictDialog (F08)", () => {
  afterEach(() => {
    useFilesUploadConflictStore.setState({ pending: null })
  })

  it("renders conflict choices and resolves with applyToAll when checked", async () => {
    render(<FilesUploadConflictDialog />)
    let decisionPromise!: ReturnType<ReturnType<typeof useFilesUploadConflictStore.getState>["ask"]>
    act(() => {
      decisionPromise = useFilesUploadConflictStore
        .getState()
        .ask({ name: "spec.pdf", path: "Docs/spec.pdf", existingVersionId: "tfv_1" }, 3)
    })

    expect(screen.getByTestId("files-upload-conflict-dialog")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("files-upload-conflict-apply-all"))
    fireEvent.click(screen.getByTestId("files-upload-conflict-keep-both"))

    await expect(decisionPromise).resolves.toEqual({ action: "keep-both", applyToAll: true })
  })

  it("hides apply-to-all checkbox on single-file uploads and resolves new-version", async () => {
    render(<FilesUploadConflictDialog />)
    let decisionPromise!: ReturnType<ReturnType<typeof useFilesUploadConflictStore.getState>["ask"]>
    act(() => {
      decisionPromise = useFilesUploadConflictStore
        .getState()
        .ask({ name: "notes.md", path: "notes.md" }, 0)
    })

    expect(screen.queryByTestId("files-upload-conflict-apply-all")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("files-upload-conflict-new-version"))
    await expect(decisionPromise).resolves.toEqual({ action: "new-version", applyToAll: false })
  })
})
