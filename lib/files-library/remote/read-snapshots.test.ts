import { sha256Bytes } from "@/lib/utils/hash"
import type { WorkspaceFileChunk } from "@/lib/files/workspace-fs"
import type { WorkspaceStat } from "@/lib/files/types"

import { FilesWorkspaceFileError } from "../workspace-files-io"
import {
  createReadSnapshotCache,
  documentSnapshot,
  FilesReadRefusal,
  snapshotVersion,
  takeWorkspaceSnapshot,
} from "./read-snapshots"
import { FILES_REMOTE_MAX_BYTES } from "./types"

const bytes = (...values: number[]) => new Uint8Array(values)

describe("snapshotVersion", () => {
  it("is sha256: and the hex digest of the whole content", async () => {
    const content = bytes(1, 2, 3)
    expect(await snapshotVersion(content)).toBe(`sha256:${await sha256Bytes(content)}`)
  })
})

describe("createReadSnapshotCache", () => {
  it("takes the content once per read and cuts every slice from it", async () => {
    const cache = createReadSnapshotCache()
    const take = jest.fn(async () => bytes(1, 2, 3, 4, 5))
    const first = await cache.slice("phone|file", 0, 2, take, 0)
    const second = await cache.slice("phone|file", 2, 2, take, 1)
    const last = await cache.slice("phone|file", 4, 2, take, 2)
    expect([first, second, last].map((slice) => [...slice.bytes])).toEqual([[1, 2], [3, 4], [5]])
    expect([first.eof, second.eof, last.eof]).toEqual([false, false, true])
    expect(new Set([first.version, second.version, last.version]).size).toBe(1)
    expect(first.size).toBe(5)
    expect(take).toHaveBeenCalledTimes(1)
    // Its last slice served, the read's snapshot is dropped.
    expect(cache.size()).toBe(0)
  })

  it("always takes a fresh snapshot at offset 0", async () => {
    const cache = createReadSnapshotCache()
    const take = jest
      .fn()
      .mockResolvedValueOnce(bytes(1, 1, 1))
      .mockResolvedValueOnce(bytes(2, 2, 2))
    const first = await cache.slice("id", 0, 1, take, 0)
    const restarted = await cache.slice("id", 0, 1, take, 1)
    expect(restarted.version).not.toBe(first.version)
    expect([...restarted.bytes]).toEqual([2])
  })

  it("takes a fresh snapshot for a later slice whose read went idle, so its version tells", async () => {
    const cache = createReadSnapshotCache({ idleMs: 100 })
    const take = jest
      .fn()
      .mockResolvedValueOnce(bytes(1, 1, 1))
      .mockResolvedValueOnce(bytes(2, 2, 2))
    const first = await cache.slice("id", 0, 1, take, 0)
    const late = await cache.slice("id", 1, 1, take, 500)
    expect(late.version).not.toBe(first.version)
    expect(take).toHaveBeenCalledTimes(2)
  })

  it("never holds a snapshot whose first slice is its last", async () => {
    const cache = createReadSnapshotCache()
    await cache.slice("small", 0, 10, async () => bytes(1, 2), 0)
    await cache.slice("empty", 0, 10, async () => bytes(), 0)
    expect(cache.size()).toBe(0)
  })

  it("drops the least recently read snapshots past the entry and byte budgets", async () => {
    const cache = createReadSnapshotCache({ maxEntries: 2, maxTotalBytes: 100 })
    const take = async () => new Uint8Array(40)
    await cache.slice("a", 0, 1, take, 0)
    await cache.slice("b", 0, 1, take, 1)
    await cache.slice("a", 1, 1, take, 2)
    await cache.slice("c", 0, 1, take, 3)
    expect(cache.size()).toBe(2)
    const fresh = jest.fn(async () => new Uint8Array(40).fill(9))
    // "b" was read least recently, so it went first.
    expect([...(await cache.slice("b", 1, 1, fresh, 4)).bytes]).toEqual([9])
    expect(fresh).toHaveBeenCalledTimes(1)
    const byteBudget = createReadSnapshotCache({ maxEntries: 10, maxTotalBytes: 60 })
    await byteBudget.slice("a", 0, 1, take, 0)
    await byteBudget.slice("b", 0, 1, take, 1)
    expect(byteBudget.size()).toBe(1)
  })

  it("passes a refused take through and holds nothing", async () => {
    const cache = createReadSnapshotCache()
    await expect(
      cache.slice("id", 0, 1, async () => {
        throw new FilesReadRefusal("files_remote_too_large")
      })
    ).rejects.toMatchObject({ code: "files_remote_too_large" })
    expect(cache.size()).toBe(0)
  })
})

