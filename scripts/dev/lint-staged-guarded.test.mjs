import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, test } from "node:test"

import {
  main,
  replacedPaths,
  runLintStaged,
  stagedEntries,
  stagedPaths,
  sweptPaths,
  taskPathMatcher,
  unstagePaths,
} from "./lint-staged-guarded.mjs"

const repos = []

afterEach(() => {
  while (repos.length > 0) rmSync(repos.pop(), { recursive: true, force: true })
})

/** A throwaway repository with `files` committed (unless `commit` is false). */
function makeRepo(files, { commit = true } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lint-staged-guarded-"))
  repos.push(dir)
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" })
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
    return result.stdout
  }
  git("init", "-q", "-b", "main")
  git("config", "user.email", "guard@example.com")
  git("config", "user.name", "guard")
  git("config", "commit.gpgsign", "false")
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content)
  if (commit) {
    git("add", "--", ...Object.keys(files))
    git("commit", "-q", "--no-verify", "-m", "init")
  }
  return { dir, git, write: (name, content) => writeFileSync(path.join(dir, name), content) }
}

const env = (extra = {}) => {
  const base = { ...process.env, ...extra }
  // A hook inherits these from the outer git; tests must not point at the real repository.
  delete base.GIT_DIR
  delete base.GIT_WORK_TREE
  if (!("GIT_INDEX_FILE" in extra)) delete base.GIT_INDEX_FILE
  return base
}

test("sweptPaths keeps only paths staged after the run that were not staged before", () => {
  assert.deepEqual(sweptPaths(["own.ts"], ["own.ts", "other.json"]), ["other.json"])
  assert.deepEqual(sweptPaths(["a", "b"], ["a"]), [])
  assert.deepEqual(sweptPaths([], []), [])
})

test("main unstages a file lint-staged swept in and keeps the commit's own files", () => {
  const repo = makeRepo({ "own.ts": "a\n", "other.json": "{}\n" })
  repo.write("own.ts", "b\n")
  repo.git("add", "--", "own.ts")
  repo.write("other.json", '{ "unfinished": true }\n')
  const warnings = []

  const status = main({
    cwd: repo.dir,
    env: env(),
    args: [],
    // Stands in for lint-staged staging a file another process changed during its tasks.
    run: (_args, { cwd }) => spawnSync("git", ["add", "--", "other.json"], { cwd }).status ?? 1,
    warn: (message) => warnings.push(message),
  })

  assert.equal(status, 0)
  assert.deepEqual(stagedPaths({ cwd: repo.dir, env: env() }), ["own.ts"])
  assert.equal(readFileSync(path.join(repo.dir, "other.json"), "utf8"), '{ "unfinished": true }\n')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /left 1 file\(s\) out of this commit/)
  assert.match(warnings[0], /- other\.json/)
})

test("main works on the index the hook is given, not the default one", () => {
  const repo = makeRepo({ "own.ts": "a\n", "other.json": "{}\n" })
  const privateIndex = path.join(repo.dir, ".git", "private.idx")
  const privateEnv = env({ GIT_INDEX_FILE: privateIndex })
  spawnSync("git", ["read-tree", "HEAD"], { cwd: repo.dir, env: privateEnv })
  repo.write("own.ts", "b\n")
  repo.write("other.json", '{ "b": 1 }\n')
  spawnSync("git", ["add", "--", "own.ts"], { cwd: repo.dir, env: privateEnv })
  // Another session staged other.json in the shared index; that must survive.
  repo.git("add", "--", "other.json")

  main({
    cwd: repo.dir,
    env: privateEnv,
    args: [],
    run: (_args, options) => spawnSync("git", ["add", "--", "other.json"], options).status ?? 1,
    warn: () => {},
  })

  assert.deepEqual(stagedPaths({ cwd: repo.dir, env: privateEnv }), ["own.ts"])
  assert.deepEqual(stagedPaths({ cwd: repo.dir, env: env() }), ["other.json"])
})

