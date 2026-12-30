/** Run actual scheduler sources in the real Tauri webview with a private fixture DB. */
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createHash, randomUUID } from "node:crypto"
import { build } from "esbuild"
import { connectTauriPage } from "../tauri/agent-debug-client.mjs"
import {
  loadEndpoint,
  nativeSmokeUrl,
  publishSmokeFile,
  reconcileDebugSession,
  request,
  withLifecycleLock,
  writePrivateJson,
} from "../tauri/agent-debug.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const mode = process.env.SCHEDULER_SMOKE_MODE ?? "smoke"
if (!["smoke", "provider", "resume-arm", "resume-read", "resume-cleanup"].includes(mode))
  throw new Error("Unknown scheduler smoke mode")
const proxyFields = [
  "SCHEDULER_PROVIDER_BASE_URL",
  "SCHEDULER_PROVIDER_MODEL",
  "SCHEDULER_PROVIDER_API_KEY",
]
let providerConfig
if (mode === "provider") {
  if (!proxyFields.every((key) => process.env[key]?.trim()))
    throw new Error("All runtime proxy fields are required")
  const base = new URL(process.env.SCHEDULER_PROVIDER_BASE_URL)
  if (
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new Error("Invalid runtime proxy URL")
  providerConfig = {
    provider: "openai",
    model: process.env.SCHEDULER_PROVIDER_MODEL,
    baseURL: base.href.replace(/\/$/, ""),
    apiKey: process.env.SCHEDULER_PROVIDER_API_KEY,
    apiFlavor: "chat",
  }
}
const runId = process.env.SCHEDULER_SMOKE_ID ?? randomUUID()
if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error("Invalid fixture run id")
const retained = ["resume-arm", "resume-read"].includes(mode)
const reuse = ["resume-read", "resume-cleanup"].includes(mode)
const artifactDir = path.join(root, ".cache/scheduler-fixes/native", runId)
const publicName = `scheduler-smoke-${runId}.js`
const bundlePath = path.join(artifactDir, "fixture.js")
const environmentPath = path.join(artifactDir, "environment.json")
const previous = reuse ? JSON.parse(await fs.readFile(environmentPath, "utf8")) : undefined
if (reuse && (previous?.mode !== "resume-arm" || previous.runId !== runId))
  throw new Error("Resume requires the original arm run")
const sourcePaths = [
  "lib/scheduler/task-scheduler.ts",
  "lib/scheduler/scheduler-db.ts",
  "lib/scheduler/pending-starts.ts",
  "lib/scheduler/runtime-policy.ts",
  "lib/scheduler/im-push-orphans.ts",
  "scripts/tauri/agent-debug.mjs",
  "scripts/tauri/agent-debug-client.mjs",
  "lib/scheduler/daemon-bridge.ts",
  "lib/scheduler/errors.ts",
  "lib/scheduler/timing/rust-daemon-driver.ts",
  "scripts/smoke/fixtures/scheduler-tauri.ts",
  "scripts/smoke/scheduler-tauri.mjs",
  "lib/db/schema.ts",
  "lib/scheduler/write-authority.ts",
  "lib/scheduler/notification-integration.ts",
  "lib/scheduler/event-integration.ts",
  "lib/scheduler/task-completion-linkage.ts",
  "lib/scheduler/task-workspace-binding.ts",
  "lib/scheduler/connection-task-orphans.ts",
  "lib/scheduler/executor-owners.ts",
  "lib/plugin/messaging/hooks-system.ts",
  "lib/scheduler/occurrence.ts",
  "lib/scheduler/promoted-wake.ts",
  "lib/network/platform-streaming-fetch.ts",
  ...(mode === "provider" ? ["lib/twin/distill/llm.ts", "packages/redact/src/index.ts"] : []),
]
async function sourceHashes() {
  return Object.fromEntries(
    await Promise.all(
      sourcePaths.map(async (file) => [
        file,
        createHash("sha256")
          .update(await fs.readFile(path.join(root, file)))
          .digest("hex"),
      ])
    )
  )
}
if (!reuse) {
  await fs.mkdir(path.dirname(artifactDir), { recursive: true })
  await fs.mkdir(artifactDir)
}
const fixtureImports = new Set([
  "./task-scheduler",
  "./task-workspace-binding",
  "./connection-task-orphans",
  "./task-completion-linkage",
  "./trigger-bridge",
  "./trigger-subscriptions",
  "./project-scope",
  "@/lib/db/project-scope",
  "@/lib/db/settings",
  "@/lib/db/schema",
  "@/lib/db/loops",
  "@/lib/db/outbound-jobs",
  "@/lib/remote-host/liveness",
  "@/lib/platform/detect",
  ...(mode === "provider" ? ["@/lib/twin/distill/llm", "@cognia/redact", "ai"] : []),
])
const sharedShell = process.env.SCHEDULER_SMOKE_SHARED === "1"
const evidenceDir = reuse ? await fs.mkdtemp(path.join(artifactDir, mode + "-")) : artifactDir
let page
let unpublish
async function captureDiagnostics() {
  if (mode === "provider" || sharedShell) return
  const captures = [
    ["console.json", () => page.consoleMessages()],
    ["network.json", () => page.networkEvents()],
    ["native.log", () => page.nativeLogs({ lines: 200 })],
    ["tauri.png", () => page.screenshot({ path: path.join(evidenceDir, "tauri.png") })],
  ]
  const outcomes = await Promise.allSettled(
    captures.map(async ([name, read]) => {
      const value = await read()
      if (name !== "tauri.png")
        await fs.writeFile(path.join(evidenceDir, name), JSON.stringify(value, null, 2))
    })
  )
  await fs.writeFile(
    path.join(evidenceDir, "diagnostics.json"),
    JSON.stringify(
      outcomes.map((outcome, index) => ({
        artifact: captures[index][0],
        status: outcome.status,
        ...(outcome.status === "rejected" ? { error: String(outcome.reason) } : {}),
      })),
      null,
      2
    )
  )
}
try {
  const session = JSON.parse(
    await fs.readFile(path.join(root, ".cache/tauri-agent-debug/session.json"), "utf8")
  )
  if (!session.sessionId || session.workspace !== root || session.shared)
    throw new Error("The smoke requires the local workspace's managed Tauri session")
  if (!sharedShell && (!session.sandbox || !session.nativeSmoke))
    throw new Error("Use --sandbox --native-smoke for isolated scheduler verification")
  if (!session.endpointFile || !path.isAbsolute(session.endpointFile))
    throw new Error("Missing managed Tauri endpoint file")
  const { baseUrl, devToken, debugSession } = loadEndpoint(session.endpointFile)
  const endpoint = { baseUrl, devToken, debugSession }
  const health = await request("/api/dev/agent/health", { endpoint })
  reconcileDebugSession(session, health, endpoint, root)
  if (health.sharedMode)
    throw new Error("Shared Tauri endpoints do not support scheduler verification")
  if (
    reuse &&
    (previous.debugSession.sessionId !== debugSession.sessionId ||
      previous.debugSession.sandboxHome !== debugSession.sandboxHome)
  )
    throw new Error("Resume requires the original Tauri session")
  const candidate = connectTauriPage({ endpoint })
  candidate.setDefaultTimeout(mode === "provider" ? 120000 : 60000)
  const capabilities = await candidate.capabilities()
  const identity = await candidate.evaluate(() => ({
    url: location.origin + location.pathname,
    tauri: !!window.__TAURI_INTERNALS__,
  }))
  const config = JSON.parse(await fs.readFile(path.join(root, "src-tauri/tauri.conf.json"), "utf8"))
  const smokeUrl = nativeSmokeUrl(config.build.devUrl)
  if (
    !identity.tauri ||
    capabilities.apiVersion !== 3 ||
    new URL(identity.url).origin !== new URL(smokeUrl).origin ||
    (!sharedShell && identity.url !== smokeUrl) ||
    (reuse && previous.identity.url !== identity.url)
  )
    throw new Error("The managed Tauri verification document is not active")
  const sources = mode === "resume-cleanup" ? null : await sourceHashes()
  if (
    mode === "resume-read" &&
    JSON.stringify(sources) !==
      JSON.stringify(JSON.parse(await fs.readFile(path.join(artifactDir, "sources.json"), "utf8")))
  )
    throw new Error("Armed fixture sources changed")
  if (!reuse) {
    await build({
      entryPoints: [path.join(root, "scripts/smoke/fixtures/scheduler-tauri.ts")],
      outfile: bundlePath,
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "safari17",
      tsconfig: path.join(root, "tsconfig.json"),
      logLevel: "warning",
      define: {
        __SCHEDULER_SMOKE_ID__: JSON.stringify(runId),
        "process.env.NODE_ENV": JSON.stringify("test"),
        "process.env": "{}",
      },
      plugins: [
        {
          name: "scheduler-smoke-imports",
          setup(builder) {
            builder.onResolve({ filter: /.*/ }, (args) => {
              if (
                args.kind === "dynamic-import" &&
                !args.path.startsWith("@tauri-apps/") &&
                !args.path.startsWith("@ai-sdk/") &&
                !args.path.endsWith("/workflow-nodes") &&
                !fixtureImports.has(args.path)
              )
                return { path: args.path, external: true }
            })
          },
        },
      ],
    })
    if (JSON.stringify(sources) !== JSON.stringify(await sourceHashes()))
      throw new Error(
        "Scheduler sources changed during bundling; refusing mixed verification evidence"
      )
    await fs.writeFile(path.join(artifactDir, "sources.json"), JSON.stringify(sources, null, 2))
  }
  const bundle = await fs.readFile(bundlePath)
  const bundleHash = createHash("sha256").update(bundle).digest("hex")
  if (reuse && previous.bundleHash !== bundleHash) throw new Error("Armed fixture bundle changed")
  let recovery
  if (mode === "resume-cleanup") {
    const sameProcess = previous.debugSession.appInstanceId === debugSession.appInstanceId
    recovery = { sameProcess }
    try {
      const arm = JSON.parse(
        await fs.readFile(path.join(artifactDir, "resume-arm-results.json"), "utf8")
      )
      if (arm?.passed && arm.armed)
        recovery = {
          taskId: arm.taskId,
          database: arm.database,
          generation: arm.generation,
          sameProcess,
        }
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error
    }
  }
  page = candidate
  unpublish = await withLifecycleLock(
    () =>
      publishSmokeFile(
        path.join(root, "public", publicName),
        bundle,
        path.join(artifactDir, "publication.json")
      ).release,
    { workspace: artifactDir, timeout: 1000 }
  )
  if (!reuse)
    writePrivateJson(
      environmentPath,
      { runId, mode, bundleHash, identity, capabilities, debugSession },
      { exclusive: true }
    )
  const runFixture = async (operation, receipt) =>
    JSON.parse(
      await page.evaluate(
        async ({ url, mode, sharedShell, providerConfig, recovery, expectedUrl }) => {
          let moduleResponse
          let phase = "module-fetch"
          try {
            if (location.origin + location.pathname !== expectedUrl)
              throw new Error("The verification document changed")
            const response = await fetch(url)
            phase = "module-body"
            const body = await response.text()
            moduleResponse = {
              status: response.status,
              type: response.headers.get("content-type"),
              bytes: body.length,
            }
            if (!response.ok) throw new Error(`Native fixture request failed (${response.status})`)
            phase = "module-import"
            const fixture = await import(url)
            const run = {
              smoke: () => fixture.runSchedulerNativeSmoke({ sharedShell }),
              provider: () => fixture.runSchedulerProviderSmoke(providerConfig),
              "resume-arm": fixture.armSchedulerResumeSmoke,
              "resume-read": fixture.readSchedulerResumeSmoke,
              "resume-cleanup": () => fixture.cleanupSchedulerResumeSmoke(recovery),
            }[mode]
            phase = "fixture-execution"
            return JSON.stringify(await run())
          } catch (error) {
            return JSON.stringify({
              passed: false,
              error:
                mode === "provider" ? "Provider fixture failed before completion" : String(error),
              ...(mode === "provider" ? {} : { stack: error?.stack }),
              moduleResponse,
              phase,
              errorType: error?.name,
            })
          }
        },
        {
          url: `/${publicName}`,
          mode: operation,
          sharedShell,
          recovery: receipt,
          expectedUrl: identity.url,
          providerConfig,
        },
        { timeout: mode === "provider" ? 120000 : 60000 }
      )
    )
  const result = await runFixture(mode, recovery)
  if (!retained && result.database) {
    const cleanup = await page.evaluate(
      async ({ database }) => ({
        fixtureDatabaseStillPresent: (await indexedDB.databases()).some(
          (entry) => entry.name === database
        ),
      }),
      { database: result.database }
    )
    await fs.writeFile(path.join(evidenceDir, "cleanup.json"), JSON.stringify(cleanup, null, 2))
    if (cleanup.fixtureDatabaseStillPresent) {
      result.passed = false
      result.error = "Fixture database was not removed"
    }
  }
  try {
    writePrivateJson(
      path.join(evidenceDir, mode === "smoke" ? "results.json" : `${mode}-results.json`),
      result,
      { exclusive: true }
    )
  } catch (error) {
    if (mode === "resume-arm" && result.armed) {
      const revoked = await runFixture("resume-cleanup", {
        taskId: result.taskId,
        database: result.database,
        generation: result.generation,
        sameProcess: true,
      })
      if (!revoked.cleaned)
        throw new AggregateError(
          [error, new Error(revoked.error)],
          "Could not persist or revoke the resume alarm"
        )
    }
    throw error
  }
  if (mode !== "provider") await captureDiagnostics()
  process.stdout.write(JSON.stringify({ artifactDir: evidenceDir, ...result }, null, 2) + "\n")
  if (!result.passed) process.exitCode = 1
} catch (error) {
  await fs.writeFile(
    path.join(evidenceDir, reuse ? `${mode}-failure.txt` : "failure.txt"),
    mode === "provider"
      ? "Provider fixture infrastructure failed; reconcile persisted outcome before retrying"
      : error.stack || String(error)
  )
  if (page) await captureDiagnostics().catch(() => undefined)
  if (mode === "provider")
    throw new Error("Provider fixture infrastructure failed; see sanitized artifact status")
  throw error
} finally {
  unpublish?.()
}
