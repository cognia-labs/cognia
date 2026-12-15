import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import fs from "node:fs"

import { execGitStage, execGitCommit } from "./write.ts"
import { initRepo, git, rm } from "../../../../test-support/git-repo.ts"
import { firstJson } from "../../../../test-support/tool-result.ts"
import type { ToolResult } from "../../kernel/result.ts"

interface WriteResult {
  staged: string[]
  committed: boolean
  hash: string
}

function decodeJSON(result: ToolResult): WriteResult {
  return firstJson<WriteResult>(result)
}

test("git_stage stages a path (WRITE)", async () => {
  const dir = initRepo()
  fs.writeFileSync(path.join(dir, "new.txt"), "fresh\n")
  const r = await execGitStage({ cwd: dir, paths: ["new.txt"] })
  assert.equal(r.isError, undefined)
  const data = decodeJSON(r)
  assert.deepEqual(data.staged, ["new.txt"])
  // Porcelain shows it added to the index ("A").
  assert.match(git(["status", "--porcelain"], dir), /A\s+new\.txt/)
  rm(dir)
})

test("git_commit commits staged changes and returns the hash (WRITE)", async () => {
  const dir = initRepo()
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n")
  await execGitStage({ cwd: dir, paths: ["a.txt"] })
  const r = await execGitCommit({ cwd: dir, message: "feat: add a", signoff: false })
  assert.equal(r.isError, undefined)
  const data = decodeJSON(r)
  assert.equal(data.committed, true)
  assert.match(data.hash, /^[a-f0-9]{40}$/)
  assert.match(git(["log", "--oneline"], dir), /feat: add a/)
  rm(dir)
})

test("git_commit errors with nothing staged", async () => {
  const dir = initRepo()
  const r = await execGitCommit({ cwd: dir, message: "empty", signoff: false })
  assert.equal(r.isError, true)
  rm(dir)
})

test("git_stage uses literal repo-root paths from a nested cwd, including dot", async (t) => {
  const dir = initRepo()
  t.after(() => rm(dir))
  const cwd = path.join(dir, "sub")
  fs.mkdirSync(cwd)
  for (const p of ["a[1]", "a1", "sub/a[1]"]) fs.writeFileSync(path.join(dir, p), p)
  const first = decodeJSON(await execGitStage({ cwd, paths: ["a[1]"] }))
  assert.deepEqual(first.staged, ["a[1]"])
  const all = decodeJSON(await execGitStage({ cwd, paths: ["."] }))
  assert.deepEqual(all.staged, ["a1", "a[1]", "sub/a[1]"])
})
