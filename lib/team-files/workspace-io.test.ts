import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"

import { encodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import { WORKSPACE_CHUNK_READ_MAX_BYTES, type WorkspaceFileChunk } from "@/lib/files/workspace-fs"

import { TeamFilesClient } from "./client"
import { downloadTeamFile } from "./download"
import { FakeTeamFilesServer } from "./testing/fake-team-files-server"
import { TeamFileSourceChangedError } from "./upload"
import {
  workspaceFileSink,
  workspaceFileSize,
  workspaceFileSource,
  type WorkspaceIoDeps,
} from "./workspace-io"

const hex = (bytes: Uint8Array) => bytesToHex(sha256(bytes))

/** A Host that keeps one upload's temp file in memory, as the Rust transfer does. */
function fakeHost(chunkBytes = 4) {
  const published = new Map<string, Uint8Array>()
  const temps = new Map<string, { relPath: string; bytes: number[]; size: number; hash: string }>()
  const calls: string[] = []
  let next = 0
  const deps: WorkspaceIoDeps = {
    open: jest.fn(async (_root, relPath, options) => {
      calls.push(`open ${relPath}`)
      if (published.has(relPath) && !options.replace)
        throw new Error("upload target already exists")
      const handleId = `h${++next}`
      temps.set(handleId, {
        relPath,
        bytes: [],
        size: options.expectedSize,
        hash: options.expectedSha256,
      })
      return { handleId, path: relPath, expectedSize: options.expectedSize, chunkBytes }
    }),
    write: jest.fn(async (handleId, offset, bytes) => {
      const temp = temps.get(handleId)!
      if (bytes.length > chunkBytes) throw new Error("chunk too large")
      if (offset !== temp.bytes.length) throw new Error("offset mismatch")
      temp.bytes.push(...bytes)
      return temp.bytes.length
    }),
    commit: jest.fn(async (handleId) => {
      const temp = temps.get(handleId)!
      temps.delete(handleId)
      const bytes = Uint8Array.from(temp.bytes)
      if (bytes.length !== temp.size || hex(bytes) !== temp.hash) throw new Error("hash mismatch")
      published.set(temp.relPath, bytes)
      calls.push(`commit ${temp.relPath}`)
      return hex(bytes)
    }),
    abort: jest.fn(async (handleId) => {
      calls.push(`abort ${handleId}`)
      temps.delete(handleId)
    }),
    readChunk: jest.fn(),
    stat: jest.fn(),
  }
  return { deps, published, temps, calls }
}

describe("workspaceFileSink", () => {
  it("writes in the Host's slice size and publishes only verified bytes", async () => {
    const host = fakeHost(4)
    const bytes = new TextEncoder().encode("hello team files")
    const sink = workspaceFileSink(
      { root: "/run", relPath: "in/a.txt", byteLength: bytes.length, sha256: hex(bytes) },
      host.deps
    )
    await sink.append(bytes.subarray(0, 10))
    await sink.append(bytes.subarray(10))
    expect(await sink.held()).toBe(bytes.length)
    expect(host.published.size).toBe(0)
    await expect(sink.commit()).resolves.toBe(hex(bytes))
    expect(host.published.get("in/a.txt")).toEqual(bytes)
    // Every slice fit the handle's size.
    for (const [, , slice] of jest.mocked(host.deps.write).mock.calls) {
      expect((slice as Uint8Array).length).toBeLessThanOrEqual(4)
    }
  })

  it("passes a person's choice of name and a replace on to the Host", async () => {
    const host = fakeHost()
    const bytes = new Uint8Array([1])
    const sink = workspaceFileSink(
      {
        root: "/run",
        relPath: ".env",
        byteLength: 1,
        sha256: hex(bytes),
        allowSensitive: true,
        replace: true,
      },
      host.deps
    )
    await sink.append(bytes)
    expect(host.deps.open).toHaveBeenCalledWith("/run", ".env", {
      expectedSize: 1,
      expectedSha256: hex(bytes),
      allowSensitive: true,
      replace: true,
    })
  })

  it("publishes an empty file, which never appends", async () => {
    const host = fakeHost()
    const empty = new Uint8Array()
    const sink = workspaceFileSink(
      { root: "/run", relPath: "empty", byteLength: 0, sha256: hex(empty) },
      host.deps
    )
    await sink.commit()
    expect(host.published.get("empty")).toEqual(empty)
  })

  it("a reset drops the temp file and starts over; abort is idempotent", async () => {
    const host = fakeHost()
    const bytes = new Uint8Array([1, 2, 3])
    const sink = workspaceFileSink(
      { root: "/run", relPath: "x", byteLength: 3, sha256: hex(bytes) },
      host.deps
    )
    await sink.append(new Uint8Array([9]))
    await sink.reset()
    expect(await sink.held()).toBe(0)
    expect(host.temps.size).toBe(0)
    await sink.append(bytes)
    await sink.commit()
    expect(host.published.get("x")).toEqual(bytes)
    await sink.abort()
    await sink.abort()
    expect(host.calls).toEqual(["open x", "abort h1", "open x", "commit x"])
  })

  it("refuses a Host that took another number of bytes, or verified another hash", async () => {
    const host = fakeHost()
    jest.mocked(host.deps.write).mockResolvedValueOnce(99)
    const sink = workspaceFileSink(
      { root: "/run", relPath: "y", byteLength: 2, sha256: hex(new Uint8Array([1, 2])) },
      host.deps
    )
    await expect(sink.append(new Uint8Array([1, 2]))).rejects.toThrow("different number of bytes")

    const other = fakeHost()
    jest.mocked(other.deps.commit).mockResolvedValueOnce("0".repeat(64))
    const second = workspaceFileSink(
      { root: "/run", relPath: "z", byteLength: 1, sha256: hex(new Uint8Array([7])) },
      other.deps
    )
    await second.append(new Uint8Array([7]))
    await expect(second.commit()).rejects.toThrow("different SHA-256")
  })

  it("lands a downloaded team file version, verified end to end", async () => {
    const server = new FakeTeamFilesServer({
      orgId: "org_1",
      workspaces: [{ id: "ws_1", name: "Design" }],
    })
    const bytes = new TextEncoder().encode("rows,1\nrows,2\n")
    const seeded = server.seed("ws_1", "data/input.csv", bytes, "text/csv")
    const client = new TeamFilesClient({ transport: server.personTransport(), orgId: "org_1" })
    const host = fakeHost(5)
    const sink = workspaceFileSink(
      {
        root: "/run",
        relPath: ".cognia/team-inputs/Design/data/input.csv",
        byteLength: seeded.currentVersion.byteLength,
        sha256: seeded.currentVersion.sha256,
      },
      host.deps
    )
    await downloadTeamFile({
      client,
      workspaceId: "ws_1",
      entryId: seeded.id,
      version: seeded.currentVersion,
      sink,
      retryDelayMs: 0,
    })
    await sink.commit()
    expect(host.published.get(".cognia/team-inputs/Design/data/input.csv")).toEqual(bytes)
  })
})

describe("workspaceFileSource", () => {
  function chunkReader(bytes: Uint8Array, overrides: Partial<WorkspaceFileChunk> = {}) {
    return jest.fn(async (_root: string, _rel: string, offset: number, length: number) => {
      const slice = bytes.subarray(offset, offset + length)
      return {
        dataBase64: encodeBase64(slice),
        offset,
        bytesRead: slice.length,
        size: bytes.length,
        eof: offset + slice.length >= bytes.length,
        version: "v1",
        ...overrides,
      } satisfies WorkspaceFileChunk
    })
  }

  it("serves a long read in Host-sized slices", async () => {
    const bytes = new Uint8Array(WORKSPACE_CHUNK_READ_MAX_BYTES + 10).map((_, index) => index % 251)
    const readChunk = chunkReader(bytes)
    const source = workspaceFileSource("/run", "big.bin", bytes.length, { readChunk })
    const out = await source.read(0, bytes.length)
    expect(out).toEqual(bytes)
    expect(readChunk.mock.calls.map((call) => call[3])).toEqual([
      WORKSPACE_CHUNK_READ_MAX_BYTES,
      10,
    ])
  })

  it("stops when the file changes size or version, or reads short", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4])
    await expect(
      workspaceFileSource("/run", "f", 4, { readChunk: chunkReader(bytes, { size: 5 }) }).read(0, 4)
    ).rejects.toBeInstanceOf(TeamFileSourceChangedError)
    await expect(
      workspaceFileSource("/run", "f", 5, { readChunk: chunkReader(bytes) }).read(0, 5)
    ).rejects.toBeInstanceOf(TeamFileSourceChangedError)
    const readChunk = chunkReader(bytes)
    const source = workspaceFileSource("/run", "f", 4, { readChunk })
    await source.read(0, 2)
    readChunk.mockImplementationOnce(async (_r, _p, offset, length) => ({
      dataBase64: encodeBase64(bytes.subarray(offset, offset + length)),
      offset,
      bytesRead: length,
      size: 4,
      eof: true,
      version: "v2",
    }))
    await expect(source.read(2, 2)).rejects.toBeInstanceOf(TeamFileSourceChangedError)
  })
})

describe("workspaceFileSize", () => {
  it("names why a path cannot be uploaded", async () => {
    const stat = jest.fn()
    stat.mockResolvedValueOnce({ exists: false, isDir: false, size: 0, mtimeMs: null })
    stat.mockResolvedValueOnce({ exists: true, isDir: true, size: 0, mtimeMs: null })
    stat.mockResolvedValueOnce({
      exists: true,
      isDir: false,
      isSymlink: true,
      size: 3,
      mtimeMs: null,
    })
    stat.mockResolvedValueOnce({ exists: true, isDir: false, size: 3, mtimeMs: null })
    const deps = { stat }
    expect(await workspaceFileSize("/r", "a", deps)).toEqual({ problem: "missing" })
    expect(await workspaceFileSize("/r", "a", deps)).toEqual({ problem: "folder" })
    expect(await workspaceFileSize("/r", "a", deps)).toEqual({ problem: "link" })
    expect(await workspaceFileSize("/r", "a", deps)).toEqual({ size: 3 })
  })
})
