import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { publishSmokeFile, withLifecycleLock } from "../tauri/agent-debug.mjs"

const root = fileURLToPath(new URL("../../", import.meta.url))
const script = "scripts/smoke/scheduler-tauri.mjs"

function fixture(t) {
  const cache = path.join(root, ".cache")
  fs.mkdirSync(cache, { recursive: true })
  const workspace = fs.mkdtempSync(path.join(cache, "scheduler-tauri-test-"))
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))
  for (const file of [
    script,
    "scripts/tauri/agent-debug-client.mjs",
    "scripts/tauri/agent-debug.mjs",
  ]) {
    const dest = path.join(workspace, file)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(path.join(root, file), dest)
  }
  const id = randomUUID()
  const directory = path.join(workspace, "public", `.scheduler-smoke-${id}`)
  const artifacts = path.join(workspace, ".cache/scheduler-fixes/native", id)
  const run = (mode, env) =>
    spawnSync(process.execPath, [script], {
      cwd: workspace,
      env: {
        PATH: process.env.PATH,
        SCHEDULER_SMOKE_MODE: mode,
        SCHEDULER_SMOKE_ID: id,
        ...env,
      },
      timeout: 15000,
      encoding: "utf8",
    })
  return { directory, artifacts, run, workspace, id }
}

for (const mode of ["smoke", "resume-cleanup"]) {
  test(`${mode} setup failure preserves a pre-existing public directory`, (t) => {
    const { directory, run } = fixture(t)
    fs.mkdirSync(directory, { recursive: true })
    const other = path.join(directory, "keep.txt")
    fs.writeFileSync(other, "not a fixture")
    const result = run(mode)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /ENOENT|EEXIST/)
    assert.equal(fs.readFileSync(other, "utf8"), "not a fixture")
  })
}

test("a second run cannot overwrite an earlier run's evidence", (t) => {
  const { artifacts, run } = fixture(t)
  fs.mkdirSync(artifacts, { recursive: true })
  const log = path.join(artifacts, "failure.txt")
  fs.writeFileSync(log, "first run")
  const result = run("smoke")
  assert.equal(result.status, 1, result.stderr)
  assert.equal(fs.readFileSync(log, "utf8"), "first run")
  assert.match(result.stderr, /EEXIST/)
})

test("resume cleanup without an armed run leaves no new artifacts", (t) => {
  const { artifacts, run } = fixture(t)
  const result = run("resume-cleanup")
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /ENOENT/)
  assert.equal(fs.existsSync(artifacts), false)
})

test("provider smoke requires explicit runtime settings before interacting with a profile", (t) => {
  const { run, artifacts } = fixture(t)
  const result = run("provider")
  assert.equal(result.status, 1)
  assert.match(result.stderr, /runtime proxy fields are required/)
  assert.equal(fs.existsSync(artifacts), false)
})

