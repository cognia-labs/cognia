import type { GitDiff, GitDiffLine } from "@cognia/plugin-contract/types/git/index"
import { lfsPointerChange } from "./lfs"

const OID = "oid sha256:" + "a".repeat(64)

const line = (kind: GitDiffLine["kind"], content: string) => ({ kind, content }) as GitDiffLine

const diffOf = (...hunks: GitDiffLine[][]) =>
  ({ hunks: hunks.map((lines) => ({ lines })) }) as unknown as GitDiff

const VERSION = "version https://git-lfs.github.com/spec/v1"

describe("lfsPointerChange", () => {
  it("reads both sizes from a changed pointer", () => {
    const diff = diffOf([
      line("context", VERSION),
      line("del", OID),
      line("del", "size 1024"),
      line("add", OID.replace(/a/g, "b")),
      line("add", "size 4096"),
    ])
    expect(lfsPointerChange(diff)).toEqual({ before: 1024, after: 4096 })
  })

  it("has one side for a file that came or went", () => {
    const pointer = (kind: "add" | "del") =>
      diffOf([line(kind, VERSION), line(kind, OID), line(kind, "size 7")])
    expect(lfsPointerChange(pointer("add"))).toEqual({ before: null, after: 7 })
    expect(lfsPointerChange(pointer("del"))).toEqual({ before: 7, after: null })
  })

  it("reads a pointer with Windows line ends", () => {
    const diff = diffOf([
      line("add", `${VERSION}\r`),
      line("add", `${OID}\r`),
      line("add", "size 7\r"),
    ])
    expect(lfsPointerChange(diff)?.after).toBe(7)
  })

  it("is nothing for an ordinary file, even one that mentions a size", () => {
    expect(lfsPointerChange(diffOf([line("add", "size 12")]))).toBeNull()
    expect(lfsPointerChange(diffOf([line("add", "intro"), line("add", VERSION)]))).toBeNull()
    expect(lfsPointerChange(diffOf())).toBeNull()
  })
})
