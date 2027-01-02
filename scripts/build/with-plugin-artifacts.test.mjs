import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "node:test"
import { spawn } from "node:child_process"
import { EventEmitter, once } from "node:events"
import { setTimeout } from "node:timers/promises"
import { activePluginArtifactLeases, withPluginArtifactLock } from "./plugin-artifact-lease.mjs"
import { runWithPluginArtifacts } from "./with-plugin-artifacts.mjs"

test("Next dev prepares and starts the same bundler across web, desktop and mobile", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {})
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dev-bundler-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bin = path.join(root, "node_modules/next/dist/bin")
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(
    path.join(bin, "next.js"),
    'require("node:fs").writeFileSync("argv.json", JSON.stringify([process.env.COGNIA_DEV_BUNDLER, ...process.argv.slice(2)]))'
  )
  for (const [flags, env, expected] of [
    [[], {}, "rspack"],
    [["--port", "3001"], { TAURI_ENV_PLATFORM: "darwin" }, "rspack"],
    [[], { COGNIA_DEV_CACHE: "1" }, "webpack"],
    [[], { COGNIA_DEV_BUNDLER: "webpack" }, "webpack"],
    [[], { NEXT_PUBLIC_PLATFORM: "mobile", COGNIA_NEXT_DIST_DIR: ".next-mobile-dev" }, "webpack"],
    [["--webpack"], {}, "webpack"],
    [
      ["--turbopack"],
      { NEXT_PUBLIC_PLATFORM: "mobile", COGNIA_NEXT_DIST_DIR: ".next-mobile-dev" },
      "turbopack",
    ],
    [["--turbo"], {}, "turbopack"],
    [[], { TURBOPACK: "1" }, "turbopack"],
  ]) {
    const args = ["next", "dev", ...flags]
    warnings.mock.resetCalls()
    const result = await runWithPluginArtifacts({
      root,
      args,
      env,
      prepare: async ({ development }) => {
        assert.equal(development, true)
        return { release() {} }
      },
    })
    assert.equal(result.code, 0)
    const argv = JSON.parse(fs.readFileSync(path.join(root, "argv.json"), "utf8"))
    const added = expected === "webpack" && !flags.includes("--webpack") ? ["--webpack"] : []
    assert.deepEqual(argv, [expected, "dev", ...flags, ...added])
    const output = path.join(root, env.COGNIA_NEXT_DIST_DIR ?? ".next", "dev/cache")
    const session = JSON.parse(fs.readFileSync(path.join(output, "cognia-session.json"), "utf8"))
    assert.equal(session.bundler, expected)
    assert.equal(warnings.mock.calls.length, expected === "turbopack" ? 1 : 0)
    if (expected === "turbopack") {
      assert.match(warnings.mock.calls[0].arguments[0], /Turbopack.*GiB.*dev:analyze/)
    }
  }
})

test("only local Next E2E compilers default to two Rayon threads", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-compiler-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bin = path.join(root, "node_modules/next/dist/bin")
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(
    path.join(bin, "next.js"),
    'require("node:fs").writeFileSync("threads", process.env.RAYON_NUM_THREADS ?? "unset")'
  )
  for (const [command, env, expected, background] of [
    ["dev", { NEXT_PUBLIC_E2E: "1" }, "2"],
    ["dev", { NEXT_PUBLIC_E2E: "1", COGNIA_DEV_LAUNCHER_PID: String(process.pid) }, "2", true],
    ["build", { NEXT_PUBLIC_E2E: "1" }, "2", true],
    ["build", { NEXT_PUBLIC_E2E: "1", RAYON_NUM_THREADS: "3" }, "3", true],
    ["dev", { NEXT_PUBLIC_E2E: "1", CI: "true" }, "unset"],
    ["build", { NEXT_PUBLIC_E2E: "1", CI: "true" }, "unset"],
    ["build", {}, "unset"],
  ]) {
    const lowerPriority = t.mock.fn()
    const result = await runWithPluginArtifacts({
      root,
      args: ["next", command],
      env: Object.freeze(env),
      lowerPriority,
      prepare: async () => ({ release() {} }),
    })
    assert.equal(lowerPriority.mock.callCount(), background ? 1 : 0)
    assert.equal(result.code, 0)
    assert.equal(fs.readFileSync(path.join(root, "threads"), "utf8"), expected)
  }
})

