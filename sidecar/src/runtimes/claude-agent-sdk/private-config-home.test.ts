import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { PRIVATE_CONFIG_HOME_PREFIX, createPrivateConfigHome } from "./private-config-home.ts"

function fakeProc() {
  const handlers: (() => void)[] = []
  return {
    proc: {
      once(event: string, handler: () => void) {
        if (event === "exit") handlers.push(handler)
        return this
      },
    } as unknown as Pick<NodeJS.Process, "once">,
    exit: () => handlers.forEach((handler) => handler()),
  }
}

test("a private home replaces the config dir and keeps the account's login where it is", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "cognia-private-home-test-"))
  t.after(() => rmSync(tempDir, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: "/accounts/work/.claude", PATH: "/bin" }
  const home = createPrivateConfigHome(env, { tempDir, proc: fakeProc().proc })
  assert.equal(env.CLAUDE_CONFIG_DIR, home.dir)
  assert.equal(dirname(home.dir), realpathSync(tempDir))
  assert.ok(home.dir.includes(PRIVATE_CONFIG_HOME_PREFIX))
  assert.equal(env.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/accounts/work/.claude")
  assert.equal(env.PATH, "/bin")
  if (process.platform !== "win32") assert.equal(statSync(home.dir).mode & 0o777, 0o700)

  // Everything Claude Code wrote for the conversation goes with the home.
  await mkdir(join(home.dir, "projects", "-work"), { recursive: true })
  writeFileSync(join(home.dir, "projects", "-work", "session.jsonl"), "{}\n")
  await home.release()
  assert.equal(existsSync(home.dir), false)
  await home.release()
})

test("without an account config dir the credential store stays on Claude Code's default home", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "cognia-private-home-test-"))
  t.after(() => rmSync(tempDir, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = {}
  const home = createPrivateConfigHome(env, { tempDir, proc: fakeProc().proc })
  // Empty selects `~/.claude` for the keychain entry and `.credentials.json`.
  assert.equal(env.CLAUDE_SECURESTORAGE_CONFIG_DIR, "")
  const explicit: NodeJS.ProcessEnv = { CLAUDE_SECURESTORAGE_CONFIG_DIR: "/vault" }
  const other = createPrivateConfigHome(explicit, { tempDir, proc: fakeProc().proc })
  assert.equal(explicit.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/vault")
  await Promise.all([home.release(), other.release()])
})

test("homes a query never released are removed when the process exits", (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "cognia-private-home-test-"))
  t.after(() => rmSync(tempDir, { recursive: true, force: true }))
  const { proc, exit } = fakeProc()
  const home = createPrivateConfigHome({}, { tempDir, proc })
  writeFileSync(join(home.dir, "leftover.jsonl"), "{}\n")
  exit()
  assert.equal(existsSync(home.dir), false)
})