function resumeFixture(
  t,
  {
    sandbox = true,
    sameSession = true,
    replaced = false,
    fresh = false,
    failReceipt = false,
    verifyPin = false,
  } = {}
) {
  const { artifacts, run, workspace, id } = fixture(t)
  const url = "http://localhost:3000/cognia-native-automation-smoke.html"
  const debugSession = {
    sessionId: "current",
    appInstanceId: "app-1",
    pid: 42,
    workspace,
    ...(sandbox && { sandboxHome: path.join(workspace, ".cache/home") }),
  }
  const bundle = "export const fixture = true"
  const name = path.join(workspace, "public", `scheduler-smoke-${id}.js`)
  const evidence = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(value))
  }
  fs.mkdirSync(path.dirname(name))
  evidence(path.join(workspace, "src-tauri/tauri.conf.json"), {
    build: { devUrl: "http://localhost:3000" },
  })
  const endpointFile = path.join(workspace, ".cache/tauri-agent-debug/endpoint.json")
  evidence(endpointFile, {
    debugSession,
    baseUrl: "http://127.0.0.1:3000",
    devToken: "x".repeat(32),
  })
  evidence(path.join(workspace, ".cache/tauri-agent-debug/session.json"), {
    ...debugSession,
    sandbox: debugSession.sandboxHome,
    nativeSmoke: true,
    endpointFile,
  })
  if (fresh) {
    evidence(path.join(workspace, "tsconfig.json"), {})
    for (const [, source] of fs
      .readFileSync(path.join(root, script), "utf8")
      .matchAll(/"((?:lib|scripts|packages)\/[^"]+\.ts)"/g)) {
      const file = path.join(workspace, source)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, bundle)
    }
  } else {
    evidence(path.join(artifacts, "environment.json"), {
      runId: id,
      mode: "resume-arm",
      identity: { url },
      bundleHash: createHash("sha256").update(bundle).digest("hex"),
      debugSession: {
        ...debugSession,
        sessionId: sameSession ? "current" : "other",
        appInstanceId: replaced ? "previous" : "app-1",
      },
    })
    evidence(path.join(artifacts, "resume-arm-results.json"), {
      passed: true,
      armed: true,
      taskId: `scheduler-tauri-${id}-physical-resume`,
      generation: 32,
      database: `cognia-account-scheduler-native-smoke-${id}-encrypted-v1`,
    })
    fs.writeFileSync(path.join(artifacts, "fixture.js"), bundle)
  }
  fs.writeFileSync(
    path.join(workspace, "scripts/tauri/agent-debug-client.mjs"),
    `
    import fs from "node:fs"
    const debugSession=${JSON.stringify(debugSession)}
    globalThis.fetch = async () => Response.json({agentDebug: true, debugSession, pid:42})
    export function connectTauriPage(options) {
      if (${verifyPin} && (!options?.endpoint || options.endpoint.file || options.endpointLoader))
        throw Error("endpoint can reconnect during verification")
      return {
        endpoint: options?.endpoint ?? {debugSession, baseUrl:"http://localhost:3000"},
        setDefaultTimeout(){},
        capabilities:async()=>({apiVersion:3}),
        evaluate:async(_, args)=>{
          if(!args) return {url:${JSON.stringify(url)},tauri:true}
          if(!args.mode) return {fixtureDatabaseStillPresent:false}
          const served = fs.readFileSync("public"+args.url,"utf8")
          if(${fresh} ? !served.includes("fixture") : served !== ${JSON.stringify(bundle)}) throw Error("bad bundle")
          fs.appendFileSync("operations",args.mode+" ")
          if(args.mode==="provider"){
            const {fixture}=await import("data:text/javascript;base64,"+Buffer.from(served).toString("base64"))
            const sdk=await fixture()
            return JSON.stringify({passed:sdk.name==="local-sdk"})
          }
          if(args.mode==="resume-arm") {
            if(${failReceipt}) {
              const partial = fs.writeFileSync
              for(const [target,key] of [[fs,"writeFileSync"], [fs.promises,"writeFile"]]) {
                const write=target[key]
                target[key]=(dest,...rest)=>{
                  if(String(dest).includes("resume-arm-results.json")) {
                    partial(dest,"{")
                    throw Object.assign(new Error("simulated ENOSPC"),{code:"ENOSPC"})
                  }
                  return write.call(target,dest,...rest)
                }
              }
            }
            return JSON.stringify({passed:true,armed:true,generation:32,taskId:"scheduler-tauri-${id}-physical-resume",database:"cognia-account-scheduler-native-smoke-${id}-encrypted-v1"})
          }
          return JSON.stringify({passed:true,cleaned:true,recovery:args.recovery})
        },
        consoleMessages:()=>[],networkEvents:()=>[],nativeLogs:()=>[],screenshot:()=>{}
      }
    }
  `
  )
  return {
    run: (mode = "resume-cleanup", env) => run(mode, env),
    name,
    artifacts,
    workspace,
    bundle,
  }
}

test("a public name collision keeps the previous script intact", (t) => {
  const { run, name } = resumeFixture(t)
  fs.writeFileSync(name, "unrelated")
  const result = run()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /EEXIST/)
  assert.equal(fs.readFileSync(name, "utf8"), "unrelated")
})

test("cleanup does not touch another session's renderer or diagnostics", (t) => {
  const { run, name, artifacts } = resumeFixture(t, { sameSession: false })
  const previous = path.join(artifacts, "diagnostics.json")
  fs.writeFileSync(previous, "previous")
  const result = run()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /original Tauri session/)
  assert.equal(fs.existsSync(name), false)
  assert.equal(fs.readFileSync(previous, "utf8"), "previous")
})

test("automatic smoke cannot hide or collect an unsandboxed development window", (t) => {
  const { run, name, artifacts } = resumeFixture(t, { sandbox: false })
  const result = run()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /sandbox/)
  assert.equal(fs.existsSync(name), false)
  assert.equal(fs.existsSync(path.join(artifacts, "diagnostics.json")), false)
})

for (const replaced of [true, false]) {
  test(`cleanup binds its receipt to the original process (replaced=${replaced})`, (t) => {
    const { run, name, artifacts } = resumeFixture(t, { replaced })
    const previous = path.join(artifacts, "diagnostics.json")
    fs.writeFileSync(previous, "arm")
    const result = run()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(fs.existsSync(name), false)
    const { recovery } = JSON.parse(result.stdout)
    assert.equal(recovery.generation, 32)
    assert.equal(recovery.sameProcess, !replaced)
    assert.equal(fs.readFileSync(previous, "utf8"), "arm")
  })
}