test("Windows Tauri CLI hides only a background smoke or Playwright desktop build", async () => {
  for (const [command, env, expected] of [
    ["dev", { COGNIA_AGENT_DEBUG_BACKGROUND: "1" }, true],
    ["build", { PLAYWRIGHT_TAURI_BUILD: "1", NEXT_PUBLIC_E2E: "1" }, true],
    ["dev", {}, false],
    ["build", {}, false],
  ]) {
    const { code } = await runWithPluginArtifacts({
      args: [process.execPath, "tauri.js", command],
      env,
      prepare: async () => ({ release() {} }),
      platform: "win32",
      spawnChild: (_command, _args, options) => {
        assert.equal(options.windowsHide, expected)
        const child = new EventEmitter()
        queueMicrotask(() => child.emit("exit", 0, null))
        return child
      },
    })
    assert.equal(code, 0)
  }
})

for (const mode of ["managed", "failed", "stuck", "interactive"]) {
  test(`Windows Next cleanup waits for the managed test tree only (${mode})`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "next-windows-test-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const bin = path.join(root, "node_modules/next/dist/bin")
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, "next.js"), 'throw new Error("fixture must not execute")')
    const child = new EventEmitter()
    const calls = []
    const ready = Promise.withResolvers()
    const old = new Set(process.listeners("SIGTERM"))
    const finish = () => {
      child.exitCode = 1
      child.emit("exit", 1, null)
    }
    child.pid = process.pid + 1
    child.exitCode = null
    child.signalCode = null
    child.kill = (signal) => {
      calls.push(signal)
      finish()
    }
    child.unref = () => calls.push("unref")
    const run = runWithPluginArtifacts({
      root,
      args: ["next", "dev"],
      env: {
        COGNIA_DEV_LAUNCHER_PID: String(process.pid),
        NEXT_PUBLIC_E2E: mode === "interactive" ? "" : "1",
      },
      prepare: async () => ({ release: () => calls.push("release") }),
      platform: "win32",
      spawnChild: (_command, _args, options) => {
        ready.resolve(options)
        return child
      },
      stopWindowsTree: async (pid) => {
        calls.push(pid)
        if (mode === "failed") throw new Error("taskkill timed out")
        if (mode === "stuck") return
        finish()
        await new Promise((resolve) => setImmediate(resolve))
        calls.push("stopped")
      },
    })
    const options = await Promise.race([ready.promise, run])
    const stop = process.listeners("SIGTERM").find((handler) => !old.has(handler))
    if (mode === "stuck") {
      t.mock.method(AbortSignal, "timeout", (milliseconds) => {
        assert.equal(milliseconds, 2_000)
        return AbortSignal.abort()
      })
    }
    stop()
    if (mode === "failed" || mode === "stuck") {
      await assert.rejects(run, mode === "failed" ? /taskkill timed out/ : /did not exit/)
      assert.deepEqual(calls, [child.pid, "unref", "release"])
    } else {
      await run
      assert.deepEqual(
        calls,
        mode === "managed" ? [child.pid, "stopped", "release"] : ["SIGTERM", "release"]
      )
    }
    assert.equal(options.windowsHide, mode !== "interactive")
  })
}

for (const mode of ["responsive", "stuck", "orphaned worker"]) {
  test(
    `an abandoned Tauri launch reaps its Next server before releasing the lease (${mode})`,
    { timeout: 15_000 },
    async (t) => {
      const windowsTestTree = process.platform === "win32" && mode !== "responsive"
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "tauri-dev-owner-"))
      t.after(() => fs.rmSync(root, { recursive: true, force: true }))
      const bin = path.join(root, "node_modules/next/dist/bin")
      const ready = path.join(root, "ready")
      fs.mkdirSync(bin, { recursive: true })
      const server = `
        ${mode === "responsive" ? "" : 'process.on("SIGTERM", () => {})'}
        require("node:fs").writeFileSync("ready", String(process.pid))
        setTimeout(() => {
          require("node:fs").writeFileSync("expired", "1")
          process.exit(17)
        }, 8000)
      `
      fs.writeFileSync(
        path.join(bin, "next.js"),
        mode === "orphaned worker"
          ? `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(server)}], { stdio: "ignore", windowsHide: true })`
          : server
      )
      const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        windowsHide: true,
      })
      t.after(() => owner.kill())
      const release = t.mock.fn(() => {
        const pid = Number(fs.readFileSync(ready, "utf8"))
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
      })
      const run = runWithPluginArtifacts({
        root,
        args: ["next", "dev"],
        env: {
          COGNIA_DEV_LAUNCHER_PID: String(owner.pid),
          ...(windowsTestTree ? { NEXT_PUBLIC_E2E: "1" } : {}),
        },
        prepare: async () => ({ release }),
      })
      const deadline = Date.now() + 5000
      while (!fs.existsSync(ready) && Date.now() < deadline) await setTimeout(25)
      assert.ok(fs.existsSync(ready))
      assert.equal(release.mock.callCount(), 0)
      owner.kill()
      const result = await run
      assert.equal(fs.existsSync(path.join(root, "expired")), false)
      if (windowsTestTree) assert.notEqual(result.code, 17)
      else assert.equal(result.signal, mode === "stuck" ? "SIGKILL" : "SIGTERM")
      assert.equal(release.mock.callCount(), 1)
    }
  )
}

