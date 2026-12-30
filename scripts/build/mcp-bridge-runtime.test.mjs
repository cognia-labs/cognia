import assert from "node:assert/strict"
import { test } from "node:test"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import * as esbuild from "esbuild"

import { HOST_BRIDGED_IMPORTS } from "./lib/mcp-host-bridge.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const runtimeEntry = path.join(repoRoot, "scripts", "build", "mcp-bridge-runtime.ts")

async function loadRuntimeWithProxyProbe() {
  const result = await esbuild.build({
    entryPoints: [runtimeEntry],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node26",
    write: false,
    plugins: [
      {
        name: "mcp-proxy-probe",
        setup(build) {
          build.onResolve(
            { filter: /^@\/lib\/external-bridge\/orchestration-proxy-client$/ },
            () => ({ path: "proxy-probe", namespace: "mcp-proxy-probe" })
          )
          build.onLoad({ filter: /.*/, namespace: "mcp-proxy-probe" }, () => ({
            contents: `
              const record = (channel) => async (command, input, signal) => {
                globalThis.__mcpProxyCalls.push({ channel, command, input, ...(signal ? { signal } : {}) })
                return globalThis.__mcpProxyResult
              }
              export const proxyToHost = record("host")
              export const proxyToRenderer = record("renderer")
            `,
            loader: "js",
          }))
        },
      },
    ],
  })
  const source = Buffer.from(result.outputFiles[0].contents).toString("base64")
  return import(`data:text/javascript;base64,${source}#${Date.now()}`)
}

test("renderer-owned task wrappers preserve command, payload, and failure envelopes", async () => {
  globalThis.__mcpProxyCalls = []
  globalThis.__mcpProxyResult = { ok: false, error: "desktop renderer unavailable" }
  const runtime = await loadRuntimeWithProxyProbe()

  const calls = [
    [runtime.scheduleTask, "schedule_task", { sessionId: "s1", prompt: "run", intervalMs: 60_000 }],
    [runtime.listScheduledTasks, "list_scheduled_tasks", { sessionId: "s1" }],
    [runtime.cancelScheduledTask, "cancel_scheduled_task", { sessionId: "s1", taskId: "t1" }],
    [runtime.spawnTask, "spawn_task", { parentSessionId: "s1", title: "Investigate" }],
    [runtime.browserTool, "browser_tool", { clientId: "c1", toolName: "browser_snapshot" }],
    [runtime.workspaceTool, "workspace_tool", { clientId: "c1", tool: "workspace_roots", args: {} }],
    [
      runtime.retrievalTool,
      "retrieval_tool",
      { caller: "mcp:c1", tool: "retrieval_search", args: { query: "q" }, granted: ["code"], notGranted: [] },
    ],
  ]

  for (const [wrapper, command, input] of calls) {
    await assert.doesNotReject(async () => {
      assert.deepEqual(await wrapper(input), globalThis.__mcpProxyResult)
    })
    assert.deepEqual(globalThis.__mcpProxyCalls.at(-1), {
      channel: "renderer",
      command,
      input,
    })
  }

  delete globalThis.__mcpProxyCalls
  delete globalThis.__mcpProxyResult
})

test("usage and tracker wrappers forward their arguments to the host", async () => {
  globalThis.__mcpProxyCalls = []
  globalThis.__mcpProxyResult = { ok: true, items: [] }
  const runtime = await loadRuntimeWithProxyProbe()
  try {
    for (const command of [
      "usageQuery", "sessionHealth", "optimizationFindings",
      "issuesList", "issuesGet", "issuesCreate", "issuesUpdate", "issuesComment",
    ]) {
      const input = { ref: "TASK-1", period: "7d" }
      assert.deepEqual(await runtime[command](input), globalThis.__mcpProxyResult)
      assert.deepEqual(globalThis.__mcpProxyCalls.at(-1), {
        channel: "host", command, input: { arguments: [input] },
      })
    }
  } finally {
    delete globalThis.__mcpProxyCalls
    delete globalThis.__mcpProxyResult
  }
})