test("resume does not follow endpoint discovery across app instances", (t) => {
  const { run } = resumeFixture(t, { verifyPin: true })
  const result = run()
  assert.equal(result.status, 0, result.stderr)
})

test("a truncated arm receipt does not block cleanup in the original renderer", (t) => {
  const { run, artifacts } = resumeFixture(t)
  fs.writeFileSync(path.join(artifacts, "resume-arm-results.json"), "{")
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).recovery, { sameProcess: true })
})

test("failed arm receipt storage revokes the live fixture without leaving partial evidence", (t) => {
  const { run, artifacts, workspace, name } = resumeFixture(t, { fresh: true, failReceipt: true })
  const result = run("resume-arm")
  assert.equal(result.status, 1)
  assert.match(result.stderr, /simulated ENOSPC/)
  assert.equal(
    fs.readFileSync(path.join(workspace, "operations"), "utf8"),
    "resume-arm resume-cleanup "
  )
  assert.equal(fs.existsSync(path.join(artifacts, "resume-arm-results.json")), false)
  assert.equal(fs.existsSync(name), false)
})

test("a refused session never prepares the fixture", (t) => {
  const { run, artifacts } = resumeFixture(t, { fresh: true, sandbox: false })
  const result = run("resume-arm")
  assert.equal(result.status, 1)
  assert.match(result.stderr, /sandbox/)
  assert.equal(fs.existsSync(path.join(artifacts, "fixture.js")), false)
})

test("concurrent resume cleanup cannot reclaim a publication while its owner is being checked", async (t) => {
  const { run, artifacts, name, bundle, workspace } = resumeFixture(t)
  const { owner } = publishSmokeFile(name, Buffer.from(bundle))
  const pid = spawnSync(process.execPath, ["-e", ""]).pid
  const receipt = path.join(artifacts, "publication.json")
  fs.writeFileSync(receipt, JSON.stringify({ pid, owner }))
  const result = await withLifecycleLock(() => run(), { workspace: artifacts })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /another workspace lifecycle operation holds the mutex/)
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt, "utf8")), { pid, owner })
  assert.equal(fs.readFileSync(name, "utf8"), bundle)
  assert.equal(fs.existsSync(path.join(workspace, "operations")), false)
  const resumed = run()
  assert.equal(resumed.status, 0, resumed.stderr)
  assert.equal(fs.existsSync(name), false)
  assert.equal(fs.existsSync(receipt), false)
})

for (const state of ["crashed", "live", "replaced"]) {
  test(`resume cleanup handles a ${state} public script`, (t) => {
    const { run, artifacts, name, bundle } = resumeFixture(t)
    const { owner } = publishSmokeFile(name, Buffer.from(bundle))
    const pid = state === "live" ? process.pid : spawnSync(process.execPath, ["-e", ""]).pid
    fs.writeFileSync(path.join(artifacts, "publication.json"), JSON.stringify({ pid, owner }))
    if (state === "replaced") {
      fs.renameSync(name, name + ".old")
      fs.writeFileSync(name, bundle)
    }
    const result = run()
    if (state === "crashed") {
      assert.equal(result.status, 0, result.stderr)
      assert.equal(fs.existsSync(name), false)
    } else {
      assert.equal(result.status, 1)
      assert.match(result.stderr, /EEXIST/)
      assert.equal(fs.readFileSync(name, "utf8"), bundle)
    }
  })
}

test("the provider fixture resolves the lazy AI SDK import in a standalone document", (t) => {
  const { run, workspace, artifacts } = resumeFixture(t, { fresh: true })
  fs.writeFileSync(
    path.join(workspace, "scripts/smoke/fixtures/scheduler-tauri.ts"),
    'export const fixture = () => import("ai")'
  )
  fs.writeFileSync(
    path.join(workspace, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { paths: { ai: ["./sdk.ts"] } } })
  )
  fs.writeFileSync(path.join(workspace, "sdk.ts"), 'export const name = "local-sdk"')
  const result = run("provider", {
    SCHEDULER_PROVIDER_BASE_URL: "https://fixture.invalid/v1",
    SCHEDULER_PROVIDER_MODEL: "synthetic-chat",
    SCHEDULER_PROVIDER_API_KEY: "synthetic-key",
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).passed, true)
  for (const file of ["fixture.js", "provider-results.json", "environment.json"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(artifacts, file), "utf8"), /synthetic-key/)
  }
})
