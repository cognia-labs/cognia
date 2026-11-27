/**
 * @jest-environment jsdom
 */
import { act, render, screen } from "@testing-library/react"

import { FilesBackendProvider } from "@/hooks/files-library/files-backend"
import { createLocalFilesOps } from "@/lib/files-library/ops"
import type { FilesEntry } from "@/lib/files-library/types"
import { __resetPortsForTesting, __setPortForTesting } from "@/lib/modules/ports"
import { useFilesLibraryStore } from "@/stores/files-library"
import {
  SAVE_SOURCE_FAILURE,
  type SaveToTeamFilesDialogProps,
  type TeamFilesPort,
} from "@/types/modules/ports/team-files"

import { FilesSaveToTeamDialog, saveNameForEntry, saveSourceForEntry } from "./files-save-to-team"

function entry(overrides: Partial<FilesEntry> = {}): FilesEntry {
  return {
    key: "upload:a1",
    kind: "upload",
    sourceId: "a1",
    title: "report",
    mediaType: "application/pdf",
    byteSize: 12,
    projectIds: [],
    sessionIds: [],
    sharedWithMe: false,
    creator: "user",
    originAlive: true,
    createdAt: 1,
    updatedAt: 1,
    ownedByFiles: true,
    hidden: false,
    searchText: "report",
    ...overrides,
  } as FilesEntry
}

let dialogProps: SaveToTeamFilesDialogProps | null = null
const port: TeamFilesPort = {
  Places: () => null,
  Location: ({ children }) => <>{children}</>,
  SaveDialog: (props) => {
    dialogProps = props
    return props.open ? <div data-testid="save-dialog">{props.source?.name}</div> : null
  },
  PickInputsDialog: () => null,
  saveHeldBack: () => null,
}

function renderDialog(entries: FilesEntry[], payloadFor = jest.fn()) {
  const backend = {
    source: { entries, imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
    ops: { ...createLocalFilesOps(), payloadFor },
  }
  return render(
    <FilesBackendProvider backend={backend}>
      <FilesSaveToTeamDialog entries={entries} />
    </FilesBackendProvider>
  )
}

beforeEach(() => {
  dialogProps = null
  useFilesLibraryStore.setState({ saveToTeamTarget: null })
})
afterEach(() => __resetPortsForTesting())

describe("saveNameForEntry", () => {
  it("names an item as Download would: an upload by its title, an image with its extension", () => {
    expect(saveNameForEntry(entry({ title: "report.pdf" }))).toBe("report.pdf")
    expect(saveNameForEntry(entry({ kind: "image", title: "shot", mediaType: "image/png" }))).toBe(
      "shot.png"
    )
    expect(
      saveNameForEntry(
        entry({ title: "", workspace: { relPath: "src/main.rs" } as FilesEntry["workspace"] })
      )
    ).toBe("main.rs")
  })
})

describe("saveSourceForEntry", () => {
  it("reads the bytes only when asked, from the item's library", async () => {
    const blob = new Blob(["%PDF"])
    const payloadFor = jest.fn(async () => ({ blob, filename: "report.pdf" }))
    const source = saveSourceForEntry(entry(), { payloadFor }, "gone")
    expect(source).toMatchObject({ mediaType: "application/pdf", byteSize: 12 })
    expect(payloadFor).not.toHaveBeenCalled()
    const signal = new AbortController().signal
    await expect(source.read(signal)).resolves.toBe(blob)
    expect(payloadFor).toHaveBeenCalledWith(expect.objectContaining({ key: "upload:a1" }), {
      signal,
    })
  })

  it("fails with the source's own wording when the bytes are gone", async () => {
    const source = saveSourceForEntry(entry(), { payloadFor: async () => null }, "gone from here")
    const error = await source.read(new AbortController().signal).then(
      () => new Error("expected the read to fail"),
      (caught: unknown) => caught as Error
    )
    expect(error.message).toBe("gone from here")
    expect(error.cause).toBe(SAVE_SOURCE_FAILURE)
  })
})

describe("FilesSaveToTeamDialog", () => {
  it("draws nothing without a team files provider", () => {
    __setPortForTesting("team-files", null)
    useFilesLibraryStore.setState({ saveToTeamTarget: "upload:a1" })
    const { container } = renderDialog([entry()])
    expect(container).toBeEmptyDOMElement()
  })

  it("opens the module's dialog for the item asked for and closes through the store", () => {
    __setPortForTesting("team-files", port)
    renderDialog([entry({ title: "report.pdf" })])
    expect(screen.queryByTestId("save-dialog")).toBeNull()

    act(() => useFilesLibraryStore.getState().openSaveToTeam("upload:a1"))
    expect(screen.getByTestId("save-dialog")).toHaveTextContent("report.pdf")
    act(() => dialogProps!.onOpenChange(false))
    expect(useFilesLibraryStore.getState().saveToTeamTarget).toBeNull()
    expect(screen.queryByTestId("save-dialog")).toBeNull()
  })
})