test("a swept file HEAD does not have leaves the index again", () => {
  const repo = makeRepo({ "own.ts": "a\n" })
  repo.write("own.ts", "b\n")
  repo.git("add", "--", "own.ts")
  repo.write("generated.json", "{}\n")

  main({
    cwd: repo.dir,
    env: env(),
    args: [],
    run: (_args, { cwd }) => spawnSync("git", ["add", "--", "generated.json"], { cwd }).status ?? 1,
    warn: () => {},
  })

  assert.deepEqual(stagedPaths({ cwd: repo.dir, env: env() }), ["own.ts"])
  assert.match(repo.git("status", "--porcelain", "--", "generated.json"), /^\?\? generated\.json/)
})

test("unstagePaths works before the first commit", () => {
  const repo = makeRepo({ "own.ts": "a\n", "other.ts": "b\n" }, { commit: false })
  repo.git("add", "--", "own.ts", "other.ts")

  unstagePaths(["other.ts"], { cwd: repo.dir, env: env() })

  assert.deepEqual(stagedPaths({ cwd: repo.dir, env: env() }), ["own.ts"])
})

test("main passes lint-staged's exit code through and still undoes a sweep when it fails", () => {
  const repo = makeRepo({ "own.ts": "a\n", "other.json": "{}\n" })
  repo.write("own.ts", "b\n")
  repo.git("add", "--", "own.ts")
  repo.write("other.json", "[]\n")

  const status = main({
    cwd: repo.dir,
    env: env(),
    args: ["--verbose"],
    run: (args, { cwd }) => {
      assert.deepEqual(args, ["--verbose"])
      spawnSync("git", ["add", "--", "other.json"], { cwd })
      return 1
    },
    warn: () => {},
  })

  assert.equal(status, 1)
  assert.deepEqual(stagedPaths({ cwd: repo.dir, env: env() }), ["own.ts"])
})

test("with the real lint-staged, a file another process writes during the tasks stays out", () => {
  const repo = makeRepo({
    "own.json": '{ "a": 1 }\n',
    "other.json": '{ "b": 1 }\n',
    // The task rewrites its own file and, standing in for another process
    // saving a file meanwhile, also writes other.json.
    "task.mjs": [
      'import { writeFileSync } from "node:fs"',
      'writeFileSync("other.json", \'{ "b": "unfinished" }\\n\')',
      "for (const file of process.argv.slice(2)) writeFileSync(file, '{ \"a\": 3 }\\n')",
      "",
    ].join("\n"),
    ".lintstagedrc.json": JSON.stringify({ "own.json": "node task.mjs" }),
  })
  repo.write("own.json", '{"a":2}\n')
  repo.git("add", "--", "own.json")
  const warnings = []

  const status = main({
    cwd: repo.dir,
    env: env(),
    args: ["--quiet"],
    run: runLintStaged,
    warn: (message) => warnings.push(message),
  })

  assert.equal(status, 0)
  assert.deepEqual(stagedPaths({ cwd: repo.dir, env: env() }), ["own.json"])
  assert.equal(repo.git("show", ":own.json"), '{ "a": 3 }\n')
  assert.equal(readFileSync(path.join(repo.dir, "other.json"), "utf8"), '{ "b": "unfinished" }\n')
  // lint-staged 17.6+ stages other.json and the guard names it; a lint-staged
  // that stops sweeping leaves nothing to name.
  assert.ok(warnings.every((message) => /- other\.json/.test(message)))
})

test("stagedEntries records each staged path's mode and object, and null for a deletion", () => {
  const repo = makeRepo({ "own.ts": "a\n", "gone.ts": "x\n" })
  repo.write("own.ts", "b\n")
  repo.git("add", "--", "own.ts")
  repo.git("rm", "-q", "--cached", "--", "gone.ts")

  const entries = stagedEntries({ cwd: repo.dir, env: env() })

  assert.deepEqual(entries.get("own.ts"), {
    mode: "100644",
    oid: repo.git("rev-parse", ":own.ts").trim(),
  })
  assert.equal(entries.get("gone.ts"), null)
  assert.equal(entries.size, 2)
})

test("replacedPaths names only staged entries that changed in files no task runs on", () => {
  const entry = (oid) => ({ mode: "100644", oid })
  const before = new Map([
    ["same.lock", entry("1")],
    ["data.lock", entry("2")],
    ["own.ts", entry("3")],
    ["gone.lock", null],
  ])
  const after = new Map([
    ["same.lock", entry("1")],
    ["data.lock", entry("9")],
    ["own.ts", entry("8")],
    ["gone.lock", entry("7")],
  ])

  const replaced = replacedPaths(before, after, (path) => path.endsWith(".ts"))

  assert.deepEqual(replaced, ["data.lock", "gone.lock"])
})

