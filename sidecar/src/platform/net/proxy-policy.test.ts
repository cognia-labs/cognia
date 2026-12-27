import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import {
  createProxiedDispatcher,
  proxyEnvironment,
  readProxyPolicy,
  validateProxyEndpoints,
} from "./proxy-policy.ts"

function fixture<T>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`../../../../protocol/fixtures/${name}`, import.meta.url), "utf8")
  ) as T
}

const shared = fixture<{ bypass: string[]; cases: Array<{ url: string; direct: boolean }> }>(
  "proxy-bypass-cases.json"
)

const asEnv = (env: Record<string, string>) => env as unknown as NodeJS.ProcessEnv

function bypasses(noProxy: string, url: string, exact = false): boolean {
  const policy = readProxyPolicy({
    HTTPS_PROXY: "http://proxy.test:8080",
    NO_PROXY: noProxy,
    ...(exact ? { COGNIA_NO_PROXY_EXACT: "1" } : {}),
  } as unknown as NodeJS.ProcessEnv)
  assert.ok(policy)
  return policy.bypasses(new URL(url))
}

test("the Host's bypass list routes the same way here as in the Host", () => {
  for (const { url, direct } of shared.cases) {
    assert.equal(bypasses(shared.bypass.join(","), url, true), direct, url)
  }
})

test("a conventional NO_PROXY covers subdomains, wildcards and ports", () => {
  for (const [entry, url, direct] of [
    ["example.com", "https://example.com/", true],
    ["example.com", "https://api.example.com/", true],
    ["example.com", "https://example.com./", true],
    ["example.com", "https://badexample.com/", false],
    [".example.com", "https://example.com/", true],
    ["*.example.com", "https://api.example.com/", true],
    ["*.example.com", "https://example.com/", false],
    ["example.com:8443", "https://example.com:8443/", true],
    ["example.com:8443", "https://example.com/", false],
    ["example.com:443", "https://example.com/", true],
    ["other.test *", "https://anything.test/", true],
    ["10.0.0.0/8", "http://10.1.2.3/", true],
    ["[::1]", "http://[::1]:3000/", true],
    ["[2001:db8:0::1]:443", "https://[2001:db8::1]/", true],
    ["[2001:db8::1]:8443", "https://[2001:db8::1]/", false],
    ["192.0.2.1:8443", "https://192.0.2.1:8443/", true],
    ["192.0.2.1:8443", "https://192.0.2.1/", false],
    ["example.com.", "https://api.example.com/", true],
    ["localhost", "http://localhost:3000/", true],
    ["", "https://example.com/", false],
  ] as const) {
    assert.equal(bypasses(entry, url), direct, `${entry} ${url}`)
  }
})

test("every environment a Host writes names the proxy the Host uses", async () => {
  const { cases } = fixture<{
    cases: Array<{
      name: string
      env: Record<string, string>
      proxy: { protocol: string; host: string } | null
    }>
  }>("proxy-child-env-cases.json")
  const undici = await import("undici/index.js")
  for (const { name, env, proxy } of cases) {
    const policy = readProxyPolicy(asEnv(env))
    if (!proxy) {
      assert.equal(policy, null, name)
      continue
    }
    assert.ok(policy, name)
    validateProxyEndpoints(policy)
    for (const endpoint of [policy.httpProxy, policy.httpsProxy]) {
      const { protocol, host } = new URL(endpoint!)
      assert.deepEqual({ protocol, host }, proxy, name)
    }
    await createProxiedDispatcher(undici, policy).close()
  }
})

test("ALL_PROXY stands in for a scheme without a variable of its own", () => {
  const all = readProxyPolicy(asEnv({ all_proxy: "http://all.test:1" }))
  assert.equal(all?.httpProxy, "http://all.test:1")
  assert.equal(all?.httpsProxy, "http://all.test:1")
  const split = readProxyPolicy(
    asEnv({ HTTPS_PROXY: "http://tls.test:2", HTTP_PROXY: " ", ALL_PROXY: "http://all.test:1" })
  )
  assert.equal(split?.httpProxy, "http://all.test:1")
  assert.equal(split?.httpsProxy, "http://tls.test:2")
})

test("an upper-case name wins, for the proxy and for the bypass list", () => {
  const policy = readProxyPolicy(
    asEnv({
      HTTPS_PROXY: "http://upper.test:1",
      https_proxy: "http://lower.test:2",
      NO_PROXY: "upper.test",
      no_proxy: "lower.test",
    })
  )
  assert.equal(policy?.httpsProxy, "http://upper.test:1")
  assert.equal(policy?.bypasses(new URL("https://upper.test/")), true)
  assert.equal(policy?.bypasses(new URL("https://lower.test/")), false)
})

test("every spelling of SOCKS5 is one the dispatcher takes, and nothing else is", () => {
  for (const scheme of ["socks5", "socks5h", "socks", "SOCKS5H"]) {
    const policy = readProxyPolicy(asEnv({ HTTPS_PROXY: `${scheme}://u:p@proxy.test:1080` }))
    assert.equal(policy?.httpsProxy, "socks5://u:p@proxy.test:1080")
    validateProxyEndpoints(policy!)
  }
  for (const value of ["socks4://proxy.test:1080", "proxy.test:8080", "ftp://proxy.test"]) {
    assert.throws(
      () => validateProxyEndpoints(readProxyPolicy(asEnv({ HTTPS_PROXY: value }))!),
      /PROXY_INVALID_CONFIG/,
      value
    )
  }
})

test("no proxy variable means no policy, and a child gets only the proxy variables", () => {
  const env = { NO_PROXY: "a.test", PATH: "/bin", SECRET: "x" } as unknown as NodeJS.ProcessEnv
  assert.equal(readProxyPolicy(env), null)
  assert.deepEqual(proxyEnvironment({ ...env, https_proxy: "http://p:1", HTTP_PROXY: "" }), {
    NO_PROXY: "a.test",
    https_proxy: "http://p:1",
  })
})
