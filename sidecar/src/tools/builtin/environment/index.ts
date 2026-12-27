// Environment tools — list_env, get_env, system_info.
//
// All read-only, low-risk. Secret-shaped keys (KEY/TOKEN/SECRET/PASSWORD/
// CREDENTIAL) are ALWAYS redacted — there is no reveal escape hatch.
//
// A `revealSecrets` flag used to exist here, documented as "gated by the
// per-call approval flow at the parent". No such gate existed: both tools are
// `requiresApproval: false`, which puts them in READ_ONLY_TOOL_NAMES and
// auto-allows them in plan mode, dontAsk, and headless. Since the sidecar's own
// `process.env` carries ANTHROPIC_API_KEY and CLAUDE_CODE_OAUTH_TOKEN
// (`sidecar/src/runtimes/claude-agent-sdk/subprocess-env.ts`), the flag was an ungated credential
// read. It is removed rather than gated: handing raw secrets to the model also
// contradicts the repo-wide PII redaction gate that fronts every LLM call.

import dns from "node:dns"
import { BlockList, isIP } from "node:net"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import { constants as fsConstants, fstatSync } from "node:fs"
import fsp from "node:fs/promises"
import { z } from "zod"

import {
  BUILTIN_SERVER_NAME,
  BUILTIN_SERVER_VERSION,
} from "../../../policy/tool-catalog/catalog.ts"
import { toolError, toolText } from "../../kernel/result.ts"
import { runCapped } from "../../../platform/process/exec.ts"
import { tool, type ToolArgs } from "../../kernel/define.ts"

const TOOLS_STARTED_AT = new Date().toISOString()
const RUNTIME_FINGERPRINT = `${BUILTIN_SERVER_NAME}@${BUILTIN_SERVER_VERSION}:${process.pid}:${TOOLS_STARTED_AT}`

const SECRET_RE =
  /(key|secret|token|password|credential|passwd|api[_-]?key|database_url|_auth$|_auth_|_cookie|_dsn$|private_key|session_id|bearer|oauth|jwt|signing|encryption|webhook|access_key|^aws_|^openai_|^anthropic_|^github_token$)/i

/** Decide whether a value should be redacted. */
export function isSecretKey(key: unknown): boolean {
  if (typeof key !== "string") return false
  return SECRET_RE.test(key)
}

/**
 * Hide secret values from the agent. Returns a string of the same length
 * with eight asterisks (so length isn't a side channel for guessing).
 */
function redactValue() {
  return "********"
}

/** What a tool may show of a variable; a proxy or index URL can hold a login of its own. */
function visibleValue(key: string, raw: string): { value: string; redacted: boolean } {
  if (isSecretKey(key)) return { value: redactValue(), redacted: true }
  const value = raw.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, `$1${redactValue()}@`)
  return { value, redacted: value !== raw }
}

// ---- list_env -------------------------------------------------------------

const listEnvShape = {
  prefix: z
    .string()
    .optional()
    .describe("Filter to env keys starting with this prefix (case-insensitive)."),
}

async function execListEnv(args: ToolArgs<typeof listEnvShape>) {
  try {
    const entries = Object.entries(process.env)
    const lower = args.prefix?.toLowerCase()
    const filtered = lower ? entries.filter(([k]) => k.toLowerCase().startsWith(lower)) : entries
    const out = filtered.map(([key, value]) => ({ key, ...visibleValue(key, value ?? "") }))
    return toolText({ count: out.length, env: out })
  } catch (err) {
    return toolError(err, "list_env")
  }
}

export const listEnvTool = tool(
  "list_env",
  "List process environment variables (read-only). Values of secret-shaped keys (KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL) and logins inside URLs are always redacted and cannot be revealed.",
  listEnvShape,
  execListEnv,
  { alwaysLoad: true }
)

// ---- get_env --------------------------------------------------------------

const getEnvShape = {
  key: z.string().min(1).describe("Environment variable name."),
}

async function execGetEnv(args: ToolArgs<typeof getEnvShape>) {
  try {
    const value = process.env[args.key]
    if (value === undefined) {
      return toolText({ key: args.key, set: false })
    }
    return toolText({ key: args.key, set: true, ...visibleValue(args.key, value) })
  } catch (err) {
    return toolError(err, "get_env")
  }
}

export const getEnvTool = tool(
  "get_env",
  "Read a single environment variable. Returns set:false when the key is undefined. Secret-shaped keys and logins inside URLs are always redacted and cannot be revealed.",
  getEnvShape,
  execGetEnv,
  { alwaysLoad: true }
)

