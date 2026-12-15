import { test } from "node:test"
import assert from "node:assert/strict"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { buildWorkspaceStartupSnapshot } from "./workspace-snapshot.ts"

async function tmpDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), "ws-snap-"))
}

test("returns null for a non-project directory without git or manifests", async () => {
  const dir = await tmpDir()
  try {
    await fsp.writeFile(path.join(dir, "random.txt"), "hello")
    const snap = await buildWorkspaceStartupSnapshot(dir, {
      runGit: async () => null,
    })
    assert.equal(snap, null)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("builds a concise budgeted snapshot for a git/manifest workspace and distinguishes startup vs resume vs external", async () => {
  const dir = await tmpDir()
  try {
    await fsp.writeFile(path.join(dir, "package.json"), "{}")
    await fsp.writeFile(path.join(dir, "AGENTS.md"), "# rules")
    await fsp.mkdir(path.join(dir, ".git"))
    await fsp.mkdir(path.join(dir, "src"))
    await fsp.mkdir(path.join(dir, "node_modules"))
    const runGit = async (_cwd: string, args: string[]) => {
      if (args.includes("--abbrev-ref")) return "dev"
      if (args.includes("--short")) return "abc1234"
      return " M src/app.ts\n?? src/new.ts"
    }

    for (const source of ["startup", "resume", "external"] as const) {
      const snap = await buildWorkspaceStartupSnapshot(dir, { source, runGit })
      assert.ok(snap)
      assert.equal(snap!.isGitRepo, true)
      assert.equal(snap!.branch, "dev")
      assert.equal(snap!.head, "abc1234")
      assert.equal(snap!.dirtyFiles, 2)
      assert.deepEqual(snap!.manifests, ["AGENTS.md", "package.json"])
      assert.match(snap!.text, new RegExp(`Workspace startup snapshot \\(${source}:`))
      assert.match(snap!.text, /Git: branch=dev head=abc1234 dirty=2/)
      assert.doesNotMatch(snap!.text, /node_modules/)
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("enforces maxChars budget and degrades cleanly when git times out", async () => {
  const dir = await tmpDir()
  try {
    await fsp.mkdir(path.join(dir, ".git"))
    await fsp.writeFile(path.join(dir, "Cargo.toml"), "[package]")
    for (let i = 0; i < 30; i++) {
      await fsp.writeFile(path.join(dir, `very-long-workspace-file-name-${i}.txt`), "x")
    }
    const snap = await buildWorkspaceStartupSnapshot(dir, {
      maxChars: 180,
      runGit: async () => null,
    })
    assert.ok(snap)
    assert.equal(snap!.truncated, true)
    assert.ok(snap!.text.length <= 180)
    assert.match(snap!.text, /truncated to budget/)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("a nested project never inspects Git metadata outside the workspace", async () => {
  const parent = await tmpDir()
  try {
    const dir = path.join(parent, "child")
    await fsp.mkdir(path.join(parent, ".git"))
    await fsp.mkdir(dir)
    await fsp.writeFile(path.join(dir, "package.json"), "{}")
    let calls = 0
    const snap = await buildWorkspaceStartupSnapshot(dir, {
      runGit: async () => {
        calls++
        return "external"
      },
    })
    assert.equal(calls, 0)
    assert.equal(snap?.isGitRepo, false)
    assert.match(snap!.text, /package.json/)
    assert.doesNotMatch(snap!.text, /external/)
  } finally {
    await fsp.rm(parent, { recursive: true, force: true })
  }
})
