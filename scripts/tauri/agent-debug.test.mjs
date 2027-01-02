import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { pathToFileURL } from "node:url"
import { devPreparePort, devPrepareScripts, resolveBeforeDevCommand } from "../dev/tauri.mjs"
import * as debug from "./agent-debug.mjs"

test("only an explicitly backgrounded sandbox smoke can suppress desktop activation", () => {
  const inherited = { COGNIA_AGENT_DEBUG_BACKGROUND: "1" }
  const session = { sandbox: "/fresh", nativeSmoke: true, background: true }
  const flag = (run) =>
    debug.agentDebugEnvironment(inherited, "/repo", run).COGNIA_AGENT_DEBUG_BACKGROUND
  assert.equal(flag(session), "1")
  assert.equal(flag({ ...session, background: false }), undefined)
  assert.equal(flag({ ...session, nativeSmoke: false }), undefined)
  assert.equal(flag({ ...session, sandbox: undefined }), undefined)
  assert.equal(flag(undefined), undefined)
})

test("native smoke selects a same-origin static document without compiling the app route", () => {
  assert.equal(debug.parseArgs(["launch", "--native-smoke"]).options["native-smoke"], true)
  const args = debug.tauriDevArgs({ "native-smoke": true }, "http://localhost:3000/")
  assert.deepEqual(JSON.parse(args.at(-1)), {
    build: { devUrl: "http://localhost:3000/cognia-native-automation-smoke.html" },
  })
  assert.equal(args.at(-2), "--config")
})

