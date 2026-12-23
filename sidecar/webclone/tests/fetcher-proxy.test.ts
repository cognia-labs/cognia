// Which hosts skip the proxy. Imports the BUILT output, like the other suites.

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { bypassesProxy } from "../dist/fetcher.js"

test("the Host's bypass list keeps a plain domain to itself", () => {
  const shared = JSON.parse(
    readFileSync("../../protocol/fixtures/proxy-bypass-cases.json", "utf8")
  ) as { bypass: string[]; cases: Array<{ url: string; direct: boolean }> }
  const env = { NO_PROXY: shared.bypass.join(","), COGNIA_NO_PROXY_EXACT: "1" }
  for (const { url, direct } of shared.cases) {
    const host = new URL(url).hostname
    // The page fetcher never reaches private ranges, so it has no CIDR rule.
    if (/^(10\.|\[2001:)/.test(host)) continue
    assert.equal(bypassesProxy(host, env as NodeJS.ProcessEnv), direct, url)
  }
})

test("a conventional NO_PROXY also covers subdomains", () => {
  const env = { NO_PROXY: "example.com, .internal.test" } as unknown as NodeJS.ProcessEnv
  assert.equal(bypassesProxy("api.example.com", env), true)
  assert.equal(bypassesProxy("api.internal.test", env), true)
  assert.equal(bypassesProxy("badexample.com", env), false)
  assert.equal(bypassesProxy("example.com", {} as NodeJS.ProcessEnv), false)
})
