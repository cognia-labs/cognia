/** @jest-environment node */
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { partialHunkPatch, type PartialPatchDirection } from "./partial-patch"
import { parseUnifiedPatch } from "./unified-patch"

jest.setTimeout(60_000)

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
}

describe("against real Git", () => {
  let root: string
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env: ENV, encoding: "utf8" })
  const index = (path = "f.txt") => git("show", `:${path}`)

  /** What `stage_hunk` and `unstage_hunk` in `crates/cognia-git` run. */
  function apply(patch: string, direction: PartialPatchDirection) {
    const args = ["apply", "--cached", "--whitespace=nowarn", "--unidiff-zero"]
    const run = spawnSync("git", direction === "stage" ? args : [...args, "--reverse"], {
      cwd: root,
      env: ENV,
      input: patch,
      encoding: "utf8",
    })
    if (run.status !== 0) throw new Error(`${run.stderr}\n${patch}`)
  }

  const hunkOf = (...args: string[]) => {
    const [file] = parseUnifiedPatch(git("diff", ...args))
    return file.hunks[0]
  }

  /** Stage or unstage the lines of the first hunk whose text is listed. */
  function move(direction: PartialPatchDirection, wanted: string[]) {
    const hunk = direction === "stage" ? hunkOf() : hunkOf("--cached")
    const picked = new Set(
      hunk.lines.flatMap((line, at) => {
        const mark = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "
        return wanted.includes(`${mark}${line.content.replace(/\n$/, "")}`) ? [at] : []
      })
    )
    expect(picked.size).toBe(wanted.length)
    apply(partialHunkPatch(hunk.patch, picked, direction)!, direction)
  }

  const commit = (text: string, path = "f.txt") => {
    writeFileSync(join(root, path), text)
    git("add", "-A")
    git("commit", "-q", "-m", "base")
  }
  const edit = (text: string, path = "f.txt") => writeFileSync(join(root, path), text)

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cognia-partial-")))
    git("init", "-q", "-b", "main")
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it("stages one of two neighbouring replaced lines and leaves the other in the tree", () => {
    commit("top\na\nb\nend\n")
    edit("top\nA\nB\nend\n")
    move("stage", ["-a", "+A"])
    expect(index()).toBe("top\nA\nb\nend\n")
    expect(git("diff", "-U0")).toMatch(/-b\n\+B\n$/)
    move("stage", ["-b", "+B"])
    expect(index()).toBe("top\nA\nB\nend\n")
    expect(git("diff")).toBe("")
  })

  it("keeps the order when only the second of them is picked", () => {
    commit("top\na\nb\nend\n")
    edit("top\nA\nB\nend\n")
    move("stage", ["-b", "+B"])
    expect(index()).toBe("top\na\nB\nend\n")
  })

  it("takes only an addition, or only a removal, out of a replacement", () => {
    commit("top\na\nend\n")
    edit("top\nA\nend\n")
    move("stage", ["+A"])
    expect(index()).toBe("top\na\nA\nend\n")
    git("reset", "-q")
    move("stage", ["-a"])
    expect(index()).toBe("top\nend\n")
  })

  it("toggles several groups of one hunk", () => {
    commit("1\n2\n3\n4\n5\n6\n7\n")
    edit("1\nnew\n2\n4\n5\nsix\n7\n")
    move("stage", ["+new", "-6", "+six"])
    expect(index()).toBe("1\nnew\n2\n3\n4\n5\nsix\n7\n")
  })

  it.each([
    ["the file gains its last newline", "a\nb", "a\nB\nc\n", ["+c"], "a\nb\nc\n"],
    ["the file loses its last newline", "a\nb\n", "a\nB\nc", ["-b", "+B"], "a\nB\n"],
    ["a line follows the one without it", "a\nb", "a\nB\nc", ["+B"], "a\nb\nB\n"],
    ["neither side has it", "a\nb", "a\nb\nc", ["+c"], "a\nb\nc"],
    ["only the added last line is picked", "a\nb", "a\nb\nc", ["-b", "+b", "+c"], "a\nb\nc"],
  ])("handles a missing newline at the end: %s", (_name, before, after, wanted, expected) => {
    commit(before)
    edit(after)
    move("stage", wanted)
    expect(index()).toBe(expected)
  })

  it("unstages part of a hunk and leaves the rest staged", () => {
    commit("top\na\nb\nend\n")
    edit("top\nA\nB\nend\n")
    git("add", "-A")
    move("unstage", ["-a", "+A"])
    expect(index()).toBe("top\na\nB\nend\n")
  })

  it("unstages part of a new file, and part of a deletion", () => {
    commit("one\ntwo\nthree\n", "gone.txt")
    edit("first\nsecond\n", "new file.txt")
    git("add", "-A")
    move("unstage", ["+second"])
    expect(index("new file.txt")).toBe("first\n")

    git("reset", "-q", "--hard")
    unlinkSync(join(root, "gone.txt"))
    git("add", "-A")
    move("unstage", ["-two"])
    expect(index("gone.txt")).toBe("two\n")
  })

  it("stages part of a deletion without deleting the file", () => {
    commit("one\ntwo\nthree\n")
    unlinkSync(join(root, "f.txt"))
    move("stage", ["-two"])
    expect(index()).toBe("one\nthree\n")
  })

  it("stages part of a file Git does not know yet", () => {
    commit("x\n")
    edit("first\nsecond\n", "fresh.txt")
    const diff = spawnSync("git", ["diff", "--no-index", "--", "/dev/null", "fresh.txt"], {
      cwd: root,
      env: ENV,
      encoding: "utf8",
    }).stdout
    const [file] = parseUnifiedPatch(diff)
    apply(partialHunkPatch(file.hunks[0].patch, new Set([1]), "stage")!, "stage")
    expect(index("fresh.txt")).toBe("second\n")
  })

  it("unstages lines of a renamed file without undoing the rename", () => {
    const body = Array.from({ length: 20 }, (_, n) => `l${n}\n`)
    commit(body.join(""))
    git("mv", "f.txt", "ünï.txt")
    edit(body.map((l, n) => (n === 5 ? "five\n" : n === 6 ? "six\n" : l)).join(""), "ünï.txt")
    git("add", "-A")
    move("unstage", ["-l5", "+five"])
    expect(index("ünï.txt").split("\n").slice(5, 7)).toEqual(["l5", "six"])
  })

  it("applies for every choice of lines, in both directions", () => {
    commit("a\nb\nc")
    const after = "A\nb\nC\nlast"
    for (const direction of ["stage", "unstage"] as const) {
      edit(after)
      git(direction === "stage" ? "reset" : "add", ...(direction === "stage" ? ["-q"] : ["-A"]))
      const hunk = direction === "stage" ? hunkOf() : hunkOf("--cached")
      const changes = hunk.lines.flatMap((line, at) => (line.kind === "context" ? [] : [at]))
      for (let mask = 1; mask < 1 << changes.length; mask += 1) {
        const picked = new Set(changes.filter((_, bit) => mask & (1 << bit)))
        apply(partialHunkPatch(hunk.patch, picked, direction)!, direction)
        // Staging puts picked additions in and picked removals out of the index.
        const inIndex = hunk.lines.filter((line, at) => {
          if (line.kind === "context") return true
          return (line.kind === "add") === ((direction === "stage") === picked.has(at))
        })
        expect(index().split("\n").filter(Boolean).sort()).toEqual(
          inIndex.map((line) => line.content.replace(/\n$/, "")).sort()
        )
        if (direction === "stage") git("reset", "-q")
        else git("add", "-A")
      }
    }
  })
})