// ---- system_info ----------------------------------------------------------

const systemInfoShape = {}

interface HealthCheck {
  ok: boolean
  path?: string
  version?: string
  error?: string
}

const errorText = (err: unknown) => String((err as { message?: unknown } | null)?.message ?? err)

function redactLocalPath(rawPath: string): string {
  return rawPath
    .replace(/(\/(?:Users|home)\/)[^/\r\n]+/g, "~")
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\r\n]+/gi, "$1[REDACTED_USER]")
}

async function runtimeHealth() {
  const safeTmp = redactLocalPath(os.tmpdir())
  const checks: { stdio: HealthCheck; tempDirectory: HealthCheck; git: HealthCheck } = {
    stdio: { ok: true },
    tempDirectory: { ok: true, path: safeTmp },
    git: { ok: true },
  }

  try {
    for (const fd of [0, 1, 2]) fstatSync(fd)
  } catch (err) {
    checks.stdio = { ok: false, error: errorText(err) }
  }
  try {
    await fsp.access(os.tmpdir(), fsConstants.R_OK | fsConstants.W_OK)
  } catch (err) {
    checks.tempDirectory = {
      ok: false,
      path: safeTmp,
      error: errorText(err),
    }
  }
  try {
    const { stdout } = await runCapped("git", ["--version"], {
      timeoutMs: 3000,
      maxBuffer: 16 * 1024,
    })
    checks.git.version = stdout.trim()
  } catch (err) {
    checks.git = { ok: false, error: errorText(err) }
  }

  return {
    status: Object.values(checks).every((check) => check.ok) ? "ok" : "degraded",
    checks,
  }
}

const OS_RELEASE_PATHS = ["/run/host/os-release", "/etc/os-release"] as const

