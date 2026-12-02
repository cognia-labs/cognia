import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"

import { TeamFilesClient } from "./client"
import { TeamFilesError } from "./errors"
import { FakeTeamFilesServer } from "./testing/fake-team-files-server"
import {
  TEAM_FILES_HASH_CHUNK_BYTES,
  TeamFileSourceChangedError,
  blobByteSource,
  hashTeamFileSource,
  teamFileUploadKey,
  uploadTeamFile,
  type TeamFileByteSource,
  type TeamFileUploadProgress,
} from "./upload"

const ORG = "org_acme00000000000000000"
const WS = "ws_design"

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes))
}

function memorySource(bytes: Uint8Array, reads: number[] = []): TeamFileByteSource {
  return {
    size: bytes.length,
    read: async (offset, length) => {
      reads.push(offset)
      return bytes.slice(offset, offset + length)
    },
  }
}

function setup(partSize = 4) {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    workspaces: [{ id: WS, name: "Design" }],
    partSize,
  })
  const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
  return { server, client }
}

describe("uploadTeamFile", () => {
  it("hashes, reserves, sends every part with its digest and commits", async () => {
    const { server, client } = setup()
    const bytes = bytesOf("hello team files")
    const progress: TeamFileUploadProgress[] = []
    const reserved: string[] = []
    const result = await uploadTeamFile({
      client,
      workspaceId: WS,
      path: "Docs/hello.txt",
      source: memorySource(bytes),
      mediaType: "text/plain",
      precondition: { kind: "mustNotExist" },
      retryDelayMs: 0,
      onProgress: (event) => progress.push(event),
      onReserved: (view, key) => {
        reserved.push(`${view.upload.id} ${key}`)
      },
    })
    expect(result.sha256).toBe(hex(bytes))
    expect(result.resumedBytes).toBe(0)
    expect(result.committed.entry.path).toBe("Docs/hello.txt")
    expect(server.read(WS, "docs/HELLO.txt")).toEqual(bytes)
    expect(server.requests.filter((r) => r.startsWith("PUT"))).toHaveLength(4)
    expect(reserved).toEqual([
      `${result.uploadId} ${teamFileUploadKey({
        orgId: ORG,
        workspaceId: WS,
        path: "Docs/hello.txt",
        sha256: hex(bytes),
        byteLength: bytes.length,
        mediaType: "text/plain",
        precondition: { kind: "mustNotExist" },
      })}`,
    ])
    expect(progress[0]).toEqual({ phase: "hashing", done: bytes.length, total: bytes.length })
    expect(progress.at(-2)).toEqual({
      phase: "sending",
      done: bytes.length,
      total: bytes.length,
      uploadId: result.uploadId,
    })
    expect(progress.at(-1)).toEqual({
      phase: "committing",
      done: bytes.length,
      total: bytes.length,
      uploadId: result.uploadId,
    })
  })

  it("resumes: a second run sends only the parts the server does not hold", async () => {
    const { server, client } = setup()
    const bytes = bytesOf("0123456789AB")
    // The first run dies after part 1.
    server.failNext(1, 400, /parts\/2$/)
    await expect(
      uploadTeamFile({
        client,
        workspaceId: WS,
        path: "big.bin",
        source: memorySource(bytes),
        mediaType: "application/octet-stream",
        precondition: { kind: "mustNotExist" },
        concurrency: 1,
        retryDelayMs: 0,
      })
    ).rejects.toBeInstanceOf(TeamFilesError)
    const reads: number[] = []
    const again = await uploadTeamFile({
      client,
      workspaceId: WS,
      path: "big.bin",
      source: memorySource(bytes, reads),
      mediaType: "application/octet-stream",
      precondition: { kind: "mustNotExist" },
      sha256: hex(bytes),
      retryDelayMs: 0,
    })
    expect(again.resumedBytes).toBe(4)
    expect(reads.sort((a, b) => a - b)).toEqual([4, 8])
    expect(server.read(WS, "big.bin")).toEqual(bytes)
    expect(server.uploads.size).toBe(1)
  })

  it("moves past an upload the server can no longer finish", async () => {
    const { server, client } = setup()
    const bytes = bytesOf("abcd")
    const input = {
      client,
      workspaceId: WS,
      path: "a.txt",
      source: memorySource(bytes),
      mediaType: "text/plain",
      precondition: { kind: "mustNotExist" } as const,
      retryDelayMs: 0,
    }
    // Committed once, then trashed: the same key now names a used upload.
    const first = await uploadTeamFile(input)
    const record = server.entries.get(first.committed.entry.id)!
    record.entry.trashedAt = 5
    const second = await uploadTeamFile(input)
    expect(second.uploadId).not.toBe(first.uploadId)
    expect(second.committed.entry.id).not.toBe(first.committed.entry.id)
    expect(server.live(WS, "a.txt")?.id).toBe(second.committed.entry.id)
    // An expired one is skipped the same way.
    server.live(WS, "a.txt")
    server.entries.get(second.committed.entry.id)!.entry.trashedAt = 6
    server.uploads.get(second.uploadId)!.upload.status = "expired"
    server.uploads.get(second.uploadId)!.committedVersionId = undefined
    const third = await uploadTeamFile(input)
    expect(new Set([first.uploadId, second.uploadId, third.uploadId]).size).toBe(3)
  })

  it("commits a completed but uncommitted upload without sending bytes again", async () => {
    const { server, client } = setup()
    const bytes = bytesOf("abcdefgh")
    server.seed(WS, "x.txt", bytesOf("old"))
    const base = server.live(WS, "x.txt")!.currentVersion.id
    // Someone else writes between our parts and our commit: a conflict.
    let raced = false
    const source: TeamFileByteSource = {
      size: bytes.length,
      read: async (offset, length) => {
        if (offset === 4 && !raced) {
          raced = true
          server.seed(WS, "x.txt", bytesOf("theirs"))
        }
        return bytes.slice(offset, offset + length)
      },
    }
    const conflict = await uploadTeamFile({
      client,
      workspaceId: WS,
      path: "x.txt",
      source,
      mediaType: "text/plain",
      precondition: { kind: "baseVersion", versionId: base },
      concurrency: 1,
      retryDelayMs: 0,
    }).catch((error: unknown) => error)
    expect(conflict).toMatchObject({ kind: "conflict", reason: "version_mismatch" })
    expect(server.read(WS, "x.txt")).toEqual(bytesOf("theirs"))
    // The same upload, retried with the same base, completes from the server's copy.
    const puts = server.requests.filter((r) => r.startsWith("PUT")).length
    const reads: number[] = []
    server.entries.forEach((record) => {
      if (record.entry.path === "x.txt") record.entry.currentVersionId = base
    })
    const retried = await uploadTeamFile({
      client,
      workspaceId: WS,
      path: "x.txt",
      source: memorySource(bytes, reads),
      mediaType: "text/plain",
      precondition: { kind: "baseVersion", versionId: base },
      sha256: hex(bytes),
      retryDelayMs: 0,
    })
    expect(reads).toEqual([])
    expect(server.requests.filter((r) => r.startsWith("PUT")).length).toBe(puts)
    expect(server.blobs.get(retried.committed.version.id)).toEqual(bytes)
  })

  it("uploads an empty file with no parts", async () => {
    const { server, client } = setup()
    const result = await uploadTeamFile({
      client,
      workspaceId: WS,
      path: "empty.txt",
      source: memorySource(new Uint8Array()),
      mediaType: "text/plain",
      precondition: { kind: "force" },
      retryDelayMs: 0,
    })
    expect(result.committed.version.byteLength).toBe(0)
    expect(server.requests.some((r) => r.startsWith("PUT"))).toBe(false)
  })

  it("retries a transient failure of a part", async () => {
    const { server, client } = setup()
    server.failNext(2, 503, /parts\/1$/)
    const bytes = bytesOf("abcdef")
    await uploadTeamFile({
      client,
      workspaceId: WS,
      path: "t.txt",
      source: memorySource(bytes),
      mediaType: "text/plain",
      precondition: { kind: "mustNotExist" },
      retryDelayMs: 0,
    })
    expect(server.read(WS, "t.txt")).toEqual(bytes)
    expect(server.requests.filter((r) => r.endsWith("parts/1"))).toHaveLength(3)
  })

  it("stops when the source gets shorter, without committing", async () => {
    const { server, client } = setup()
    const bytes = bytesOf("abcdefgh")
    const shrinking: TeamFileByteSource = {
      size: bytes.length,
      read: async (offset, length) => bytes.slice(offset, offset + Math.max(0, length - 1)),
    }
    await expect(
      uploadTeamFile({
        client,
        workspaceId: WS,
        path: "s.txt",
        source: shrinking,
        mediaType: "text/plain",
        precondition: { kind: "mustNotExist" },
        sha256: hex(bytes),
        retryDelayMs: 0,
      })
    ).rejects.toBeInstanceOf(TeamFileSourceChangedError)
    expect(server.requests.some((r) => r.endsWith("/complete"))).toBe(false)
  })

  it("is refused by the server when the file changed after it was hashed", async () => {
    const { client } = setup()
    const error = await uploadTeamFile({
      client,
      workspaceId: WS,
      path: "c.txt",
      source: memorySource(bytesOf("new!")),
      mediaType: "text/plain",
      precondition: { kind: "mustNotExist" },
      sha256: hex(bytesOf("old!")),
      retryDelayMs: 0,
    }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ kind: "invalid" })
  })

  it("rejects with an AbortError when cancelled", async () => {
    const { client } = setup()
    const controller = new AbortController()
    controller.abort()
    await expect(
      uploadTeamFile({
        client,
        workspaceId: WS,
        path: "a.txt",
        source: memorySource(bytesOf("abcd")),
        mediaType: "text/plain",
        precondition: { kind: "mustNotExist" },
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" })
  })

  it("recovers an already-committed upload on retry instead of overwriting a teammate's later version (A06)", async () => {
    const { server, client } = setup()
    const v1Bytes = bytesOf("v1-body")
    let capturedUploadId = ""
    const first = await uploadTeamFile({
      client,
      workspaceId: WS,
      path: "doc.txt",
      source: memorySource(v1Bytes),
      mediaType: "text/plain",
      precondition: { kind: "mustNotExist" },
      onReserved: (view) => {
        capturedUploadId = view.upload.id
      },
    })
    // Teammate writes v2 after our commit succeeded on the server (receipt lost).
    const v2 = server.seed(WS, "doc.txt", bytesOf("v2-teammate"))

    // Retrying with the original uploadId / reuseCommitted recovers v1 and leaves v2 current.
    const retried = await uploadTeamFile({
      client,
      workspaceId: WS,
      path: "doc.txt",
      source: memorySource(v1Bytes),
      mediaType: "text/plain",
      precondition: { kind: "mustNotExist" },
      existingUploadId: capturedUploadId,
      reuseCommitted: true,
    })
    expect(retried.committed.version.id).toBe(first.committed.version.id)
    expect(server.live(WS, "doc.txt")!.currentVersion.id).toBe(v2.currentVersion.id)
    expect(new TextDecoder().decode(server.read(WS, "doc.txt")!)).toBe("v2-teammate")
  })

  it("aborts the server upload when cancelled mid-transfer with abortOnCancel (A09)", async () => {
    const { server, client } = setup(4)
    const controller = new AbortController()
    let uploadId = ""
    await expect(
      uploadTeamFile({
        client,
        workspaceId: WS,
        path: "cancel.bin",
        source: memorySource(bytesOf("0123456789AB")),
        mediaType: "application/octet-stream",
        precondition: { kind: "mustNotExist" },
        concurrency: 1,
        abortOnCancel: true,
        signal: controller.signal,
        onReserved: (view) => {
          uploadId = view.upload.id
        },
        onProgress: (progress) => {
          if (progress.phase === "sending" && progress.done >= 4) {
            controller.abort()
          }
        },
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(server.uploads.get(uploadId)?.upload.status).toBe("aborted")
  })
})

describe("teamFileUploadKey", () => {
  const base = {
    orgId: ORG,
    workspaceId: WS,
    path: "a.txt",
    sha256: "ab",
    byteLength: 2,
    mediaType: "text/plain",
    precondition: { kind: "mustNotExist" } as const,
  }

  it("is stable for one upload and differs for any other", () => {
    expect(teamFileUploadKey(base)).toBe(teamFileUploadKey({ ...base }))
    expect(teamFileUploadKey(base)).toMatch(/^tfu-[0-9a-f]{64}$/)
    const others = [
      { ...base, path: "b.txt" },
      { ...base, sha256: "cd" },
      { ...base, byteLength: 3 },
      { ...base, mediaType: "text/markdown" },
      { ...base, precondition: { kind: "force" } as const },
      { ...base, precondition: { kind: "baseVersion", versionId: "v" } as const },
      { ...base, workspaceId: "other" },
    ].map(teamFileUploadKey)
    expect(new Set([teamFileUploadKey(base), ...others]).size).toBe(others.length + 1)
    expect(teamFileUploadKey({ ...base, attempt: 2 })).toBe(`${teamFileUploadKey(base)}-2`)
    expect(teamFileUploadKey(base).length).toBeLessThanOrEqual(197)
  })
})

describe("hashing", () => {
  it("hashes a source chunk by chunk", async () => {
    const bytes = new Uint8Array(TEAM_FILES_HASH_CHUNK_BYTES + 5).map((_, i) => i % 251)
    const reads: number[] = []
    expect(await hashTeamFileSource(memorySource(bytes, reads))).toBe(hex(bytes))
    expect(reads).toEqual([0, TEAM_FILES_HASH_CHUNK_BYTES])
    expect(await hashTeamFileSource(memorySource(new Uint8Array()))).toBe(hex(new Uint8Array()))
  })

  it("reads a Blob as a source", async () => {
    const source = blobByteSource(new Blob(["hello"]))
    expect(source.size).toBe(5)
    expect(new TextDecoder().decode(await source.read(1, 3))).toBe("ell")
  })
})
