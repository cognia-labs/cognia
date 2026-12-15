import assert from "node:assert/strict"
import test from "node:test"

import { DomainBlockedError, NetworkPolicy, isBlockedAddress } from "./network-policy.mjs"

const publicDns = async () => ["93.184.216.34"]

test("allows runtime loopback and explicitly granted public domains", async () => {
  const policy = new NetworkPolicy({ resolve: publicDns })
  await assert.doesNotReject(() => policy.authorize("http://localhost:3000/app", []))
  const result = await policy.authorize("https://app.example.com/login", ["app.example.com"])
  assert.equal(result.address, "93.184.216.34")
})

test("blocks ungranted public domains and top-level redirects", async () => {
  const policy = new NetworkPolicy({ resolve: publicDns })
  await assert.rejects(() => policy.authorize("https://example.com", []), DomainBlockedError)
  await assert.rejects(
    () =>
      policy.authorizeRedirect("https://allowed.example", "https://evil.example", [
        "allowed.example",
      ]),
    (error) => error.code === "domain_blocked"
  )
})

test("always blocks private, link-local, metadata, and rebinding answers", async () => {
  for (const address of [
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.100.100.200",
    "fc00::1",
    "fe80::1",
  ]) {
    const policy = new NetworkPolicy({ resolve: async () => [address] })
    await assert.rejects(
      () => policy.authorize("https://granted.example", ["granted.example"]),
      (error) => error.code === "network_address_blocked"
    )
  }

  const rebinding = new NetworkPolicy({ resolve: async () => ["93.184.216.34", "127.0.0.1"] })
  await assert.rejects(
    () => rebinding.authorize("https://granted.example", ["granted.example"]),
    (error) => error.code === "network_address_blocked"
  )
})

test("rejects wildcard grants because every authorized host must be DNS-pinned", async () => {
  const policy = new NetworkPolicy({ resolve: publicDns })
  await assert.rejects(
    () => policy.resolverRules(["*.example.com"]),
    (error) => error.code === "domain_grant_invalid"
  )
})

test("local policy allows any http(s) origin and polices only schemes", async () => {
  const { LocalNetworkPolicy } = await import("./network-policy.mjs")
  const policy = new LocalNetworkPolicy()
  assert.equal((await policy.authorize("https://example.com/")).loopback, false)
  assert.equal((await policy.authorize("http://127.0.0.2:5173/")).loopback, true)
  assert.equal((await policy.authorize("http://app.localhost:3000/")).loopback, true)
  assert.equal((await policy.authorize("http://192.168.1.20:8080/")).loopback, false)
  await assert.doesNotReject(() => policy.authorize("about:blank"))
  await assert.rejects(
    () => policy.authorize("file:///etc/hosts"),
    (error) => error.code === "file_url_blocked"
  )
  await assert.rejects(
    () => policy.authorize("chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html"),
    (error) => error.code === "url_scheme_blocked"
  )
  await assert.rejects(
    () => policy.authorize("javascript:alert(1)"),
    (error) => error.code === "url_scheme_blocked"
  )
  await assert.rejects(
    () => policy.authorize("chrome://settings"),
    (error) => error.code === "url_scheme_blocked"
  )
  await assert.rejects(
    () => policy.authorize("not a url"),
    (error) => error.code === "url_invalid"
  )
  assert.equal(await policy.resolverRules(), "")
})

test("local policy opens file:// and extension pages only when allowed", async () => {
  const { LocalNetworkPolicy } = await import("./network-policy.mjs")
  const policy = new LocalNetworkPolicy({ allowFileUrls: true, allowExtensionUrls: true })
  assert.equal((await policy.authorize("file:///tmp/index.html")).url, "file:///tmp/index.html")
  await assert.doesNotReject(() =>
    policy.authorize("chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html")
  )
  await assert.rejects(
    () => policy.authorizeRedirect("https://a.example", "data:text/html,hi"),
    (error) => error.code === "url_scheme_blocked"
  )
})

test("blocks IPv4-mapped IPv6, NAT64, compatible, and expanded loopback addresses", async () => {
  for (const address of [
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:10.0.0.1",
    "::ffff:7f00:1",
    "::127.0.0.1",
    "0:0:0:0:0:0:0:1",
    "64:ff9b::127.0.0.1",
    "64:ff9b::169.254.169.254",
  ]) {
    assert.equal(isBlockedAddress(address), true, `expected ${address} to be blocked`)
    const policy = new NetworkPolicy({ resolve: async () => [address] })
    await assert.rejects(
      () => policy.authorize("https://example.com", ["example.com"]),
      (error) => error.code === "network_address_blocked"
    )
  }
  assert.equal(isBlockedAddress("::ffff:93.184.216.34"), false)
})