test("taskPathMatcher uses the config's patterns, and treats every path as a task path without one", () => {
  const configured = makeRepo({
    ".lintstagedrc.json": JSON.stringify({ "*.{ts,mjs}": "x", "docs/*.md": "y" }),
  })
  const matches = taskPathMatcher({ cwd: configured.dir, env: env() })
  assert.equal(matches("lib/deep/own.ts"), true)
  assert.equal(matches(".hidden.mjs"), true)
  assert.equal(matches("docs/a.md"), true)
  assert.equal(matches("other/a.md"), false)
  assert.equal(matches("Cargo.lock"), false)

  const bare = makeRepo({ "own.ts": "a\n" })
  assert.equal(taskPathMatcher({ cwd: bare.dir, env: env() })("Cargo.lock"), true)
})

test("main restores what the commit staged in a file no task runs on, and keeps a task's output", () => {
  const repo = makeRepo({
    "own.ts": "a\n",
    "data.lock": "one\n",
    ".lintstagedrc.json": JSON.stringify({ "*.ts": "x" }),
  })
  repo.write("own.ts", "b\n")
  repo.write("data.lock", "mine\n")
  repo.git("add", "--", "own.ts", "data.lock")
  const warnings = []

  main({
    cwd: repo.dir,
    env: env(),
    args: [],
    // A task formats own.ts while another process rewrites data.lock, and
    // lint-staged stages both working copies.
    run: (_args, { cwd }) => {
      writeFileSync(path.join(cwd, "own.ts"), "b formatted\n")
      writeFileSync(path.join(cwd, "data.lock"), "mine\ntheirs\n")
      return spawnSync("git", ["add", "--", "own.ts", "data.lock"], { cwd }).status ?? 1
    },
    warn: (message) => warnings.push(message),
  })

  assert.equal(repo.git("show", ":data.lock"), "mine\n")
  assert.equal(repo.git("show", ":own.ts"), "b formatted\n")
  assert.equal(readFileSync(path.join(repo.dir, "data.lock"), "utf8"), "mine\ntheirs\n")
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /restored the staged content of 1 file\(s\)/)
  assert.match(warnings[0], /- data\.lock/)
})

test("main brings back a staged deletion that lint-staged re-added", () => {
  const repo = makeRepo({ "own.ts": "a\n", "gone.lock": "x\n" })
  repo.write("own.ts", "b\n")
  repo.git("add", "--", "own.ts")
  repo.git("rm", "-q", "--cached", "--", "gone.lock")

  main({
    cwd: repo.dir,
    env: env(),
    args: [],
    run: (_args, { cwd }) => spawnSync("git", ["add", "--", "gone.lock"], { cwd }).status ?? 1,
    warn: () => {},
  })

  assert.equal(stagedEntries({ cwd: repo.dir, env: env() }).get("gone.lock"), null)
})

test("with the real lint-staged, a staged file another process rewrites keeps what the commit staged", () => {
  const repo = makeRepo({
    "own.json": '{ "a": 1 }\n',
    "data.lock": "one\n",
    "task.mjs": [
      'import { writeFileSync } from "node:fs"',
      'writeFileSync("data.lock", "mine\\ntheirs\\n")',
      "for (const file of process.argv.slice(2)) writeFileSync(file, '{ \"a\": 3 }\\n')",
      "",
    ].join("\n"),
    ".lintstagedrc.json": JSON.stringify({ "*.json": "node task.mjs" }),
  })
  repo.write("own.json", '{"a":2}\n')
  repo.write("data.lock", "mine\n")
  repo.git("add", "--", "own.json", "data.lock")

  const status = main({
    cwd: repo.dir,
    env: env(),
    args: ["--quiet"],
    run: runLintStaged,
    warn: () => {},
  })

  assert.equal(status, 0)
  assert.equal(repo.git("show", ":own.json"), '{ "a": 3 }\n')
  assert.equal(repo.git("show", ":data.lock"), "mine\n")
  assert.equal(readFileSync(path.join(repo.dir, "data.lock"), "utf8"), "mine\ntheirs\n")
})
