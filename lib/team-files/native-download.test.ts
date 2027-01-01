import { FilesBackendError } from "@/lib/files-library/ops"

import { TeamFilesClient } from "./client"
import { TeamFileIntegrityError } from "./download"
import {
  bytesToBase64,
  revealSavedDownload,
  streamDownloadTeamFile,
  supportsSaveAsDownload,
  supportsStreamingDownload,
  type NativeDownloadDeps,
} from "./native-download"
import { FakeTeamFilesServer } from "./testing/fake-team-files-server"

const ORG = "org_dl"
const WS = "ws_dl"

function setup() {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    workspaces: [{ id: WS, name: "Design", role: "member" }],
  })
  const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
  return { server, client }
}

describe("native-download (F03)", () => {
  it("streams via Tauri commands, commits, and lifts the 2 GiB Blob cap on desktop", async () => {
    const { server, client } = setup()
    const payload = new TextEncoder().encode("desktop streaming payload")
    const entry = server.seed(WS, "large.bin", payload, "application/octet-stream")

    const received: Buffer[] = []
    const invoke = jest.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "team_files_download_open") {
        expect(args).toMatchObject({
          filename: "large.bin",
          expectedBytes: payload.length,
          expectedSha256: entry.currentVersion.sha256,
          saveAs: false,
        })
        return { handleId: "dl_1", targetPath: "/Downloads/large.bin", filename: "large.bin" }
      }
      if (cmd === "team_files_download_write_chunk") {
        received.push(Buffer.from(String(args?.chunkBase64), "base64"))
        return payload.length
      }
      if (cmd === "team_files_download_commit") {
        return {
          savedPath: "/Downloads/large.bin",
          filename: "large.bin",
          byteLength: payload.length,
          sha256: entry.currentVersion.sha256,
        }
      }
      return undefined
    })

    const deps: NativeDownloadDeps = {
      isTauri: () => true,
      invoke: invoke as unknown as NonNullable<NativeDownloadDeps["invoke"]>,
    }
    expect(supportsStreamingDownload(deps)).toBe(true)
    expect(supportsSaveAsDownload(deps)).toBe(true)

    const result = await streamDownloadTeamFile({
      client,
      workspaceId: WS,
      entryId: entry.id,
      version: entry.currentVersion,
      filename: "large.bin",
      // Even with a tiny maxBlobBytes cap, Tauri streaming succeeds without hitting it.
      maxBlobBytes: 4,
      deps,
    })

    expect(result).toEqual({
      kind: "saved",
      filename: "large.bin",
      savedPath: "/Downloads/large.bin",
      reveal: expect.any(Function),
    })
    expect(Buffer.concat(received).toString("utf8")).toBe("desktop streaming payload")

    await revealSavedDownload("/Downloads/large.bin", deps)
    expect(invoke).toHaveBeenCalledWith("browser_download_reveal", { path: "/Downloads/large.bin" })
  })

  it("returns cancelled when the user dismisses the Tauri Save-As dialog", async () => {
    const { server, client } = setup()
    const entry = server.seed(WS, "doc.pdf", new Uint8Array([1, 2, 3]))
    const invoke = jest.fn(async () => null)

    const result = await streamDownloadTeamFile({
      client,
      workspaceId: WS,
      entryId: entry.id,
      version: entry.currentVersion,
      filename: "doc.pdf",
      saveAs: true,
      deps: {
        isTauri: () => true,
        invoke: invoke as unknown as NonNullable<NativeDownloadDeps["invoke"]>,
      },
    })

    expect(result).toEqual({ kind: "cancelled" })
    expect(server.requests).toHaveLength(0)
  })

  it("aborts the Tauri staging handle on integrity mismatch", async () => {
    const { server, client } = setup()
    const entry = server.seed(WS, "bad.bin", new Uint8Array([1, 2, 3, 4]))
    const invoke = jest.fn(async (cmd: string) => {
      if (cmd === "team_files_download_open") {
        return { handleId: "dl_bad", targetPath: "/Downloads/bad.bin", filename: "bad.bin" }
      }
      if (cmd === "team_files_download_commit") {
        throw new Error("integrity_mismatch:hash failed")
      }
      return 4
    })

    await expect(
      streamDownloadTeamFile({
        client,
        workspaceId: WS,
        entryId: entry.id,
        version: entry.currentVersion,
        filename: "bad.bin",
        deps: {
          isTauri: () => true,
          invoke: invoke as unknown as NonNullable<NativeDownloadDeps["invoke"]>,
        },
      })
    ).rejects.toBeInstanceOf(TeamFileIntegrityError)
    expect(invoke).toHaveBeenCalledWith("team_files_download_abort", { handleId: "dl_bad" })
  })

  it("streams via Web showSaveFilePicker for Save-As or files above the Blob threshold", async () => {
    const { server, client } = setup()
    const payload = new TextEncoder().encode("chromium fs streaming")
    const entry = server.seed(WS, "video.mp4", payload, "video/mp4")

    const written: Uint8Array[] = []
    const writable = {
      write: jest.fn(async (chunk: Uint8Array) => {
        written.push(chunk)
      }),
      truncate: jest.fn(async () => undefined),
      seek: jest.fn(async () => undefined),
      close: jest.fn(async () => undefined),
      abort: jest.fn(async () => undefined),
    }
    const picker = jest.fn(async () => ({
      name: "picked-video.mp4",
      createWritable: async () => writable,
    }))

    const result = await streamDownloadTeamFile({
      client,
      workspaceId: WS,
      entryId: entry.id,
      version: entry.currentVersion,
      filename: "video.mp4",
      maxBlobBytes: 4,
      deps: {
        isTauri: () => false,
        showSaveFilePicker: picker,
        webBlobThresholdBytes: 4,
      },
    })

    expect(result).toEqual({ kind: "saved", filename: "picked-video.mp4" })
    expect(writable.close).toHaveBeenCalledTimes(1)
    expect(new TextDecoder().decode(Buffer.concat(written))).toBe("chromium fs streaming")
  })

  it("enforces maxBlobBytes before fetching when no streaming sink exists", async () => {
    const { server, client } = setup()
    const entry = server.seed(WS, "huge.bin", new Uint8Array([1, 2, 3, 4, 5]))

    const error = await streamDownloadTeamFile({
      client,
      workspaceId: WS,
      entryId: entry.id,
      version: entry.currentVersion,
      filename: "huge.bin",
      maxBlobBytes: 4,
      deps: { isTauri: () => false, showSaveFilePicker: null },
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(FilesBackendError)
    expect((error as FilesBackendError).code).toBe("team_files_page_too_large")
    expect(server.requests).toHaveLength(0)
  })

  it("does not publish an incomplete file if a writable lacks abort support", async () => {
    const { server, client } = setup()
    const entry = server.seed(WS, "a.bin", Uint8Array.of(1, 2, 3))
    const failed = new Error("disk full")
    const writable = { write: jest.fn().mockRejectedValue(failed), close: jest.fn(async () => {}) }
    const picker = jest.fn(async () => ({ createWritable: async () => writable }))
    await expect(
      streamDownloadTeamFile({
        client,
        workspaceId: WS,
        entryId: entry.id,
        version: entry.currentVersion,
        filename: "a.bin",
        saveAs: true,
        deps: { isTauri: () => false, showSaveFilePicker: picker },
      })
    ).rejects.toBe(failed)
    expect(writable.close).not.toHaveBeenCalled()
  })

  it("round-trips base64 encoding cleanly", () => {
    const data = new Uint8Array([0, 1, 127, 128, 255])
    expect(Buffer.from(bytesToBase64(data), "base64")).toEqual(Buffer.from(data))
    expect(bytesToBase64(new Uint8Array())).toBe("")
  })
})