function parseOsRelease(text: string): { name: string; version: string | null } | null {
  const fields = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
    if (!match || !match[1] || match[2] === undefined) continue
    fields.set(match[1], match[2].replace(/^(["'])(.*)\1$/, "$2").trim())
  }
  const name = fields.get("NAME")
  if (name) return { name, version: fields.get("VERSION") || fields.get("VERSION_ID") || null }
  const pretty = fields.get("PRETTY_NAME")
  return pretty ? { name: pretty, version: null } : null
}

async function readLinuxDistribution(): Promise<{ name: string; version: string | null } | null> {
  if (process.platform !== "linux") return null
  for (const p of OS_RELEASE_PATHS) {
    try {
      const parsed = parseOsRelease(await fsp.readFile(p, "utf8"))
      if (parsed) return parsed
    } catch {
      /* try next */
    }
  }
  return null
}

async function readDiskSummary(): Promise<{
  mount: string
  freeBytes: number
  totalBytes: number
} | null> {
  if (typeof fsp.statfs !== "function") return null
  // On Windows probe the drive root (e.g. `C:\`) rather than `os.tmpdir()` so
  // the real OS username in `C:\Users\<name>\AppData\Local\Temp` never leaks.
  const target = process.platform === "win32" ? path.parse(os.tmpdir()).root || "C:\\" : "/"
  try {
    const st = await fsp.statfs(target)
    const totalBytes = st.blocks * st.bsize
    const freeBytes = st.bavail * st.bsize
    if (Number.isFinite(totalBytes) && totalBytes > 0) {
      return { mount: target, freeBytes: Math.max(0, freeBytes), totalBytes }
    }
  } catch {
    /* ignore */
  }
  return null
}

async function probeVersion(cmd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await runCapped(cmd, args, { timeoutMs: 1500, maxBuffer: 8 * 1024 })
    const line = stdout.trim().split(/\r?\n/, 1)[0]?.trim()
    return line || null
  } catch {
    return null
  }
}

async function execSystemInfo() {
  try {
    const pythonCmd = process.platform === "win32" ? "python" : "python3"
    const [health, osDistribution, disk, pythonVersion, dockerVersion] = await Promise.all([
      runtimeHealth(),
      readLinuxDistribution(),
      readDiskSummary(),
      probeVersion(pythonCmd, ["--version"]),
      probeVersion("docker", ["--version"]),
    ])
    return toolText({
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      osDistribution,
      cpuCount: os.cpus().length,
      cpuModel: os.cpus()[0]?.model ?? null,
      totalMemoryBytes: os.totalmem(),
      freeMemoryBytes: os.freemem(),
      disk,
      // Default PII redaction (S9): never expose raw hostnames, home paths, or
      // OS usernames to the model context.
      hostname: "[REDACTED_HOST]",
      uptimeSec: Math.round(os.uptime()),
      release: os.release(),
      type: os.type(),
      tmpdir: redactLocalPath(os.tmpdir()),
      homedir: "~",
      userInfoUsername: "[REDACTED_USER]",
      toolchains: {
        node: process.version,
        git: health.checks.git.version ?? null,
        python: pythonVersion,
        docker: dockerVersion,
      },
      cogniaTools: {
        serverName: BUILTIN_SERVER_NAME,
        serverVersion: BUILTIN_SERVER_VERSION,
        pid: process.pid,
        startedAt: TOOLS_STARTED_AT,
        runtimeFingerprint: RUNTIME_FINGERPRINT,
        health,
      },
    })
  } catch (err) {
    return toolError(err, "system_info")
  }
}

function safeUser() {
  return "[REDACTED_USER]"
}

export const systemInfoTool = tool(
  "system_info",
  "Report platform resources (OS/distro, CPU, memory, disk, toolchains) plus Cognia Tools runtime identity and health checks (hostnames and user paths redacted). Use the runtime fingerprint to detect a stale sidecar after an update.",
  systemInfoShape,
  execSystemInfo,
  { alwaysLoad: true }
)

// ---- network_info (N12) ---------------------------------------------------

const networkInfoShape = {}

const LOOPBACK_ADDRESSES = new BlockList()
LOOPBACK_ADDRESSES.addSubnet("127.0.0.0", 8)
LOOPBACK_ADDRESSES.addAddress("::1", "ipv6")
const PRIVATE_ADDRESSES = new BlockList()
PRIVATE_ADDRESSES.addSubnet("10.0.0.0", 8)
PRIVATE_ADDRESSES.addSubnet("172.16.0.0", 12)
PRIVATE_ADDRESSES.addSubnet("192.168.0.0", 16)
PRIVATE_ADDRESSES.addSubnet("169.254.0.0", 16)
PRIVATE_ADDRESSES.addSubnet("100.64.0.0", 10)
PRIVATE_ADDRESSES.addSubnet("fc00::", 7, "ipv6")
PRIVATE_ADDRESSES.addSubnet("fe80::", 10, "ipv6")

function redactIp(ip: string): string {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
    const [a, b] = ip.split(".")
    const second = Number(b)
    const isPrivate =
      a === "10" || (a === "192" && b === "168") || (a === "172" && second >= 16 && second <= 31)
    return isPrivate ? `${a}.${b}.x.x` : `${a}.${b}.xxx.xxx`
  }
  if (ip.includes(":")) {
    return `${ip.split(":").slice(0, 2).join(":")}::xxxx`
  }
  return ip
}

type AddressScope = "loopback" | "private" | "public" | "name"

/**
 * Where an address points, without saying which one it is: resolver and proxy
 * hosts name internal services as often as public ones.
 */
function addressScope(host: string): AddressScope {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase()
  if (bare === "localhost" || bare.endsWith(".localhost")) return "loopback"
  const family = isIP(bare)
  if (family === 0) return "name"
  const type = family === 4 ? "ipv4" : "ipv6"
  if (LOOPBACK_ADDRESSES.check(bare, type)) return "loopback"
  return PRIVATE_ADDRESSES.check(bare, type) ? "private" : "public"
}

/** Resolver entries may carry a port (`10.0.0.53:5353`, `[fd00::1]:5353`) or a zone. */
function resolverHost(entry: string): string {
  const host = /^\[([^\]]+)\]/.exec(entry)?.[1] ?? /^([\d.]+):\d+$/.exec(entry)?.[1] ?? entry
  return host.split("%")[0] ?? host
}

function describeResolvers(servers: readonly string[]) {
  const scopes: Partial<Record<AddressScope, number>> = {}
  for (const server of servers) {
    const scope = addressScope(resolverHost(server))
    scopes[scope] = (scopes[scope] ?? 0) + 1
  }
  return { count: servers.length, scopes }
}

function describeProxyEnv(raw: string | undefined): {
  configured: boolean
  scheme?: string
  hostScope?: AddressScope
} {
  const value = raw?.trim()
  if (!value) return { configured: false }
  if (!URL.canParse(value)) return { configured: true }
  const { protocol, hostname } = new URL(value)
  return {
    configured: true,
    scheme: protocol.slice(0, -1),
    ...(hostname ? { hostScope: addressScope(hostname) } : {}),
  }
}

function countNoProxyEntries(raw: string | undefined): number {
  return (raw ?? "").split(/[\s,]+/).filter(Boolean).length
}

