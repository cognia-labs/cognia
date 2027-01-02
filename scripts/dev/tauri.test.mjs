import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  cargoPrepareScripts,
  devPrepareScripts,
  devPreparePort,
  editorPrepareCommand,
  isDevLaunch,
  resolveBeforeDevCommand,
  runPnpmScript,
  runTauri,
  withDefaultFeatures,
  withFailFastDev,
} from "./tauri.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))

async function editorConfig(name) {
  const json = await readFile(path.join(root, ".vscode", name), "utf8")
  return JSON.parse(json.replace(/^\s*\/\/.*$/gm, ""))
}

test("VS Code uses the configured Tauri hooks and never stops a listener by port", async () => {
  const { tasks } = await editorConfig("tasks.json")
  const { configurations } = await editorConfig("launch.json")
  const { build } = JSON.parse(await readFile(path.join(root, "src-tauri/tauri.conf.json"), "utf8"))
  for (const mode of ["prepare-build", "prepare-dev"]) {
    const task = tasks.find(({ label }) => label === `tauri:${mode}`)
    assert.equal(task.command, "node")
    assert.deepEqual(task.args, ["scripts/dev/tauri.mjs", mode])
    const expected =
      mode === "prepare-build"
        ? build.beforeBuildCommand
        : build.beforeDevCommand.split(" && node scripts/dev/free-port.mjs")[0]
    assert.equal(editorPrepareCommand(mode, build), expected)
  }
  assert.doesNotMatch(JSON.stringify(tasks), /\.ui-dev\.lock|Stop-Process|lsof|kill -9/)
  assert.ok(configurations.every(({ postDebugTask }) => postDebugTask !== "ui:stop"))
  const ui = tasks.find(({ label }) => label === "ui:dev")
  assert.equal(ui.dependsOn, "ui:check-port")
  assert.equal(ui.isBackground, true)
  const { beginsPattern, endsPattern } = ui.problemMatcher.background
  assert.match("✓ Ready in 800ms", new RegExp(endsPattern))
  assert.doesNotMatch("GET / 200", new RegExp(beginsPattern))
  for (const entry of configurations.filter(
    ({ preLaunchTask }) => preLaunchTask === "ui:prepare"
  )) {
    assert.match(entry.program, /with-plugin-artifacts\.mjs$/)
    assert.deepEqual(entry.args, ["--", "next", "dev", "--port", "3000"])
  }
  const sign = configurations
    .flatMap((entry) => entry.osx?.initCommands ?? [])
    .filter((command) => command.includes("dev-codesign.sh"))
  assert.equal(sign.length, 2)
  for (const command of sign) assert.match(command, /--sign-only .*cognia-next"$/)
})

test(
  "editor preparation executes the build hooks in order and stops on errors",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "editor-prepare-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const log = path.join(dir, "calls")
    await writeFile(
      path.join(dir, "pnpm"),
      `#!/bin/sh
echo "$*" >> "$CALLS"
if [ "$1" = "$FAIL" ]; then exit 13; fi
`,
      { mode: 0o755 }
    )
    const env = { ...process.env, PATH: dir, CALLS: log }
    assert.equal((await runTauri(["prepare-build"], { env })).code, 0)
    const calls = (await readFile(log, "utf8")).trim().split("\n")
    assert.ok(calls.includes("agent-desktop:prepare"))
    assert.equal(calls.filter((s) => s === "desktop:prepare:build").length, 1)
    assert.deepEqual(calls.slice(-4), [
      "build",
      "sidecar:tauri:stage",
      "tauri:frontend:check",
      "tauri:frontend:stage",
    ])
    const failed = await runTauri(["prepare-build"], {
      env: { ...env, FAIL: "sidecar:tauri:stage" },
    })
    assert.equal(failed.code, 13)
    assert.match(await readFile(log, "utf8"), /sidecar:tauri:stage\n$/)
  }
)

test("Windows Tauri suppresses pnpm command windows only for background tests", async () => {
  for (const [env, expected] of [
    [{ COGNIA_AGENT_DEBUG_BACKGROUND: "1" }, true],
    [{}, false],
  ]) {
    let launched
    await runPnpmScript("plugin-node:prepare", {
      cwd: root,
      env,
      platform: "win32",
      spawnChild: (command, args, options) => {
        launched = { command, args, windowsHide: options.windowsHide }
        const child = new EventEmitter()
        queueMicrotask(() => child.emit("close", 0, null))
        return child
      },
    })
    assert.deepEqual(launched, {
      command: "pnpm.cmd",
      args: ["run", "plugin-node:prepare"],
      windowsHide: expected,
    })
  }
})

