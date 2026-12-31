import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { PRIVATE_CONFIG_HOME_PREFIX, createPrivateConfigHome } from "./private-config-home.ts"

/** Run `body` in a process of its own, with `home` as its private config home. */
function runOwner(tempDir: string, body: string) {
  const script = `import { writeFileSync } from "node:fs"
    import { createPrivateConfigHome } from ${JSON.stringify(import.meta.resolve("./private-config-home.ts"))}
    const home = createPrivateConfigHome({}, { tempDir: process.argv[1] })
    writeFileSync(home.dir + "/leftover.jsonl", "{}")
    ${body}`
  return spawnSync(process.execPath, ["--input-type=module", "-e", script, tempDir], {
    encoding: "utf8",
  })
}

test("a private home replaces the config dir and keeps the account's login where it is", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "cognia-private-home-test-"))
  t.after(() => rmSync(tempDir, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: "/accounts/work/.claude", PATH: "/bin" }
  const home = createPrivateConfigHome(env, { tempDir })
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
  const home = createPrivateConfigHome(env, { tempDir })
  // Empty selects `~/.claude` for the keychain entry and `.credentials.json`.
  assert.equal(env.CLAUDE_SECURESTORAGE_CONFIG_DIR, "")
  const explicit: NodeJS.ProcessEnv = { CLAUDE_SECURESTORAGE_CONFIG_DIR: "/vault" }
  const other = createPrivateConfigHome(explicit, { tempDir })
  assert.equal(explicit.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/vault")
  await Promise.all([home.release(), other.release()])
})

test("homes a query never released are removed when the process exits", (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "cognia-private-home-test-"))
  t.after(() => rmSync(tempDir, { recursive: true, force: true }))
  const child = runOwner(tempDir, "process.exit(4)")
  assert.equal(child.status, 4, child.stderr)
  assert.deepEqual(readdirSync(tempDir), [])
})

test(
  "the home of a killed process goes a day later, and nothing that only looks like one",
  { skip: process.platform === "win32" },
  async (t) => {
    const tempDir = mkdtempSync(join(tmpdir(), "cognia-private-home-test-"))
    t.after(() => rmSync(tempDir, { recursive: true, force: true }))
    const child = runOwner(tempDir, 'process.kill(process.pid, "SIGKILL")')
    assert.equal(child.signal, "SIGKILL", child.stderr)
    const leftover = readdirSync(tempDir)[0] ?? ""
    assert.ok(leftover.startsWith(PRIVATE_CONFIG_HOME_PREFIX))
    const recent = join(tempDir, `${PRIVATE_CONFIG_HOME_PREFIX}Recent`)
    const foreign = join(tempDir, `${PRIVATE_CONFIG_HOME_PREFIX}notes-2026`)
    mkdirSync(recent)
    mkdirSync(foreign)
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000)
    for (const dir of [join(tempDir, leftover), foreign]) utimesSync(dir, dayAgo, dayAgo)

    const home = createPrivateConfigHome({}, { tempDir })
    const deadline = Date.now() + 5_000
    while (existsSync(join(tempDir, leftover)) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10))
    await home.release()
    assert.deepEqual(
      readdirSync(tempDir).sort(),
      [recent, foreign].map((dir) => basename(dir)).sort()
    )
  }
)
