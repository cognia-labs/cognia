import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  ENTRY_LAUNCHER_ARCHS,
  ENTRY_LAUNCHER_BIN,
  ENTRY_LAUNCHER_FRAMEWORKS,
  ENTRY_LAUNCHER_SOURCE,
  clangArguments,
  entryLauncherPaths,
  isMacTarget,
  minimumMacosVersion,
  prepareEntryLauncher,
} from "./build-entry-launcher.mjs"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const readJson = (path) => JSON.parse(readFileSync(join(repoRoot, path), "utf8"))
const launcherSource = readFileSync(join(repoRoot, ENTRY_LAUNCHER_SOURCE), "utf8")
/** The launcher's code without its comments, which name what it never does. */
const launcherCode = launcherSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")

/** A throwaway checkout with just the inputs the script reads. */
function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "entry-launcher-"))
  mkdirSync(join(root, "src-tauri"), { recursive: true })
  writeFileSync(
    join(root, "src-tauri", "tauri.conf.json"),
    JSON.stringify({ bundle: { macOS: { minimumSystemVersion: "14.4" } } })
  )
  mkdirSync(dirname(join(root, ENTRY_LAUNCHER_SOURCE)), { recursive: true })
  copyFileSync(join(repoRoot, ENTRY_LAUNCHER_SOURCE), join(root, ENTRY_LAUNCHER_SOURCE))
  return root
}

/** Stands in for xcrun clang and lipo: writes the output file, reports `archs`. */
function fakeToolchain(archs = "x86_64 arm64") {
  const calls = []
  const run = (command, args) => {
    calls.push({ command, args })
    if (command === "xcrun") {
      writeFileSync(args[args.indexOf("-o") + 1], "fake mach-o")
      return { status: 0 }
    }
    if (command === "lipo") return { status: 0, stdout: `${archs}\n` }
    if (command === "rustc") return { status: 0, stdout: "host: aarch64-apple-darwin\n" }
    return { status: 1 }
  }
  return { calls, run }
}

test("the staged name follows Tauri's <name>-<target-triple> externalBin contract", () => {
  assert.deepEqual(entryLauncherPaths("/repo", "aarch64-apple-darwin"), {
    source: "/repo/crates/cognia-artifact-apps/native/macos/cognia-app-launcher.c",
    destination: "/repo/src-tauri/binaries/cognia-app-launcher-aarch64-apple-darwin",
    devCopy: "/repo/target/debug/cognia-app-launcher",
  })
  assert.equal(
    entryLauncherPaths("/repo", "universal-apple-darwin", "/cache/target").devCopy,
    "/cache/target/debug/cognia-app-launcher"
  )
  assert.equal(ENTRY_LAUNCHER_BIN, "cognia-app-launcher")
})

test("only Mac targets get a launcher", () => {
  assert.ok(isMacTarget("aarch64-apple-darwin"))
  assert.ok(isMacTarget("x86_64-apple-darwin"))
  assert.ok(isMacTarget("universal-apple-darwin"))
  assert.ok(!isMacTarget("x86_64-pc-windows-msvc"))
  assert.ok(!isMacTarget("aarch64-unknown-linux-gnu"))
  assert.ok(!isMacTarget(undefined))
})

test("clang builds universal, warns on everything, and links only CoreFoundation and CoreServices", () => {
  const args = clangArguments({ source: "s.c", output: "o", minimumVersion: "14.4" })
  assert.equal(args[0], "clang")
  for (const flag of ["-Wall", "-Wextra", "-Wpedantic", "-mmacosx-version-min=14.4"]) {
    assert.ok(args.includes(flag), flag)
  }
  const archs = args.flatMap((arg, index) => (args[index - 1] === "-arch" ? [arg] : []))
  assert.deepEqual(archs, ["arm64", "x86_64"])
  assert.deepEqual(ENTRY_LAUNCHER_ARCHS, ["arm64", "x86_64"])
  const frameworks = args.flatMap((arg, index) => (args[index - 1] === "-framework" ? [arg] : []))
  assert.deepEqual(frameworks, ["CoreFoundation", "CoreServices"])
  assert.deepEqual(ENTRY_LAUNCHER_FRAMEWORKS, frameworks)
  assert.deepEqual(args.slice(-3), ["-o", "o", "s.c"])
  assert.ok(!args.some((arg) => arg.startsWith("-l")), "no extra libraries")
})

test("the deployment target is the host's own minimum macOS version", () => {
  assert.equal(
    minimumMacosVersion(repoRoot),
    readJson("src-tauri/tauri.conf.json").bundle.macOS.minimumSystemVersion
  )
  assert.throws(
    () => minimumMacosVersion("/repo", () => JSON.stringify({ bundle: {} })),
    /minimumSystemVersion/
  )
})

