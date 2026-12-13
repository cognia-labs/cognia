/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { gitCommonDir, locateGitDir } from "./git-dir"

const roots: string[] = []
const tmp = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-dir-")))
  roots.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true })
})

describe("locateGitDir", () => {
  it("finds a .git directory at or above the folder", () => {
    const repo = tmp()
    fs.mkdirSync(path.join(repo, ".git"))
    fs.mkdirSync(path.join(repo, "a", "b"), { recursive: true })
    const expected = { worktree: repo, gitDir: path.join(repo, ".git"), linked: false }
    expect(locateGitDir(repo)).toEqual(expected)
    expect(locateGitDir(path.join(repo, "a", "b"))).toEqual(expected)
  })

  it("resolves a .git file's gitdir line relative to its worktree", () => {
    const wt = tmp()
    fs.writeFileSync(path.join(wt, ".git"), "gitdir: ../main/.git/worktrees/wt\n")
    expect(locateGitDir(wt)).toEqual({
      worktree: wt,
      gitDir: path.resolve(wt, "../main/.git/worktrees/wt"),
      linked: true,
    })
  })

  it("stops before a boundary folder and returns null outside any repository", () => {
    const repo = tmp()
    fs.mkdirSync(path.join(repo, ".git"))
    fs.mkdirSync(path.join(repo, "inner"))
    expect(locateGitDir(path.join(repo, "inner"), (dir) => dir === repo)).toBeNull()
    expect(locateGitDir(tmp())).toBeNull()
  })
})

describe("gitCommonDir", () => {
  it("reads a linked worktree's commondir, else null", () => {
    const main = tmp()
    const wtGit = path.join(main, ".git", "worktrees", "wt")
    fs.mkdirSync(wtGit, { recursive: true })
    expect(gitCommonDir(wtGit)).toBeNull()
    fs.writeFileSync(path.join(wtGit, "commondir"), "../..\n")
    expect(gitCommonDir(wtGit)).toBe(path.join(main, ".git"))
  })
})