test("Next builds keep Node Web Storage out of the compiler and prerender workers", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "next-build-storage-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bin = path.join(root, "node_modules/next/dist/bin")
  fs.mkdirSync(bin, { recursive: true })
  // /canvas/join imports lib0 during prerender. Its storage probe must select
  // the in-memory fallback without touching Node's localStorage getter.
  fs.writeFileSync(
    path.join(root, "worker.mjs"),
    `import assert from "node:assert/strict"
    import { varStorage } from ${JSON.stringify(import.meta.resolve("lib0/storage"))}
    varStorage.setItem("probe", "ok")
    assert.equal(varStorage.getItem("probe"), "ok")
    process.emitWarning("worker diagnostic")`
  )
  fs.writeFileSync(
    path.join(bin, "next.js"),
    `const worker = require("node:child_process").spawnSync(process.execPath, ["worker.mjs"], {
      encoding: "utf8",
    })
    require("node:fs").writeFileSync("build.json", JSON.stringify({
      argv: process.argv.slice(2),
      storage: Object.hasOwn(globalThis, "localStorage"),
      options: process.env.NODE_OPTIONS,
      code: worker.status,
      warnings: worker.stderr,
    }))`
  )
  const options = "--max-old-space-size=1024 --trace-warnings"
  const prepare = async () => ({ release() {} })
  // Without a flag the web build is Rspack's, and mobile must not reach Turbopack.
  for (const [platform, flags, argv] of [
    ["web", [], ["build"]],
    ["web", ["--webpack"], ["build", "--webpack"]],
    ["mobile", [], ["build", "--webpack"]],
    ["mobile", ["--webpack"], ["build", "--webpack"]],
  ]) {
    const result = await runWithPluginArtifacts({
      root,
      args: ["next", "build", ...flags],
      env: { NODE_OPTIONS: options, NEXT_PUBLIC_PLATFORM: platform },
      prepare,
    })
    assert.equal(result.code, 0)
    const build = JSON.parse(fs.readFileSync(path.join(root, "build.json"), "utf8"))
    assert.deepEqual(build.argv, argv)
    assert.equal(build.code, 0)
    assert.doesNotMatch(build.warnings, /localStorage/)
    assert.match(build.warnings, /worker diagnostic/)
    assert.equal(build.storage, false)
    assert.ok(build.options.includes(options))
  }

  const other = await runWithPluginArtifacts({
    root,
    args: [
      "node",
      "-e",
      'require("node:assert/strict").equal(process.env.NODE_OPTIONS, process.argv[1])',
      "--",
      options,
    ],
    env: { NODE_OPTIONS: options },
    prepare,
  })
  assert.equal(other.code, 0)
})

test("prepares before the real child starts and retains its lease until child exit", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "leased-compiler-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const marker = path.join(root, "active"),
    output = path.join(root, "compiled")
  const result = await runWithPluginArtifacts({
    root,
    args: [
      process.execPath,
      "-e",
      "const fs=require('fs');if(!fs.existsSync('active'))process.exit(7);fs.writeFileSync('compiled','done')",
    ],
    prepare: async ({ hold, development }) => {
      assert.equal(development, false)
      assert.equal(hold, true)
      fs.writeFileSync(marker, "leased")
      return {
        release() {
          assert.equal(fs.readFileSync(output, "utf8"), "done")
          fs.rmSync(marker)
        },
      }
    },
  })
  assert.equal(result.code, 0)
  assert.equal(fs.existsSync(marker), false)
})

