import bypassCases from "../../../protocol/fixtures/proxy-bypass-cases.json"
import {
  importBypassEntries,
  normalizeProxyHostForMatch,
  readNoProxy,
  shouldBypass,
} from "./proxy-bypass"

describe("shouldBypass", () => {
  it.each(bypassCases.cases)("routes $url like the Host and the sidecar", ({ url, direct }) => {
    expect(shouldBypass(url, bypassCases.bypass)).toBe(direct)
  })

  const bypass = ["localhost", "127.0.0.1", "::1", ".internal"]

  it("returns false when bypass list is empty", () => {
    expect(shouldBypass("https://api.example.com", [])).toBe(false)
  })

  it("returns false for non-URL strings", () => {
    expect(shouldBypass("not-a-url", bypass)).toBe(false)
  })

  it("matches loopback hosts", () => {
    expect(shouldBypass("http://localhost/foo", bypass)).toBe(true)
    expect(shouldBypass("http://127.0.0.1:3000/x", bypass)).toBe(true)
  })

  it("matches an exact-host entry case-insensitively", () => {
    expect(shouldBypass("http://Localhost/foo", bypass)).toBe(true)
  })

  it("matches a domain suffix entry", () => {
    expect(shouldBypass("https://api.internal/foo", bypass)).toBe(true)
    expect(shouldBypass("https://internal/foo", bypass)).toBe(true)
  })

  it("matches IPv4 and IPv6 CIDR entries without matching adjacent networks", () => {
    expect(shouldBypass("https://10.42.8.9/path", ["10.42.0.0/16"])).toBe(true)
    expect(shouldBypass("https://10.43.8.9/path", ["10.42.0.0/16"])).toBe(false)
    expect(shouldBypass("https://[2001:db8:abcd::2]/path", ["2001:db8::/32"])).toBe(true)
    expect(shouldBypass("https://[2001:db9::2]/path", ["2001:db8::/32"])).toBe(false)
  })

  it("ignores malformed CIDR entries", () => {
    expect(shouldBypass("https://10.42.8.9/path", ["10.42.0.0/99", "bad/24"])).toBe(false)
  })

  it("does not match unrelated hosts", () => {
    expect(shouldBypass("https://api.anthropic.com", bypass)).toBe(false)
  })

  it("ignores empty/whitespace bypass entries", () => {
    expect(shouldBypass("https://api.anthropic.com", ["", "   "])).toBe(false)
  })
})

describe("importBypassEntries", () => {
  it.each([
    // Each rule as a system writes it, a target it covers there, and one it does not.
    ["*.local", "http://printer.local/", "http://local/"],
    ["169.254/16", "http://169.254.10.1/", "http://169.253.10.1/"],
    ["127.*", "http://127.8.9.10/", "http://128.0.0.1/"],
    ["192.168.*", "http://192.168.3.4/", "http://192.169.3.4/"],
    ["10.0.*.*", "http://10.0.3.4/", "http://10.1.3.4/"],
    ["fd00::/8", "http://[fd12::1]/", "http://[fe80::1]/"],
    ["example.org:8443", "https://example.org:8443/", "https://example.org/"],
  ])("makes %s from a system list take effect", (rule, inside, outside) => {
    const { entries, unsupported } = importBypassEntries([rule])
    expect(unsupported).toEqual([])
    expect(shouldBypass(inside, entries)).toBe(true)
    expect(shouldBypass(outside, entries)).toBe(false)
  })

  it("reads a domain the way the place it was written in does", () => {
    const rules = ["corp.test", ".dot.test", "*.lab.test", "localhost", "10.0.0.1", "p.test:8443"]
    expect(importBypassEntries(rules).entries).toEqual(rules)
    expect(importBypassEntries(rules, "no-proxy").entries).toEqual([
      ".corp.test",
      ".dot.test",
      "*.lab.test",
      "localhost",
      "10.0.0.1",
      ".p.test:8443",
    ])
    expect(importBypassEntries(rules, "glib").entries).toEqual([
      ".corp.test",
      ".dot.test",
      ".lab.test",
      "localhost",
      "10.0.0.1",
      ".p.test:8443",
    ])
  })

  it("reports what has no equivalent instead of storing a rule that never matches", () => {
    expect(
      importBypassEntries([
        "<local>",
        "*intranet",
        "build-*.corp.test",
        "<-loopback>",
        "http://a.test",
        "10.0.0.0/99",
        "300.1/16",
        "a..b",
        " ",
      ])
    ).toEqual({
      entries: ["localhost"],
      unsupported: [
        "<local>",
        "*intranet",
        "build-*.corp.test",
        "<-loopback>",
        "http://a.test",
        "10.0.0.0/99",
        "300.1/16",
        "a..b",
      ],
    })
  })
})

describe("IPv6 handling across the config surface", () => {
  it("bypasses an IPv6 target that matches a bare entry", () => {
    // `URL.hostname` returns `"[::1]"`, so the literal comparison used to test
    // `"[::1]" === "::1"` and never match — with `::1` in the DEFAULT bypass
    // list, loopback IPv6 was silently proxied.
    expect(shouldBypass("http://[::1]:3000/health", ["::1"])).toBe(true)
    expect(shouldBypass("http://[::1]:3000/health", ["[::1]"])).toBe(true)
    expect(shouldBypass("http://[2001:db8::1]/x", ["::1"])).toBe(false)
  })

  it("still matches an IPv6 CIDR entry", () => {
    expect(shouldBypass("http://[2001:db8::5]/x", ["2001:db8::/32"])).toBe(true)
    expect(shouldBypass("http://[2001:dead::5]/x", ["2001:db8::/32"])).toBe(false)
  })

  it("normalizes a bracketed hostname for matching", () => {
    expect(normalizeProxyHostForMatch("[::1]")).toBe("::1")
    expect(normalizeProxyHostForMatch(" PROXY.Corp ")).toBe("proxy.corp")
  })
})

describe("readNoProxy", () => {
  const direct = (env: Record<string, string>, url: string) =>
    shouldBypass(url, readNoProxy(env).entries)

  it("covers subdomains by convention, and only what is listed in the Host's own list", () => {
    const env = { NO_PROXY: "corp.test, .dot.test\t10.0.0.0/8" }
    expect(direct(env, "https://api.corp.test/")).toBe(true)
    expect(direct(env, "https://api.dot.test/")).toBe(true)
    expect(direct(env, "https://10.1.2.3/")).toBe(true)
    const exact = { ...env, COGNIA_NO_PROXY_EXACT: "1" }
    expect(direct(exact, "https://corp.test/")).toBe(true)
    expect(direct(exact, "https://api.corp.test/")).toBe(false)
    expect(direct(exact, "https://api.dot.test/")).toBe(true)
  })

  it("reads the upper-case name first, and the other when it is blank", () => {
    expect(readNoProxy({ NO_PROXY: "a.test", no_proxy: "b.test" }).entries).toEqual([".a.test"])
    expect(readNoProxy({ NO_PROXY: " ", no_proxy: "b.test" }).entries).toEqual([".b.test"])
    expect(readNoProxy({})).toEqual({ entries: [], unsupported: [] })
  })

  it("keeps * and reports a rule it cannot apply", () => {
    expect(readNoProxy({ NO_PROXY: "*" }).entries).toEqual(["*"])
    expect(readNoProxy({ NO_PROXY: "a.test,*intranet" })).toEqual({
      entries: [".a.test"],
      unsupported: ["*intranet"],
    })
  })
})