describe("takeWorkspaceSnapshot", () => {
  const location = {
    sessionId: "s1",
    workspaceRoot: "/repo",
    executionRoot: "/exec/run-1",
    relPath: "notes.md",
    adoption: "applied" as const,
  }
  const stat = (size: number): WorkspaceStat => ({ exists: true, isDir: false, size, mtimeMs: 1 })

  /** A disk whose `notes.md` reads as each of `versions` in turn, one per whole read. */
  function disk(versions: Uint8Array[]) {
    let read = 0
    let current = versions[0]!
    return {
      deps: {
        stat: jest.fn(async () => {
          current = versions[Math.min(read, versions.length - 1)]!
          read += 1
          return stat(current.byteLength)
        }),
        readChunk: jest.fn(async (_root: string, _rel: string, offset: number, length: number) => {
          const slice = current.slice(offset, offset + length)
          return {
            dataBase64: btoa(String.fromCharCode(...slice)),
            offset,
            bytesRead: slice.byteLength,
            size: current.byteLength,
            eof: offset + slice.byteLength >= current.byteLength,
            version: `v${read}`,
          } satisfies WorkspaceFileChunk
        }),
      },
      reads: () => read,
    }
  }

  it("keeps the content once two whole reads agree", async () => {
    const d = disk([bytes(1, 2, 3), bytes(1, 2, 3)])
    expect([...(await takeWorkspaceSnapshot(location, d.deps))]).toEqual([1, 2, 3])
    expect(d.reads()).toBe(2)
  })

  it("reads again past a same-size rewrite the stat check could not see", async () => {
    const d = disk([bytes(1, 2, 3), bytes(4, 5, 6), bytes(4, 5, 6)])
    expect([...(await takeWorkspaceSnapshot(location, d.deps))]).toEqual([4, 5, 6])
    expect(d.reads()).toBe(3)
  })

  it("refuses a file no two consecutive reads agree on", async () => {
    const d = disk([bytes(1), bytes(2), bytes(3), bytes(4)])
    await expect(takeWorkspaceSnapshot(location, d.deps)).rejects.toEqual(
      new FilesWorkspaceFileError("files_workspace_changed")
    )
  })

  it("refuses a file over the paired ceiling as too large for the device", async () => {
    const d = disk([bytes(1)])
    d.deps.stat.mockResolvedValue(stat(FILES_REMOTE_MAX_BYTES + 1))
    await expect(takeWorkspaceSnapshot(location, d.deps)).rejects.toMatchObject({
      code: "files_remote_too_large",
    })
    expect(d.deps.readChunk).not.toHaveBeenCalled()
  })

  it("takes an empty file as an empty snapshot", async () => {
    const d = disk([bytes(), bytes()])
    expect((await takeWorkspaceSnapshot(location, d.deps)).byteLength).toBe(0)
  })
})

describe("documentSnapshot", () => {
  it("is the UTF-8 bytes, multibyte characters included", () => {
    expect([...documentSnapshot("é中")]).toEqual([...new TextEncoder().encode("é中")])
  })

  it("refuses a gone document and one over the paired ceiling", () => {
    expect(() => documentSnapshot(null)).toThrow(new FilesReadRefusal("files_remote_not_found"))
    expect(() => documentSnapshot("x".repeat(FILES_REMOTE_MAX_BYTES + 1))).toThrow(
      new FilesReadRefusal("files_remote_too_large")
    )
  })
})