test("a compiler failure releases the lease and preserves the child failure", async () => {
  let released = false
  const result = await runWithPluginArtifacts({
    args: [process.execPath, "-e", "process.exit(9)"],
    prepare: async () => ({
      release() {
        released = true
      },
    }),
  })
  assert.equal(result.code, 9)
  assert.equal(released, true)
  await assert.rejects(runWithPluginArtifacts({ args: [] }), /requires a command/)
  await assert.rejects(
    runWithPluginArtifacts({ args: ["cargo", "build"] }),
    /requires a Node entry/
  )
})

test("a missing compiler releases the lease even when command resolution fails", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "missing-plugin-compiler-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "package.json"), "{}")
  let released = false
  await assert.rejects(
    runWithPluginArtifacts({
      root,
      args: ["next", "build"],
      prepare: async () => ({
        release() {
          released = true
        },
      }),
    }),
    /Cannot find module/
  )
  assert.equal(released, true)
})

test(
  "killing the wrapper cannot discard the live compiler's process-family lease",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "orphan-plugin-compiler-"))
    const access = path.join(root, ".cache/plugin-artifact-access")
    fs.mkdirSync(access, { recursive: true })
    const artifactSha256 = "a".repeat(64)
    fs.writeFileSync(path.join(access, "receipt.json"), JSON.stringify({ artifactSha256 }))
    const marker = path.join(root, "compiler.pid")
    const code = `import {runWithPluginArtifacts} from ${JSON.stringify(new URL("./with-plugin-artifacts.mjs", import.meta.url).href)}; await runWithPluginArtifacts({root:${JSON.stringify(root)},args:[process.execPath,'-e',${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000)`)}],prepare:async()=>({artifactSha256:${JSON.stringify(artifactSha256)},release(){}})})`
    const wrapper = spawn(process.execPath, ["--input-type=module", "-e", code], {
      stdio: ["ignore", "ignore", "inherit"],
    })
    let compilerPid
    t.after(() => {
      if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill("SIGKILL")
      if (compilerPid) {
        try {
          process.kill(-compilerPid, "SIGKILL")
        } catch {}
      }
      fs.rmSync(root, { recursive: true, force: true })
    })
    const deadline = Date.now() + 5000
    while (!fs.existsSync(marker)) {
      if (Date.now() > deadline) assert.fail("Compiler did not start")
      await setTimeout(20)
    }
    compilerPid = Number(fs.readFileSync(marker, "utf8"))
    const exited = once(wrapper, "exit")
    wrapper.kill("SIGKILL")
    await exited
    process.kill(compilerPid, 0)
    await withPluginArtifactLock(root, (directory) => {
      const readers = activePluginArtifactLeases(directory)
      assert.ok(
        readers.some(
          (reader) =>
            reader.pid === compilerPid &&
            reader.processGroup &&
            reader.artifactSha256 === artifactSha256
        )
      )
    })
  }
)

for (const mode of [
  "normal",
  "crash",
  "orphan",
  "wrapper-crash",
  "guardian-crash",
  "custom-preload",
]) {
  test(
    `Windows compiler job recovers after ${mode}`,
    { skip: process.platform !== "win32", timeout: 60000 },
    async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "windows-plugin-job-"))
      const access = path.join(root, ".cache/plugin-artifact-access")
      fs.mkdirSync(access, { recursive: true })
      const artifactSha256 = "a".repeat(64)
      fs.writeFileSync(path.join(access, "receipt.json"), JSON.stringify({ artifactSha256 }))
      const ready = path.join(root, "ready.json")
      const workerReady = path.join(root, "worker-ready")
      const unexpectedPreload = path.join(root, "unexpected-guardian-preload")
      const hasWorker = mode === "orphan" || mode === "wrapper-crash"
      const env = {
        ...process.env,
        COGNIA_PLUGIN_COMPILATION_LEASE: JSON.stringify({ root, artifactSha256 }),
      }
      if (mode === "custom-preload") {
        const preload = `import fs from 'node:fs';if(process.argv.some(arg=>arg.endsWith('powershell.exe'))){fs.writeFileSync(${JSON.stringify(unexpectedPreload)},'executed');throw Error('Guardian inherited compiler preload')}`
        for (const key of Object.keys(env))
          if (key.toUpperCase() === "NODE_OPTIONS") delete env[key]
        env.node_options = `--import=data:text/javascript,${encodeURIComponent(preload)}`
      }
      const source = `
      const fs = require('node:fs');
      let worker;
      if (${JSON.stringify(hasWorker)}) {
        worker = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(workerReady)}, 'ready');setInterval(()=>{},1000)`)}], {stdio:'ignore',detached:true});
        worker.unref();
      }
      fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({pid:process.pid,worker:worker?.pid}));
      if (${JSON.stringify(mode)} === 'normal') process.exit(0);
      if (${JSON.stringify(mode)} === 'orphan') {
        const timer = setInterval(()=>{if(fs.existsSync(${JSON.stringify(workerReady)})){clearInterval(timer);process.exit(0)}},20);
      } else setInterval(()=>{},1000);
    `
      const args =
        mode === "wrapper-crash"
          ? [
              "--input-type=module",
              "-e",
              `import {runWithPluginArtifacts} from ${JSON.stringify(new URL("./with-plugin-artifacts.mjs", import.meta.url).href)}; await runWithPluginArtifacts({root:${JSON.stringify(root)},args:[process.execPath,'-e',${JSON.stringify(source)}],prepare:async()=>({artifactSha256:${JSON.stringify(artifactSha256)},release(){}})})`,
            ]
          : [
              "--import",
              new URL("./plugin-artifact-child-lease.mjs", import.meta.url).href,
              "-e",
              source,
            ]
      const compiler = spawn(process.execPath, args, {
        stdio: ["ignore", "ignore", "inherit"],
        env,
      })
      const exited = once(compiler, "exit")
      let workerPid, guardianPid
      const kill = (pid) => {
        if (pid) {
          try {
            process.kill(pid, "SIGKILL")
          } catch (error) {
            if (error.code !== "ESRCH") throw error
          }
        }
      }
      t.after(() => {
        if (compiler.exitCode === null && compiler.signalCode === null) compiler.kill("SIGKILL")
        kill(workerPid)
        kill(guardianPid)
        fs.rmSync(root, { recursive: true, force: true })
      })
      const deadline = Date.now() + 30000
      while (!fs.existsSync(ready) || (hasWorker && !fs.existsSync(workerReady))) {
        if (compiler.exitCode !== null || compiler.signalCode !== null)
          assert.fail("Compiler exited before Job attachment")
        if (Date.now() > deadline) assert.fail("Compiler did not start in its Windows Job")
        await setTimeout(20)
      }
      workerPid = JSON.parse(fs.readFileSync(ready, "utf8")).worker
      const file = fs.readdirSync(access).find((name) => /^reader-.*\.json$/.test(name))
      const lease = JSON.parse(fs.readFileSync(path.join(access, file), "utf8"))
      assert.ok(lease.windowsJob)
      assert.equal(lease.unconfirmedFamily, false)
      assert.equal(fs.existsSync(unexpectedPreload), false)
      guardianPid = lease.windowsJobOwner
      if (mode === "guardian-crash") kill(guardianPid)
      if (mode === "crash" || mode === "custom-preload" || mode === "wrapper-crash")
        compiler.kill("SIGKILL")
      await exited
      // Windows libuv may terminate the wrapper's entire nested compiler Job.
      // A zero lease is valid only when that worker is actually confirmed dead.
      let workerAlive = hasWorker
      if (mode === "wrapper-crash") {
        try {
          process.kill(workerPid, 0)
        } catch (error) {
          if (error.code !== "ESRCH") throw error
          workerAlive = false
        }
      }
      await withPluginArtifactLock(root, (directory) => {
        const readers = activePluginArtifactLeases(directory)
        assert.equal(readers.length, workerAlive ? 1 : 0)
      })
      if (workerAlive) {
        process.kill(workerPid, 0)
        kill(workerPid)
        workerPid = undefined
        await withPluginArtifactLock(root, (directory) => {
          assert.equal(activePluginArtifactLeases(directory).length, 0)
        })
      }
      workerPid = undefined
      // The guardian may already have exited after observing an empty job.
      guardianPid = undefined
    }
  )
}

