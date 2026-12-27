import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { resolveMemberRuntimePartition } from "./member-partition.mjs"

const args = [fileURLToPath(new URL("./main.mjs", import.meta.url))]
const partition = { orgId: "org", memberId: "alice", workspaceId: "ws", sessionGeneration: 1 }
function runtimeEnvironment(baseDir) {
  return {
    COGNIA_DEPLOYMENT_MODE: "multi-tenant",
    COGNIA_WORKSPACE_PARTITIONS_DIR: baseDir,
    COGNIA_COLLAB_ORG_ID: partition.orgId,
    COGNIA_MEMBER_ID: partition.memberId,
    COGNIA_WORKSPACE_ID: partition.workspaceId,
    COGNIA_MEMBER_GENERATION: String(partition.sessionGeneration),
    COGNIA_WORKSPACE_RUNTIME_SECRET: "x".repeat(40),
    COGNIA_WORKSPACE_RUNTIME_PORT: "0",
    COGNIA_WORKSPACE_RUNTIME_HOST: "127.0.0.1",
    COGNIA_BROWSER_OVERLAY_PATH: fileURLToPath(
      new URL("../../../lib/browser/overlay.injected.js", import.meta.url)
    ),
  }
}

function refusesStartup(env, error) {
  const child = spawnSync(process.execPath, args, {
    env,
    timeout: 10_000,
    killSignal: "SIGKILL",
    encoding: "utf8",
  })
  assert.equal(child.status, 1, child.stderr)
  assert.match(child.stderr, error)
  assert.equal(child.stdout, "")
}

test(
  "private runtime rejects redirected roots and ordinary directories before listening",
  { skip: process.platform === "win32" },
  async (t) => {
    const baseDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "cognia-partitions-"))
    )
    t.after(() => fs.rm(baseDir, { recursive: true, force: true }))
    const env = runtimeEnvironment(baseDir)
    const link = path.join(baseDir, "redirect")
    await fs.symlink(baseDir, link)
    for (const [override, error] of [
      [
        { COGNIA_WORKSPACE_PARTITIONS_DIR: "relative" },
        /requires an absolute partitions directory/,
      ],
      [{ COGNIA_WORKSPACE_PARTITIONS_DIR: link }, /invalid partition base/],
      [{ COGNIA_COLLAB_ORG_ID: "redirect" }, /unsafe member directory/],
      [{}, /dedicated member filesystem required/],
    ]) {
      refusesStartup({ ...env, ...override }, error)
    }
    assert.deepEqual(await fs.readdir(baseDir), ["redirect"])
  }
)

const fixture = process.env.COGNIA_TEST_MEMBER_RUNTIME_VOLUME
test(
  "private runtime requires its own bounded disk and starts with isolated directories",
  { skip: fixture ? false : "requires an isolated Linux member filesystem fixture" },
  async () => {
    const baseDir = fixture
    const env = runtimeEnvironment(baseDir)
    refusesStartup({ ...env, COGNIA_MEMBER_GENERATION: "2" }, /member disk owner mismatch/)
    refusesStartup(
      { ...env, COGNIA_PERSON_WORKSPACE_MAX_BYTES: "1" },
      /member disk exceeds byte limit/
    )
    refusesStartup(
      { ...env, COGNIA_WORKSPACE_RUNTIME_MAX_INODES: "1" },
      /member disk exceeds inode limit/
    )
    const child = spawn(process.execPath, args, {
      env,
      timeout: 15_000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "inherit"],
    })
    const closed = once(child, "close")
    const lines = readline.createInterface({ input: child.stdout })
    try {
      const [ready] = await Promise.race([once(lines, "line"), closed])
      assert.equal(typeof ready, "string", "runtime exited before announcing readiness")
      const { address, type } = JSON.parse(ready)
      assert.equal(type, "ready")
      const { partitionKey, rootDir, profileDir, downloadsDir, tmpDir } =
        resolveMemberRuntimePartition({ ...partition, baseDir })
      for (const dir of [path.join(rootDir, "workspace"), profileDir, downloadsDir, tmpDir]) {
        assert.equal((await fs.lstat(dir)).mode & 0o777, 0o700)
      }
      const url = `http://127.0.0.1:${address.port}/v1/health`
      const headers = { authorization: `Bearer ${env.COGNIA_WORKSPACE_RUNTIME_SECRET}` }
      assert.equal((await fetch(url, { headers })).status, 403)
      headers["x-cognia-partition-key"] = partitionKey
      const response = await fetch(url, { headers })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).supervisor, "absent")
    } finally {
      lines.close()
      child.kill()
      await closed
    }
  }
)
