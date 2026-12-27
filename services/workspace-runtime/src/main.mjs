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
import { resolveMemberRuntimePartition } from "./member-partition.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const shared = /^(multi[-_]?tenant|cloud)$/i.test((process.env.COGNIA_DEPLOYMENT_MODE ?? "").trim())
const baseDir = process.env.COGNIA_WORKSPACE_PARTITIONS_DIR
if (shared && (!baseDir || !path.isAbsolute(baseDir))) {
  throw new Error("a private runtime requires an absolute partitions directory")
}
const partition = shared
  ? resolveMemberRuntimePartition({
      baseDir,
      orgId: process.env.COGNIA_COLLAB_ORG_ID,
      memberId: process.env.COGNIA_MEMBER_ID,
      workspaceId: process.env.COGNIA_WORKSPACE_ID,
      sessionGeneration: Number(process.env.COGNIA_MEMBER_GENERATION),
    })
  : null
const workspaceRoot = partition
  ? path.join(partition.rootDir, "workspace")
  : path.resolve(process.env.COGNIA_WORKSPACE_ROOT ?? "/workspace")
const profilesRoot =
  partition?.profileDir ?? path.resolve(process.env.COGNIA_BROWSER_PROFILES_ROOT ?? "/profiles")

// A directory, a bind of a subtree and a free-space check cannot establish
// hard limits. Only admit a whole fixed-size filesystem with a fixed inode
// table. The operator reserves the root and identifies this generation.
async function requireMemberDisk(baseDir, partition) {
  const org = await fs.lstat(path.join(baseDir, partition.orgId)).catch((err) => {
    if (err.code !== "ENOENT") throw err
    return null
  })
  if (org && !org.isDirectory()) throw new Error("unsafe member directory")
  const missing = "dedicated member filesystem required"
  if (process.platform !== "linux" || baseDir === "/" || /[\s\\]/.test(baseDir)) {
    throw new Error(missing)
  }
  const mounts = (await fs.readFile("/proc/self/mountinfo", "utf8"))
    .trim()
    .split("\n")
    .map((line) => line.split(" "))
  const mount = mounts.find((fields) => fields[4] === baseDir)
  if (
    !mount ||
    mount[3] !== "/" ||
    mount[mount.indexOf("-") + 1] !== "ext4" ||
    !mount[5].split(",").includes("rw") ||
    mounts.some(
      (other) =>
        other !== mount &&
        (other[2] === mount[2] || other[4] === baseDir || other[4].startsWith(baseDir + "/"))
    )
  )
    throw new Error(missing)
  const disk = await fs.statfs(baseDir, { bigint: true })
  const bytes = BigInt(positiveInteger("COGNIA_PERSON_WORKSPACE_MAX_BYTES", 5 * 1024 ** 3))
  const inodes = BigInt(positiveInteger("COGNIA_WORKSPACE_RUNTIME_MAX_INODES", 131072))
  if (disk.bsize <= 0n || disk.blocks <= 0n || disk.blocks * disk.bsize > bytes) {
    throw new Error("member disk exceeds byte limit")
  }
  if (disk.files <= 0n || disk.files > inodes) throw new Error("member disk exceeds inode limit")
  const root = await fs.lstat(baseDir)
  const marker = path.join(baseDir, ".cognia-runtime-owner")
  const owner = await fs.lstat(marker)
  if (
    process.getuid() !== 10001 ||
    root.uid !== 0 ||
    (root.mode & 0o022) !== 0 ||
    !owner.isFile() ||
    owner.uid !== 0 ||
    (owner.mode & 0o022) !== 0 ||
    owner.nlink !== 1 ||
    owner.size > 128 ||
    (await fs.readFile(marker, "utf8")) !== partition.partitionKey + "\n"
  )
    throw new Error("member disk owner mismatch")
  if (!org || org.uid !== process.getuid() || (org.mode & 0o777) !== 0o700) {
    throw new Error("unsafe member directory")
  }
  return root.dev
}

if (partition) {
  // Walk from the provisioned mount, never follow an existing symlink.
  if ((await fs.realpath(baseDir)) !== baseDir) throw new Error("invalid partition base")
  const device = await requireMemberDisk(baseDir, partition)
  const orgRoot = path.join(baseDir, partition.orgId)
  for (const leaf of [workspaceRoot, profilesRoot, partition.downloadsDir, partition.tmpDir]) {
    let current = orgRoot
    for (const item of path.relative(orgRoot, leaf).split(path.sep)) {
      current = path.join(current, item)
      await fs.mkdir(current, { mode: 0o700 }).catch((err) => {
        if (err.code !== "EEXIST") throw err
      })
      const stat = await fs.lstat(current)
      if (
        !stat.isDirectory() ||
        stat.dev !== device ||
        stat.uid !== process.getuid() ||
        (stat.mode & 0o777) !== 0o700
      )
        throw new Error("unsafe member directory")
    }
  }
  process.env.TMPDIR = partition.tmpDir
}
const overlayPath = path.resolve(
  process.env.COGNIA_BROWSER_OVERLAY_PATH ?? path.join(here, "overlay.injected.js")
)
const secret = process.env.COGNIA_WORKSPACE_RUNTIME_SECRET ?? ""
// Keep the Host bearer out of browser children and agent environments.
delete process.env.COGNIA_WORKSPACE_RUNTIME_SECRET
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
  defaultDownloadsDir: partition?.downloadsDir,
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
const supervisor = partition
  ? null
  : new AgentSupervisor({
      workspaceRoot,
      hostEnv: { ...process.env, PATH: withBundlePath(agentBundle, process.env.PATH) },
      onEvent: (event) => eventJournal.publish(event),
    })
const runtime = createRuntimeServer({
  secret,
  partitionKey: partition?.partitionKey,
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