test(
  "failed Windows guardian attachment prevents application imports",
  { skip: process.platform !== "win32", timeout: 60000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "windows-plugin-job-failed-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const access = path.join(root, ".cache/plugin-artifact-access")
    fs.mkdirSync(access, { recursive: true })
    const artifactSha256 = "a".repeat(64)
    fs.writeFileSync(path.join(access, "receipt.json"), JSON.stringify({ artifactSha256 }))
    const started = path.join(root, "application-imported")
    const preloadDir = path.join(root, "isolated-preload")
    fs.mkdirSync(preloadDir)
    for (const name of ["plugin-artifact-child-lease.mjs", "plugin-artifact-lease.mjs"])
      fs.copyFileSync(new URL(name, import.meta.url), path.join(preloadDir, name))
    fs.writeFileSync(
      path.join(preloadDir, "plugin-artifact-windows-job.ps1"),
      "param([string]$Mode,[string]$JobName,[int]$OwnerPid)\n[Console]::Error.WriteLine('fixture: attach denied')\nexit 1\n"
    )
    const compiler = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(path.join(preloadDir, "plugin-artifact-child-lease.mjs")).href,
        "-e",
        `require('node:fs').writeFileSync(${JSON.stringify(started)},'started')`,
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          ...process.env,
          COGNIA_PLUGIN_COMPILATION_LEASE: JSON.stringify({ root, artifactSha256 }),
        },
      }
    )
    let diagnostic = ""
    compiler.stderr.on("data", (chunk) => {
      diagnostic += chunk
    })
    const [code] = await once(compiler, "exit")
    assert.notEqual(code, 0)
    assert.match(diagnostic, /Windows artifact job could not attach/)
    assert.match(diagnostic, /fixture: attach denied/)
    assert.equal(fs.existsSync(started), false)
  }
)

