import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { windowsProgram } from "../fixtures/windows-program.mjs"
import { stageVisualCppRuntime, visualCppRuntimeDirectory } from "./stage-vc-runtime.mjs"
import { programsWithoutRuntime } from "./windows-imports.mjs"

/** A Visual Studio installation with two versions of the runtime, and a program to stage it for. */
function fixture(t, imports) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage-vc-runtime-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (file, bytes) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), bytes)
  }
  const redist = "studio/VC/Redist/MSVC"
  for (const version of ["14.9.1", "14.44.35112"]) {
    const crt = `${redist}/${version}/x64/Microsoft.VC143.CRT`
    write(`${crt}/vcruntime140.dll`, windowsProgram({ imports: ["ntdll.dll", version] }))
    write(`${crt}/msvcp140.dll`, windowsProgram({ imports: ["VCRUNTIME140.dll"] }))
    write(`${crt}/concrt140.dll`, windowsProgram())
  }
  // Beside the versions in a real installation.
  write(`${redist}/v143/vc_redist.x64.exe`, "")
  write(`${redist}/14.44.35112/x64/Microsoft.VC143.OpenMP/vcomp140.dll`, "")
  write("layout/search.exe", windowsProgram({ imports }))
  const layout = path.join(root, "layout")
  return {
    layout,
    program: path.join(layout, "search.exe"),
    redist: path.join(root, redist),
    installation: path.join(root, "studio"),
  }
}

test("copies the runtime a program imports and what that runtime imports in turn", (t) => {
  const { layout, program, redist } = fixture(t, ["KERNEL32.dll", "MSVCP140.dll"])
  const files = stageVisualCppRuntime(program, { arch: "x64", env: { VCTOOLS_REDIST_DIR: redist } })
  assert.deepEqual(files, [path.join(layout, "msvcp140.dll"), path.join(layout, "vcruntime140.dll")])
  assert.deepEqual(fs.readdirSync(layout).sort(), ["msvcp140.dll", "search.exe", "vcruntime140.dll"])
  // 14.44 is newer than 14.9.
  assert.match(fs.readFileSync(files[1], "latin1"), /14\.44\.35112/)
  assert.deepEqual(programsWithoutRuntime([program, ...files]), [])
})

test("can put the runtime in another directory than the program's", (t) => {
  const { layout, program, redist } = fixture(t, ["VCRUNTIME140.dll"])
  const outDir = path.dirname(layout)
  const files = stageVisualCppRuntime(program, { outDir, arch: "x64", env: { VCTOOLS_REDIST_DIR: redist } })
  assert.deepEqual(files, [path.join(outDir, "vcruntime140.dll")])
  assert.ok(fs.existsSync(files[0]))
  assert.deepEqual(fs.readdirSync(layout), ["search.exe"])
})

test("looks for no Visual Studio when the program needs no runtime", (t) => {
  const { layout, program } = fixture(t, ["KERNEL32.dll"])
  const run = () => assert.fail("vswhere was started")
  assert.deepEqual(stageVisualCppRuntime(program, { arch: "x64", env: {}, run }), [])
  assert.deepEqual(fs.readdirSync(layout), ["search.exe"])
})

test("asks vswhere for the installation that has the redistributable files", (t) => {
  const { redist, installation } = fixture(t, [])
  const calls = []
  const run = (command, args) => {
    calls.push({ command, args })
    return { status: 0, stdout: `${installation}\r\n` }
  }
  const env = { "ProgramFiles(x86)": "/programs" }
  assert.equal(
    visualCppRuntimeDirectory("x64", { env, run }),
    path.join(redist, "14.44.35112/x64/Microsoft.VC143.CRT")
  )
  assert.equal(calls[0].command, path.join("/programs", "Microsoft Visual Studio/Installer/vswhere.exe"))
  assert.ok(calls[0].args.includes("Microsoft.VisualStudio.Component.VC.Redist.14.Latest"))
})

test("says what to install when there is no runtime to copy", (t) => {
  const { redist } = fixture(t, [])
  // No vswhere at all, and a Visual Studio without the component.
  for (const result of [{ error: new Error("ENOENT"), stdout: null }, { status: 0, stdout: "" }]) {
    assert.throws(
      () => visualCppRuntimeDirectory("x64", { env: {}, run: () => result }),
      /VC\.Redist\.14\.Latest.*VCTOOLS_REDIST_DIR/
    )
  }
  assert.throws(
    () => visualCppRuntimeDirectory("arm64", { env: { VCTOOLS_REDIST_DIR: redist } }),
    /no Visual C\+\+ runtime for arm64/
  )
})
