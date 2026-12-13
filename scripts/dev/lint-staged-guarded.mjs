#!/usr/bin/env node
/**
 * Pre-commit entry: run lint-staged, then take back anything it staged that
 * the commit had not staged, and any staged content it replaced in a file no
 * task ran on.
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
 * The same diff also re-stages a file the commit DID stage when another
 * process rewrites its working copy meanwhile: a commit that staged its own
 * hunks of a shared `Cargo.lock` got the other session's lock edits instead.
 * No task touches a file its patterns do not match, so a staged entry that
 * changed during the run for such a file is put back to what the commit
 * staged. Files the tasks did run on keep their new content (that is the
 * formatter's output).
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
import { readFileSync } from "node:fs"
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
 * The index entry (mode and object id) of every path with a staged change;
 * `null` for a staged deletion.
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} options
 * @returns {Map<string, { mode: string, oid: string } | null>}
 */
export function stagedEntries({ cwd, env = process.env } = {}) {
  const result = git(["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev"], {
    cwd,
    env,
  })
  if (result.status !== 0) {
    throw new Error(`git diff --cached --raw failed: ${result.stderr.trim()}`)
  }
  const fields = result.stdout.split("\0")
  const entries = new Map()
  // -z prints ":<srcmode> <dstmode> <srcoid> <dstoid> <status>", NUL, then the path.
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i].replace(/^:/, "").split(" ")
    const path = fields[i + 1]
    if (meta.length < 5 || !path) continue
    const [, mode, , oid, status] = meta
    entries.set(path, status.startsWith("D") ? null : { mode, oid })
  }
  return entries
}

/**
 * Whether a lint-staged task runs on `path`, by the patterns in the
 * repository's `.lintstagedrc.json` with lint-staged's own matching (a
 * pattern without a slash matches the base name; dotfiles match). With no
 * readable config every path counts as a task path, so nothing is restored.
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} options
 * @returns {(path: string) => boolean}
 */
export function taskPathMatcher({ cwd, env = process.env } = {}) {
  const top = git(["rev-parse", "--show-toplevel"], { cwd, env })
  if (top.status !== 0) return () => true
  let patterns
  try {
    patterns = Object.keys(
      JSON.parse(readFileSync(join(top.stdout.trim(), ".lintstagedrc.json"), "utf8"))
    )
  } catch {
    return () => true
  }
  const picomatch = createRequire(require.resolve("lint-staged/package.json"))("picomatch")
  const matchers = patterns.map((pattern) =>
    picomatch(pattern, { dot: true, basename: !pattern.includes("/") })
  )
  return (path) => matchers.some((matches) => matches(path))
}

/**
 * The paths the commit had staged whose staged entry lint-staged replaced
 * although no task runs on them. A staged deletion that came back counts too:
 * tasks never run on deleted files.
 * @param {ReadonlyMap<string, { mode: string, oid: string } | null>} before
 * @param {ReadonlyMap<string, { mode: string, oid: string } | null>} after
 * @param {(path: string) => boolean} isTaskPath
 * @returns {string[]}
 */
export function replacedPaths(before, after, isTaskPath) {
  const replaced = []
  for (const [path, entry] of before) {
    // A path missing from `after` has no staged change any more: lint-staged
    // put HEAD's content back, which undoes a staged deletion too.
    const now = after.has(path) ? after.get(path) : undefined
    if (entry === null) {
      if (now !== null) replaced.push(path)
      continue
    }
    const unchanged = now && now.oid === entry.oid && now.mode === entry.mode
    if (!unchanged && !isTaskPath(path)) replaced.push(path)
  }
  return replaced
}

/**
 * Put `paths` back to the entries the commit had staged, in the active index.
 * @param {readonly string[]} paths
 * @param {ReadonlyMap<string, { mode: string, oid: string } | null>} entries
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} options
 */
export function restoreEntries(paths, entries, { cwd, env = process.env } = {}) {
  const kept = paths.filter((path) => entries.get(path))
  const deleted = paths.filter((path) => entries.get(path) === null)
  if (kept.length > 0) {
    const input = kept
      .map((path) => {
        const entry = /** @type {{ mode: string, oid: string }} */ (entries.get(path))
        return `${entry.mode} ${entry.oid}\t${path}\0`
      })
      .join("")
    const result = git(["update-index", "-z", "--index-info"], { cwd, env, input })
    if (result.status !== 0) {
      throw new Error(`git update-index of replaced paths failed: ${result.stderr.trim()}`)
    }
  }
  if (deleted.length > 0) {
    const result = git(["update-index", "--force-remove", "--", ...deleted], { cwd, env })
    if (result.status !== 0) {
      throw new Error(`git update-index --force-remove failed: ${result.stderr.trim()}`)
    }
  }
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
 * Snapshot the staged entries, run lint-staged, unstage whatever it added
 * beyond them and restore what it replaced in files no task ran on. Returns
 * lint-staged's exit code; both are undone either way.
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
  const before = stagedEntries({ cwd, env })
  const status = run(args, { cwd, env })
  const after = stagedEntries({ cwd, env })
  const swept = sweptPaths([...before.keys()], [...after.keys()])
  const replaced = replacedPaths(before, after, taskPathMatcher({ cwd, env }))
  if (replaced.length > 0) {
    restoreEntries(replaced, before, { cwd, env })
    warn(
      [
        `lint-staged-guarded: restored the staged content of ${replaced.length} file(s) that lint-staged replaced although no task runs on them (another process changed them while the tasks ran):`,
        ...replaced.map((path) => `  - ${path}`),
      ].join("\n")
    )
  }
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
