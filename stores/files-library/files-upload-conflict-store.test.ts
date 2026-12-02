import { useFilesUploadConflictStore } from "./files-upload-conflict-store"

describe("useFilesUploadConflictStore", () => {
  afterEach(() => {
    useFilesUploadConflictStore.setState({ pending: null })
  })

  it("resolves ask() when decide() is called with action and applyToAll", async () => {
    const promise = useFilesUploadConflictStore
      .getState()
      .ask({ name: "report.pdf", path: "Docs/report.pdf", existingVersionId: "tfv_1" }, 2)
    expect(useFilesUploadConflictStore.getState().pending).toMatchObject({
      conflict: { name: "report.pdf", path: "Docs/report.pdf" },
      remainingCount: 2,
    })
    useFilesUploadConflictStore.getState().decide("new-version", true)
    await expect(promise).resolves.toEqual({ action: "new-version", applyToAll: true })
    expect(useFilesUploadConflictStore.getState().pending).toBeNull()
  })

  it("resolves as skip when cancelled", async () => {
    const promise = useFilesUploadConflictStore.getState().ask({ name: "a.txt", path: "a.txt" }, 0)
    useFilesUploadConflictStore.getState().cancel()
    await expect(promise).resolves.toEqual({ action: "skip", applyToAll: false })
  })
})
