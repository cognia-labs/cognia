// A private, temporary Claude Code config home for one query whose
// conversation must leave nothing on disk (`sessionStore.backend: "memory"`).
//
// The Claude Agent SDK always writes the session transcript locally and only
// then mirrors it into a `sessionStore`; it refuses a store combined with
// `persistSession: false` and names the remedy itself (sdk.mjs, the
// "sessionStore cannot be used with persistSession: false" error): run the
// query with `CLAUDE_CONFIG_DIR` pointed at a new private directory and delete
// it when the query ends. That directory receives everything Claude Code
// writes for the conversation — `projects/<key>/<session>.jsonl`, subagent
// transcripts, todos, shell snapshots, file history, debug logs and its
// `.claude.json` — so removing it removes the local copy.
//
// What the private home deliberately does NOT move is the user's login:
// `CLAUDE_SECURESTORAGE_CONFIG_DIR` keeps the credential store (the macOS
// keychain entry name, `.credentials.json` and the OAuth refresh lock) on the
// user's real config directory. The Claude Code CLI resolves its secure-storage
// directory from that variable before `CLAUDE_CONFIG_DIR`, and the SDK sets it
// the same way for the Windows store-backed resume. Credentials carry no
// conversation content.
//
// A store-backed resume (turn two onwards) is materialized by the SDK into its
// own `claude-resume-*` temporary directory, seeded from this home, and the SDK
// removes it when the query closes. User-level Claude Code settings, memory
// and skills (the `user` setting source) live in the real config home and are
// therefore not loaded: the SDK's resume seeding copies only credentials,
// `.claude.json` and `settings.json`, so loading them on the first turn alone
// would change what the conversation sees between turns.

import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** Prefix of every private home, so a leftover is recognisable in the temp dir. */
export const PRIVATE_CONFIG_HOME_PREFIX = "cognia-incognito-"

const liveHomes = new Set<string>()
const exitCleanupInstalled = new WeakSet<object>()

/**
 * Remove every home still alive when the process exits. A query that ends
 * normally releases its own; this covers a host torn down mid-turn. Only a
 * signal that kills the process outright (SIGKILL) can leave one behind, in
 * the OS temp directory.
 */
function installExitCleanup(proc: Pick<NodeJS.Process, "once">) {
  if (exitCleanupInstalled.has(proc)) return
  exitCleanupInstalled.add(proc)
  proc.once("exit", () => {
    for (const dir of liveHomes) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // Best effort while the process is exiting.
      }
    }
    liveHomes.clear()
  })
}

export interface PrivateConfigHome {
  /** The private `CLAUDE_CONFIG_DIR`. */
  dir: string
  /** Delete the home and everything Claude Code wrote into it. Idempotent. */
  release(): Promise<void>
}

/**
 * Point `env` (the query's subprocess env, mutated in place) at a fresh
 * private config home.
 *
 * `env.CLAUDE_CONFIG_DIR`, when set, is the account's real config directory
 * (ADR-0028 per-account isolation); absent, Claude Code's default `~/.claude`.
 * Either way it becomes the secure-storage directory, so the login the
 * account already has keeps working. An explicit secure-storage override in
 * the env stays authoritative.
 */
export function createPrivateConfigHome(
  env: NodeJS.ProcessEnv,
  {
    tempDir = tmpdir(),
    proc = process,
  }: { tempDir?: string; proc?: Pick<NodeJS.Process, "once"> } = {}
): PrivateConfigHome {
  // `mkdtemp` creates the directory with mode 0700: only this user can read
  // what Claude Code writes into it while the query runs. Canonical, because
  // the SDK maps each mirrored transcript path back to its session by a plain
  // `path.relative` against this value (macOS's temp dir sits behind the
  // `/var` -> `/private/var` symlink).
  const dir = realpathSync(mkdtempSync(join(tempDir, PRIVATE_CONFIG_HOME_PREFIX)))
  liveHomes.add(dir)
  installExitCleanup(proc)
  const realConfigDir = env.CLAUDE_CONFIG_DIR
  // Empty selects Claude Code's default home for the credential store.
  if (env.CLAUDE_SECURESTORAGE_CONFIG_DIR === undefined)
    env.CLAUDE_SECURESTORAGE_CONFIG_DIR = realConfigDir ?? ""
  env.CLAUDE_CONFIG_DIR = dir
  let released: Promise<void> | undefined
  return {
    dir,
    release: () =>
      // A failed removal stays registered, so the exit cleanup tries again.
      (released ??= rm(dir, { recursive: true, force: true, maxRetries: 3 }).then(() => {
        liveHomes.delete(dir)
      })),
  }
}
