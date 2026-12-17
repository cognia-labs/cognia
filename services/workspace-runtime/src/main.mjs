/**
 * Container/remote entrypoint that configures the network policy, browser service, agent supervisor,
 * and HTTP/WebSocket workspace runtime server.
 */

import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { chromium, devices } from "playwright-core"

import { readAgentBundle, withBundlePath } from "./agent-commands.mjs"
import { RemoteChromiumService } from "./browser-service.mjs"
import { WorkspaceFileBridge } from "./file-bridge.mjs"
import { RuntimeEventJournal, createRuntimeServer } from "./runtime-server.mjs"
import { AgentSupervisor } from "./supervisor.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const workspaceRoot = path.resolve(process.env.COGNIA_WORKSPACE_ROOT ?? "/workspace")
const profilesRoot = path.resolve(process.env.COGNIA_BROWSER_PROFILES_ROOT ?? "/profiles")
const overlayPath = path.resolve(
  process.env.COGNIA_BROWSER_OVERLAY_PATH ?? path.join(here, "overlay.injected.js")
)
const secret = process.env.COGNIA_WORKSPACE_RUNTIME_SECRET ?? ""
const port = Number(process.env.COGNIA_WORKSPACE_RUNTIME_PORT ?? 27910)
const host = process.env.COGNIA_WORKSPACE_RUNTIME_HOST ?? "0.0.0.0"

function positiveInteger(name, fallback) {
  const raw = process.env[name]
  if (raw == null || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error(`${name} must be a positive integer`)
  return value
}

function nonNegativeInteger(name, fallback) {
  const raw = process.env[name]
  if (raw == null || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error(`${name} must be a non-negative integer`)
  return value
}

if (secret.length < 32) throw new Error("COGNIA_WORKSPACE_RUNTIME_SECRET must be at least 32 chars")

const overlayScript = await fs.readFile(overlayPath, "utf8")
const automationCorePath = path.join(path.dirname(overlayPath), "automation-core.injected.js")
const automationCoreScript = await fs.readFile(automationCorePath, "utf8").catch(() => "")
const fileBridge = new WorkspaceFileBridge({ workspaceRoot })
const eventJournal = new RuntimeEventJournal()
const warmPoolSize = nonNegativeInteger("COGNIA_BROWSER_WARM_POOL_SIZE", 0)
const browserService = new RemoteChromiumService({
  chromium,
  overlayScript,
  automationCoreScript,
  workspaceRoot,
  profilesRoot,
  fileBridge,
  devices,
  onEvent: (event) => eventJournal.publish(event),
  maxSessions: positiveInteger("COGNIA_BROWSER_MAX_SESSIONS", 3),
  maxPages: positiveInteger("COGNIA_BROWSER_MAX_PAGES", 8),
  idleTimeoutMs: positiveInteger("COGNIA_BROWSER_IDLE_TIMEOUT_MS", 30 * 60 * 1000),
  maxLifetimeMs: positiveInteger("COGNIA_BROWSER_MAX_LIFETIME_MS", 8 * 60 * 60 * 1000),
  warmPoolSize,
  warmPoolTtlMs: positiveInteger("COGNIA_BROWSER_WARM_POOL_TTL_MS", 5 * 60 * 1000),
})
// The agent bundle a deployment staged into /cognia, if any: its CLIs go
// first on the agents' PATH, and health reports what it offers.
const agentBundle = await readAgentBundle()
const supervisor = new AgentSupervisor({
  workspaceRoot,
  hostEnv: { ...process.env, PATH: withBundlePath(agentBundle, process.env.PATH) },
  onEvent: (event) => eventJournal.publish(event),
})
const runtime = createRuntimeServer({
  secret,
  browserService,
  supervisor,
  agentBundle,
  eventJournal,
})
const address = await runtime.listen(port, host)
if (warmPoolSize > 0) {
  void browserService.prewarmDefault().catch(() => undefined)
}
process.stdout.write(`${JSON.stringify({ type: "ready", address })}\n`)

let closing = false
async function shutdown() {
  if (closing) return
  closing = true
  await runtime.close()
}
process.on("SIGTERM", () => void shutdown())
process.on("SIGINT", () => void shutdown())
