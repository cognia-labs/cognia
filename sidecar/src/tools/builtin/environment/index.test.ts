import { test, before, after } from "node:test"
import assert from "node:assert/strict"

import {
  __testExports,
  listEnvTool,
  getEnvTool,
  systemInfoTool,
  networkInfoTool,
  currentTimeTool,
} from "./index.ts"
import { firstText, firstJson } from "../../../../test-support/tool-result.ts"

const { execListEnv, execGetEnv, execCurrentTime, isSecretKey, redactValue, safeUser } =
  __testExports

interface EnvEntry {
  key: string
  value: string
  redacted: boolean
}

interface HealthCheck {
  ok: boolean
}

/** Every field the environment tools answer with; each test reads its own. */
interface ProxyEnv {
  configured: boolean
  scheme?: string
  hostScope?: string
}
interface EnvOutput {
  env: EnvEntry[]
  count: number
  set: boolean
  value: string
  redacted: boolean
  platform: string
  arch: string
  cpuCount: number
  totalMemoryBytes: number
  hostname: string
  homedir: string
  userInfoUsername: string
  toolchains: { node: string; git: string | null; python: string | null; docker: string | null }
  interfaces: Array<{ name: string; family: string; internal: boolean; addressRedacted: string }>
  activeTunnels: Array<{ name: string; kind: string }>
  dns: { count: number; scopes: Record<string, number> }
  proxyEnv: Record<"http" | "https" | "all", ProxyEnv> & { noProxyEntries: number }
  cogniaTools: {
    serverName: string
    serverVersion: string
    pid: number
    startedAt: string
    runtimeFingerprint: string
    health: { status: string; checks: Record<"stdio" | "tempDirectory" | "git", HealthCheck> }
  }
  iso: string
  utc: string
  epochMs: number
  epochSec: number
  timezone: string
  local: string
}

function decode(r: { content: readonly unknown[] }): EnvOutput {
  return firstJson<EnvOutput>(r)
}

// Some calls still pass the removed `revealSecrets` flag, to prove it is
// ignored; these wrappers accept inputs beyond the schema for that.
const listEnv = (args: Record<string, unknown>) =>
  execListEnv(args as Parameters<typeof execListEnv>[0])
const getEnv = (args: Record<string, unknown>) =>
  execGetEnv(args as Parameters<typeof execGetEnv>[0])

