import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { test } from "node:test"
import {
  withPluginArtifactLock,
  activePluginArtifactLeases,
  createPluginArtifactLease,
} from "./plugin-artifact-lease.mjs"

test("a live writer excludes another process; a killed writer is reaped before retry", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-lock-process-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = `import {withPluginArtifactLock} from ${JSON.stringify(new URL("./plugin-artifact-lease.mjs", import.meta.url).href)};await withPluginArtifactLock(${JSON.stringify(root)},async()=>{process.stdout.write('locked');await new Promise(()=>{setInterval(()=>{},1000)})})`
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: ["ignore", "pipe", "inherit"],
  })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  })
  const [ready] = await once(child.stdout, "data")
  assert.equal(ready.toString(), "locked")
  await assert.rejects(
    withPluginArtifactLock(root, () => assert.fail("must not acquire"), { timeoutMs: 80 }),
    /artifact_in_use/
  )
  const exited = once(child, "exit")
  child.kill("SIGKILL")
  await exited
  await withPluginArtifactLock(root, (directory) => {
    const release = createPluginArtifactLease(directory, "a".repeat(64))
    assert.equal(activePluginArtifactLeases(directory).length, 1)
    release()
    release()
    assert.equal(activePluginArtifactLeases(directory).length, 0)
    fs.writeFileSync(
      path.join(directory, "reader-dead.json"),
      JSON.stringify({ pid: child.pid, artifactSha256: "a".repeat(64) })
    )
    assert.equal(activePluginArtifactLeases(directory).length, 0)
  })
})

test("an exception releases the writer and invalid reader owners fail closed", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-lock-error-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  await assert.rejects(
    withPluginArtifactLock(root, () => {
      throw new Error("compiler failed")
    }),
    /compiler failed/
  )
  await withPluginArtifactLock(root, () => {})
  await withPluginArtifactLock(root, (directory) => {
    fs.writeFileSync(path.join(directory, "reader-invalid.json"), JSON.stringify({ pid: -1 }))
    assert.throws(() => activePluginArtifactLeases(directory), /Invalid plugin artifact lock owner/)
  })
})

test("an unconfirmed compiler family remains guarded after its leader exits normally", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-unknown-family-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = `import {withPluginArtifactLock,createPluginArtifactLease} from ${JSON.stringify(new URL("./plugin-artifact-lease.mjs", import.meta.url).href)};await withPluginArtifactLock(${JSON.stringify(root)},directory=>createPluginArtifactLease(directory,'a'.repeat(64),{unconfirmedFamily:true}))`
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: "ignore",
  })
  const [code] = await once(child, "exit")
  assert.equal(code, 0)
  await withPluginArtifactLock(root, (directory) => {
    const leases = activePluginArtifactLeases(directory)
    assert.equal(leases.length, 1)
    assert.equal(leases[0].pid, child.pid)
    assert.equal(leases[0].unconfirmedFamily, true)
  })
})

test("a completed Windows job is reaped even when the leader PID has been reused", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-completed-job-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  await withPluginArtifactLock(root, (directory) => {
    fs.writeFileSync(
      path.join(directory, "reader-job.json"),
      JSON.stringify({
        pid: process.pid,
        artifactSha256: "a".repeat(64),
        windowsJob: "Global\\CogniaPluginArtifact-12345678-1234-1234-1234-123456789abc",
      })
    )
    assert.equal(activePluginArtifactLeases(directory, { jobActive: () => false }).length, 0)
    assert.equal(fs.existsSync(path.join(directory, "reader-job.json")), false)
  })
})

test("a Windows job query failure preserves its lease and fails closed", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-job-query-failed-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  await withPluginArtifactLock(root, (directory) => {
    fs.writeFileSync(
      path.join(directory, "reader-job.json"),
      JSON.stringify({
        pid: process.pid,
        artifactSha256: "a".repeat(64),
        windowsJob: "Global\\CogniaPluginArtifact-12345678-1234-1234-1234-123456789abc",
      })
    )
    assert.throws(
      () =>
        activePluginArtifactLeases(directory, {
          jobActive: () => {
            throw new Error("job query denied")
          },
        }),
      /job query denied/
    )
    assert.equal(fs.existsSync(path.join(directory, "reader-job.json")), true)
  })
})

test("a reader record truncated by a crash is reaped instead of blocking every later build", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-truncated-reader-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  await withPluginArtifactLock(root, (directory) => {
    // The shape an interrupted direct write left behind before records were
    // published by rename: the final name with no (or partial) JSON.
    fs.writeFileSync(path.join(directory, "reader-interrupted.json"), "")
    fs.writeFileSync(path.join(directory, "reader-partial.json"), '{"pid":12')
    const release = createPluginArtifactLease(directory, "a".repeat(64))
    for (let attempt = 0; attempt < 2; attempt++)
      assert.deepEqual(
        activePluginArtifactLeases(directory).map((lease) => lease.pid),
        [process.pid]
      )
    assert.equal(fs.existsSync(path.join(directory, "reader-interrupted.json")), false)
    assert.equal(fs.existsSync(path.join(directory, "reader-partial.json")), false)
    release()
  })
})

test("a pending reader record is never a lease and is removed once its writer is gone", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-pending-reader-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  await once(child, "exit")
  await withPluginArtifactLock(root, (directory) => {
    const dead = path.join(directory, `.reader-12345678-1234-1234-1234-123456789abc-${child.pid}.pending`)
    const live = path.join(directory, `.reader-87654321-1234-1234-1234-123456789abc-${process.pid}.pending`)
    fs.writeFileSync(dead, '{"pid":')
    fs.writeFileSync(live, '{"pid":')
    assert.deepEqual(activePluginArtifactLeases(directory), [])
    assert.equal(fs.existsSync(dead), false)
    assert.equal(fs.existsSync(live), true)
  })
})

test("a record released between listing and reading counts as released", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-released-reader-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  await withPluginArtifactLock(root, (directory) => {
    const release = createPluginArtifactLease(directory, "a".repeat(64))
    const readFileSync = fs.readFileSync
    t.after(() => {
      fs.readFileSync = readFileSync
    })
    fs.readFileSync = (file, ...rest) => {
      if (String(file).startsWith(path.join(directory, "reader-"))) {
        release()
        return readFileSync(file, ...rest)
      }
      return readFileSync(file, ...rest)
    }
    assert.deepEqual(activePluginArtifactLeases(directory), [])
  })
})

test("a lease whose record cannot be written leaves no record behind", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-unwritten-reader-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  await withPluginArtifactLock(root, (directory) => {
    const writeFileSync = fs.writeFileSync
    t.after(() => {
      fs.writeFileSync = writeFileSync
    })
    fs.writeFileSync = (target, ...rest) => {
      if (typeof target === "number") {
        writeFileSync(target, '{"pid":')
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
      }
      return writeFileSync(target, ...rest)
    }
    assert.throws(() => createPluginArtifactLease(directory, "a".repeat(64)), /ENOSPC/)
    fs.writeFileSync = writeFileSync
    assert.deepEqual(
      fs.readdirSync(directory).filter((name) => name.includes("reader")),
      []
    )
    assert.deepEqual(activePluginArtifactLeases(directory), [])
  })
})