test("a mobile compiler re-stages exactly what mobile preparation staged", async () => {
  const { MOBILE_STAGING, WEB_SECTIONS } = await import("./stage-plugin-artifacts.mjs")
  const seen = []
  const prepare = async (options) => {
    seen.push(options)
    return { release() {} }
  }
  for (const platform of ["mobile", "web"])
    await runWithPluginArtifacts({
      args: [process.execPath, "-e", ""],
      env: { ...process.env, NEXT_PUBLIC_PLATFORM: platform },
      prepare,
    })
  // Without `mobile`, the re-stage writes back the mobile-blocked bundles
  // `mobile:prepare` (`stage-plugin-artifacts.mjs --mobile`) filtered out.
  assert.equal(seen[0].mobile, true)
  assert.deepEqual(seen[0].sections, WEB_SECTIONS)
  assert.deepEqual({ sections: seen[0].sections, mobile: seen[0].mobile }, { ...MOBILE_STAGING })
  assert.equal(seen[1].mobile, undefined)
  assert.equal(seen[1].sections, undefined)
})

test("nested wrappers and predev reuse an inherited active lease without re-staging", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "inherited-lease-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const artifactSha256 = "d".repeat(64)
  const access = path.join(root, ".cache/plugin-artifact-access")
  fs.mkdirSync(access, { recursive: true })
  fs.writeFileSync(
    path.join(access, "receipt.json"),
    JSON.stringify({
      schema: 1,
      artifactSha256,
      mobile: false,
      sections: ["builtinChunks", "pluginIcons", "desktopPlugins", "builtinIndex", "prebootManifests", "desktopCatalog"],
      immutableDir: `.cache/plugin-artifact-sets/${artifactSha256}`,
      release: null,
    })
  )
  const inheritedEnv = {
    ...process.env,
    COGNIA_PLUGIN_ACTIVE_LEASE: JSON.stringify({ root: path.resolve(root), artifactSha256, mobile: false }),
  }
  const result = await runWithPluginArtifacts({
    root,
    env: inheritedEnv,
    args: [process.execPath, "-e", "process.exit(0)"],
  })
  assert.equal(result.code, 0)
})

test("only mobile compilers receive aliases belonging to this artifact lease", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mobile-resource-paths-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const mobileResources = { icons: ["alpha"], files: { a: "b" } }
  fs.writeFileSync(
    path.join(root, "build.cjs"),
    'require("node:fs").writeFileSync("map.json",process.env.NEXT_PUBLIC_BUILTIN_RESOURCE_ALIASES??"{}")'
  )
  for (const platform of ["mobile", "web", "mobile"]) {
    const result = await runWithPluginArtifacts({
      root,
      args: ["node", "build.cjs"],
      env: {
        NEXT_PUBLIC_PLATFORM: platform,
        NEXT_PUBLIC_BUILTIN_RESOURCE_ALIASES: '{"stale":true}',
      },
      prepare: async () => ({ mobileResources, release() {} }),
    })
    assert.equal(result.code, 0)
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(root, "map.json"))),
      platform === "mobile" ? mobileResources : {}
    )
  }
})
