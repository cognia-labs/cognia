#!/usr/bin/env node
/**
 * Pre-commit entry: run lint-staged, then take back anything it staged that
 * the commit had not staged.
 *
 * Since 17.6.0 (lint-staged#1854) lint-staged stages every tracked file whose
 * unstaged diff changed while its tasks ran, not only the files it ran them
 * on; 17.6.2 narrowed that for pathspec commits only (lint-staged#1865). This
 * working tree is shared by concurrent sessions, so a file another process
 * wrote during those seconds (a regenerated corpus or i18n aggregate, another
 * agent's half-finished edit) rode into unrelated commits again and again.
 * The tasks in `.lintstagedrc.json` only rewrite the files they are given, so
 * a path that is staged after the run but was not staged before it is such a
 * sweep: it is reset to HEAD in the index being committed (the working-tree
 * copy is untouched) and named in a warning.
 *
 * lint-staged runs with `--no-stash`. That keeps its backup out of the shared
 * `refs/stash`, whose drop-by-position races other sessions' runs, and it
 * turns off the `git reset --hard HEAD` revert after a failing task, which
 * would discard what other sessions changed meanwhile. Unstaged changes of
 * partially staged files are still hidden from the tasks.
 *
 * Usage (.husky/pre-commit): node scripts/dev/lint-staged-guarded.mjs [lint-staged args]
 */
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)

/**
 * Run git in `cwd` with `env` (which carries the `GIT_INDEX_FILE` git sets for
 * a hook, so every call reads and writes the index being committed).
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, input?: string }} options
 */
function git(args, { cwd, env, input } = {}) {
  const result = spawnSync("git", args, { cwd, env, input, encoding: "utf8" })
  if (result.error) throw result.error
  return result
}

/**
 * Paths with staged changes in the active index, renames split into their two
 * sides so a staged rename is never mistaken for a new path.
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} options
 * @returns {string[]}
 */
export function stagedPaths({ cwd, env = process.env } = {}) {
  const result = git(["diff", "--cached", "--name-only", "-z", "--no-renames"], { cwd, env })
  if (result.status !== 0) {
    throw new Error(`git diff --cached failed: ${result.stderr.trim()}`)
  }
  return result.stdout.split("\0").filter(Boolean)
}

/**
 * The paths staged after lint-staged ran that were not staged before it.
 * @param {readonly string[]} before
 * @param {readonly string[]} after
 * @returns {string[]}
 */
export function sweptPaths(before, after) {
  const staged = new Set(before)
  return after.filter((path) => !staged.has(path))
}

/**
 * Put `paths` back to their HEAD state in the active index (out of it, when
 * HEAD does not have them or there is no HEAD yet), leaving the working tree
 * alone.
 * @param {readonly string[]} paths
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} options
 */
export function unstagePaths(paths, { cwd, env = process.env } = {}) {
  if (paths.length === 0) return
  const input = `${paths.join("\0")}\0`
  const hasHead = git(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd, env }).status === 0
  const args = hasHead
    ? ["reset", "--quiet", "HEAD", "--pathspec-from-file=-", "--pathspec-file-nul"]
    : [
        "rm",
        "--cached",
        "--quiet",
        "--ignore-unmatch",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ]
  const result = git(args, { cwd, env, input })
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} of swept paths failed: ${result.stderr.trim()}`)
  }
}

/**
 * Run the installed lint-staged with `--no-stash` and the given arguments.
 * @param {readonly string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} options
 * @returns {number} its exit code
 */
export function runLintStaged(args, { cwd, env = process.env } = {}) {
  const bin = join(dirname(require.resolve("lint-staged/package.json")), "bin", "lint-staged.js")
  const result = spawnSync(process.execPath, [bin, "--no-stash", ...args], {
    cwd,
    env,
    stdio: "inherit",
  })
  if (result.error) throw result.error
  return result.status ?? 1
}

/**
 * Snapshot the staged paths, run lint-staged, and unstage whatever it added
 * beyond them. Returns lint-staged's exit code; the sweep is undone either way.
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {readonly string[]} [options.args]
 * @param {(args: readonly string[], options: { cwd?: string, env?: NodeJS.ProcessEnv }) => number} [options.run]
 * @param {(message: string) => void} [options.warn]
 * @returns {number}
 */
export function main({
  cwd,
  env = process.env,
  args = process.argv.slice(2),
  run = runLintStaged,
  warn = (message) => process.stderr.write(`${message}\n`),
} = {}) {
  const before = stagedPaths({ cwd, env })
  const status = run(args, { cwd, env })
  const swept = sweptPaths(before, stagedPaths({ cwd, env }))
  if (swept.length > 0) {
    unstagePaths(swept, { cwd, env })
    warn(
      [
        `lint-staged-guarded: left ${swept.length} file(s) out of this commit that lint-staged staged although the commit had not (another process changed them while the tasks ran):`,
        ...swept.map((path) => `  - ${path}`),
      ].join("\n")
    )
  }
  return status
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main())
}
