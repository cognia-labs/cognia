import { StrictMode } from "react"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("@/lib/share/blobs", () => ({
  ...jest.requireActual("@/lib/share/blobs"),
  downloadShareBlob: jest.fn(),
}))
jest.mock("@/lib/share/save-file", () => ({ saveHeldFile: jest.fn(), saveShareFile: jest.fn() }))
jest.mock("@/lib/network/proxy-fetch", () => ({ proxyFetch: jest.fn() }))

import { proxyFetch } from "@/lib/network/proxy-fetch"
import {
  ShareFileIntegrityError,
  ShareTicketExpiredError,
  downloadShareBlob,
} from "@/lib/share/blobs"
import type { ShareFilesAccess } from "@/lib/share/load"
import { saveHeldFile, saveShareFile } from "@/lib/share/save-file"
import type { ShareFileEntry } from "@/lib/share/types"

import {
  SHARE_AUTO_PREVIEW_MAX_BYTES,
  SHARE_MEDIA_PREVIEW_MAX_BYTES,
  SHARE_TEXT_PREVIEW_MAX_BYTES,
  ShareFilesSection,
  shareFileVisual,
  sharePreviewKind,
} from "./share-files-section"

const download = downloadShareBlob as jest.Mock
const save = jest.mocked(saveHeldFile)

function entry(name: string, mime: string, size = 12): ShareFileEntry {
  return {
    blobId: `${name.padEnd(22, "x")}`.slice(0, 22),
    path: `/workspace/${name}`,
    name,
    mime,
    size,
    sha256: "0".repeat(64),
    chunkSize: 4194304,
    chunkCount: 1,
    ivPrefix: "AAAAAAAAAAA=",
  }
}

const ACCESS: ShareFilesAccess = {
  baseUrl: "https://share.example",
  code: "Code12345678",
  readTicket: "1.sig",
  readTicketExpiresAt: Date.UTC(2030, 0, 1),
  material: new Uint8Array(32),
}

beforeAll(() => {
  globalThis.URL.createObjectURL = jest.fn(() => "blob:preview")
  globalThis.URL.revokeObjectURL = jest.fn()
})

beforeEach(() => {
  download.mockReset()
  save.mockReset().mockResolvedValue({ kind: "downloaded" })
  jest.mocked(saveShareFile).mockReset()
})

describe("shareFileVisual", () => {
  it("draws a file by what it is", () => {
    expect(shareFileVisual({ mime: "image/png", name: "a.png" })).toBe("image")
    expect(shareFileVisual({ mime: "application/pdf", name: "a.pdf" })).toBe("pdf")
    expect(shareFileVisual({ mime: "text/plain", name: "build.py" })).toBe("code")
    expect(shareFileVisual({ mime: "text/markdown", name: "notes.md" })).toBe("text")
    expect(shareFileVisual({ mime: "application/octet-stream", name: "a.tar.gz" })).toBe("archive")
    expect(shareFileVisual({ mime: "audio/mpeg", name: "a.mp3" })).toBe("audio")
    expect(shareFileVisual({ mime: "video/mp4", name: "a.mp4" })).toBe("video")
    expect(shareFileVisual({ mime: "application/octet-stream", name: "blob" })).toBe("other")
  })
})

describe("sharePreviewKind", () => {
  it("previews images, PDFs and text within their caps, never SVG", () => {
    expect(sharePreviewKind({ mime: "image/png", size: 1 })).toBe("image")
    expect(sharePreviewKind({ mime: "image/svg+xml", size: 1 })).toBeNull()
    expect(sharePreviewKind({ mime: "application/pdf", size: 1 })).toBe("pdf")
    expect(sharePreviewKind({ mime: "text/markdown", size: 1 })).toBe("text")
    expect(sharePreviewKind({ mime: "application/json", size: 1 })).toBe("text")
    expect(
      sharePreviewKind({ mime: "text/plain", size: SHARE_TEXT_PREVIEW_MAX_BYTES + 1 })
    ).toBeNull()
    expect(
      sharePreviewKind({ mime: "image/png", size: SHARE_MEDIA_PREVIEW_MAX_BYTES + 1 })
    ).toBeNull()
    expect(sharePreviewKind({ mime: "application/zip", size: 1 })).toBeNull()
  })
})

