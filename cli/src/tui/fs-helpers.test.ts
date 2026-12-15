/** @jest-environment node */
import { mkdtempSync, rmSync } from "node:fs"
import os, { tmpdir } from "node:os"
import path, { join } from "node:path"

import { expandTilde, isPathContainedIn, readTextFileOrNull, writeTextFile } from "./fs-helpers"

describe("readTextFileOrNull / writeTextFile", () => {
  it("writes and reads UTF-8 text files and returns null for missing paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "cognia-fs-helpers-"))
    try {
      const file = join(dir, "sample.txt")
      expect(readTextFileOrNull(file)).toBeNull()
      writeTextFile(file, "hello 世界\n")
      expect(readTextFileOrNull(file)).toBe("hello 世界\n")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns null when reading a directory path", () => {
    const dir = mkdtempSync(join(tmpdir(), "cognia-fs-helpers-dir-"))
    try {
      expect(readTextFileOrNull(dir)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("expandTilde", () => {
  it("expands ~, ~/sub, and ~\\sub using the supplied home", () => {
    expect(expandTilde("~", "/users/ada")).toBe("/users/ada")
    expect(expandTilde("~/docs/a.md", "/users/ada")).toBe(path.join("/users/ada", "docs/a.md"))
    expect(expandTilde("~\\docs", "/users/ada")).toBe(path.join("/users/ada", "docs"))
  })

  it("leaves non-tilde and ~user paths untouched", () => {
    expect(expandTilde("/abs/path", "/users/ada")).toBe("/abs/path")
    expect(expandTilde("rel/path", "/users/ada")).toBe("rel/path")
    expect(expandTilde("~other/docs", "/users/ada")).toBe("~other/docs")
  })

  it("defaults home to os.homedir()", () => {
    expect(expandTilde("~")).toBe(os.homedir())
  })
})

describe("isPathContainedIn", () => {
  it("accepts descendants and rejects root itself, traversal, and sibling prefixes", () => {
    expect(isPathContainedIn("/a/b", "/a/b/file.md")).toBe(true)
    expect(isPathContainedIn("/a/b/", "/a/b/sub/file.md")).toBe(true)
    expect(isPathContainedIn("/a/b", "/a/b")).toBe(false)
    expect(isPathContainedIn("/a/b", "/a")).toBe(false)
    expect(isPathContainedIn("/a/b", "/a/b/../c.md")).toBe(false)
    expect(isPathContainedIn("/a/b", "/a/bc/file.md")).toBe(false)
  })

  it("enforces directChildOnly when requested", () => {
    expect(isPathContainedIn("/a/b", "/a/b/file.md", { directChildOnly: true })).toBe(true)
    expect(isPathContainedIn("/a/b", "/a/b/sub/file.md", { directChildOnly: true })).toBe(false)
    expect(isPathContainedIn("/a/b", "/a/b/../file.md", { directChildOnly: true })).toBe(false)
  })
})