describe("what cannot or need not be cut", () => {
  const patch = [
    "diff --git a/f b/f",
    "--- a/f",
    "+++ b/f",
    "@@ -1,2 +1,2 @@ fn main()",
    " a",
    "-b",
    "+B",
    "",
  ].join("\n")

  it("answers the whole patch when every change is picked and nothing when none is", () => {
    expect(partialHunkPatch(patch, new Set([1, 2]), "stage")).toBe(patch)
    expect(partialHunkPatch(patch, new Set(), "stage")).toBeNull()
    expect(partialHunkPatch(patch, new Set([0]), "stage")).toBeNull()
  })

  it("keeps the section text and counts both sides", () => {
    expect(partialHunkPatch(patch, new Set([2]), "stage")).toContain(
      "@@ -1,2 +1,3 @@ fn main()\n a\n b\n+B\n"
    )
  })

  it("refuses text that is not one file's hunk", () => {
    expect(partialHunkPatch("nonsense", new Set([0]), "stage")).toBeNull()
    expect(partialHunkPatch("@@ -1 +1 @@\n-a\n+b\n", new Set([0]), "stage")).toBeNull()
    expect(partialHunkPatch(patch.replace(" a\n", "?a\n"), new Set([1]), "stage")).toBeNull()
  })
})