const SAVED: Record<string, string | undefined> = {}
function setEnv(k: string, v: string | undefined) {
  SAVED[k] = process.env[k]
  if (v === undefined) delete process.env[k]
  else process.env[k] = v
}
function restoreEnv() {
  for (const [k, v] of Object.entries(SAVED)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

before(() => {
  setEnv("COGNIA_TEST_PUBLIC", "hello")
  setEnv("COGNIA_TEST_SECRET_KEY", "super-secret-value-1234")
  setEnv("COGNIA_TEST_API_KEY", "ak-abcdef")
})
after(() => restoreEnv())

test("isSecretKey detects common secret patterns", () => {
  assert.equal(isSecretKey("API_KEY"), true)
  assert.equal(isSecretKey("api_key"), true)
  assert.equal(isSecretKey("MY_SECRET"), true)
  assert.equal(isSecretKey("TOKEN"), true)
  assert.equal(isSecretKey("DB_PASSWORD"), true)
  assert.equal(isSecretKey("CREDENTIALS_PATH"), true)
  assert.equal(isSecretKey("HOME"), false)
  assert.equal(isSecretKey("PATH"), false)
  assert.equal(isSecretKey(undefined), false)
})

test("redactValue returns a fixed-length placeholder", () => {
  assert.equal(redactValue(), "********")
})

test("safeUser returns a string or null", () => {
  const u = safeUser()
  if (u !== null) assert.equal(typeof u, "string")
})

test("list_env returns redacted values for secret-shaped keys", async () => {
  const r = await listEnv({ prefix: "COGNIA_TEST_", revealSecrets: false })
  const data = decode(r)
  const byKey = Object.fromEntries(data.env.map((e) => [e.key, e]))
  assert.equal(byKey.COGNIA_TEST_PUBLIC!.value, "hello")
  assert.equal(byKey.COGNIA_TEST_PUBLIC!.redacted, false)
  assert.equal(byKey.COGNIA_TEST_SECRET_KEY!.value, "********")
  assert.equal(byKey.COGNIA_TEST_SECRET_KEY!.redacted, true)
  assert.equal(byKey.COGNIA_TEST_API_KEY!.value, "********")
  assert.equal(byKey.COGNIA_TEST_API_KEY!.redacted, true)
})

test("list_env cannot be made to reveal secrets", async () => {
  // `revealSecrets` was removed: it bypassed redaction on a tool declared
  // `requiresApproval: false`, so it was auto-allowed in plan mode, dontAsk and
  // headless. Passing it now has no effect — redaction is unconditional.
  const r = await listEnv({ prefix: "COGNIA_TEST_SECRET_", revealSecrets: true })
  const data = decode(r)
  const e = data.env.find((x) => x.key === "COGNIA_TEST_SECRET_KEY")
  assert.equal(e!.value, "********")
  assert.equal(e!.redacted, true)
})

test("list_env without prefix returns the full env", async () => {
  const r = await listEnv({ prefix: undefined, revealSecrets: false })
  const data = decode(r)
  assert.ok(data.count > 0)
})

test("get_env returns set:false for missing keys", async () => {
  const r = await getEnv({
    key: "COGNIA_DEFINITELY_NOT_SET_XYZ",
    revealSecrets: false,
  })
  assert.equal(decode(r).set, false)
})

test("get_env redacts a secret value by default", async () => {
  const r = await getEnv({ key: "COGNIA_TEST_SECRET_KEY", revealSecrets: false })
  const data = decode(r)
  assert.equal(data.set, true)
  assert.equal(data.value, "********")
  assert.equal(data.redacted, true)
})

test("get_env cannot be made to reveal a secret", async () => {
  const r = await getEnv({ key: "COGNIA_TEST_SECRET_KEY", revealSecrets: true })
  const data = decode(r)
  assert.equal(data.value, "********")
  assert.equal(data.redacted, true)
})

test("get_env returns plain value for non-secret keys", async () => {
  const r = await getEnv({ key: "COGNIA_TEST_PUBLIC", revealSecrets: false })
  const data = decode(r)
  assert.equal(data.value, "hello")
  assert.equal(data.redacted, false)
})

test("system_info returns redacted platform + arch + cpu + disk + toolchains (S9 / S12)", async () => {
  const r = await __testExports.execSystemInfo()
  const data = decode(r)
  assert.equal(data.platform, process.platform)
  assert.equal(data.arch, process.arch)
  assert.ok(data.cpuCount >= 1)
  assert.ok(data.totalMemoryBytes > 0)
  assert.equal(data.hostname, "[REDACTED_HOST]")
  assert.equal(data.homedir, "~")
  assert.equal(data.userInfoUsername, "[REDACTED_USER]")
  assert.equal(data.toolchains.node, process.version)
  assert.equal(data.cogniaTools.serverName, "cognia-tools")
  assert.match(data.cogniaTools.serverVersion, /^\d+\.\d+\.\d+$/)
  assert.equal(data.cogniaTools.pid, process.pid)
  assert.ok(!Number.isNaN(Date.parse(data.cogniaTools.startedAt)))
  assert.match(data.cogniaTools.runtimeFingerprint, /^cognia-tools@\d+\.\d+\.\d+:\d+:/)
  assert.equal(data.cogniaTools.health.status, "ok")
  assert.equal(data.cogniaTools.health.checks.stdio.ok, true)
  assert.equal(data.cogniaTools.health.checks.tempDirectory.ok, true)
  assert.equal(data.cogniaTools.health.checks.git.ok, true)
})

test("network_info counts resolvers, proxies and bypass entries without naming any (N12)", async () => {
  const saved = { ...process.env }
  const set = {
    HTTP_PROXY: "http://alice:supersecret@proxy.corp.example:8080",
    HTTPS_PROXY: "socks5://127.0.0.1:7890",
    ALL_PROXY: "not a url",
    NO_PROXY: "localhost, .corp.example wiki.corp.example",
  }
  try {
    for (const key of Object.keys(set)) delete process.env[key.toLowerCase()]
    Object.assign(process.env, set)
    const result = await __testExports.execNetworkInfo()
    const data = decode(result)
    assert.ok(Array.isArray(data.interfaces))
    assert.ok(Array.isArray(data.activeTunnels))
    assert.equal(typeof data.dns.count, "number")
    assert.deepEqual(data.proxyEnv, {
      http: { configured: true, scheme: "http", hostScope: "name" },
      https: { configured: true, scheme: "socks5", hostScope: "loopback" },
      all: { configured: true },
      noProxyEntries: 3,
    })
    assert.doesNotMatch(JSON.stringify(data), /corp\.example|supersecret|alice|7890/)
  } finally {
    for (const key of Object.keys(set)) delete process.env[key]
    Object.assign(process.env, saved)
  }
})

test("env tools hide the login inside a proxy or index URL", async () => {
  const saved = process.env.COGNIA_TEST_PROXY
  process.env.COGNIA_TEST_PROXY = "http://alice:supersecret@proxy.example:8080"
  try {
    const one = decode(await execGetEnv({ key: "COGNIA_TEST_PROXY" }))
    assert.deepEqual(one, {
      key: "COGNIA_TEST_PROXY",
      set: true,
      value: "http://********@proxy.example:8080",
      redacted: true,
    })
    const all = decode(await execListEnv({ prefix: "COGNIA_TEST_PROXY" }))
    assert.equal(all.env[0]?.value, one.value)
  } finally {
    if (saved === undefined) delete process.env.COGNIA_TEST_PROXY
    else process.env.COGNIA_TEST_PROXY = saved
  }
})

test("network_info says where a resolver is, not which one it is", () => {
  assert.deepEqual(
    __testExports.describeResolvers([
      "10.0.0.53",
      "[fd00::53]:5353",
      "fe80::1%en0",
      "127.0.0.1:5353",
      "8.8.8.8",
      "2001:4860:4860::8888",
    ]),
    { count: 6, scopes: { private: 3, loopback: 1, public: 2 } }
  )
  assert.deepEqual(__testExports.describeResolvers([]), { count: 0, scopes: {} })
  assert.deepEqual(__testExports.describeProxyEnv(undefined), { configured: false })
})

test("host details are reduced before they reach the model", () => {
  assert.equal(__testExports.redactIp("203.0.113.42"), "203.0.xxx.xxx")
  assert.equal(__testExports.redactIp("192.168.1.55"), "192.168.x.x")
  assert.deepEqual(__testExports.parseOsRelease('NAME="Ubuntu"\nVERSION="24.04.1 LTS"\n'), {
    name: "Ubuntu",
    version: "24.04.1 LTS",
  })
})

test("current_time returns UTC + epoch + localized fields", async () => {
  const r = await execCurrentTime({})
  const data = decode(r)
  assert.ok(!Number.isNaN(Date.parse(data.iso)))
  assert.ok(typeof data.utc === "string" && data.utc.length > 0)
  assert.equal(typeof data.epochMs, "number")
  assert.ok(data.epochMs > 0)
  assert.equal(data.epochSec, Math.floor(data.epochMs / 1000))
  assert.ok(typeof data.timezone === "string" && data.timezone.length > 0)
  assert.ok(typeof data.local === "string" && data.local.length > 0)
})

test("current_time honors an explicit IANA timezone", async () => {
  const r = await execCurrentTime({ timezone: "Asia/Shanghai" })
  const data = decode(r)
  assert.equal(data.timezone, "Asia/Shanghai")
  assert.ok(data.local.includes("GMT+8") || data.local.includes("CST") || data.local.length > 0)
})

test("current_time rejects an invalid timezone", async () => {
  const r = await execCurrentTime({ timezone: "Not/AReal_Zone" })
  assert.equal(r.isError, true)
  assert.match(firstText(r), /Invalid timezone/i)
})

test("current_time falls back to host timezone for an empty string", async () => {
  const r = await execCurrentTime({ timezone: "" })
  const data = decode(r)
  assert.equal(data.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone)
})

test("exported tool definitions have name + description", () => {
  for (const t of [listEnvTool, getEnvTool, systemInfoTool, networkInfoTool, currentTimeTool]) {
    assert.equal(typeof t.name, "string")
    assert.ok(t.name.length > 0)
    assert.ok(typeof t.description === "string" && t.description.length > 0)
  }
})
