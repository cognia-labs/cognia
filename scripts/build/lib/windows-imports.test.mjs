import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { windowsProgram } from "../fixtures/windows-program.mjs"
import { importedLibraries, programsWithoutRuntime, visualCppRuntimeLibraries } from "./windows-imports.mjs"

test("reads the DLLs loaded at startup and the ones loaded at the first call", () => {
  for (const wide of [true, false]) {
    const program = windowsProgram({ wide, imports: ["KERNEL32.dll", "ntdll.dll"], delayed: ["DirectML.dll"] })
    assert.deepEqual(importedLibraries(program), ["KERNEL32.dll", "ntdll.dll", "DirectML.dll"])
  }
  assert.deepEqual(importedLibraries(windowsProgram({})), [])
})

test("names the Visual C++ runtime and leaves out what Windows carries", () => {
  const program = windowsProgram({
    imports: ["KERNEL32.dll", "VCRUNTIME140.dll", "api-ms-win-crt-heap-l1-1-0.dll", "ucrtbase.dll"],
    delayed: ["vcruntime140_1.dll", "MSVCP140.dll"],
  })
  assert.deepEqual(visualCppRuntimeLibraries(program), [
    "VCRUNTIME140.dll",
    "vcruntime140_1.dll",
    "MSVCP140.dll",
  ])
  assert.deepEqual(visualCppRuntimeLibraries(windowsProgram({ imports: ["ntdll.dll"] })), [])
})

test("refuses a file that is not a Windows program", () => {
  for (const bytes of [Buffer.alloc(0), Buffer.from("MZ"), Buffer.from("\x7fELF".padEnd(200, "\0")), Buffer.alloc(200)]) {
    assert.throws(() => importedLibraries(bytes), /not a Windows program/)
  }
})

test("finds the programs whose runtime is not in their own directory", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "windows-imports-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (name, bytes) => {
    const file = path.join(root, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, bytes)
    return file
  }
  const runtimeBound = windowsProgram({ imports: ["VCRUNTIME140.dll", "MSVCP140.dll"] })
  const files = [
    write("vcruntime140.dll", windowsProgram({ imports: ["ntdll.dll"] })),
    write("msvcp140.dll", windowsProgram({ imports: ["VCRUNTIME140.dll"] })),
    write("complete.exe", runtimeBound),
    write("static.exe", windowsProgram({ imports: ["ntdll.dll"] })),
    // The loader does not look in the parent directory.
    write("sidecar/search.exe", runtimeBound),
    write("addon/vcruntime140.dll", windowsProgram({})),
    write("addon/addon.node", runtimeBound),
    // An addon for another platform, and a file that only mentions the name.
    write("addon/darwin.node", "\xcf\xfa\xed\xfe"),
    write("notes.txt", runtimeBound),
  ]
  assert.deepEqual(programsWithoutRuntime(files), [
    { file: path.join(root, "sidecar/search.exe"), libraries: ["VCRUNTIME140.dll", "MSVCP140.dll"] },
    { file: path.join(root, "addon/addon.node"), libraries: ["MSVCP140.dll"] },
  ])
})
