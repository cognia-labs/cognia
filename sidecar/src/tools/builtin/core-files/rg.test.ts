import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import os from "node:os"
import fsp from "node:fs/promises"

import { withProcessSandbox } from "../../../platform/process/exec.ts"
import { createGlobTool } from "./glob.ts"
import { createGrepTool } from "./grep.ts"
import { detectRipgrep, runRipgrep, __resetRgCache } from "./rg.ts"

test("detectRipgrep honours COGNIA_RG_PATH when it exists", async () => {
  __resetRgCache()
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "rg-"))
  const fake = path.join(dir, "rg-fake")
  await fsp.writeFile(fake, "")
  const prev = process.env.COGNIA_RG_PATH
  process.env.COGNIA_RG_PATH = fake
  try {
    assert.equal(await detectRipgrep(), fake)
  } finally {
    if (prev === undefined) delete process.env.COGNIA_RG_PATH
    else process.env.COGNIA_RG_PATH = prev
    __resetRgCache()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("a sandbox that refuses every program leaves search to the in-process engine", async () => {
  __resetRgCache()
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "rg-refused-"))
  const prev = process.env.COGNIA_RG_PATH
  process.env.COGNIA_RG_PATH = process.execPath
  try {
    await fsp.writeFile(path.join(dir, "a.txt"), "one needle\n")
    // Cached first, so the refusal has to win over a known binary.
    assert.equal(await detectRipgrep(), process.execPath)
    const refused = { unavailableReason: "the OS sandbox is on" }
    const [engine, grep, glob] = await withProcessSandbox(refused, dir, () =>
      Promise.all([
        detectRipgrep(),
        createGrepTool({ cwd: dir }).handler({ pattern: "needle", output_mode: "content" }),
        createGlobTool({ cwd: dir }).handler({ pattern: "*.txt" }),
      ])
    )
    assert.equal(engine, null)
    assert.match(JSON.stringify(grep), /a\.txt:1:one needle/)
    assert.match(JSON.stringify(glob), /a\.txt/)
    assert.equal(await detectRipgrep(), process.execPath)
  } finally {
    if (prev === undefined) delete process.env.COGNIA_RG_PATH
    else process.env.COGNIA_RG_PATH = prev
    __resetRgCache()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("detectRipgrep result is cached and never undefined", async () => {
  __resetRgCache()
  const first = await detectRipgrep()
  const second = await detectRipgrep()
  assert.equal(first, second)
  assert.notEqual(first, undefined)
  __resetRgCache()
})

test("runRipgrep rejects when the binary path does not exist", async () => {
  await assert.rejects(
    runRipgrep(["--version"], { rgPath: path.join(os.tmpdir(), "definitely-missing-rg-bin") }),
    /ENOENT|not available|spawn/
  )
})

// Integration coverage when rg actually exists on the machine.
test("runRipgrep finds matches in a fixture dir (when rg available)", async (t) => {
  __resetRgCache()
  const bin = await detectRipgrep()
  if (!bin) {
    t.skip("ripgrep not installed on this machine")
    return
  }
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "rg-fix-"))
  try {
    await fsp.writeFile(path.join(dir, "a.txt"), "hello needle world\n")
    await fsp.writeFile(path.join(dir, "b.txt"), "nothing here\n")
    const { stdout, code } = await runRipgrep(["--no-config", "-n", "needle", "."], { cwd: dir })
    assert.equal(code, 0)
    assert.match(stdout, /a\.txt:1:hello needle world/)

    const none = await runRipgrep(["--no-config", "-n", "absent_zzz", "."], { cwd: dir })
    assert.equal(none.code, 1)
    assert.equal(none.stdout, "")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
    __resetRgCache()
  }
})

test("ripgrep awaits final-cwd ports and refuses a host error before spawning", async () => {
  const { withProcessSandbox } = await import("../../../platform/process/exec.ts")
  const result = await withProcessSandbox(
    undefined,
    process.cwd(),
    () =>
      runRipgrep(["-e", "process.stdout.write(process.env.PORT)"], { rgPath: process.execPath }),
    {
      hostRpc: {
        call: async () => ({ COGNIA_PORT: "41000", COGNIA_PORT_COUNT: "10", PORT: "41000" }),
      },
    }
  )
  assert.equal(result.stdout, "41000")
  await assert.rejects(
    withProcessSandbox(
      undefined,
      process.cwd(),
      () => runRipgrep([], { rgPath: process.execPath }),
      {
        hostRpc: {
          call: async () => {
            throw new Error("lease exhausted")
          },
        },
      }
    ),
    /lease exhausted/
  )
})