test("grants match subdomains and cache DNS resolutions within TTL", async () => {
  let lookups = 0
  let nowMs = 1_000
  const policy = new NetworkPolicy({
    resolve: async () => {
      lookups += 1
      return ["93.184.216.34"]
    },
    now: () => nowMs,
    cacheTtlMs: 30_000,
  })
  await assert.doesNotReject(() => policy.authorize("https://api.example.com/v1", ["example.com"]))
  await assert.doesNotReject(() => policy.authorize("https://api.example.com/v2", ["example.com"]))
  assert.equal(lookups, 1)
  nowMs += 31_000
  await assert.doesNotReject(() => policy.authorize("https://api.example.com/v3", ["example.com"]))
  assert.equal(lookups, 2)
  await assert.rejects(
    () => policy.authorize("https://evil-example.com", ["example.com"]),
    (error) => error.code === "domain_blocked"
  )
})

test("normalizeProxyConfig validates schemes, extracts inline auth, redacts secrets, and blocks metadata endpoints", async () => {
  const { normalizeProxyConfig, redactProxyConfig } = await import("./network-policy.mjs")
  assert.equal(normalizeProxyConfig(null), null)
  assert.equal(normalizeProxyConfig(""), null)

  const fromUrl = normalizeProxyConfig("http://alice:s3cr3t@proxy.corp.example:8080")
  assert.deepEqual(fromUrl, {
    server: "http://proxy.corp.example:8080",
    username: "alice",
    password: "s3cr3t",
  })
  assert.deepEqual(redactProxyConfig(fromUrl), { server: "http://proxy.corp.example:8080" })

  const fromObj = normalizeProxyConfig({
    server: "socks5h://10.0.0.5:1080",
    bypass: "localhost,.internal",
    username: "u",
    password: "p",
  })
  assert.deepEqual(fromObj, {
    server: "socks5h://10.0.0.5:1080",
    bypass: "localhost,.internal",
    username: "u",
    password: "p",
  })
  assert.deepEqual(redactProxyConfig(fromObj), {
    server: "socks5h://10.0.0.5:1080",
    bypass: "localhost,.internal",
  })

  for (const bad of [
    "ftp://proxy.example:21",
    "http://169.254.169.254:80",
    "http://100.100.100.200:80",
    "http://metadata.google.internal:80",
    "http://[fe80::1]:8080",
    "http://0.0.0.0:8080",
    { server: "not-a-url" },
    { server: "http://proxy.example:8080", bypass: "bad\nline" },
  ]) {
    assert.throws(
      () => normalizeProxyConfig(bad),
      (error) => error.code === "browser_proxy_invalid",
      `expected ${JSON.stringify(bad)} to be rejected`
    )
  }
})

test("cloud grants cannot authorize names missing from the launched resolver map", async () => {
  const policy = new NetworkPolicy({ resolve: publicDns })
  const rules = await policy.resolverRules(["example.test"])
  assert.match(rules, /MAP \* ~NOTFOUND/)
  await assert.rejects(
    policy.authorize("https://sub.example.test", ["example.test"]),
    DomainBlockedError
  )
  await policy.authorize("https://example.test", ["example.test"])
})

test("relative local redirects resolve before scheme checking", async () => {
  const { LocalNetworkPolicy } = await import("./network-policy.mjs")
  const result = await new LocalNetworkPolicy().authorizeRedirect(
    "https://example.test/path/",
    "../next"
  )
  assert.equal(result.url, "https://example.test/next")
})

test("proxy launch pins DNS and refuses reserved addresses", async () => {
  const { normalizeProxyConfig, proxyResolverRule } = await import("./network-policy.mjs")
  for (const host of ["[fd00:ec2::254]", "[64:ff9b::a9fe:a9fe]"]) {
    assert.throws(() => normalizeProxyConfig("http://" + host), DomainBlockedError)
  }
  const proxy = normalizeProxyConfig("https://proxy.test")
  await assert.rejects(
    proxyResolverRule(proxy, async () => ["169.254.169.254"]),
    DomainBlockedError
  )
  assert.equal(await proxyResolverRule(proxy, publicDns), "MAP proxy.test 93.184.216.34")
})
