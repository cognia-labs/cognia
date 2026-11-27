/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  localDownloadTarget,
  openLocalFileSource,
  partialDownloadPath,
  streamByteSink,
  walkLocalTree,
} from "./local-files"

const bytes = (text: string) => new TextEncoder().encode(text)
const text = (data: Uint8Array) => new TextDecoder().decode(data)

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
    const version = { entryId: "e", versionId: "v1", byteLength: 11, sha256: "x" }
    const first = await localDownloadTarget(dest, version)
    expect(await first.sink.held()).toBe(0)
    await first.sink.append(bytes("hello "))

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
    const other = await localDownloadTarget(dest, { ...version, versionId: "v2" })
    expect(await other.sink.held()).toBe(0)
    await other.sink.append(bytes("new"))
    await other.sink.reset()
    expect(await collect(other.sink.readHeld())).toBe("")
    // The finished file is untouched until a download commits.
    expect(fs.readFileSync(dest, "utf8")).toBe("hello world")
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
