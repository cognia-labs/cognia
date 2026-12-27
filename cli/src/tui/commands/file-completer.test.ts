/**
 * @jest-environment node
 */
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  walkRepoFiles,
  listRepoFiles,
  invalidateRepoFileCache,
  completeAtPath,
  searchRepoFiles,
  splitToken,
  type DirEntry,
} from "./file-completer"

const listing: Record<string, DirEntry[]> = {
  ".": [
    { name: "src", isDir: true },
    { name: "spec", isDir: true },
    { name: "readme.md", isDir: false },
    { name: ".git", isDir: true },
    { name: ".env", isDir: false },
  ],
  src: [
    { name: "app.ts", isDir: false },
    { name: "api", isDir: true },
  ],
}
const listDir = (dir: string): DirEntry[] => listing[dir] ?? []

describe("splitToken", () => {
  it("splits a bare prefix", () => {
    expect(splitToken("@re")).toEqual({ dir: ".", prefix: "re" })
  })
  it("splits a nested path", () => {
    expect(splitToken("@src/ap")).toEqual({ dir: "src", prefix: "ap" })
  })
  it("handles a root path", () => {
    expect(splitToken("@/etc")).toEqual({ dir: "/", prefix: "etc" })
  })
})

describe("completeAtPath", () => {
  it("completes top-level entries, directories first", () => {
    expect(completeAtPath("@s", listDir)).toEqual(["@spec/", "@src/"])
  })
  it("completes nested entries with the directory prefix", () => {
    expect(completeAtPath("@src/a", listDir)).toEqual(["@src/api/", "@src/app.ts"])
  })
  it("returns [] when the directory cannot be listed", () => {
    const throwing = () => {
      throw new Error("nope")
    }
    expect(completeAtPath("@x/y", throwing)).toEqual([])
  })
  it("matches case-insensitively so @S still finds lowercase entries", () => {
    expect(completeAtPath("@S", listDir)).toEqual(["@spec/", "@src/"])
    expect(completeAtPath("@README", listDir)).toEqual(["@readme.md"])
  })
  it("hides dotfiles unless the prefix opts into them", () => {
    // An empty/non-dot prefix omits hidden entries...
    expect(completeAtPath("@", listDir)).toEqual(["@spec/", "@src/", "@readme.md"])
    // ...a leading dot reveals them.
    expect(completeAtPath("@.", listDir)).toEqual(["@.git/", "@.env"])
  })
  it("fuzzy-ranks recursive repository paths by basename and full path (P31)", async () => {
    const matches = await searchRepoFiles("/repo", "reducer", 10, [
      "cli/src/tui/state/types.ts",
      "cli/src/tui/state/reducer.ts",
      "cli/src/tui/components/App.tsx",
    ])
    expect(matches[0]).toBe("@cli/src/tui/state/reducer.ts")
  })
})

it("shares a cold asynchronous scan and respects empty and nested ignore rules", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "cli-file-index-"))
  try {
    mkdirSync(path.join(root, "sub"))
    writeFileSync(path.join(root, "sub", ".gitignore"), "*.log\n!allowed.log\n")
    writeFileSync(path.join(root, "sub", "ignored.log"), "ignore me")
    writeFileSync(path.join(root, ".ignore"), "hidden.*\n")
    writeFileSync(path.join(root, "hidden.md"), "ignored")
    writeFileSync(path.join(root, "sub", ".rgignore"), "private.*\n")
    writeFileSync(path.join(root, "sub", "private.md"), "ignored")
    const cold = listRepoFiles(root)
    expect(cold).toBeInstanceOf(Promise)
    expect(listRepoFiles(root)).toBe(cold)
    expect(await cold).toEqual([])
    writeFileSync(path.join(root, "sub", "allowed.log"), "ok")
    invalidateRepoFileCache(root)
    expect(await listRepoFiles(root)).toEqual(["sub/allowed.log"])
    expect(await walkRepoFiles(root, new AbortController().signal)).toEqual(["sub/allowed.log"])
  } finally {
    invalidateRepoFileCache(root)
    rmSync(root, { recursive: true, force: true })
  }
})

it("ranks all paths even beyond 8000 and stops a superseded query", async () => {
  const files = [...Array.from({ length: 10000 }, (_, i) => "item" + i), "last/uniquefilename.ts"]
  const controller = new AbortController()
  const previous = searchRepoFiles("/repo", "item", 2, files, controller.signal)
  controller.abort()
  expect(await previous).toEqual([])
  expect(await searchRepoFiles("/repo", "uniquefilename", 1, files)).toEqual([
    "@last/uniquefilename.ts",
  ])
})
