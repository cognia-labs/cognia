import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { devNull, tmpdir } from "node:os"
import { join } from "node:path"
import { isolatedDesktopEnvironment } from "../../../scripts/e2e/playwright-options"
import { createSourceControlRepo } from "./source-control-repo"

it("keeps the disposable worktree intact as Git stages and unstages the changed file", () => {
  const repo = createSourceControlRepo()
  try {
    const unstaged = { head: "old draft\n", index: "old draft\n", working: "ready to review\n" }
    expect(repo.read()).toEqual(unstaged)
    expect(repo.status().changes).toMatchObject([{ path: repo.path, staged: false }])
    expect(repo.diff(false).hunks[0].lines.map((line) => line.kind)).toEqual(["del", "add"])
    expect(repo.diff(true).hunks).toEqual([])
    repo.stage()
    expect(repo.read()).toEqual({ ...unstaged, index: unstaged.working })
    expect(repo.status().staged).toMatchObject([{ path: repo.path, staged: true }])
    expect(repo.status().changes).toEqual([])
    expect(repo.diff(false).hunks).toEqual([])
    expect(repo.diff(true).hunks[0].lines.map((line) => line.kind)).toEqual(["del", "add"])
    repo.unstage()
    expect(repo.read()).toEqual(unstaged)
    expect(repo.status().staged).toEqual([])
  } finally {
    repo.dispose()
  }
  expect(existsSync(repo.root)).toBe(false)
})

it("does not inherit Git configuration or an index from the calling process", () => {
  const external = mkdtempSync(join(tmpdir(), "cognia-parent-git-"))
  const index = join(external, "index")
  const config = join(external, "invalid-config")
  const env = jest.replaceProperty(process, "env", {
    ...process.env,
    GIT_INDEX_FILE: index,
    GIT_CONFIG_GLOBAL: config,
  })
  try {
    writeFileSync(config, "[invalid section\n")
    const repo = createSourceControlRepo()
    try {
      repo.stage()
      expect(repo.read().index).toBe("ready to review\n")
      expect(existsSync(index)).toBe(false)
    } finally {
      repo.dispose()
    }
  } finally {
    env.restore()
    rmSync(external, { recursive: true, force: true })
  }
})

it("preserves both edits in a partially staged sibling during desktop file actions", () => {
  const repo = createSourceControlRepo({ includePartialFile: true })
  try {
    const before = repo.read()
    expect(before.other).toEqual({
      head: "published\n",
      index: "staged edit\n",
      working: "unpublished edit\n",
    })
    repo.stage()
    expect(repo.read()).toEqual({ ...before, index: before.working })
    repo.unstage()
    expect(repo.read()).toEqual(before)
  } finally {
    repo.dispose()
  }
})

it("isolates native Git actions from the parent index and configuration", () => {
  const external = mkdtempSync(join(tmpdir(), "cognia-native-parent-"))
  const index = join(external, "index")
  const parent: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_INDEX_FILE: index,
    Git_Work_Tree: external,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.bare",
    GIT_CONFIG_VALUE_0: "true",
  }
  const repo = createSourceControlRepo()
  try {
    const env = isolatedDesktopEnvironment(parent)
    expect(env.NODE_ENV).toBe("test")
    expect(env.Git_Work_Tree).toBeUndefined()
    expect(env.GIT_CONFIG_COUNT).toBeUndefined()
    expect(env.GIT_CONFIG_VALUE_0).toBeUndefined()
    expect(env.GIT_CONFIG_GLOBAL).toBe(devNull)
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1")
    execFileSync("git", ["-C", repo.root, "add", "--", repo.path], { env, timeout: 5_000 })
    expect(repo.read().index).toBe("ready to review\n")
    expect(existsSync(index)).toBe(false)
    expect(parent.GIT_INDEX_FILE).toBe(index)
  } finally {
    repo.dispose()
    rmSync(external, { recursive: true, force: true })
  }
})