// jsdom's Blob has no `text()`; the browser's does.
function textBlob(value: string): Blob {
  return Object.assign(new Blob([value], { type: "text/plain" }), { text: async () => value })
}

describe("ShareFilesSection as a page (file-bundle)", () => {
  it("heads the page with the share's title, size, encryption and download window", async () => {
    download.mockReturnValue(new Promise(() => {}))
    render(
      <ShareFilesSection
        variant="page"
        title="Files from Quarterly report"
        files={[entry("a.txt", "text/plain", 1024), entry("b.zip", "application/zip", 1024)]}
        access={ACCESS}
      />
    )
    expect(screen.getByRole("region", { name: "Files from Quarterly report" })).toBeInTheDocument()
    expect(
      screen.getByRole("heading", { level: 1, name: "Files from Quarterly report" })
    ).toBeInTheDocument()
    expect(screen.getByText("2 files · 2.0 KB")).toBeInTheDocument()
    expect(screen.getByText("End-to-end encrypted")).toBeInTheDocument()
    expect(screen.getByText(/Downloadable until/)).toBeInTheDocument()
    expect(screen.getByRole("list", { name: "Files in this share" })).toBeInTheDocument()
    expect(await screen.findByRole("button", { name: "Cancel download of a.txt" })).toBeEnabled()
  })

  it("opens on its first file and loads a small preview straight away", async () => {
    download.mockResolvedValue(textBlob("<b>not markup</b>"))
    render(
      <ShareFilesSection
        variant="page"
        files={[entry("note.md", "text/markdown"), entry("b.zip", "application/zip")]}
        access={ACCESS}
      />
    )
    expect(screen.getByRole("button", { name: "Show note.md" })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
    // Plain text, never markup.
    expect(await screen.findByText("<b>not markup</b>")).toBeInTheDocument()
    expect(download).toHaveBeenCalledTimes(1)
    // Chunks go through the managed fetch, so a desktop proxy applies.
    expect(download.mock.calls[0]![0].fetchImpl).toBe(proxyFetch)
  })

  it("says a file cannot be previewed and offers it as a download", async () => {
    const user = userEvent.setup()
    download.mockResolvedValue(textBlob("x"))
    render(
      <ShareFilesSection
        variant="page"
        files={[entry("a.txt", "text/plain"), entry("b.zip", "application/zip")]}
        access={ACCESS}
      />
    )
    await user.click(screen.getByRole("button", { name: "Show b.zip" }))
    const pane = screen.getByRole("region", { name: "Preview" })
    expect(within(pane).getByText(/can’t be previewed here/)).toBeInTheDocument()
    download.mockResolvedValueOnce(new Blob(["zip"]))
    await user.click(within(pane).getByRole("button", { name: "Download" }))
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(expect.any(Blob), "b.zip", expect.any(AbortSignal))
    )
  })

  it("waits to be asked before loading a large preview", async () => {
    const user = userEvent.setup()
    download.mockResolvedValue(new Blob([new Uint8Array([1])], { type: "image/png" }))
    render(
      <ShareFilesSection
        variant="page"
        files={[entry("big.png", "image/png", SHARE_AUTO_PREVIEW_MAX_BYTES + 1)]}
        access={ACCESS}
      />
    )
    expect(download).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: /^Show preview/ }))
    expect(await screen.findByRole("img", { name: "big.png" })).toHaveAttribute(
      "src",
      "blob:preview"
    )
  })

  it("releases every preview URL and keeps the displayed URL live under Strict Mode", async () => {
    const live = new Set<string>()
    let id = 0
    const create = jest.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = "blob:" + ++id
      live.add(url)
      return url
    })
    const revoke = jest.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      live.delete(url)
    })
    download.mockResolvedValue(new Blob(["image"], { type: "image/png" }))
    try {
      const { unmount } = render(
        <StrictMode>
          <ShareFilesSection variant="page" files={[entry("a.png", "image/png")]} access={ACCESS} />
        </StrictMode>
      )
      const img = await screen.findByRole("img", { name: "a.png" })
      expect(Array.from(live)).toEqual([img.getAttribute("src")])
      unmount()
      expect(live.size).toBe(0)
    } finally {
      create.mockImplementation(() => "blob:preview")
      revoke.mockImplementation(() => undefined)
    }
  })
})