test("checks the configured frontend port before Tauri's readiness probe", () => {
  assert.equal(devPreparePort(["dev"], root), 3000)
  assert.equal(devPreparePort(["build"], root), null)
  assert.equal(devPreparePort(["dev", "--help"], root), null)
  const override = (script) => [
    "dev",
    "--config",
    JSON.stringify({ build: { beforeDevCommand: script } }),
  ]
  assert.equal(
    devPreparePort(override("node scripts/dev/free-port.mjs 3200 && pnpm dev"), root),
    3200
  )
  assert.equal(devPreparePort(override("pnpm other:dev"), root), null)
  assert.equal(devPreparePort(override("node scripts/dev/free-port.mjs 99999"), root), null)
})

test("dev stops before preparation when a different session owns devUrl", async (t) => {
  const listener = net.createServer((socket) => socket.end())
  t.after(() => listener.close())
  await new Promise((resolve, reject) => {
    listener.once("error", reject)
    listener.listen(0, "127.0.0.1", resolve)
  })
  const { port } = listener.address()
  const beforeDevCommand = `node scripts/dev/free-port.mjs ${port} && pnpm dev`
  await assert.rejects(
    runTauri(["dev", "--config", JSON.stringify({ build: { beforeDevCommand } })], {
      env: { ...process.env, COGNIA_SKIP_CLI_BUILD: "1" },
    }),
    new RegExp(`:${port} is already in use`)
  )
  assert.equal(await canConnect(port), true)
})

async function reservePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )
  return port
}

async function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port })
    socket.setTimeout(500)
    socket.once("connect", () => {
      socket.destroy()
      resolve(true)
    })
    const unavailable = () => {
      socket.destroy()
      resolve(false)
    }
    socket.once("error", unavailable)
    socket.once("timeout", unavailable)
  })
}

test("adds fail-fast cleanup to watched Tauri development runs", () => {
  assert.deepEqual(withFailFastDev(["dev"]), ["dev", "--exit-on-panic"])
  assert.deepEqual(withFailFastDev(["dev", "--", "--profile", "dev-full"]), [
    "dev",
    "--exit-on-panic",
    "--",
    "--profile",
    "dev-full",
  ])
})

test("does not alter builds or duplicate explicit lifecycle options", () => {
  assert.deepEqual(withFailFastDev(["build", "--release"]), ["build", "--release"])
  assert.deepEqual(withFailFastDev(["dev", "--exit-on-panic"]), ["dev", "--exit-on-panic"])
  assert.deepEqual(withFailFastDev(["dev", "--no-watch"]), ["dev", "--no-watch"])
})

test("pnpm tauri dev uses the fail-fast wrapper", async () => {
  const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))

  assert.equal(packageJson.scripts.tauri, "node scripts/dev/tauri.mjs")
  assert.equal(packageJson.scripts["tauri:dev"], "node scripts/dev/tauri.mjs dev")
})

test("pnpm tauri:dev:nowatch keeps the frontend live but never restarts the app", async () => {
  // Other sessions edit Rust in this shared checkout; without `--no-watch` each
  // of their saves kills and rebuilds this app and resets the window to `/`.
  const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
  assert.equal(
    packageJson.scripts["tauri:dev:nowatch"],
    "node scripts/dev/tauri.mjs dev --no-watch"
  )
  assert.deepEqual(withFailFastDev(["dev", "--no-watch"]), ["dev", "--no-watch"])
})

