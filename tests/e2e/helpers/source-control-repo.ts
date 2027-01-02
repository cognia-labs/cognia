import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Page } from "@playwright/test"
import type { GitDiff, GitFileChange, GitStatus } from "@cognia/plugin-contract/types/git/index"
import { parseUnifiedPatch } from "@/lib/git/unified-patch"

export function createSourceControlRepo({ includePartialFile = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cognia-source-control-"))
  const path = "release notes.txt"
  const other = "review.txt"
  const file = join(root, path)
  const dispose = () => rmSync(root, { recursive: true, force: true })
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        root,
        "-c",
        `core.hooksPath=${join(root, ".git", "no-hooks")}`,
        "-c",
        "core.autocrlf=false",
        ...args,
      ],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 5_000,
        windowsHide: true,
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: root,
          XDG_CONFIG_HOME: root,
          LC_ALL: "C",
          GIT_DIR: join(root, ".git"),
          GIT_WORK_TREE: root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: join(root, ".git", "no-config"),
          GIT_TERMINAL_PROMPT: "0",
          GIT_ALLOW_PROTOCOL: "",
        },
      }
    )
  try {
    git("init", "--quiet", "--initial-branch=e2e-review", "--template=")
    writeFileSync(file, "old draft\n")
    if (includePartialFile) writeFileSync(join(root, other), "published\n")
    git("add", "--", path, ...(includePartialFile ? [other] : []))
    git(
      "-c",
      "user.name=Cognia E2E",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "Seed review fixture"
    )
    writeFileSync(file, "ready to review\n")
    if (includePartialFile) {
      writeFileSync(join(root, other), "staged edit\n")
      git("add", "--", other)
      writeFileSync(join(root, other), "unpublished edit\n")
    }
  } catch (error) {
    dispose()
    throw error
  }

  const snapshot = (name: string) => ({
    head: git("show", `HEAD:${name}`),
    index: git("show", `:${name}`),
    working: readFileSync(join(root, name), "utf8"),
  })
  const read = () => ({
    ...snapshot(path),
    ...(includePartialFile ? { other: snapshot(other) } : {}),
  })
  const status = (): GitStatus => {
    const flags = git("status", "--porcelain=v1", "--", path).slice(0, 2)
    const change = (staged: boolean): GitFileChange => ({
      path,
      origPath: null,
      status: "modified",
      staged,
      group: staged ? "staged" : "changes",
    })
    return {
      branch: git("branch", "--show-current").trim(),
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: flags[0] === "M" ? [change(true)] : [],
      changes: flags[1] === "M" ? [change(false)] : [],
      merge: [],
      isRebasing: false,
      isMerging: false,
    }
  }
  const diff = (staged: boolean): GitDiff => {
    const patch = git(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      ...(staged ? ["--cached"] : []),
      "--",
      path
    )
    const { head, index, working } = read()
    return {
      path,
      oldContent: staged ? head : index,
      newContent: staged ? index : working,
      hunks: parseUnifiedPatch(patch)[0]?.hunks ?? [],
      isBinary: false,
    }
  }
  return {
    root,
    path,
    dispose,
    read,
    status,
    diff,
    stage: () => git("add", "--", path),
    unstage: () => git("restore", "--staged", "--", path),
  }
}

export async function checkDesktopStaging(
  page: Pick<Page, "getByTestId">,
  navigation: { open: (route: string) => Promise<void>; reload: () => Promise<unknown> },
  options: { timeout?: number; signal?: AbortSignal } = {}
) {
  const repo = createSourceControlRepo({ includePartialFile: true })
  try {
    const before = repo.read()
    assert.equal(before.index, before.head)
    assert.notEqual(before.working, before.head)
    assert.notEqual(before.other?.index, before.other?.head)
    assert.notEqual(before.other?.index, before.other?.working)
    const query = new URLSearchParams({ root: repo.root, path: repo.path })
    await navigation.open(`/source-control?${query}`)
    const item = (group: string) =>
      page.getByTestId(`change-group-${group}`).getByTestId(`change-item-${repo.path}`)
    const changed = item("changes")
    const staged = item("staged")
    await changed.hover(options)
    await changed.getByRole("button", { name: /^(Stage Changes|暂存更改)$/ }).click(options)
    await staged.waitFor({ ...options, state: "visible" })
    await changed.waitFor({ ...options, state: "detached" })
    const indexed = { ...before, index: before.working }
    assert.deepEqual(repo.read(), indexed)
    await navigation.reload()
    await staged.hover(options)
    assert.deepEqual(repo.read(), indexed)
    await staged.getByRole("button", { name: /^(Unstage Changes|取消暂存)$/ }).click(options)
    await changed.waitFor({ ...options, state: "visible" })
    await staged.waitFor({ ...options, state: "detached" })
    assert.deepEqual(repo.read(), before)
    await navigation.open("/")
  } finally {
    repo.dispose()
  }
}