describe("ShareFilesSection as attachments", () => {
  it("lists the files under an Attachments heading and previews nothing until picked", () => {
    render(<ShareFilesSection files={[entry("a.txt", "text/plain", 1024)]} access={ACCESS} />)
    expect(screen.getByRole("region", { name: "Attachments" })).toBeInTheDocument()
    expect(screen.getByText("1 file · 1.0 KB")).toBeInTheDocument()
    expect(screen.getByText("Choose a file to preview it here.")).toBeInTheDocument()
    expect(download).not.toHaveBeenCalled()
  })

  it("lists without downloads or a preview in the owner's preview", () => {
    render(<ShareFilesSection files={[entry("a.txt", "text/plain")]} />)
    expect(screen.getByText("a.txt")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Download a.txt" })).not.toBeInTheDocument()
    expect(screen.queryByRole("region", { name: "Preview" })).not.toBeInTheDocument()
    expect(screen.queryByText(/can’t serve files/)).not.toBeInTheDocument()
  })

  it("explains a server that issued no read ticket", () => {
    const { readTicket: _ticket, ...noTicket } = ACCESS
    render(<ShareFilesSection files={[entry("a.txt", "text/plain")]} access={noTicket} />)
    expect(screen.getByText(/can’t serve files/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Download a.txt" })).not.toBeInTheDocument()
  })

  it("decrypts a file once and reuses it for the preview and later downloads", async () => {
    const user = userEvent.setup()
    const blob = textBlob("hello")
    download.mockResolvedValue(blob)
    render(<ShareFilesSection files={[entry("a.txt", "text/plain")]} access={ACCESS} />)

    await user.click(screen.getByRole("button", { name: "Download a.txt" }))
    await waitFor(() => expect(save).toHaveBeenCalledWith(blob, "a.txt", expect.any(AbortSignal)))
    expect(download).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: ACCESS.baseUrl,
        code: ACCESS.code,
        readTicket: ACCESS.readTicket,
        material: ACCESS.material,
      })
    )
    await user.click(screen.getByRole("button", { name: "Show a.txt" }))
    expect(await screen.findByText("hello")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Download a.txt" }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(download).toHaveBeenCalledTimes(1)
  })

  it("says why a download failed, in the row and the preview", async () => {
    const user = userEvent.setup()
    download.mockRejectedValueOnce(new ShareTicketExpiredError())
    download.mockRejectedValueOnce(new ShareFileIntegrityError("/workspace/b.bin"))
    render(
      <ShareFilesSection
        files={[
          entry("a.bin", "application/octet-stream"),
          entry("b.bin", "application/octet-stream"),
        ]}
        access={ACCESS}
      />
    )
    await user.click(screen.getByRole("button", { name: "Download a.bin" }))
    expect(await screen.findByText(/download window for this link has closed/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Download b.bin" }))
    await user.click(screen.getByRole("button", { name: "Show b.bin" }))
    expect(await screen.findAllByText(/failed its integrity check/)).toHaveLength(2)
    expect(save).not.toHaveBeenCalled()
  })

  it("cancels an active preview without automatically re-requesting it", async () => {
    const user = userEvent.setup()
    download.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason))
        )
    )
    render(
      <ShareFilesSection variant="page" files={[entry("a.txt", "text/plain")]} access={ACCESS} />
    )
    await user.click(await screen.findByRole("button", { name: "Cancel download of a.txt" }))
    expect(download.mock.calls[0]![0].signal.aborted).toBe(true)
    expect(await screen.findByRole("button", { name: /^Show preview/ })).toBeEnabled()
    expect(download).toHaveBeenCalledTimes(1)
  })

  it("aborts a pending download on navigation, ignoring a late response", async () => {
    const user = userEvent.setup()
    let settle!: (value: Blob) => void
    download.mockReturnValue(
      new Promise<Blob>((resolve) => {
        settle = resolve
      })
    )
    const { unmount } = render(
      <ShareFilesSection files={[entry("a.zip", "application/zip")]} access={ACCESS} />
    )
    await user.click(screen.getByRole("button", { name: "Download a.zip" }))
    unmount()
    settle(new Blob(["a"]))
    await Promise.resolve()
    expect(save).not.toHaveBeenCalled()
    expect(download.mock.calls[0]![0].signal.aborted).toBe(true)
  })

  it("releases downloaded archives and limits the bytes retained by previews", async () => {
    const user = userEvent.setup()
    const files = [
      entry("a.zip", "application/zip"),
      entry("b.png", "image/png", SHARE_MEDIA_PREVIEW_MAX_BYTES),
      entry("c.png", "image/png", SHARE_MEDIA_PREVIEW_MAX_BYTES),
    ]
    download.mockImplementation(async ({ entry }: { entry: ShareFileEntry }) =>
      Object.defineProperty(new Blob(["data"]), "size", { value: entry.size })
    )
    render(<ShareFilesSection files={files} access={ACCESS} />)
    for (let i = 0; i < 2; i++) {
      await user.click(screen.getByRole("button", { name: "Download a.zip" }))
    }
    for (const name of ["b.png", "c.png", "b.png"]) {
      await user.click(screen.getByRole("button", { name: "Show " + name }))
      await user.click(screen.getByRole("button", { name: /^Show preview/ }))
      expect(await screen.findByRole("img", { name })).toBeInTheDocument()
    }
    expect(save).toHaveBeenCalledTimes(2)
    expect(download).toHaveBeenCalledTimes(5)
  })

  it("streams large downloads and limits the number active on this page", async () => {
    const user = userEvent.setup()
    jest.mocked(saveShareFile).mockImplementation(() => new Promise(() => {}))
    const large = entry("a.zip", "application/zip", 512 * 1024 * 1024)
    const { unmount } = render(
      <ShareFilesSection files={[large, entry("b.zip", "application/zip")]} access={ACCESS} />
    )
    await user.click(screen.getByRole("button", { name: "Download a.zip" }))
    expect(saveShareFile).toHaveBeenCalledWith(
      expect.objectContaining({
        entry: large,
        readTicket: ACCESS.readTicket,
        fetchImpl: proxyFetch,
      })
    )
    expect(screen.getByRole("button", { name: "Download b.zip" })).toBeDisabled()
    expect(download).not.toHaveBeenCalled()
    unmount()
    expect(jest.mocked(saveShareFile).mock.calls[0]![0].signal?.aborted).toBe(true)
  })

  it("tells ready, cancelled, failed and saved apart, and saves again without reading again (S08)", async () => {
    const user = userEvent.setup()
    const blob = new Blob(["zip"])
    download.mockResolvedValue(blob)
    save
      .mockResolvedValueOnce({ kind: "cancelled" })
      .mockResolvedValueOnce({ kind: "error", message: "disk full" })
      .mockResolvedValueOnce({ kind: "saved" })
    render(<ShareFilesSection files={[entry("a.zip", "application/zip")]} access={ACCESS} />)

    await user.click(screen.getByRole("button", { name: "Download a.zip" }))
    expect(await screen.findByText("Not saved.")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Save again" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("This device couldn’t save the file")
    await user.click(screen.getByRole("button", { name: "Save again" }))
    expect(await screen.findByText("Saved to this device.")).toBeInTheDocument()

    expect(save.mock.calls.map(([held]) => held)).toEqual([blob, blob, blob])
    expect(download).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("button", { name: "Save again" })).not.toBeInTheDocument()
  })

  it("does not call a file that only opened here saved, and keeps it shown while it saves (S08)", async () => {
    const user = userEvent.setup()
    download.mockResolvedValue(textBlob("hello"))
    save.mockReturnValue(new Promise(() => {}))
    render(
      <ShareFilesSection variant="page" files={[entry("a.txt", "text/plain")]} access={ACCESS} />
    )
    expect(await screen.findByText("hello")).toBeInTheDocument()
    expect(screen.getByText("Ready to save")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Download a.txt" }))
    expect(screen.getByText("Saving…")).toBeInTheDocument()
    expect(screen.getByText("hello")).toBeInTheDocument()
    // Giving up on the save loses nothing that was read.
    await user.click(screen.getByRole("button", { name: "Cancel download of a.txt" }))
    expect(save.mock.calls[0]![2]?.aborted).toBe(true)
    expect(screen.getByText("Ready to save")).toBeInTheDocument()
    expect(download).toHaveBeenCalledTimes(1)
  })

  it("offers a large file again after the disk refused it, with the ticket it already has (S08)", async () => {
    const user = userEvent.setup()
    jest
      .mocked(saveShareFile)
      .mockResolvedValueOnce({ kind: "error", message: "disk full" })
      .mockResolvedValueOnce({ kind: "saved" })
    const large = entry("a.zip", "application/zip", SHARE_AUTO_PREVIEW_MAX_BYTES + 1)
    render(<ShareFilesSection files={[large]} access={ACCESS} />)
    await user.click(screen.getByRole("button", { name: "Download a.zip" }))
    await user.click(await screen.findByRole("button", { name: "Save again" }))
    expect(await screen.findByText("Saved to this device.")).toBeInTheDocument()
    expect(jest.mocked(saveShareFile).mock.calls.map(([input]) => input.readTicket)).toEqual([
      ACCESS.readTicket,
      ACCESS.readTicket,
    ])
  })

  it("keeps several large files within one budget and drops them all with the page (K05)", async () => {
    const user = userEvent.setup()
    const half = SHARE_MEDIA_PREVIEW_MAX_BYTES / 2
    const names = ["a.png", "b.png", "c.png", "d.png"]
    const live = new Map<string, number>()
    let id = 0
    jest.mocked(URL.createObjectURL).mockImplementation((blob) => {
      const url = "blob:" + ++id
      live.set(url, (blob as Blob).size)
      return url
    })
    jest.mocked(URL.revokeObjectURL).mockImplementation((url) => void live.delete(url))
    download.mockImplementation(async ({ entry: file }: { entry: ShareFileEntry }) =>
      Object.defineProperty(new Blob(["data"]), "size", { value: file.size })
    )
    try {
      const { unmount } = render(
        <ShareFilesSection
          files={names.map((name) => entry(name, "image/png", half))}
          access={ACCESS}
        />
      )
      for (const name of names) {
        await user.click(screen.getByRole("button", { name: "Show " + name }))
        await user.click(screen.getByRole("button", { name: /^Show preview/ }))
        expect(await screen.findByRole("img", { name })).toBeInTheDocument()
        expect(live.size).toBe(1)
        expect(screen.getAllByText("Ready to save").length).toBeLessThanOrEqual(2)
      }
      // The newest two are still held; the oldest has to be read again.
      await user.click(screen.getByRole("button", { name: "Show c.png" }))
      expect(screen.getByRole("img", { name: "c.png" })).toBeInTheDocument()
      await user.click(screen.getByRole("button", { name: "Show a.png" }))
      expect(screen.getByRole("button", { name: /^Show preview/ })).toBeInTheDocument()
      expect(download).toHaveBeenCalledTimes(4)
      unmount()
      expect(live.size).toBe(0)
    } finally {
      jest.mocked(URL.createObjectURL).mockImplementation(() => "blob:preview")
      jest.mocked(URL.revokeObjectURL).mockImplementation(() => undefined)
    }
  })
})
