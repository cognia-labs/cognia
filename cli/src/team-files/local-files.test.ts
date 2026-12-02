/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"

import {
  localDownloadTarget,
  openLocalFileSource,
  partialDownloadPath,
  streamByteSink,
  walkLocalTree,
} from "./local-files"

const bytes = (text: string) => new TextEncoder().encode(text)
const text = (data: Uint8Array) => new TextDecoder().decode(data)
const hex = (data: Uint8Array) => bytesToHex(sha256(data))

async function collect(iterable: AsyncIterable<Uint8Array>): Promise<string> {
  let out = ""
  for await (const chunk of iterable) out += text(chunk)
  return out
}

describe("local files", () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-local-"))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it("reads exact ranges and a short read past the end", async () => {
    const file = path.join(dir, "a.txt")
    fs.writeFileSync(file, "hello world")
    const opened = await openLocalFileSource(file)
    try {
      expect(opened.size).toBe(11)
      expect(text(await opened.source.read(6, 5))).toBe("world")
      expect((await opened.source.read(8, 10)).length).toBe(3)
    } finally {
      await opened.close()
    }
  })

  it("refuses a directory as a source", async () => {
    await expect(openLocalFileSource(dir)).rejects.toThrow()
  })

  it("walks a tree in order, NFC, skipping links", async () => {
    fs.mkdirSync(path.join(dir, "b", "deep"), { recursive: true })
    fs.writeFileSync(path.join(dir, "b", "deep", "z.txt"), "z")
    fs.writeFileSync(path.join(dir, "a.txt"), "a")
    fs.writeFileSync(path.join(dir, "café.md"), "c")
    if (process.platform !== "win32")
      fs.symlinkSync(path.join(dir, "a.txt"), path.join(dir, "link"))
    const tree = await walkLocalTree(dir)
    expect(tree.files.map((file) => file.relative)).toEqual(["a.txt", "b/deep/z.txt", "café.md"])
    if (process.platform !== "win32") {
      expect(tree.skipped).toEqual([{ absolute: path.join(dir, "link"), reason: "symlink" }])
    }
  })

  it("resumes a download of the same version and starts over for another", async () => {
    const dest = path.join(dir, "out", "a.txt")
    const version = {
      entryId: "e",
      versionId: "v1",
      byteLength: 11,
      sha256: hex(bytes("hello world")),
    }
    const first = await localDownloadTarget(dest, version)
    expect(await first.sink.held()).toBe(0)
    await first.sink.append(bytes("hello "))
    await first.preservePartial()

    const again = await localDownloadTarget(dest, version)
    expect(await again.sink.held()).toBe(6)
    expect(await collect(again.sink.readHeld())).toBe("hello ")
    await again.sink.append(bytes("world"))
    await again.commit()
    expect(fs.readFileSync(dest, "utf8")).toBe("hello world")
    expect(fs.existsSync(partialDownloadPath(dest))).toBe(false)
    expect(fs.existsSync(`${partialDownloadPath(dest)}.json`)).toBe(false)

    const partial = await localDownloadTarget(dest, version)
    await partial.sink.held()
    await partial.sink.append(bytes("stale"))
    await partial.preservePartial()
    const other = await localDownloadTarget(dest, {
      ...version,
      versionId: "v2",
      byteLength: 3,
      sha256: hex(bytes("new")),
    })
    expect(await other.sink.held()).toBe(0)
    await other.sink.append(bytes("new"))
    await other.sink.reset()
    expect(await collect(other.sink.readHeld())).toBe("")
    await other.abort()
    // The finished file is untouched until a download commits.
    expect(fs.readFileSync(dest, "utf8")).toBe("hello world")
  })

  it("isolates concurrent downloads to the same destination and re-verifies on disk (A08)", async () => {
    const dest = path.join(dir, "out", "shared.txt")
    const alphaBytes = bytes("alpha-content")
    const bravoBytes = bytes("bravo-content")
    const alpha = await localDownloadTarget(
      dest,
      { entryId: "e1", versionId: "v1", byteLength: alphaBytes.length, sha256: hex(alphaBytes) },
      { overwrite: false }
    )
    const bravo = await localDownloadTarget(
      dest,
      { entryId: "e2", versionId: "v2", byteLength: bravoBytes.length, sha256: hex(bravoBytes) },
      { overwrite: false }
    )
    expect(await alpha.sink.held()).toBe(0)
    expect(await bravo.sink.held()).toBe(0)
    await alpha.sink.append(alphaBytes)
    await bravo.sink.append(bravoBytes)

    // First publisher wins cleanly with its own verified bytes; second sees EEXIST (never ENOENT or corruption).
    await alpha.commit()
    expect(fs.readFileSync(dest, "utf8")).toBe("alpha-content")
    await expect(bravo.commit()).rejects.toMatchObject({ code: "EEXIST" })
    expect(fs.readFileSync(dest, "utf8")).toBe("alpha-content")
  })

  it("writes through to a stream and refuses to restart once written", async () => {
    const written: string[] = []
    const sink = streamByteSink(async (data) => {
      written.push(text(data))
    })
    expect(await sink.held()).toBe(0)
    await sink.reset()
    await sink.append(bytes("abc"))
    expect(written).toEqual(["abc"])
    await expect(sink.reset()).rejects.toThrow("run the command again")
  })
})
