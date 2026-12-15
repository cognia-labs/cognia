import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

const script = path.join(import.meta.dirname, "measure-build.mjs")
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-measure-"))
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }))
  const file = path.join(cwd, "report.json")
  const args = [script, "--interval-ms", "50", "--output", file, "--next-trace", "trace", "--"]
  return { cwd, args, report: () => JSON.parse(fs.readFileSync(file, "utf8")) }
}

test("only the measured process and descendants contribute to each snapshot", async () => {
  const { sampleTree } = await import("./measure-build.mjs")
  const ps = "4 3 40 12.5\n2 1 10 1.5\n3 2 30 7.5\n5 1 99 90"
  const processes = new Map()
  assert.deepEqual(sampleTree(ps, 2, 42, processes), {
    elapsedMs: 42,
    rssBytes: 80 * 1024,
    cpuPercent: 21.5,
    processCount: 3,
  })
  assert.equal(processes.size, 3)
  assert.equal(sampleTree(ps, 8, 0, processes), null)
})

test(
  "records a real tree, only allowlisted phases, and preserves the build status",
  {
    skip: process.platform === "win32",
  },
  (t) => {
    const { cwd, args, report } = fixture(t)
    const child = `
    require("node:fs").writeFileSync("trace", JSON.stringify([
      {name:"static-generation",startTime:Date.now(),duration:300000,tags:{path:"private-value"}},
      {name:"private-value",startTime:Date.now(),duration:1},
      {name:"clean",startTime:1,duration:1}
    ]))
    require("node:child_process").spawn(process.execPath, ["-e","setTimeout(()=>{},500)"])
    process.exitCode = 17
  `
    const result = spawnSync(process.execPath, [...args, process.execPath, "-e", child], {
      cwd,
      env: { ...process.env, PRIVATE_VALUE: "private-value" },
      encoding: "utf8",
      timeout: 10000,
    })
    assert.equal(result.status, 17, result.stderr)
    const data = report()
    assert.equal(data.exitCode, 17)
    assert.equal(data.signal, null)
    assert.ok(data.durationMs >= 500)
    assert.ok(data.peakRssBytes > 0)
    assert.ok(data.peakCpuPercent >= 0)
    assert.ok(data.samples.some((sample) => sample.processCount === 2))
    assert.equal(data.processes.length, 2)
    assert.deepEqual(
      data.phases.map((phase) => phase.name),
      ["static-generation"]
    )
    assert.equal(data.phases[0].durationMs, 300)
    assert.doesNotMatch(JSON.stringify(data), /private-value|PRIVATE_VALUE/)
  }
)

test("sampler unavailability is explicit and preserves command failure", (t) => {
  const { cwd, args, report } = fixture(t)
  const result = spawnSync(process.execPath, [...args, process.execPath, "-e", "process.exit(9)"], {
    cwd,
    env: { ...process.env, PATH: cwd },
  })
  assert.equal(result.status, 9)
  assert.ok(report().samplerError)
  assert.equal(report().peakRssBytes, null)
  assert.deepEqual(report().samples, [])
})

test("records missing command failure, without recording the command name", (t) => {
  const { cwd, args, report } = fixture(t)
  const result = spawnSync(process.execPath, [...args, "cognia-missing-private-value"], { cwd })
  assert.equal(result.status, 127)
  assert.equal(report().spawnError, "ENOENT")
  assert.equal(report().peakRssBytes, null)
  assert.doesNotMatch(JSON.stringify(report()), /private-value/)
})

test(
  "forwards SIGTERM and writes the signal before exiting",
  {
    skip: process.platform === "win32",
    timeout: 10000,
  },
  async (t) => {
    const { cwd, args, report } = fixture(t)
    const child = spawn(
      process.execPath,
      [...args, process.execPath, "-e", 'console.log("ready");setTimeout(()=>{},3000)'],
      { cwd }
    )
    const done = once(child, "exit")
    await Promise.race([once(child.stdout, "data"), done.then(() => assert.fail("early exit"))])
    child.kill("SIGTERM")
    assert.deepEqual(await done, [null, "SIGTERM"])
    assert.equal(report().signal, "SIGTERM")
    assert.equal(report().exitCode, null)
  }
)
