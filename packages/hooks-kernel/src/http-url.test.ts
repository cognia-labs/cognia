/** @jest-environment node */
import bypassCases from "../../../protocol/fixtures/proxy-bypass-cases.json"
import {
  allowedHttpHookUrlPatternCovers,
  hookProxyBypassed,
  hookUrlRefusal,
  ipBytes,
  isLoopbackHookAddress,
  isLoopbackHookHost,
  matchesAllowedHttpHookUrl,
  narrowAllowedHttpHookUrls,
} from "./http-url"

describe("ipBytes", () => {
  it("encodes IPv4, compressed IPv6 and an embedded IPv4 tail", () => {
    expect(ipBytes("93.184.215.14")).toEqual([93, 184, 215, 14])
    expect(ipBytes("[2001:db8::1]")).toEqual([0x20, 0x01, 0x0d, 0xb8, ...Array(11).fill(0), 1])
    expect(ipBytes("::ffff:93.184.215.14")).toEqual([
      ...Array(10).fill(0),
      0xff,
      0xff,
      93,
      184,
      215,
      14,
    ])
  })

  it("rejects names, zones and malformed literals", () => {
    expect(ipBytes("hook.test")).toBeNull()
    expect(ipBytes("fe80::1%en0")).toBeNull()
    expect(ipBytes("::ffff:300.1.1.1")).toBeNull()
  })
})

describe("hookUrlRefusal", () => {
  it.each([
    ["https://hooks.example/stop", null],
    ["http://localhost:9000/stop", null],
    ["https://localhost./stop", null],
    ["http://127.0.0.1/stop", null],
    ["http://127.9.8.7/stop", null],
    ["http://[::1]:9000/stop", null],
    ["http://[::ffff:127.0.0.1]/stop", null],
    ["not a url", "invalid hook URL"],
    ["https://u:p@hooks.example/stop", "HTTP hook URL must not embed credentials"],
    ["http://u@localhost/stop", "HTTP hook URL must not embed credentials"],
    ["ws://localhost/stop", "HTTP hook URL must use http or https"],
    [
      "http://hooks.example/stop",
      "HTTP hook requires HTTPS for an endpoint other than this machine",
    ],
    ["http://192.168.1.2/stop", "HTTP hook requires HTTPS for an endpoint other than this machine"],
    ["https://192.168.1.2/stop", "HTTP hook blocked a private or reserved host"],
    ["https://169.254.169.254/latest", "HTTP hook blocked a private or reserved host"],
    ["https://printer.local/stop", "HTTP hook blocked a private or reserved host"],
    ["https://app.localhost/stop", "HTTP hook blocked a private or reserved host"],
    ["https://0x7f000001/stop", null],
  ])("%s → %s", (url, expected) => {
    expect(hookUrlRefusal(url)).toBe(expected)
  })
})

describe("loopback classification", () => {
  it("accepts only addresses on this machine", () => {
    expect(isLoopbackHookHost("LOCALHOST.")).toBe(true)
    expect(isLoopbackHookHost("[::1]")).toBe(true)
    expect(isLoopbackHookHost("app.localhost")).toBe(false)
    expect(isLoopbackHookAddress("127.0.0.1")).toBe(true)
    expect(isLoopbackHookAddress("::ffff:127.1.2.3")).toBe(true)
    expect(isLoopbackHookAddress("::ffff:10.0.0.1")).toBe(false)
    expect(isLoopbackHookAddress("::2")).toBe(false)
    expect(isLoopbackHookAddress("::1%lo0")).toBe(false)
    expect(isLoopbackHookAddress("10.0.0.1")).toBe(false)
    expect(isLoopbackHookAddress("localhost")).toBe(false)
  })
})

describe("allowedHttpHookUrlPatternCovers", () => {
  it.each([
    ["https://*.corp.com/*", "https://hooks.corp.com/*", true],
    ["https://*.corp.com/*", "https://*.eu.corp.com/a/*", true],
    ["https://*.com/*", "https://*.corp.com/*", true],
    ["https://*.corp.com/*", "https://corp.com/*", false],
    ["https://hooks.corp.com/*", "https://*.corp.com/*", false],
    ["https://hooks.corp.com/a/*", "https://hooks.corp.com/*", false],
    ["https://hooks.corp.com", "https://hooks.corp.com/any/path", true],
    ["https://hooks.corp.com:443/*", "https://hooks.corp.com/x", true],
    ["https://hooks.corp.com/*", "https://hooks.corp.com:8443/x", false],
    ["https://hooks.corp.com/*", "http://hooks.corp.com/x", false],
    ["https://u@hooks.corp.com/*", "https://hooks.corp.com/x", false],
    ["not-a-pattern", "https://hooks.corp.com/x", false],
  ])("%s covers %s: %s", (outer, inner, expected) => {
    expect(allowedHttpHookUrlPatternCovers(outer, inner)).toBe(expected)
  })

  it("never covers a URL the outer pattern would not match", () => {
    const outer = "https://*.corp.com/hooks/*"
    const inner = "https://a.corp.com/hooks/x*"
    expect(allowedHttpHookUrlPatternCovers(outer, inner)).toBe(true)
    for (const url of ["https://a.corp.com/hooks/x", "https://a.corp.com/hooks/xyz?q=1"]) {
      expect(matchesAllowedHttpHookUrl(url, [inner])).toBe(true)
      expect(matchesAllowedHttpHookUrl(url, [outer])).toBe(true)
    }
  })
})

describe("narrowAllowedHttpHookUrls", () => {
  it("starts from the first list declared", () => {
    expect(narrowAllowedHttpHookUrls(undefined, ["https://a.test/*"])).toEqual(["https://a.test/*"])
  })

  it("keeps the entries of either list the other covers, once each", () => {
    expect(
      narrowAllowedHttpHookUrls(
        ["https://*.corp.com/*", "https://b.test/*"],
        ["https://hooks.corp.com/stop", "https://b.test/*", "https://evil.example/*"]
      )
    ).toEqual(["https://hooks.corp.com/stop", "https://b.test/*"])
  })

  it("drops two entries that only partly overlap", () => {
    expect(
      narrowAllowedHttpHookUrls(["https://hooks.corp.com/a*"], ["https://hooks.corp.com/*b"])
    ).toEqual([])
  })

  it("an empty list refuses everything", () => {
    expect(narrowAllowedHttpHookUrls(["https://*.corp.com/*"], [])).toEqual([])
  })
})

describe("hookProxyBypassed", () => {
  it.each(bypassCases.cases)("routes $url as the Host does", ({ url, direct }) => {
    const env = { NO_PROXY: bypassCases.bypass.join(","), COGNIA_NO_PROXY_EXACT: "1" }
    expect(hookProxyBypassed(new URL(url), env)).toBe(direct)
  })

  it.each([
    ["https://hooks.corp.com/", "hooks.corp.com", true],
    ["https://hooks.corp.com/", "corp.com", true],
    ["https://hooks.corp.com/", ".corp.com", true],
    ["https://evilcorp.com/", "corp.com", false],
    ["https://hooks.corp.com/", "*", true],
    ["https://hooks.corp.com/", "", false],
  ])("reads a conventional list: %s with NO_PROXY=%s → %s", (url, noProxy, expected) => {
    expect(hookProxyBypassed(new URL(url), { no_proxy: noProxy })).toBe(expected)
  })
})