test("static native smoke keeps desktop setup, the same boot URL and both port checks", async () => {
  const root = path.resolve(import.meta.dirname, "../..")
  const base = JSON.parse(fs.readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"))
  const original = debug.tauriDevArgs({ "native-smoke": true, "no-watch": true })
  const args = await debug.staticSmokeArgs(original)
  assert.deepEqual(args.slice(0, original.length), original)
  assert.deepEqual(
    devPrepareScripts(args.slice(1), root),
    devPrepareScripts(original.slice(1), root)
  )
  assert.equal(devPreparePort(args.slice(1), root), 3000)
  const server = "node scripts/e2e/serve-out.mjs --native-smoke --port 3000"
  assert.equal(
    resolveBeforeDevCommand(args.slice(1), base, root),
    base.build.beforeDevCommand.replace(/pnpm dev$/, server)
  )
  const withHook = (beforeDevCommand) => [
    ...original,
    "--config",
    JSON.stringify({ build: { beforeDevCommand } }),
  ]
  const hook = "pnpm custom:prepare && node scripts/dev/free-port.mjs 3000 && pnpm dev"
  const custom = await debug.staticSmokeArgs(withHook(hook))
  assert.equal(
    resolveBeforeDevCommand(custom.slice(1), base, root),
    hook.replace(/pnpm dev$/, server)
  )
  for (const invalid of ["pnpm dev", hook.replace("3000", "3317"), hook + " && pnpm extra"]) {
    await assert.rejects(debug.staticSmokeArgs(withHook(invalid)), /Tauri dev hook/)
  }
})

test("Windows smoke passes the hook as one argument without a pnpm shell shim", async () => {
  const args = await debug.staticSmokeArgs(debug.tauriDevArgs({ "native-smoke": true }))
  const [executable, argv] = debug.tauriLaunchCommand(args, true, "win32")
  assert.equal(executable, process.execPath)
  assert.equal(argv[0], path.resolve(import.meta.dirname, "../dev/tauri.mjs"))
  assert.deepEqual(argv.slice(1), args.slice(1))
  assert.match(JSON.parse(argv.at(-1)).build.beforeDevCommand, /&& node scripts\/e2e\/serve-out/)
  assert.deepEqual(debug.tauriLaunchCommand(args, true, "darwin"), ["pnpm", args])
  assert.deepEqual(debug.tauriLaunchCommand(args, false, "win32"), ["pnpm", args])
})

test("native smoke fixture creation refuses foreign files and cleanup preserves changed content", () => {
  const parent = path.resolve(".cache/tauri-agent-debug/native-smoke-tests")
  fs.mkdirSync(parent, { recursive: true })
  const workspace = fs.mkdtempSync(path.join(parent, "fixture-"))
  fs.mkdirSync(path.join(workspace, "public"))
  const file = path.join(workspace, "public/cognia-native-automation-smoke.html")
  try {
    const owner = debug.prepareNativeSmoke(workspace)
    assert.match(fs.readFileSync(file, "utf8"), /<title>Cognia native automation verification/)
    const reuse = debug.prepareNativeSmoke(workspace)
    debug.cleanupNativeSmoke(workspace, reuse)
    assert.equal(fs.existsSync(file), true)
    debug.cleanupNativeSmoke(workspace, owner)
    assert.equal(fs.existsSync(file), false)
    fs.writeFileSync(file, "another session owns this file")
    assert.throws(() => debug.prepareNativeSmoke(workspace), /refusing to overwrite/)
    debug.cleanupNativeSmoke(workspace)
    assert.equal(fs.readFileSync(file, "utf8"), "another session owns this file")
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test("native smoke cleanup cannot remove an identical replacement or an unowned document", (t) => {
  const workspace = fs.mkdtempSync(path.resolve(".cache/native-identity-"))
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))
  fs.mkdirSync(path.join(workspace, "public"))
  const file = path.join(workspace, "public/cognia-native-automation-smoke.html")
  const owner = JSON.parse(JSON.stringify(debug.prepareNativeSmoke(workspace)))
  debug.cleanupNativeSmoke(workspace)
  assert.equal(fs.existsSync(file), true)
  fs.renameSync(file, file + ".first")
  const next = debug.prepareNativeSmoke(workspace)
  debug.cleanupNativeSmoke(workspace, owner)
  assert.equal(fs.existsSync(file), true)
  debug.cleanupNativeSmoke(workspace, next)
  assert.equal(fs.existsSync(file), false)
})

test("public smoke scripts record the owning file before creating the public link", (t) => {
  const directory = fs.mkdtempSync(path.resolve(".cache", "native-publication-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const receipt = path.join(directory, "publication.json")
  const file = path.join(directory, "fixture.js")
  const data = Buffer.from("export const fixture = true")
  const link = fs.linkSync
  let recorded
  const intercept = t.mock.method(fs, "linkSync", (from, to) => {
    if (to === file) recorded = JSON.parse(fs.readFileSync(receipt, "utf8"))
    return link(from, to)
  })
  try {
    const publication = debug.publishSmokeFile(file, data, receipt)
    assert.deepEqual(recorded, { pid: process.pid, owner: publication.owner })
    publication.release()
    assert.equal(fs.existsSync(file), false)
  } finally {
    intercept.mock.restore()
  }
})

test("public smoke scripts only remove the exact file they published", (t) => {
  const cache = path.resolve(".cache")
  fs.mkdirSync(cache, { recursive: true })
  const dir = fs.mkdtempSync(path.join(cache, "smoke-ownership-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, "fixture.js")
  const body = Buffer.from("export const task = 1")
  const release = debug.publishSmokeFile(file, body).release
  assert.deepEqual(fs.readFileSync(file), body)
  assert.throws(() => debug.publishSmokeFile(file, body), { code: "EEXIST" })
  fs.renameSync(file, path.join(dir, "retired.js"))
  const next = debug.publishSmokeFile(file, body).release
  release()
  assert.deepEqual(fs.readFileSync(file), body)
  next()
  assert.equal(fs.existsSync(file), false)
  const last = debug.publishSmokeFile(file, body).release
  fs.writeFileSync(file, "changed")
  last()
  assert.equal(fs.readFileSync(file, "utf8"), "changed")
  assert.deepEqual(fs.readdirSync(dir).sort(), ["fixture.js", "retired.js"])
})

test("a desktop smoke cannot reuse or stop an existing sandbox", async (t) => {
  const parent = path.resolve(".cache/tauri-agent-debug/native-smoke-tests")
  fs.mkdirSync(parent, { recursive: true })
  const workspace = fs.mkdtempSync(path.join(parent, "occupied-"))
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))
  const script = path.join(workspace, "scripts/tauri/agent-debug.mjs")
  const record = path.join(workspace, ".cache/tauri-agent-debug/session.json")
  fs.mkdirSync(path.dirname(script), { recursive: true })
  fs.mkdirSync(path.dirname(record), { recursive: true })
  fs.copyFileSync(new URL("./agent-debug.mjs", import.meta.url), script)
  const owner = JSON.stringify({
    workspace,
    sessionId: "another-run",
    healthPid: process.pid,
    noWatch: true,
    shared: false,
    sandbox: path.join(workspace, "home"),
  })
  fs.writeFileSync(record, owner)
  const isolated = await import(pathToFileURL(script).href)
  const check = t.mock.fn()
  await assert.rejects(isolated.withFreshAgentSandbox(check), { code: "debug_session_busy" })
  assert.equal(check.mock.callCount(), 0)
  assert.equal(fs.readFileSync(record, "utf8"), owner)

  const { healthPid, ...interrupted } = JSON.parse(owner)
  const endpointFile = path.join(workspace, "interrupted.json")
  fs.writeFileSync(
    endpointFile,
    JSON.stringify({
      debugSession: {
        workspace,
        sessionId: interrupted.sessionId,
        pid: healthPid,
        sandboxHome: interrupted.sandbox,
      },
    })
  )
  const pending = JSON.stringify({ ...interrupted, endpointFile })
  fs.writeFileSync(record, pending)
  await assert.rejects(isolated.withFreshAgentSandbox(check), { code: "debug_session_busy" })
  assert.equal(fs.readFileSync(record, "utf8"), pending)

  const rebuilt = JSON.stringify({ ...interrupted, endpointFile, healthPid: 2_147_483_646 })
  fs.writeFileSync(record, rebuilt)
  await assert.rejects(isolated.withFreshAgentSandbox(check, { env: { PATH: workspace } }), {
    code: "debug_session_busy",
  })
  assert.equal(fs.readFileSync(record, "utf8"), rebuilt)
})

function startupFixture(t) {
  const workspace = fs.mkdtempSync(path.resolve(".cache/interrupted-desktop-"))
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))
  const script = path.join(workspace, "scripts/tauri/agent-debug.mjs")
  const record = path.join(workspace, ".cache/tauri-agent-debug/session.json")
  const document = path.join(workspace, "public/cognia-native-automation-smoke.html")
  fs.mkdirSync(path.join(workspace, "public"))
  fs.mkdirSync(path.join(workspace, "src-tauri"))
  fs.writeFileSync(
    path.join(workspace, "src-tauri/tauri.conf.json"),
    JSON.stringify({ build: { devUrl: "http://localhost:3000/" } })
  )
  fs.mkdirSync(path.dirname(script), { recursive: true })
  fs.copyFileSync(new URL("./agent-debug.mjs", import.meta.url), script)
  return { workspace, script, record, document }
}

test("a second fresh smoke refuses a busy lifecycle lock without spending the build budget", async (t) => {
  const { script, record } = startupFixture(t)
  const isolated = await import(pathToFileURL(script).href)
  await isolated.withLifecycleLock(async () => {
    await assert.rejects(
      isolated.withFreshAgentSandbox(() => assert.fail("a second smoke started"), {
        timeout: 60_000,
        signal: AbortSignal.timeout(500),
        env: { PATH: "" },
      }),
      { code: "debug_lifecycle_busy" }
    )
  })
  assert.equal(fs.existsSync(record), false)
  assert.equal(await isolated.withLifecycleLock(() => "released"), "released")
})

for (const outcome of ["success", "failure", "replaced", "static"]) {
  test(
    `a managed smoke retires only a successful run's original home (${outcome})`,
    {
      skip: process.platform === "win32",
    },
    async (t) => {
      const { workspace, script, record, document } = startupFixture(t)
      const isolated = await import(pathToFileURL(script).href)
      const useStatic = outcome === "static"
      if (useStatic) {
        fs.symlinkSync(
          path.resolve(import.meta.dirname, "../dev"),
          path.join(workspace, "scripts/dev")
        )
        fs.copyFileSync(
          path.resolve(import.meta.dirname, "../../src-tauri/tauri.conf.json"),
          path.join(workspace, "src-tauri/tauri.conf.json")
        )
        fs.writeFileSync(path.join(workspace, debug.AGENT_DEBUG_TAURI_CONFIG), "{}")
      }
      fs.writeFileSync(
        path.join(workspace, "pnpm"),
        `#!/usr/bin/env node
    const fs = require("node:fs")
    const env = process.env
    fs.writeFileSync("arguments.json", JSON.stringify(process.argv.slice(2)))
    const debugSession = {
      sessionId: env.COGNIA_AGENT_DEBUG_SESSION_ID,
      workspace: env.COGNIA_AGENT_DEBUG_WORKSPACE,
      sandboxHome: env.COGNIA_AGENT_DEBUG_SANDBOX,
      appInstanceId: "fixture",
      pid: process.pid,
    }
    fs.mkdirSync(debugSession.sandboxHome, {recursive: true})
    fs.writeFileSync(env.COGNIA_AGENT_DEBUG_ENDPOINT_FILE, JSON.stringify({
      debugSession, baseUrl: "http://127.0.0.1:1", devToken: "x".repeat(32),
    }))
    setInterval(() => { if (fs.existsSync("shutdown")) process.exit(0) }, 20)
    setTimeout(() => process.exit(1), 8000)
  `,
        { mode: 0o700 }
      )
      let running
      t.mock.method(globalThis, "fetch", async (url) => {
        running = JSON.parse(fs.readFileSync(record, "utf8"))
        const { debugSession } = isolated.loadEndpoint(running.endpointFile)
        if (url.endsWith("/shutdown")) {
          assert.ok(fs.existsSync(running.sandbox))
          fs.writeFileSync(path.join(workspace, "shutdown"), "")
        }
        return Response.json({
          agentDebug: true,
          debugSession,
          pid: debugSession.pid,
          helper: { version: 3, readyState: "complete" },
        })
      })
      const result = isolated.withFreshAgentSandbox(
        () => {
          const args = JSON.parse(fs.readFileSync(path.join(workspace, "arguments.json"), "utf8"))
          assert.equal(
            args.some((arg) => arg.includes("serve-out.mjs --native-smoke")),
            useStatic
          )
          assert.equal(fs.existsSync(document), !useStatic)
          if (outcome === "failure") throw new Error("failed desktop check")
          if (outcome === "replaced") {
            fs.renameSync(running.sandbox, path.join(workspace, "original-home"))
            fs.mkdirSync(running.sandbox)
          }
          fs.writeFileSync(path.join(running.sandbox, "data"), "ephemeral")
          return "done"
        },
        {
          nativeSmoke: true,
          env: {
            PATH: workspace + path.delimiter + process.env.PATH,
            PLAYWRIGHT_STATIC: useStatic ? "1" : "0",
          },
          timeout: 4000,
        }
      )
      if (outcome === "failure") await assert.rejects(result, /failed desktop check/)
      else assert.equal(await result, "done")
      assert.ok(fs.existsSync(path.join(workspace, "shutdown")))
      assert.equal(fs.existsSync(record), false)
      assert.equal(fs.existsSync(document), false)
      assert.equal(fs.existsSync(running.logFile), true)
      assert.equal(fs.existsSync(running.sandbox), outcome === "failure" || outcome === "replaced")
    }
  )
}

test("a synchronous spawn failure leaves no startup intent or smoke document", async (t) => {
  const { workspace, script, record, document } = startupFixture(t)
  const isolated = await import(pathToFileURL(script).href)
  await assert.rejects(
    isolated.withFreshAgentSandbox(() => assert.fail("invalid environment reached the app"), {
      nativeSmoke: true,
      env: { PATH: workspace, INVALID_VALUE: "bad\0input" },
    }),
    { code: "ERR_INVALID_ARG_VALUE" }
  )
  assert.equal(fs.existsSync(record), false)
  assert.equal(fs.existsSync(document), false)
})

test("a missing pnpm leaves no startup intent or smoke document", async (t) => {
  const { workspace, script, record, document } = startupFixture(t)
  const child = spawn(process.execPath, [script, "launch", "--native-smoke", "--sandbox"], {
    cwd: workspace,
    env: { PATH: workspace, SystemRoot: process.env.SystemRoot },
    stdio: ["ignore", "ignore", "pipe"],
  })
  let stderr = ""
  child.stderr.on("data", (chunk) => (stderr += chunk))
  const [code] = await once(child, "close")
  assert.equal(code, 1)
  assert.equal(fs.existsSync(record), false)
  assert.equal(fs.existsSync(document), false)
  assert.match(JSON.parse(stderr).error, /ENOENT/)
})

test(
  "failed PID registration reaps the local child before retiring the intent",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const { workspace, script, record, document } = startupFixture(t)
    fs.writeFileSync(path.join(workspace, "pnpm"), "#!/bin/sh\nexec /bin/sleep 8\n", {
      mode: 0o700,
    })
    const isolated = await import(pathToFileURL(script).href)
    const write = fs.writeFileSync
    let pid
    t.mock.method(fs, "writeFileSync", (file, data, ...args) => {
      if (String(file).startsWith(record + ".")) {
        const session = JSON.parse(data)
        if (session.pid) {
          pid = session.pid
          throw Object.assign(new Error("ENOSPC recording PID"), { code: "ENOSPC" })
        }
      }
      return write(file, data, ...args)
    })
    await assert.rejects(
      isolated.withFreshAgentSandbox(() => assert.fail("registration did not finish"), {
        nativeSmoke: true,
        env: { PATH: workspace },
        timeout: 3000,
      }),
      /ENOSPC/
    )
    assert.ok(pid > 1)
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
    assert.equal(fs.existsSync(record), false)
    assert.equal(fs.existsSync(document), false)
  }
)

test(
  "an interrupted desktop smoke ends its startup wait and reaps an unresponsive dev child",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const { workspace, script, record } = startupFixture(t)
    const childFile = path.join(workspace, "child")
    fs.writeFileSync(
      path.join(workspace, "pnpm"),
      `#!/usr/bin/env node
    require("node:child_process").spawn(process.execPath, ["-e", \`
      process.on("SIGTERM", () => {})
      require("node:fs").writeFileSync("child", JSON.stringify([process.pid, process.env.GIT_CONFIG_GLOBAL]))
      setTimeout(() => process.exit(1), 9000)
    \`])
  `,
      { mode: 0o700 }
    )
    const isolated = await import(pathToFileURL(script).href)
    const controller = new AbortController()
    const running = isolated.withFreshAgentSandbox(
      () => assert.fail("a cancelled launch cannot reach the UI"),
      {
        timeout: 4000,
        signal: controller.signal,
        env: {
          PATH: workspace + path.delimiter + process.env.PATH,
          GIT_CONFIG_GLOBAL: "isolated-config",
        },
        nativeSmoke: true,
      }
    )
    const stopped = assert.rejects(running, /cancel startup/)
    const deadline = Date.now() + 3000
    while (!fs.existsSync(childFile) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25))
    const initial = path.join(workspace, "public", "cognia-native-automation-smoke.html")
    const startedOnSmokeDocument = fs.existsSync(initial)
    controller.abort(new Error("cancel startup"))
    await stopped
    const [child, config] = JSON.parse(fs.readFileSync(childFile, "utf8"))
    assert.equal(config, "isolated-config")
    assert.equal(startedOnSmokeDocument, true)
    assert.equal(fs.existsSync(initial), false)
    assert.throws(() => process.kill(child, 0), { code: "ESRCH" })
    assert.equal(fs.existsSync(record), false)
  }
)