// The shutdown deadline must exclude contention on the app's Cargo workspace
// and plugin staging lock. Run both wrappers with the installed Tauri CLI.
async function createLifecycleProject(directory) {
  const access = path.join(directory, ".cache/plugin-artifact-access")
  for (const dir of [
    access,
    "scripts/dev",
    "scripts/build",
    "src-tauri/src",
    "node_modules/@tauri-apps",
  ]) {
    await mkdir(path.resolve(directory, dir), { recursive: true })
  }
  for (const script of ["scripts/dev/tauri.mjs", "scripts/build/run-tauri-system-node.mjs"]) {
    await copyFile(path.join(root, script), path.join(directory, script))
  }
  for (const file of [
    "node_modules/@tauri-apps/cli",
    "scripts/dev/free-port.mjs",
    "scripts/dev/ensure-cognia-cli.mjs",
    "scripts/build/with-plugin-artifacts.mjs",
  ]) {
    await symlink(path.join(root, file), path.join(directory, file))
  }
  await writeFile(path.join(directory, "package.json"), '{"private":true}')
  await copyFile(
    path.join(root, "src-tauri/tauri.conf.json"),
    path.join(directory, "src-tauri/tauri.conf.json")
  )
  await writeFile(
    path.join(directory, "src-tauri/Cargo.toml"),
    '[package]\nname="lifecycle"\nversion="0.1.0"\nedition="2021"\n'
  )
  await writeFile(path.join(directory, "src-tauri/src/main.rs"), "fn main() {}\n")
  const lease = { root: directory, artifactSha256: "a".repeat(64), mobile: false }
  await writeFile(path.join(access, "receipt.json"), JSON.stringify(lease))
  return JSON.stringify(lease)
}

for (const entry of ["./tauri.mjs", "../build/run-tauri-system-node.mjs"])
  test(
    `${entry} stops beforeDevCommand after a watched Rust compilation failure`,
    { skip: process.platform === "win32", timeout: 15_000 },
    async (t) => {
      const fixtureRoot = await realpath(
        await mkdtemp(path.join(os.tmpdir(), "cognia-tauri-lifecycle-"))
      )
      const frontendPath = path.join(fixtureRoot, "frontend.mjs")
      const runnerPath = path.join(fixtureRoot, "runner.mjs")
      const configPath = path.join(fixtureRoot, "tauri.override.json")
      const port = await reservePort()
      let wrapper

      t.after(async () => {
        if (wrapper?.pid && wrapper.exitCode === null && wrapper.signalCode === null) {
          try {
            process.kill(-wrapper.pid, "SIGINT")
          } catch {}
        }
        await rm(fixtureRoot, { recursive: true, force: true })
      })

      const lease = await createLifecycleProject(fixtureRoot)
      await writeFile(
        frontendPath,
        `import http from "node:http"
const server = http.createServer((_request, response) => response.end("ready"))
server.listen(${port}, "127.0.0.1")
process.on("SIGTERM", () => server.close(() => process.exit(0)))
process.on("SIGINT", () => server.close(() => process.exit(0)))
`
      )
      await writeFile(
        runnerPath,
        `#!/usr/bin/env node
const response = await fetch("http://127.0.0.1:${port}", { signal: AbortSignal.timeout(3000) })
if (await response.text() !== "ready") throw new Error("Wrong beforeDevCommand server")
process.stderr.write("error: could not compile cognia-next due to 1 previous error\\n")
process.exitCode = 101
`
      )
      await chmod(runnerPath, 0o755)
      await writeFile(
        configPath,
        `${JSON.stringify(
          {
            build: {
              beforeDevCommand: `node ${JSON.stringify(frontendPath)}`,
              devUrl: `http://127.0.0.1:${port}`,
            },
          },
          null,
          2
        )}\n`
      )

      wrapper = spawn(
        process.execPath,
        [
          path.resolve(fixtureRoot, "scripts/dev", entry),
          "dev",
          "--runner",
          runnerPath,
          "--config",
          configPath,
        ],
        {
          cwd: fixtureRoot,
          detached: true,
          env: { ...process.env, COGNIA_SKIP_CLI_BUILD: "1", COGNIA_PLUGIN_ACTIVE_LEASE: lease },
          stdio: ["ignore", "pipe", "pipe"],
        }
      )
      let output = ""
      wrapper.stdout.on("data", (chunk) => (output += chunk))
      wrapper.stderr.on("data", (chunk) => (output += chunk))
      const closed = new Promise((resolve, reject) => {
        wrapper.once("error", reject)
        wrapper.once("close", (code, signal) => resolve({ code, signal }))
      })

      let timer
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Tauri wrapper did not exit.\n${output}`)),
          10_000
        )
        timer.unref()
      })
      const result = await Promise.race([closed, timeout]).finally(() => clearTimeout(timer))

      assert.equal(result.code, 101, output)
      assert.equal(result.signal, null, output)
      assert.match(output, /error: could not compile cognia-next/)
      assert.equal(await canConnect(port), false, output)
    }
  )

