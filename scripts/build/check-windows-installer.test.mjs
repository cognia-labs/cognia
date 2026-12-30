import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { windowsProgram } from "./fixtures/windows-program.mjs"
import {
  checkWindowsInstaller,
  installerInputs,
  NSIS_HOOKS,
  programDirectory,
  WINDOWS_INSTALLER_LIMITS,
} from "./check-windows-installer.mjs"

const repository = path.resolve(import.meta.dirname, "../..")
const TARGET = "x86_64-pc-windows-msvc"

/** A checkout as the bundler finds it: staged resources, a sidecar and the built program. */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "windows-installer-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (file, bytes = "x") => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), bytes)
  }
  write(
    "src-tauri/tauri.conf.json",
    JSON.stringify({
      bundle: {
        externalBin: ["binaries/cognia-server"],
        resources: ["resources/sidecar/**/*", "../hooks/builtin/*.mjs"],
      },
    })
  )
  write(NSIS_HOOKS, fs.readFileSync(path.join(repository, NSIS_HOOKS)))
  write("src-tauri/resources/sidecar/agent-host.mjs", "1234567")
  write("src-tauri/resources/sidecar/node_modules/a/index.js", "123")
  write("hooks/builtin/guard.mjs", "12")
  write(`src-tauri/binaries/cognia-server-${TARGET}.exe`, "1234")
  write(`target/${TARGET}/release/cognia-next.exe`, "1234")
  write(`target/${TARGET}/release/DirectML.dll`)
  return { root, write, outDir: path.join(root, "target", TARGET, "release") }
}

test("counts the program, its sidecars and every resource once", (t) => {
  const { root, outDir } = fixture(t)
  const { resources, sidecars } = installerInputs(root, TARGET)
  const names = (files) => files.map((file) => path.relative(root, file).split(path.sep).join("/")).sort()
  assert.deepEqual(names(sidecars), [`src-tauri/binaries/cognia-server-${TARGET}.exe`])
  assert.deepEqual(names(resources), [
    "hooks/builtin/guard.mjs",
    "src-tauri/resources/sidecar/agent-host.mjs",
    "src-tauri/resources/sidecar/node_modules/a/index.js",
  ])
  assert.deepEqual(checkWindowsInstaller({ root, target: TARGET, outDir }), {
    files: 5,
    bytes: 20,
    problems: [],
  })
})

test("stops at the size makensis cannot map and the count a cabinet cannot hold (B08, B09)", (t) => {
  const { root, outDir } = fixture(t)
  assert.ok(WINDOWS_INSTALLER_LIMITS.bytes < 2 ** 31)
  assert.ok(WINDOWS_INSTALLER_LIMITS.files < 65_535)
  const { problems } = checkWindowsInstaller({ root, target: TARGET, outDir, limits: { bytes: 19, files: 4 } })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /20 bytes, limit 19; 5 files, limit 4/)
  assert.match(problems[0], /Largest: src-tauri\/resources\/sidecar \(0 MiB, 1 files\), /)
})

test("reports a DLL that the NSIS installer would leave behind (B10)", (t) => {
  const { root, write, outDir } = fixture(t)
  write(`target/${TARGET}/release/pdfium.dll`)
  assert.deepEqual(checkWindowsInstaller({ root, target: TARGET, outDir }).problems, [
    `pdfium.dll is beside the program, but ${NSIS_HOOKS} does not install it`,
  ])
})

test("reports a bundled program without the Visual C++ runtime beside it", (t) => {
  const { root, write, outDir } = fixture(t)
  const runtimeBound = windowsProgram({ imports: ["VCRUNTIME140.dll"] })
  // `bundleVCRuntime` serves the main program and the sidecars, which share a directory.
  write(`src-tauri/binaries/cognia-server-${TARGET}.exe`, runtimeBound)
  assert.deepEqual(checkWindowsInstaller({ root, target: TARGET, outDir }).problems, [])
  write("src-tauri/resources/sidecar/ast-grep.exe", runtimeBound)
  assert.deepEqual(checkWindowsInstaller({ root, target: TARGET, outDir }).problems, [
    "src-tauri/resources/sidecar/ast-grep.exe needs VCRUNTIME140.dll, which is not beside it",
  ])
  write("src-tauri/resources/sidecar/vcruntime140.dll", windowsProgram())
  assert.deepEqual(checkWindowsInstaller({ root, target: TARGET, outDir }).problems, [])
})

test("reads the program the build wrote last, with or without --target", (t) => {
  const { root, write } = fixture(t)
  const targetRoot = path.join(root, "target")
  assert.equal(programDirectory(targetRoot, TARGET), path.join(targetRoot, TARGET, "release"))
  write("target/release/cognia-next.exe")
  const later = new Date(Date.now() + 60_000)
  fs.utimesSync(path.join(targetRoot, "release/cognia-next.exe"), later, later)
  assert.equal(programDirectory(targetRoot, TARGET), path.join(targetRoot, "release"))
  assert.throws(() => programDirectory(path.join(root, "nowhere"), TARGET), /no cognia-next\.exe under/)
})

test("the Windows build runs the check, installs the hooks and carries the C++ runtime (B15)", () => {
  const read = (file) => JSON.parse(fs.readFileSync(path.join(repository, "src-tauri", file), "utf8"))
  const windows = read("tauri.windows.conf.json")
  assert.equal(windows.build.beforeBundleCommand, "node scripts/build/check-windows-installer.mjs")
  // The program imports MSVCP140, its sidecars VCRUNTIME140. A clean Windows has neither.
  assert.equal(windows.bundle.windows.bundleVCRuntime, true)
  assert.equal(path.join("src-tauri", windows.bundle.windows.nsis.installerHooks), path.normalize(NSIS_HOOKS))
  // The bundle signs with the base file's settings: the overlay must merge with them.
  assert.equal(read("tauri.conf.json").bundle.windows.digestAlgorithm, "sha256")

  const hooks = fs.readFileSync(path.join(repository, NSIS_HOOKS), "utf8")
  const installed = [...hooks.matchAll(/\/oname=([^"]+)"/g)].map(([, name]) => name)
  assert.ok(installed.includes("DirectML.dll"))
  for (const name of installed) assert.ok(hooks.includes(`Delete "$INSTDIR\\${name}"`), `${name} is uninstalled`)
})
