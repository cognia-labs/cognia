import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { proxyEnvironment, readProxyPolicy } from "./proxy-policy.ts"

const shared = JSON.parse(
  readFileSync(
    new URL("../../../../protocol/fixtures/proxy-bypass-cases.json", import.meta.url),
    "utf8"
  )
) as { bypass: string[]; cases: Array<{ url: string; direct: boolean }> }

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
    ["", "https://example.com/", false],
  ] as const) {
    assert.equal(bypasses(entry, url), direct, `${entry} ${url}`)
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