test("failed launch setup cleans its new document and retires a dead smoke session", async (t) => {
  const parent = path.resolve(".cache/tauri-agent-debug/native-smoke-tests")
  fs.mkdirSync(parent, { recursive: true })
  for (const previousSmoke of [false, true]) {
    const workspace = fs.mkdtempSync(path.join(parent, "setup-"))
    const script = path.join(workspace, "scripts/tauri/agent-debug.mjs")
    const record = path.join(workspace, ".cache/tauri-agent-debug/session.json")
    const document = path.join(workspace, "public/cognia-native-automation-smoke.html")
    fs.mkdirSync(path.dirname(script), { recursive: true })
    fs.mkdirSync(path.dirname(record), { recursive: true })
    fs.mkdirSync(path.join(workspace, "public"))
    fs.mkdirSync(path.join(workspace, "src-tauri"))
    fs.writeFileSync(
      path.join(workspace, "src-tauri/tauri.conf.json"),
      JSON.stringify({
        build: { devUrl: "http://localhost:3000/" },
      })
    )
    fs.copyFileSync(new URL("./agent-debug.mjs", import.meta.url), script)
    if (previousSmoke) {
      const nativeSmokeOwner = debug.prepareNativeSmoke(workspace)
      fs.writeFileSync(
        record,
        JSON.stringify({
          sessionId: "exited",
          workspace,
          startedAt: "2026-10-28T00:00:00Z",
          nativeSmoke: true,
          nativeSmokeOwner,
        })
      )
    }
    const isolated = await import(pathToFileURL(script).href)
    const write = fs.writeFileSync
    const fault = t.mock.method(fs, "writeFileSync", (file, ...args) => {
      if (String(file).startsWith(path.dirname(record)))
        throw Object.assign(new Error("simulated session publication ENOSPC"), { code: "ENOSPC" })
      return write(file, ...args)
    })
    try {
      await assert.rejects(
        isolated.run({
          command: "launch",
          positional: [],
          options: { "native-smoke": !previousSmoke, timeout: 1000 },
        }),
        /ENOSPC/
      )
      assert.equal(fs.existsSync(document), false)
      assert.equal(fs.existsSync(record), false)
    } finally {
      fault.mock.restore()
      fs.rmSync(workspace, { recursive: true, force: true })
    }
  }
})

