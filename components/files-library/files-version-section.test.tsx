/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"

import { downloadBlob } from "@/lib/files/download"
import { FilesBackendError, type FilesVersion } from "@/lib/files-library/ops"
import type { FilesEntry } from "@/lib/files-library/types"
import { TEAM_FILES_HELD_BACK } from "@/lib/team-files/files-entries"
import { useFilesTransferStore } from "@/stores/files-library/files-transfer-store"

import { FilesVersionSection } from "./files-version-section"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/files/download", () => ({ downloadBlob: jest.fn() }))

const ENTRY = {
  key: "team:ws_a:tfe_1",
  kind: "upload",
  title: "plan.pdf",
  team: {
    workspaceId: "ws_a",
    entryId: "tfe_1",
    path: "plan.pdf",
    revision: 2,
    version: {
      id: "tfv_current",
      byteLength: 10,
      sha256: "a".repeat(64),
      mediaType: "application/pdf",
    },
  },
} as FilesEntry

function version(id: string, extra: Partial<FilesVersion> = {}): FilesVersion {
  return {
    id,
    byteLength: 2048,
    sha256: "b".repeat(64),
    mediaType: "application/pdf",
    createdAt: Date.UTC(2026, 10, 20),
    uploadedBy: "usr_a",
    method: "person",
    current: false,
    pinnedBy: 0,
    ...extra,
  }
}

const VERSIONS = [
  version("tfv_current", { current: true, method: "agent", promotedFrom: "tfv_old" }),
  version("tfv_old", { pinnedBy: 2, method: "token" }),
]

function ops(overrides: Record<string, unknown> = {}) {
  return {
    capabilities: { write: true as const },
    listVersions: jest.fn(async () => VERSIONS),
    downloadVersion: jest.fn(async () => ({ blob: new Blob(["v"]), filename: "plan.pdf" })),
    promoteVersion: jest.fn(async () => undefined),
    ...overrides,
  } as unknown as Parameters<typeof FilesVersionSection>[0]["ops"]
}

beforeEach(() => {
  jest.clearAllMocks()
  useFilesTransferStore.getState().reset()
})

describe("FilesVersionSection", () => {
  it("lists every version newest first with how it was uploaded and its pins", async () => {
    render(<FilesVersionSection entry={ENTRY} ops={ops()} />)
    expect(screen.getByTestId("files-versions-loading")).toBeInTheDocument()
    const current = await screen.findByTestId("files-version-tfv_current")
    expect(current).toHaveTextContent("Current")
    expect(current).toHaveTextContent("Uploaded by an agent")
    expect(current).toHaveTextContent("Restored from an older version")
    // The current version cannot be promoted.
    expect(screen.queryByTestId("files-version-promote-tfv_current")).toBeNull()
    const old = screen.getByTestId("files-version-tfv_old")
    expect(old).toHaveTextContent("Pinned by 2 runs")
    expect(old).toHaveTextContent("Uploaded with an access token")
  })

  it("downloads a version as a team-download task", async () => {
    const backend = ops()
    render(<FilesVersionSection entry={ENTRY} ops={backend} />)
    fireEvent.click(await screen.findByTestId("files-version-download-tfv_old"))
    await waitFor(() => expect(downloadBlob).toHaveBeenCalled())
    expect(backend.downloadVersion).toHaveBeenCalledWith(
      ENTRY,
      VERSIONS[1],
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    expect(useFilesTransferStore.getState().tasks[0]).toMatchObject({
      kind: "team-download",
      status: "completed",
      name: "plan.pdf (version tfv_old)",
    })
  })

  it("fails the task with the worded reason when a download fails", async () => {
    const backend = ops({
      downloadVersion: jest.fn(async () => {
        throw new FilesBackendError("team_files_integrity")
      }),
    })
    render(<FilesVersionSection entry={ENTRY} ops={backend} />)
    fireEvent.click(await screen.findByTestId("files-version-download-tfv_old"))
    await waitFor(() => expect(useFilesTransferStore.getState().tasks[0]?.status).toBe("failed"))
    expect(toast.error).toHaveBeenCalledWith(useFilesTransferStore.getState().tasks[0]!.error)
  })

  it("makes an older version current again and reads the list again", async () => {
    const backend = ops()
    render(<FilesVersionSection entry={ENTRY} ops={backend} />)
    fireEvent.click(await screen.findByTestId("files-version-promote-tfv_old"))
    await waitFor(() => expect(backend.promoteVersion).toHaveBeenCalledWith(ENTRY, VERSIONS[1]))
    expect(toast.success).toHaveBeenCalledWith(
      "The older version is current again, as a new version."
    )
    await waitFor(() => expect(backend.listVersions).toHaveBeenCalledTimes(2))
  })

  it("holds promote back, with the reason, where changes are held back", async () => {
    render(
      <FilesVersionSection
        entry={ENTRY}
        ops={ops({ capabilities: { write: TEAM_FILES_HELD_BACK.viewer } })}
      />
    )
    const promote = await screen.findByTestId("files-version-promote-tfv_old")
    expect(promote).toBeDisabled()
    expect(promote).toHaveAttribute("title", "Viewers can only read")
  })

  it("goes by this file's access where the library knows it (F04)", async () => {
    const capabilitiesOf = jest.fn(() => ({ write: true as const }))
    render(
      <FilesVersionSection
        entry={ENTRY}
        ops={ops({ capabilities: { write: TEAM_FILES_HELD_BACK.viewer }, capabilitiesOf })}
      />
    )
    expect(await screen.findByTestId("files-version-promote-tfv_old")).toBeEnabled()
    expect(capabilitiesOf).toHaveBeenCalledWith({ entries: [ENTRY] })
  })

  it("words a failed list and reads again on Retry", async () => {
    let fail = true
    const backend = ops({
      listVersions: jest.fn(async () => {
        if (fail) throw new FilesBackendError("team_files_forbidden")
        return VERSIONS
      }),
    })
    render(<FilesVersionSection entry={ENTRY} ops={backend} />)
    expect(await screen.findByTestId("files-versions-failed")).toHaveTextContent(
      "You don’t have permission to do that here."
    )
    fail = false
    fireEvent.click(screen.getByTestId("files-versions-retry"))
    expect(await screen.findByTestId("files-version-tfv_old")).toBeInTheDocument()
  })
})