test("development entry points leave the bundle override to build.rs", async () => {
  // `src-tauri/build.rs` empties `bundle.resources` / `bundle.externalBin` for
  // every development build. `tauri-build` declares
  // `rerun-if-env-changed=TAURI_CONFIG`, so a launcher that exported its own
  // value would split its build-script fingerprint from rust-analyzer's and
  // `cargo test`'s and re-run the script (and recompile `app_lib`) on each
  // switch.
  for (const file of [
    "scripts/dev/tauri.mjs",
    "scripts/dev/headless.mjs",
    ".vscode/tasks.json",
    ".vscode/launch.json",
  ]) {
    const source = await readFile(path.join(root, file), "utf8")
    assert.doesNotMatch(source, /"TAURI_CONFIG"\s*:|TAURI_CONFIG:\s*[^\s]/, file)
  }
  const buildScript = await readFile(path.join(root, "src-tauri/build.rs"), "utf8")
  assert.match(buildScript, /\n {4}apply_dev_bundle_override\(\);\n\n {4}tauri_build::try_build/)
  assert.match(buildScript, /if !tauri_build::is_dev\(\) \{\n {8}return;/)
  assert.match(
    buildScript,
    /bundle\.insert\("resources"\.into\(\), serde_json::Value::Array\(Vec::new\(\)\)\)/
  )
  assert.match(
    buildScript,
    /bundle\.insert\("externalBin"\.into\(\), serde_json::Value::Array\(Vec::new\(\)\)\)/
  )
})

test("pre-builds only the cargo steps of beforeDevCommand", () => {
  const scripts = {
    "host:prepare:dev": "cargo build --bin host",
    "agent:prepare:dev": "cargo build --locked -p agent",
    "node:prepare": "node prepare.mjs",
    dev: "next dev",
  }

  assert.deepEqual(
    cargoPrepareScripts(
      "pnpm host:prepare:dev && pnpm run agent:prepare:dev && pnpm node:prepare && node free-port.mjs 3000 && pnpm dev",
      scripts
    ),
    ["host:prepare:dev", "agent:prepare:dev"]
  )
  assert.deepEqual(cargoPrepareScripts("pnpm missing && pnpm dev", scripts), [])
  assert.deepEqual(cargoPrepareScripts(undefined, scripts), [])
})

test("the desktop terminal host shares every cargo unit with tauri dev", async () => {
  // A second feature set on the same package compiles `app_lib`,
  // `cognia-companion` and their dependents twice per edit. The desktop dev
  // host builds the release sidecar's feature set; only the headless server
  // (ADR-0085) adds `workspace-runtime-exec`.
  //
  // Cargo keys units on the resolved feature set. `tauri dev` asks for the
  // defaults by name (`withDefaultFeatures`), which resolves to the same set as
  // a plain build, so every other dev build stays plain: spelling the defaults
  // out (`--no-default-features --features ocr-paddle`) is a different set.
  assert.deepEqual(withDefaultFeatures(["dev"]), ["dev", "--features", "default"])

  const { scripts } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
  assert.equal(
    scripts["terminal-host:prepare:dev"],
    "cargo build -p cognia-terminal --bin cognia-terminal-host"
  )
  const launch = await readFile(path.join(root, ".vscode/launch.json"), "utf8")
  for (const block of launch.match(/"--bin",\s*"cognia-next",?[^\]]*\]/g) ?? []) {
    // A `tauri/custom-protocol` entry is a packaged-style build, not a dev one.
    if (block.includes("tauri/custom-protocol")) continue
    assert.doesNotMatch(block, /--no-default-features|"--features"/, block)
  }
  assert.equal(
    scripts["terminal-host:prepare:headless"],
    "cargo build -p cognia-server --bin cognia-server --features workspace-runtime-exec"
  )
  for (const name of ["external-agent-launcher:prepare:dev", "bootstrap-agent:prepare:dev"]) {
    assert.match(scripts[name], /^cargo build\b/, name)
  }
})

test("the real dev chain warms native helpers and the bundled runtime before the frontend wait", async () => {
  const scripts = devPrepareScripts(["dev"], root)

  assert.deepEqual(scripts, ["desktop:helpers:dev", "plugin-node:prepare"])
  assert.deepEqual(
    devPrepareScripts(["dev", "--config", "src-tauri/tauri.agent-debug.conf.json"], root),
    scripts
  )
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
  assert.equal(
    pkg.scripts[scripts[0]],
    "cargo build -p cognia-terminal -p cognia-exec-sandbox -p cognia-bootstrap-agent --bin cognia-terminal-host --bin cognia-external-agent-launcher --bin cognia-bootstrap"
  )
  assert.deepEqual(devPrepareScripts(["dev", "--", "--profile", "dev-full"], root), scripts)
  assert.deepEqual(devPrepareScripts(["dev", "--target", "x86_64-apple-darwin"], root), [
    "desktop:helpers:dev",
  ])
  const config = JSON.stringify({
    build: { beforeDevCommand: "pnpm desktop:helpers:dev && pnpm dev" },
  })
  assert.deepEqual(devPrepareScripts(["dev", "--config", config], root), ["desktop:helpers:dev"])
})