test("native smoke retirement retains the owner when document removal fails", async (t) => {
  const workspace = fs.mkdtempSync(path.resolve(".cache", "native-smoke-retire-"))
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))
  const script = path.join(workspace, "scripts/tauri/agent-debug.mjs")
  const record = path.join(workspace, ".cache/tauri-agent-debug/session.json")
  const document = path.join(workspace, "public/cognia-native-automation-smoke.html")
  for (const file of [script, record, document])
    fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.copyFileSync(new URL("./agent-debug.mjs", import.meta.url), script)
  const isolated = await import(pathToFileURL(script).href)
  const nativeSmokeOwner = isolated.prepareNativeSmoke(workspace)
  fs.writeFileSync(
    record,
    JSON.stringify({
      sessionId: "dead",
      workspace,
      startedAt: "2026-10-28T00:00:00Z",
      nativeSmoke: true,
      nativeSmokeOwner,
    })
  )
  const unlink = fs.unlinkSync
  const fault = t.mock.method(fs, "unlinkSync", (file) => {
    if (file === document) throw new Error("document is busy")
    return unlink(file)
  })
  try {
    await assert.rejects(
      isolated.run({ command: "stop", positional: [], options: { timeout: 1000 } }),
      /document is busy/
    )
    assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).nativeSmokeOwner, nativeSmokeOwner)
  } finally {
    fault.mock.restore()
  }
})