function classifyTunnelName(name: string): "tun" | "wireguard" | "tailscale" | "vpn" | null {
  const lower = name.toLowerCase()
  if (lower.startsWith("tailscale")) return "tailscale"
  if (/^wg\d*$/.test(lower) || lower.includes("wireguard")) return "wireguard"
  if (/^(?:u?tun|tap)\d+$/.test(lower)) return "tun"
  if (/^(?:ipsec|ppp)\d+$/.test(lower) || lower.includes("vpn")) return "vpn"
  return null
}

async function execNetworkInfo() {
  try {
    const env = process.env
    const rawIfaces = os.networkInterfaces()
    const interfaces: Array<{
      name: string
      family: string
      internal: boolean
      addressRedacted: string
    }> = []
    const activeTunnels: Array<{ name: string; kind: string }> = []
    const seenTunnels = new Set<string>()

    for (const [name, entries] of Object.entries(rawIfaces)) {
      if (!entries) continue
      const tunnelKind = classifyTunnelName(name)
      for (const entry of entries) {
        // macOS keeps idle utun devices that hold nothing but a link-local address.
        const carriesTraffic = !entry.internal && !/^fe[89ab]/i.test(entry.address)
        if (tunnelKind && carriesTraffic && !seenTunnels.has(name)) {
          seenTunnels.add(name)
          activeTunnels.push({ name, kind: tunnelKind })
        }
        if (entry.internal) continue
        interfaces.push({
          name,
          family: String(entry.family),
          internal: entry.internal,
          addressRedacted: redactIp(entry.address),
        })
      }
    }

    return toolText({
      interfaces,
      activeTunnels,
      dns: describeResolvers(dns.getServers()),
      proxyEnv: {
        http: describeProxyEnv(env.HTTP_PROXY ?? env.http_proxy),
        https: describeProxyEnv(env.HTTPS_PROXY ?? env.https_proxy),
        all: describeProxyEnv(env.ALL_PROXY ?? env.all_proxy),
        noProxyEntries: countNoProxyEntries(env.NO_PROXY ?? env.no_proxy),
      },
    })
  } catch (err) {
    return toolError(err, "network_info")
  }
}

export const networkInfoTool = tool(
  "network_info",
  "Inspect a sanitized host network overview: masked interface IPs, active VPN/TUN tunnels, how many DNS resolvers are in use and whether they are local, private or public, and which proxy variables are set. Resolver addresses, proxy hosts and NO_PROXY entries are counted, never named. Read-only.",
  networkInfoShape,
  execNetworkInfo,
  { alwaysLoad: false }
)

// ---- current_time ---------------------------------------------------------

const currentTimeShape = {
  timezone: z
    .string()
    .optional()
    .describe(
      "IANA timezone for the `local` field (e.g. 'America/New_York', 'Asia/Shanghai'). Defaults to the host timezone. UTC fields are always returned regardless."
    ),
}

async function execCurrentTime(args: ToolArgs<typeof currentTimeShape>) {
  try {
    const now = new Date()
    const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const timezone =
      typeof args.timezone === "string" && args.timezone.length > 0 ? args.timezone : systemTimeZone

    let local
    try {
      local = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
        timeZoneName: "short",
      }).format(now)
    } catch {
      return toolError(new Error(`Invalid timezone: ${args.timezone}`), "current_time")
    }

    return toolText({
      iso: now.toISOString(),
      utc: now.toUTCString(),
      epochMs: now.getTime(),
      epochSec: Math.floor(now.getTime() / 1000),
      timezone,
      local,
    })
  } catch (err) {
    return toolError(err, "current_time")
  }
}

export const currentTimeTool = tool(
  "current_time",
  "Get the current date and time. Returns UTC (iso/utc/epoch) plus a localized string for the given IANA timezone (defaults to the host timezone). Use this whenever you need to know the current time instead of guessing.",
  currentTimeShape,
  execCurrentTime,
  { alwaysLoad: true }
)

// ---- Exports --------------------------------------------------------------

export const environmentTools = [
  listEnvTool,
  getEnvTool,
  systemInfoTool,
  networkInfoTool,
  currentTimeTool,
]

export const __testExports = {
  execListEnv,
  execGetEnv,
  execSystemInfo,
  execNetworkInfo,
  execCurrentTime,
  isSecretKey,
  redactValue,
  redactIp,
  describeProxyEnv,
  describeResolvers,
  parseOsRelease,
  safeUser,
  runtimeHealth,
}