test("warms native helpers only for a dev launch", () => {
  assert.equal(isDevLaunch(["dev"]), true)
  assert.equal(isDevLaunch(["dev", "--", "--profile", "dev-full"]), true)
  // A `--help` after the separator belongs to cargo, not to the Tauri CLI.
  assert.equal(isDevLaunch(["dev", "--", "--help"]), true)
  assert.equal(isDevLaunch(["dev", "--help"]), false)
  assert.equal(isDevLaunch(["dev", "-h"]), false)
  assert.equal(isDevLaunch(["build"]), false)
  assert.equal(isDevLaunch([]), false)
})

test("skips the cargo pre-step outside watched dev runs", () => {
  assert.deepEqual(devPrepareScripts(["build"], root), [])
  assert.deepEqual(devPrepareScripts(["info"], root), [])
  assert.deepEqual(devPrepareScripts(["dev", "--help"], root), [])
})

test("follows --config overrides of beforeDevCommand", async (t) => {
  const base = { build: { beforeDevCommand: "pnpm host:prepare:dev && pnpm dev" } }

  assert.equal(resolveBeforeDevCommand(["dev"], base, root), base.build.beforeDevCommand)
  assert.equal(
    resolveBeforeDevCommand(
      ["dev", "--config", JSON.stringify({ build: { beforeDevCommand: "node a.mjs" } })],
      base,
      root
    ),
    "node a.mjs"
  )
  assert.equal(
    resolveBeforeDevCommand(
      [
        "dev",
        `--config=${JSON.stringify({ build: { beforeDevCommand: { script: "node b.mjs" } } })}`,
      ],
      base,
      root
    ),
    "node b.mjs"
  )
  assert.equal(
    resolveBeforeDevCommand(["dev", "-c", JSON.stringify({ app: {} })], base, root),
    base.build.beforeDevCommand
  )
  // Arguments after `--` belong to cargo, not the Tauri CLI.
  assert.equal(
    resolveBeforeDevCommand(["dev", "--", "--config", "x"], base, root),
    base.build.beforeDevCommand
  )

  const dir = await mkdtemp(path.join(os.tmpdir(), "cognia-tauri-config-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, "override.json")
  await writeFile(file, JSON.stringify({ build: { beforeDevCommand: "node c.mjs" } }))
  assert.equal(resolveBeforeDevCommand(["dev", "--config", file], base, root), "node c.mjs")

  // Formats the wrapper cannot read make it skip the pre-step rather than guess.
  assert.equal(resolveBeforeDevCommand(["dev", "--config", "override.toml"], base, root), null)
  assert.equal(resolveBeforeDevCommand(["dev", "--config"], base, root), null)
})

test("tauri dev asks for the default features by name, so it shares plain cargo's build", () => {
  assert.deepEqual(withDefaultFeatures(["dev"]), ["dev", "--features", "default"])
  assert.deepEqual(withDefaultFeatures(["dev", "--", "--profile", "dev-full"]), [
    "dev",
    "--features",
    "default",
    "--",
    "--profile",
    "dev-full",
  ])
  assert.deepEqual(withFailFastDev(withDefaultFeatures(["dev"])), [
    "dev",
    "--exit-on-panic",
    "--features",
    "default",
  ])
})

test("tauri dev keeps a caller's own default-feature choice", () => {
  const off = ["dev", "--", "--no-default-features", "--features", "ocr-tesseract"]
  assert.deepEqual(withDefaultFeatures(off), off)
  assert.deepEqual(withDefaultFeatures(["dev", "--features", "default"]), [
    "dev",
    "--features",
    "default",
  ])
  assert.deepEqual(withDefaultFeatures(["dev", "-f", "agent-debug,default"]), [
    "dev",
    "-f",
    "agent-debug,default",
  ])
  assert.deepEqual(withDefaultFeatures(["dev", "--features=default"]), [
    "dev",
    "--features=default",
  ])
  assert.deepEqual(withDefaultFeatures(["build", "--debug"]), ["build", "--debug"])
})