test("partial native document writes roll back before public publication", (t) => {
  const parent = path.resolve(".cache/tauri-agent-debug/native-smoke-tests")
  fs.mkdirSync(parent, { recursive: true })
  const workspace = fs.mkdtempSync(path.join(parent, "partial-"))
  const directory = path.join(workspace, "public")
  fs.mkdirSync(directory)
  const write = fs.writeFileSync
  const fault = t.mock.method(fs, "writeFileSync", (file, data, ...args) => {
    write(file, data.slice(0, 20), ...args)
    throw Object.assign(new Error("simulated partial write ENOSPC"), { code: "ENOSPC" })
  })
  try {
    assert.throws(() => debug.prepareNativeSmoke(workspace), /ENOSPC/)
    assert.deepEqual(fs.readdirSync(directory), [])
    fault.mock.restore()
    const owner = debug.prepareNativeSmoke(workspace)
    debug.cleanupNativeSmoke(workspace, owner)
    assert.deepEqual(fs.readdirSync(directory), [])
  } finally {
    fault.mock.restore()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test("startup recovery requires compiled HTML and a never-initialized new window", () => {
  const empty = { helper: null, renderers: {} }
  assert.equal(debug.canRecoverInitialNavigation(empty, true, false), true)
  assert.equal(debug.canRecoverInitialNavigation(empty, false, false), false)
  assert.equal(debug.canRecoverInitialNavigation(empty, true, true), false)
  assert.equal(
    debug.canRecoverInitialNavigation({ ...empty, helper: { version: 3 } }, true, false),
    false
  )
  assert.equal(
    debug.canRecoverInitialNavigation(
      { ...empty, renderers: { main: { awaitingLoad: true } } },
      true,
      false
    ),
    false
  )
})

test("frontend warmup accepts the fractional milliseconds left by the lifecycle lock", async () => {
  let calls = 0
  const ready = await debug.warmDevFrontend("http://localhost:3000/", {
    timeout: 250.5,
    signal: new AbortController().signal,
    fetchImpl: async () => {
      calls++
      return new Response("<html><title>Cognia</title></html>")
    },
  })
  assert.equal(calls, 1)
  assert.equal(ready, true)
})

test("frontend warmup stops the retry delay as soon as startup is cancelled", async () => {
  const controller = new AbortController()
  let calls = 0
  const warmup = debug.warmDevFrontend("http://localhost:3000/", {
    timeout: 5_000,
    signal: controller.signal,
    fetchImpl: async () => {
      calls++
      setImmediate(() => controller.abort())
      throw new Error("connection refused")
    },
  })
  const nextTurn = new Promise((resolve) => setImmediate(() => resolve("still waiting")))
  assert.equal(await Promise.race([warmup, nextTurn]), false)
  assert.equal(calls, 1)
})

test("frontend warmup waits for application HTML rather than an open port or error page", async () => {
  let calls = 0
  const controller = new AbortController()
  const ready = await debug.warmDevFrontend("http://localhost:3000/", {
    timeout: 5000,
    signal: controller.signal,
    fetchImpl: async () => {
      calls++
      if (calls === 1) throw new Error("connection refused")
      if (calls === 2) return new Response("compiling", { status: 503 })
      return new Response("<html><title>Cognia</title></html>")
    },
  })
  assert.equal(ready, true)
  assert.equal(calls, 3)
  controller.abort()
  assert.equal(
    await debug.warmDevFrontend("http://localhost:3000/", {
      timeout: 100,
      signal: controller.signal,
      fetchImpl: async () => {
        throw new Error("must not fetch after abort")
      },
    }),
    false
  )
})

test("startup authenticates the new endpoint before warmup and navigates to its compiled URL", async () => {
  const parent = path.resolve(".cache/tauri-agent-debug/startup-recovery-tests")
  fs.mkdirSync(parent, { recursive: true })
  const workspace = fs.mkdtempSync(path.join(parent, "recovery-"))
  const script = path.join(workspace, "scripts/tauri/agent-debug.mjs")
  fs.mkdirSync(path.dirname(script), { recursive: true })
  fs.mkdirSync(path.join(workspace, "src-tauri"))
  fs.copyFileSync(new URL("./agent-debug.mjs", import.meta.url), script)
  let authenticated = false
  let navigated = false
  const events = []
  const session = {
    sessionId: "recovery",
    workspace,
    endpointFile: path.join(workspace, "endpoint.json"),
  }
  const identity = {
    sessionId: session.sessionId,
    workspace,
    pid: process.pid,
    appInstanceId: "test",
  }
  const token = "recovery-test-token".repeat(4)
  const server = createServer(async (req, res) => {
    events.push(req.url)
    if (req.url === "/compiled") {
      assert.equal(
        authenticated,
        true,
        "a prior server must not satisfy warmup before session authentication"
      )
      res.end("<html><title>Cognia</title></html>")
    } else {
      assert.equal(req.headers["x-cognia-dev-token"], token)
      res.setHeader("content-type", "application/json")
      if (req.url === "/api/dev/agent/health") {
        authenticated = true
        res.end(
          JSON.stringify({
            ok: true,
            agentDebug: true,
            pid: process.pid,
            debugSession: identity,
            helper: navigated ? { version: 3, readyState: "complete" } : null,
            renderers: {},
          })
        )
      } else if (req.url === "/api/dev/agent/navigate") {
        let body = ""
        for await (const chunk of req) body += chunk
        assert.deepEqual(JSON.parse(body), { window: "main", url: `${baseUrl}/compiled` })
        assert(events.includes("/compiled"), "navigate only after successful HTML warmup")
        navigated = true
        res.end(JSON.stringify({ ok: true }))
      } else {
        res
          .writeHead(400)
          .end(JSON.stringify({ error: "reload cannot recover a never-committed document" }))
      }
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  fs.writeFileSync(
    path.join(workspace, "src-tauri/tauri.conf.json"),
    JSON.stringify({ build: { devUrl: `${baseUrl}/compiled` } })
  )
  fs.writeFileSync(
    session.endpointFile,
    JSON.stringify({ baseUrl, devToken: token, debugSession: identity })
  )
  try {
    const isolated = await import(pathToFileURL(script).href)
    const ready = await isolated.waitForAgent(
      Date.now() - 1000,
      5000.5,
      undefined,
      undefined,
      session
    )
    assert.equal(ready.health.helper.version, 3)
    await assert.rejects(
      isolated.waitForAgent(Date.now() - 5000, 500, undefined, undefined, {
        ...session,
        sandbox: path.join(workspace, "unrelated"),
      }),
      { code: "debug_sandbox_mismatch" }
    )
    assert.equal(events.filter((event) => event === "/api/dev/agent/navigate").length, 1)
    assert.equal(events.includes("/api/dev/agent/reload"), false)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

import {
  cliErrorPayload,
  configDir,
  agentDebugEnvironment,
  AGENT_DEBUG_TAURI_CONFIG,
  DEFAULT_LAUNCH_TIMEOUT_MS,
  detectTerminalTauriFailure,
  endpointFilePath,
  isRendererRestartError,
  launchTimeout,
  parseArgs,
  parseEndpoint,
  RENDERER_RESTART_CODES,
  request,
  reconcileDebugSession,
  tauriDevArgs,
  shutdownTrackedSession,
} from "./agent-debug.mjs"

test("scoped owner commands are rejected before reading discovery or descriptor files", async () => {
  for (const command of [
    "launch",
    "stop",
    "attach",
    "sessions",
    "revoke",
    "recover",
    "logs",
    "evaluate",
  ]) {
    await assert.rejects(
      debug.run({ command, positional: [], options: { client: "/missing/client.json" } }),
      { code: "owner_command_denied" }
    )
  }
})

test("actual launch and stop entry points preserve unresolved startup intent", async () => {
  const parent = path.resolve(".cache/tauri-agent-debug/completion-2026-10-23")
  fs.mkdirSync(parent, { recursive: true })
  const workspace = fs.mkdtempSync(path.join(parent, "startup-entry-"))
  const script = path.join(workspace, "scripts/tauri/agent-debug.mjs")
  const record = path.join(workspace, ".cache/tauri-agent-debug/session.json")
  fs.mkdirSync(path.dirname(script), { recursive: true })
  fs.mkdirSync(path.dirname(record), { recursive: true })
  fs.copyFileSync(new URL("./agent-debug.mjs", import.meta.url), script)
  const intent = { startupIntent: true, sessionId: "pending", workspace, logFile: "pending.log" }
  fs.writeFileSync(record, JSON.stringify(intent))
  try {
    for (const command of ["launch", "stop"]) {
      const child = spawn(process.execPath, [script, command, "--timeout", "1000"], {
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stderr = ""
      child.stderr.on("data", (chunk) => (stderr += chunk))
      const [code] = await once(child, "exit")
      assert.equal(code, 1)
      assert.equal(JSON.parse(stderr).code, "debug_startup_unresolved")
      assert.deepEqual(JSON.parse(fs.readFileSync(record, "utf8")), intent)
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test("unresolved startup intent cannot be discarded by a lifecycle successor", () => {
  assert.throws(() => debug.assertResolvedStartup({ startupIntent: true, logFile: "owned.log" }), {
    code: "debug_startup_unresolved",
  })
  assert.doesNotThrow(() => debug.assertResolvedStartup({ startupIntent: false, pid: 77 }))
})
test("private descriptor publication never overwrites an existing credential", () => {
  const parent = path.resolve(".cache/tauri-agent-debug/completion-2026-10-23")
  fs.mkdirSync(parent, { recursive: true })
  const file = path.join(fs.mkdtempSync(path.join(parent, "descriptor-")), "client.json")
  try {
    debug.writePrivateJson(file, { token: "first" }, { exclusive: true })
    assert.throws(() => debug.writePrivateJson(file, { token: "second" }, { exclusive: true }), {
      code: "EEXIST",
    })
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { token: "first" })
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true })
  }
})

test("lifecycle mutex serializes contenders and releases after process death", async () => {
  const parent = path.resolve(".cache/tauri-agent-debug/completion-2026-10-23")
  fs.mkdirSync(parent, { recursive: true })
  const workspace = fs.mkdtempSync(path.join(parent, "mutex-"))
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    const {withLifecycleLock} = await import(process.argv[1]);
    await withLifecycleLock(async()=>{process.send('held');await new Promise(()=>{})}, {workspace:process.argv[2],timeout:5000});
  `,
      new URL("./agent-debug.mjs", import.meta.url).href,
      workspace,
    ],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] }
  )
  try {
    const result = await Promise.race([
      once(child, "message"),
      once(child, "exit").then(([code]) => {
        throw new Error(`lock worker exited ${code}`)
      }),
    ])
    assert.equal(result[0], "held")
    await assert.rejects(
      debug.withLifecycleLock(() => assert.fail("overlap"), { workspace, timeout: 50 }),
      { code: "debug_lifecycle_busy" }
    )
    const exited = once(child, "exit")
    child.kill("SIGKILL")
    await exited
    assert.equal(
      await debug.withLifecycleLock(() => "acquired", { workspace, timeout: 1000 }),
      "acquired"
    )
  } finally {
    child.kill()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test("launch policy overrides an inherited opposite shared-mode setting", () => {
  const session = { sessionId: "test", endpointFile: "/tmp/test" }
  assert.equal(
    agentDebugEnvironment({ COGNIA_AGENT_DEBUG_SHARED: "1" }, "/repo", {
      ...session,
      shared: false,
    }).COGNIA_AGENT_DEBUG_SHARED,
    "0"
  )
  assert.equal(
    agentDebugEnvironment({ COGNIA_AGENT_DEBUG_SHARED: "0" }, "/repo", { ...session, shared: true })
      .COGNIA_AGENT_DEBUG_SHARED,
    "1"
  )
  assert.equal(parseArgs(["launch", "--shared"]).options.shared, true)
})

test("stop authenticates without renderer evaluation and kills a wedged owned process group", async () => {
  const session = { pid: 100, healthPid: 101 }
  const calls = []
  let appAlive = true
  await shutdownTrackedSession(
    session,
    {},
    {
      workspace: "/repo",
      send: async (route) => {
        calls.push(route)
        if (route.includes("health")) return { agentDebug: true, pid: 101 }
        throw new Error("GUI thread is not responding")
      },
      alive: (pid) => pid === 101 && appAlive,
      terminate: (pid, signal) => {
        calls.push([pid, signal])
        if (signal === "SIGKILL") appAlive = false
      },
      delay: async () => {},
    }
  )
  assert.deepEqual(calls, [
    "/api/dev/agent/health?nativeOnly=true",
    "/api/dev/agent/shutdown",
    [100, "SIGTERM"],
    [100, "SIGKILL"],
  ])
})

test("stop awaits process tree cleanup before checking the launcher again", async () => {
  const calls = []
  let alive = true
  await shutdownTrackedSession(
    { pid: 100, healthPid: 101 },
    {},
    {
      send: async () => ({ agentDebug: true, pid: 101 }),
      alive: () => alive,
      terminate: async (pid) => {
        calls.push(pid)
        await new Promise((resolve) => setImmediate(resolve))
        alive = false
      },
      delay: async () => {},
    }
  )
  assert.deepEqual(calls, [100])
})

test("stop propagates an unconfirmed tree even if the launcher has exited", async () => {
  const failure = Object.assign(new Error("taskkill timed out"), {
    code: "windows_tree_unconfirmed",
  })
  let alive = true
  await assert.rejects(
    shutdownTrackedSession(
      { pid: 100, healthPid: 101 },
      {},
      {
        send: async () => ({ agentDebug: true, pid: 101 }),
        alive: () => alive,
        terminate: async () => {
          alive = false
          throw failure
        },
        delay: async () => {},
      }
    ),
    failure
  )
})

test("stop authenticates a rebuilt child even after the previous PID and launcher exited", async (t) => {
  const { workspace } = startupFixture(t)
  const endpointFile = path.join(workspace, "endpoint.json")
  const debugSession = { sessionId: "same-session", workspace, pid: 220, appInstanceId: "next" }
  const endpoint = { debugSession }
  fs.writeFileSync(endpointFile, JSON.stringify(endpoint))
  let alive = true
  const calls = []
  await shutdownTrackedSession(
    { workspace, sessionId: debugSession.sessionId, pid: 100, healthPid: 101, endpointFile },
    endpoint,
    {
      workspace,
      send: async (route) => {
        calls.push(route)
        if (route.includes("health")) return { agentDebug: true, pid: 220, debugSession }
        alive = false
      },
      alive: (pid) => pid === 220 && alive,
      terminate: () => assert.fail("must not signal an exited launcher"),
    }
  )
  assert.deepEqual(calls, ["/api/dev/agent/health?nativeOnly=true", "/api/dev/agent/shutdown"])
})

test("stop refuses foreign identity before sending shutdown or signals", async () => {
  const calls = []
  await assert.rejects(
    shutdownTrackedSession(
      { pid: 100, healthPid: 101 },
      {},
      {
        workspace: "/repo",
        send: async (route) => {
          calls.push(route)
          return { agentDebug: true, pid: 999 }
        },
        alive: () => true,
        terminate: () => assert.fail("must not signal a foreign process"),
        delay: async () => {},
      }
    ),
    /cannot validate tracked-session ownership/
  )
  assert.deepEqual(calls, ["/api/dev/agent/health?nativeOnly=true"])
})

test("detects terminal Cargo and Tauri launch failures from the log tail", () => {
  assert.match(
    detectTerminalTauriFailure(
      `error[E0277]: trait bound failed\nerror: could not compile \`cognia\` due to 2 previous errors`
    ),
    /could not compile/
  )
  assert.match(
    detectTerminalTauriFailure(
      `Error The \"beforeDevCommand\" terminated with a non-zero status code.`
    ),
    /beforeDevCommand/
  )
  assert.equal(detectTerminalTauriFailure("Compiling cognia v0.1.0"), null)
})

test("allows a Cognia cold native build to finish by default", () => {
  assert.equal(launchTimeout(), DEFAULT_LAUNCH_TIMEOUT_MS)
  assert.equal(DEFAULT_LAUNCH_TIMEOUT_MS, 1_200_000)
  assert.equal(launchTimeout("120000"), 120_000)
  assert.throws(() => launchTimeout("soon"), /positive number/)
})

test("launch uses the lean agent-debug config and checkout runtimes", () => {
  assert.deepEqual(tauriDevArgs(), [
    "tauri",
    "dev",
    "--features",
    "agent-debug",
    "--config",
    AGENT_DEBUG_TAURI_CONFIG,
  ])
  const environment = agentDebugEnvironment({ PATH: "/bin" }, "/repo")
  assert.equal(environment.COGNIA_AGENT_DEBUG, "1")
  assert.equal(environment.COGNIA_DISABLE_WEBPACK_CACHE, "1")
  assert.match(
    environment.COGNIA_PLUGIN_NODE_PATH,
    /src-tauri\/resources\/plugin-node\/bin\/node(?:\.exe)?$/
  )
  assert.equal(environment.COGNIA_MCP_SIDECAR_PATH, "/repo/sidecar/cognia-mcp.mjs")
})

test("native debug inherits all desktop preparation and the shared dev bundler", () => {
  const root = path.resolve(import.meta.dirname, "../..")
  const base = JSON.parse(fs.readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"))
  assert.match(base.build.beforeDevCommand, / && pnpm dev$/)
  for (const options of [{}, { "native-smoke": true, "no-watch": true }]) {
    const args = tauriDevArgs(options, base.build.devUrl).slice(1)
    assert.equal(resolveBeforeDevCommand(args, base, root), base.build.beforeDevCommand)
  }
  const fallback = agentDebugEnvironment({ COGNIA_DEV_BUNDLER: "webpack" }, root)
  assert.equal(fallback.COGNIA_DEV_BUNDLER, "webpack")
})

test("resolves the Rust directories config path on every desktop platform", () => {
  assert.equal(configDir("darwin", {}, "/Users/test"), "/Users/test/Library/Application Support")
  assert.equal(configDir("linux", { XDG_CONFIG_HOME: "/cfg" }, "/home/test"), "/cfg")
  assert.equal(
    configDir("win32", { APPDATA: "C:\\Users\\test\\Roaming" }, "C:\\Users\\test"),
    "C:\\Users\\test\\Roaming"
  )
  assert.equal(
    endpointFilePath("linux", { COGNIA_CLI_ENDPOINT_FILE: "/tmp/custom.json" }, "/home/test"),
    "/tmp/custom.json"
  )
})

test("accepts only loopback endpoint discovery payloads with a session token", () => {
  assert.deepEqual(
    parseEndpoint(JSON.stringify({ baseUrl: "http://127.0.0.1:4317", devToken: "a".repeat(64) })),
    {
      baseUrl: "http://127.0.0.1:4317",
      devToken: "a".repeat(64),
    }
  )
  assert.equal(
    parseEndpoint(JSON.stringify({ baseUrl: "http://0.0.0.0:4317", devToken: "a".repeat(64) })),
    null
  )
  assert.equal(parseEndpoint("not-json"), null)
})

test("parses positional action arguments and boolean flags", () => {
  assert.deepEqual(
    parseArgs(["act", "g2e3", "fill", "hello", "--window", "main", "--include-text"]),
    {
      command: "act",
      positional: ["g2e3", "fill", "hello"],
      options: { window: "main", "include-text": true },
    }
  )
  assert.throws(() => parseArgs(["snapshot", "--window"]), /missing value/)
})

test("request() carries renderer restart details from the bridge error payload", async () => {
  const endpoint = { baseUrl: "http://127.0.0.1:4317", devToken: "a".repeat(64) }
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({
        ok: false,
        code: "webview_renderer_restarted",
        error: "webview renderer restarted: the main web content process terminated",
        window: "main",
        rendererGeneration: 4,
        retryable: true,
      }),
      { status: 503 }
    )

  await assert.rejects(
    request("/api/dev/agent/evaluate", { method: "POST", body: {}, endpoint, fetchImpl }),
    (error) => {
      assert.equal(error.status, 503)
      assert.equal(error.code, "webview_renderer_restarted")
      assert.equal(error.window, "main")
      assert.equal(error.rendererGeneration, 4)
      assert.equal(error.retryable, true)
      assert.equal(isRendererRestartError(error), true)
      return true
    }
  )
})

test("CLI failures keep bridge codes and flag renderer restarts", () => {
  assert.deepEqual(RENDERER_RESTART_CODES, [
    "webview_renderer_restarted",
    "webview_renderer_restarting",
  ])

  const restart = Object.assign(new Error("webview renderer restarted"), {
    code: "webview_renderer_restarted",
    window: "main",
    rendererGeneration: 2,
  })
  const payload = cliErrorPayload(restart)
  assert.equal(payload.ok, false)
  assert.equal(payload.code, "webview_renderer_restarted")
  assert.equal(payload.window, "main")
  assert.equal(payload.rendererGeneration, 2)
  assert.equal(payload.rendererRestarted, true)
  assert.match(payload.hint, /inspect the outcome before retrying/)

  const timeout = Object.assign(new Error("timed out"), { code: "webview_eval_timeout" })
  assert.deepEqual(cliErrorPayload(timeout), {
    ok: false,
    error: "timed out",
    code: "webview_eval_timeout",
  })
  assert.deepEqual(cliErrorPayload(new Error("plain")), { ok: false, error: "plain" })
  assert.equal(isRendererRestartError(timeout), false)
})

test("request uses the supplied remaining budget instead of the fixed transport cap", async () => {
  const endpoint = { baseUrl: "http://127.0.0.1:4317", devToken: "a".repeat(64) }
  await assert.rejects(
    request("/api/dev/agent/health", {
      endpoint,
      timeout: 1,
      fetchImpl: async (_url, init) => {
        assert.equal(init.redirect, "error")
        await new Promise((resolve) => setTimeout(resolve, 20))
        if (init.signal.aborted) throw init.signal.reason
        return new Response(JSON.stringify({ ok: true }))
      },
    }),
    { name: "TimeoutError" }
  )
  assert.deepEqual(
    await request("/api/dev/agent/health", {
      endpoint,
      timeout: 30_000,
      fetchImpl: async () => new Response(JSON.stringify({ ok: true })),
    }),
    { ok: true }
  )
})

test("managed launch identity and no-watch mode survive child rebuilds", () => {
  const session = { sessionId: "managed-run", endpointFile: "/repo/.cache/run/endpoint.json" }
  const environment = agentDebugEnvironment({}, "/repo", session)
  assert.equal(environment.COGNIA_AGENT_DEBUG_SESSION_ID, session.sessionId)
  assert.equal(environment.COGNIA_AGENT_DEBUG_WORKSPACE, "/repo")
  assert.equal(environment.COGNIA_AGENT_DEBUG_ENDPOINT_FILE, session.endpointFile)
  assert.equal(tauriDevArgs({ "no-watch": true }).at(-1), "--no-watch")
  assert.deepEqual(parseArgs(["launch", "--no-watch"]).options, { "no-watch": true })
})

test("a sandboxed launch hands the app its throwaway home; other launches never inherit one", () => {
  assert.deepEqual(parseArgs(["launch", "--sandbox"]).options, { sandbox: true })
  const session = {
    sessionId: "managed-run",
    endpointFile: "/repo/.cache/run/endpoint.json",
    sandbox: "/repo/.cache/run/home",
  }
  assert.equal(
    agentDebugEnvironment({ COGNIA_AGENT_DEBUG_SANDBOX: "/elsewhere" }, "/repo", session)
      .COGNIA_AGENT_DEBUG_SANDBOX,
    "/repo/.cache/run/home"
  )
  const { sandbox: _sandbox, ...unsandboxed } = session
  assert.equal(
    "COGNIA_AGENT_DEBUG_SANDBOX" in
      agentDebugEnvironment({ COGNIA_AGENT_DEBUG_SANDBOX: "/elsewhere" }, "/repo", unsandboxed),
    false
  )
  assert.equal(
    "COGNIA_AGENT_DEBUG_SANDBOX" in
      agentDebugEnvironment({ COGNIA_AGENT_DEBUG_SANDBOX: "/elsewhere" }, "/repo"),
    false
  )
})

test("managed ownership refuses an app outside the data sandbox the launch asked for", () => {
  const identity = { sessionId: "run-a", workspace: "/repo", pid: 202, appInstanceId: "new" }
  const sandboxed = { sessionId: "run-a", workspace: "/repo", sandbox: "/repo/.cache/run/home" }
  const inSandbox = { ...identity, sandboxHome: "/repo/.cache/run/home" }
  assert.equal(
    reconcileDebugSession(
      sandboxed,
      { agentDebug: true, pid: 202, debugSession: inSandbox },
      { debugSession: inSandbox }
    ).sandbox,
    "/repo/.cache/run/home"
  )
  for (const [session, live, discovered] of [
    // Asked for a sandbox, the app reports none (a build without the support).
    [sandboxed, identity, identity],
    // A different sandbox, or discovery disagreeing with the live process.
    [sandboxed, { ...identity, sandboxHome: "/other/home" }, inSandbox],
    [sandboxed, inSandbox, identity],
    // Never asked for one, but the app is sandboxed.
    [{ sessionId: "run-a", workspace: "/repo" }, inSandbox, inSandbox],
  ]) {
    assert.throws(
      () =>
        reconcileDebugSession(
          session,
          { agentDebug: true, pid: 202, debugSession: live },
          { debugSession: discovered }
        ),
      (error) => error.code === "debug_sandbox_mismatch"
    )
  }
})

test("managed ownership accepts a rebuilt app with a new PID and instance", () => {
  const session = {
    pid: 100,
    healthPid: 101,
    appInstanceId: "old",
    sessionId: "run-a",
    workspace: "/repo",
  }
  const debugSession = { sessionId: "run-a", workspace: "/repo", pid: 202, appInstanceId: "new" }
  const updated = reconcileDebugSession(
    session,
    { agentDebug: true, pid: 202, debugSession },
    { debugSession }
  )
  assert.equal(updated.healthPid, 202)
  assert.equal(updated.appInstanceId, "new")
  assert.equal(updated.pid, 100)
  assert.equal(session.healthPid, 101)
})

test("managed ownership rejects foreign runs, workspaces and discovery/process disagreement", () => {
  const session = { sessionId: "run-a", workspace: "/repo" }
  const identity = { sessionId: "run-a", workspace: "/repo", pid: 202, appInstanceId: "new" }
  assert.throws(
    () =>
      reconcileDebugSession(
        session,
        { agentDebug: true, pid: 202, debugSession: identity },
        { debugSession: identity },
        "/other"
      ),
    /ownership/
  )
  for (const changed of [
    { sessionId: "run-b" },
    { workspace: "/other" },
    { pid: 303 },
    { appInstanceId: "other" },
  ]) {
    assert.throws(
      () =>
        reconcileDebugSession(
          session,
          { agentDebug: true, pid: 202, debugSession: identity },
          { debugSession: { ...identity, ...changed } }
        ),
      /ownership/
    )
    assert.throws(
      () =>
        reconcileDebugSession(
          session,
          { agentDebug: true, pid: 202, debugSession: { ...identity, ...changed } },
          { debugSession: identity }
        ),
      /ownership/
    )
  }
  assert.throws(
    () =>
      reconcileDebugSession(
        session,
        { agentDebug: false, pid: 202, debugSession: identity },
        { debugSession: identity }
      ),
    /agent-debug/
  )
})

test("legacy sessions retain the exact PID requirement", () => {
  const session = { healthPid: 101 }
  assert.equal(reconcileDebugSession(session, { agentDebug: true, pid: 101 }, {}), session)
  assert.throws(
    () => reconcileDebugSession(session, { agentDebug: true, pid: 202 }, {}),
    /relaunch once/
  )
})

test("CLI errors preserve document epochs and uncertain non-retryable outcomes", () => {
  const error = Object.assign(new Error("document replaced"), {
    code: "webview_document_replaced",
    window: "main",
    documentEpoch: 2,
    retryable: false,
    dispatchState: "unknown",
  })
  assert.deepEqual(cliErrorPayload(error), {
    ok: false,
    error: "document replaced",
    code: "webview_document_replaced",
    window: "main",
    documentEpoch: 2,
    retryable: false,
    dispatchState: "unknown",
  })
})