// The host bridge plugin points every import of these modules at this shim
// (scripts/build/lib/mcp-host-bridge.mjs), so a value import the shim does not
// export breaks the sidecar and CLI bundles at build time.
function valueImports(source, specifier) {
  const names = []
  const pattern = new RegExp(
    String.raw`import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']` +
      specifier.replaceAll("/", "\\/") +
      `["']`,
    "g"
  )
  for (const match of source.matchAll(pattern)) {
    if (match[1]) continue
    for (const raw of match[2].split(",")) {
      const name = raw.trim()
      if (!name || name.startsWith("type ")) continue
      names.push(name.split(/\s+as\s+/)[0].trim())
    }
  }
  return names
}

function sourceFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(full))
    else if (/\.(ts|tsx|mjs)$/.test(entry.name) && !/\.(test|stories)\./.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

/** A relative specifier is only the bridged module beside lib/external-bridge's own files. */
function bridgedSpecifiers(file) {
  const inBridge = path
    .relative(path.join(repoRoot, "lib", "external-bridge"), file)
    .split(path.sep)[0]
  return [...HOST_BRIDGED_IMPORTS].filter((specifier) => specifier.startsWith("@/") || inBridge !== "..")
}

test("the shim exports every value lib/ and sidecar/ import from a bridged module", async () => {
  const runtime = await loadRuntimeWithProxyProbe()
  const missing = []
  const seen = new Set()
  for (const file of [...sourceFiles(path.join(repoRoot, "lib")), ...sourceFiles(path.join(repoRoot, "sidecar"))]) {
    const source = readFileSync(file, "utf8")
    for (const specifier of bridgedSpecifiers(file)) {
      if (!source.includes(specifier)) continue
      for (const name of valueImports(source, specifier)) {
        seen.add(specifier)
        if (runtime[name] === undefined) {
          missing.push(`${name} (${specifier}, ${path.relative(repoRoot, file)})`)
        }
      }
    }
  }
  assert.deepEqual(missing, [])
  // A specifier nothing imports any more would leave its shim unchecked.
  assert.deepEqual([...HOST_BRIDGED_IMPORTS].filter((specifier) => !seen.has(specifier)), [])
})

test("a client's cancel reaches the request the shim sent", async () => {
  globalThis.__mcpProxyCalls = []
  globalThis.__mcpProxyResult = { ok: true }
  const runtime = await loadRuntimeWithProxyProbe()
  const controller = new AbortController()
  try {
    const request = runtime.captureScheduleRequest(controller.signal)
    await runtime.scheduleTask({ sessionId: "s1" }, request)
    await runtime.listScheduledTasks({ sessionId: "s1" }, request)
    await runtime.cancelScheduledTask({ sessionId: "s1", taskId: "t1" }, request)
    for (const call of globalThis.__mcpProxyCalls) assert.equal(call.signal, controller.signal)

    // The signal ends the request; it is not an argument the host could read.
    for (const command of ["agentDispatch", "teamRun", "planRun"]) {
      await runtime[command]({ prompt: "go" }, controller.signal)
      assert.deepEqual(globalThis.__mcpProxyCalls.at(-1), {
        channel: "host", command, input: { arguments: [{ prompt: "go" }] }, signal: controller.signal,
      })
    }

    request.assertCurrent()
    controller.abort()
    assert.throws(() => request.assertCurrent(), { name: "AbortError" })
    assert.doesNotThrow(() => runtime.captureScheduleRequest().assertCurrent())
  } finally {
    delete globalThis.__mcpProxyCalls
    delete globalThis.__mcpProxyResult
  }
})

test("Prompt Center owner calls forward to the host", async () => {
  globalThis.__mcpProxyCalls = []
  globalThis.__mcpProxyResult = { ok: true }
  const runtime = await loadRuntimeWithProxyProbe()
  try {
    for (const command of [
      "listResolvedCharacters", "listCharacterVariants", "createCharacterVariant", "duplicateSkill",
    ]) {
      await runtime[command]("id-1")
      assert.deepEqual(globalThis.__mcpProxyCalls.at(-1), {
        channel: "host", command, input: { arguments: ["id-1"] },
      })
    }
  } finally {
    delete globalThis.__mcpProxyCalls
    delete globalThis.__mcpProxyResult
  }
})