test("a non-Mac target is skipped without touching the toolchain", () => {
  const { calls, run } = fakeToolchain()
  const result = prepareEntryLauncher({ root: "/nowhere", target: "x86_64-pc-windows-msvc", run })
  assert.match(result.skipped, /x86_64-pc-windows-msvc/)
  assert.deepEqual(calls, [])
})

test("a Mac target off a Mac is skipped, not cross-built", () => {
  const { calls, run } = fakeToolchain()
  const result = prepareEntryLauncher({
    root: "/nowhere",
    target: "aarch64-apple-darwin",
    platform: "linux",
    run,
  })
  assert.match(result.skipped, /needs a Mac/)
  assert.deepEqual(calls, [])
})

test("builds to the externalBin path, skips an up-to-date build, and copies for development", () => {
  const root = fixtureRoot()
  try {
    const { calls, run } = fakeToolchain()
    const first = prepareEntryLauncher({
      root,
      target: undefined,
      targetDir: "cargo-target",
      platform: "darwin",
      dev: true,
      run,
      log: () => {},
    })
    assert.equal(first.target, "aarch64-apple-darwin", "the rustc host when no target is given")
    assert.equal(first.rebuilt, true)
    assert.equal(first.destination, join(root, "src-tauri/binaries/cognia-app-launcher-aarch64-apple-darwin"))
    assert.equal(first.devCopy, join(root, "cargo-target/debug/cognia-app-launcher"))
    assert.equal(readFileSync(first.destination, "utf8"), "fake mach-o")
    assert.equal(readFileSync(first.devCopy, "utf8"), "fake mach-o")
    assert.equal(statSync(first.destination).mode & 0o777, 0o755)
    assert.ok(!existsSync(`${first.destination}.partial`))
    const clang = calls.find((call) => call.command === "xcrun")
    assert.deepEqual(clang.args.slice(-3), ["-o", `${first.destination}.partial`, join(root, ENTRY_LAUNCHER_SOURCE)])

    const before = calls.length
    const second = prepareEntryLauncher({ root, target: "aarch64-apple-darwin", platform: "darwin", run, log: () => {} })
    assert.equal(second.rebuilt, false)
    assert.equal(calls.length, before, "an up-to-date binary is not rebuilt")

    const forced = prepareEntryLauncher({
      root,
      target: "aarch64-apple-darwin",
      platform: "darwin",
      force: true,
      run,
      log: () => {},
    })
    assert.equal(forced.rebuilt, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a build that is not universal is refused and leaves nothing behind", () => {
  const root = fixtureRoot()
  try {
    const { run } = fakeToolchain("arm64")
    assert.throws(
      () => prepareEntryLauncher({ root, target: "x86_64-apple-darwin", platform: "darwin", run }),
      /not universal/
    )
    const { destination } = entryLauncherPaths(root, "x86_64-apple-darwin")
    assert.ok(!existsSync(destination))
    assert.ok(!existsSync(`${destination}.partial`))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a failing clang fails the prepare step", () => {
  const root = fixtureRoot()
  try {
    const run = (command) => (command === "xcrun" ? { status: 1 } : { status: 0, stdout: "" })
    assert.throws(
      () => prepareEntryLauncher({ root, target: "aarch64-apple-darwin", platform: "darwin", run }),
      /building cognia-app-launcher failed/
    )
    assert.ok(!existsSync(entryLauncherPaths(root, "aarch64-apple-darwin").destination))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("macOS bundles list the launcher on top of every base external binary", () => {
  // Tauri merges platform configs with JSON Merge Patch: an array REPLACES
  // the base array. So the macOS list must repeat every base entry, or the
  // packaged Mac app would silently lose cognia-server and the other helpers.
  const base = readJson("src-tauri/tauri.conf.json").bundle.externalBin
  const mac = readJson("src-tauri/tauri.macos.conf.json").bundle.externalBin
  assert.deepEqual(mac, [...base, "binaries/cognia-app-launcher"])
  assert.ok(!base.includes("binaries/cognia-app-launcher"), "only macOS bundles the launcher")
  const windows = readJson("src-tauri/tauri.windows.conf.json").bundle?.externalBin
  assert.equal(windows, undefined)
})

test("both desktop prepare chains stage the launcher", () => {
  const { build } = readJson("src-tauri/tauri.conf.json")
  const steps = (command) => command.split("&&").map((step) => step.trim())
  assert.ok(steps(build.beforeDevCommand).includes("pnpm entry-launcher:prepare:dev"))
  assert.ok(steps(build.beforeBuildCommand).includes("pnpm entry-launcher:prepare"))
  const { scripts } = readJson("package.json")
  assert.equal(scripts["entry-launcher:prepare"], "node scripts/build/build-entry-launcher.mjs")
  assert.equal(scripts["entry-launcher:prepare:dev"], "node scripts/build/build-entry-launcher.mjs --dev")
})

test("the launcher source keeps decision D1's contract", () => {
  const config = readJson("src-tauri/tauri.conf.json")
  // Opens only the host this repository builds, by its bundle id.
  assert.match(launcherSource, new RegExp(`#define HOST_BUNDLE_ID "${config.identifier.replace(/\./g, "\\.")}"`))
  // Builds the URL itself, on a scheme the host registers.
  const prefix = /#define LAUNCH_URL_PREFIX "([a-z.]+):\/\/artifact-app\/"/.exec(launcherSource)
  assert.ok(prefix, "LAUNCH_URL_PREFIX")
  assert.ok(config.plugins["deep-link"].desktop.schemes.includes(prefix[1]))
  // Never reads argv and never runs another program.
  assert.match(launcherCode, /\bint main\(void\)/)
  assert.doesNotMatch(launcherCode, /\bargv\b|\bargc\b/)
  assert.doesNotMatch(launcherCode, /\bexec[lv]p?e?\s*\(|\bposix_spawn|\bsystem\s*\(|\bpopen\s*\(|\bfork\s*\(/)
  // Only CoreFoundation and CoreServices beyond the C library.
  const includes = [...launcherSource.matchAll(/^#include\s+<([^>]+)>/gm)].map((match) => match[1])
  assert.deepEqual(includes, [
    "CoreFoundation/CoreFoundation.h",
    "CoreServices/CoreServices.h",
    "limits.h",
    "stdio.h",
    "string.h",
  ])
  assert.match(launcherSource, /LSOpenFromURLSpec\(/)
  for (const [name, code] of [
    ["EXIT_BAD_INSTALL_ID", 65],
    ["EXIT_HOST_MISSING", 69],
    ["EXIT_OPEN_FAILED", 70],
  ]) {
    assert.match(launcherSource, new RegExp(`${name} = ${code}\\b`), name)
  }
})

const clangAvailable =
  process.platform === "darwin" && spawnSync("/usr/bin/xcrun", ["--find", "clang"]).status === 0

test(
  "on a Mac: the real build is universal, links only its two frameworks, imports no exec, and refuses malformed ids",
  { skip: clangAvailable ? false : "needs macOS with clang (xcrun --find clang)" },
  () => {
    const root = fixtureRoot()
    try {
      const result = prepareEntryLauncher({ root, target: "aarch64-apple-darwin", platform: "darwin", log: () => {} })
      const binary = result.destination
      const archs = spawnSync("lipo", ["-archs", binary], { encoding: "utf8" }).stdout.trim().split(/\s+/).sort()
      assert.deepEqual(archs, ["arm64", "x86_64"])

      // Dependency lines are indented; the per-architecture headers are not.
      const linked = spawnSync("otool", ["-L", binary], { encoding: "utf8" })
        .stdout.split("\n")
        .filter((line) => /^\s/.test(line))
        .map((line) => line.trim().split(" ")[0])
      assert.deepEqual([...new Set(linked)].sort(), [
        "/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation",
        "/System/Library/Frameworks/CoreServices.framework/Versions/A/CoreServices",
        "/usr/lib/libSystem.B.dylib",
      ])

      const imports = spawnSync("nm", ["-u", binary], { encoding: "utf8" }).stdout
      assert.doesNotMatch(imports, /_exec|_posix_spawn|_system\b|_popen|_fork/)

      // Each case exits before LaunchServices is asked anything, so no alert
      // and no host launch can happen here.
      const bundle = join(root, "Probe.app")
      mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true })
      copyFileSync(binary, join(bundle, "Contents", "MacOS", ENTRY_LAUNCHER_BIN))
      const plist = (extra) =>
        '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" ' +
        '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>' +
        `<key>CFBundleExecutable</key><string>${ENTRY_LAUNCHER_BIN}</string>${extra}</dict></plist>\n`
      for (const extra of [
        "",
        "<key>CogniaArtifactAppInstallId</key><string>ABCDEF00-0000-4000-8000-000000000000</string>",
        "<key>CogniaArtifactAppInstallId</key><string>abcdef00-0000-4000-8000-00000000000</string>",
        "<key>CogniaArtifactAppInstallId</key><string>abcdef00x0000-4000-8000-000000000000</string>",
        "<key>CogniaArtifactAppInstallId</key><string>abcdef00-0000-4000-8000-0000000000000</string>",
        "<key>CogniaArtifactAppInstallId</key><integer>7</integer>",
      ]) {
        writeFileSync(join(bundle, "Contents", "Info.plist"), plist(extra))
        // argv is ignored: passing a well-formed id there changes nothing.
        const run = spawnSync(
          join(bundle, "Contents", "MacOS", ENTRY_LAUNCHER_BIN),
          ["cognia://artifact-app/abcdef00-0000-4000-8000-000000000000"],
          { encoding: "utf8", timeout: 30_000 }
        )
        assert.equal(run.status, 65, `${extra || "no install id"}: ${run.stderr}`)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)
