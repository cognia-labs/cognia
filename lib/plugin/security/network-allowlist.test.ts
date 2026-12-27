import {
  applyNetworkAllowlistOverrides,
  applySecurityPostureToNetworkAccess,
  assertEgressAllowed,
  assertNetworkRequestAllowed,
  declaredNetworkDomains,
  effectiveNetworkDomains,
  evaluateEgress,
  evaluateNetworkRequest,
  hasNetworkAccessWidened,
  hasWildcardEgress,
  hostFromUrl,
  matchHost,
  normalizeAllowlistDomain,
  PluginEgressError,
  PluginNetworkPolicyError,
  reachesOwnProcess,
  type NetworkAllowlist,
  type ReachableProcess,
} from "./network-allowlist"
import fixtures from "../../../protocol/persistent-process-fixtures.json"

// The desktop Host runs the same cases in `persistent_processes.rs`.
describe("reachesOwnProcess", () => {
  const { rules, processes, requests } = fixtures.access
  const access = { processes: rules } as NetworkAllowlist
  const running = processes as unknown as ReachableProcess[]

  it.each(requests.map((request) => [request.method, request.url, request.allowed] as const))(
    "%s %s: %s",
    (method, url, allowed) => {
      expect(reachesOwnProcess(url, method, access, running)).toBe(allowed)
      // No other rule opens a loopback address, so this is the only way there.
      expect(evaluateNetworkRequest(url, "GET", { ...access, allowedDomains: ["*"] }).allowed).toBe(
        url.includes("example.com")
      )
    }
  )

  it("admits nothing without a rule or without a process", () => {
    const { method, url } = requests[0]
    expect(reachesOwnProcess(url, method, undefined, running)).toBe(false)
    expect(reachesOwnProcess(url, method, access, [])).toBe(false)
    expect(reachesOwnProcess("not a url", method, access, running)).toBe(false)
  })

  it("survives the person's edits and the strict posture, which are about other hosts", () => {
    const edited = applyNetworkAllowlistOverrides(
      { ...access, allowedDomains: ["*", "a.example"] },
      { added: [], removed: ["a.example"] }
    )
    expect(applySecurityPostureToNetworkAccess(edited, "strict")?.processes).toBe(access.processes)
  })
})

describe("hasNetworkAccessWidened", () => {
  const scoped: NetworkAllowlist = {
    rules: [{ domain: "api.example.com", methods: ["GET"], paths: ["/v1/*"] }],
  }

  it.each<[NetworkAllowlist | undefined, NetworkAllowlist | undefined, boolean]>([
    [undefined, { allowedDomains: ["example.com"] }, true],
    [{ allowedDomains: ["api.example.com"] }, { allowedDomains: ["example.com"] }, true],
    [{ allowedDomains: ["example.com"] }, { allowedDomains: ["*"] }, true],
    [{ allowedDomains: ["example.com"] }, { allowedDomains: ["other.com"] }, true],
    [{ allowedDomains: ["*"] }, { allowedDomains: ["example.com"] }, false],
    [{ allowedDomains: [" .EXAMPLE.com "] }, { allowedDomains: ["api.example.com"] }, false],
    [scoped, undefined, false],
    [undefined, { allowedDomains: [".*", "example.com.", "none", " "] }, false],
    [scoped, { allowedDomains: ["api.example.com"] }, true],
    [scoped, { rules: [] }, false],
    [scoped, { ...scoped, reasoning: "New explanation" }, false],
    [scoped, { rules: [{ ...scoped.rules![0], paths: ["/v1/items/*"] }] }, false],
    [scoped, { rules: [{ ...scoped.rules![0], domain: "example.com" }] }, true],
    [scoped, { rules: [{ ...scoped.rules![0], methods: ["GET", "POST"] }] }, true],
    [scoped, { rules: [{ ...scoped.rules![0], paths: ["/*"] }] }, true],
    [scoped, { rules: [{ ...scoped.rules![0], protocols: ["http", "https"] }] }, true],
    [scoped, { rules: [{ ...scoped.rules![0], ports: [443, 8443] }] }, true],
    [scoped, { rules: [{ ...scoped.rules![0], protocols: ["https"], ports: [443] }] }, false],
    [scoped, { allowedDomains: [], rules: [{ ...scoped.rules![0], domain: "*" }] }, false],
    [{ allowedDomains: ["api.example.com"] }, scoped, false],
  ])("compares effective authority %#", (current, next, widened) => {
    expect(hasNetworkAccessWidened(current, next)).toBe(widened)
  })

  it("combines old rules and compares path globs without treating narrowing as expansion", () => {
    const current: NetworkAllowlist = {
      rules: [
        { domain: "example.com", methods: ["GET"], paths: ["/v*/*"] },
        { domain: "example.com", methods: ["POST"], paths: ["/v*/*"] },
      ],
    }
    expect(
      hasNetworkAccessWidened(current, {
        rules: [{ domain: "api.example.com", methods: ["POST", "GET"], paths: ["/v1/items*"] }],
      })
    ).toBe(false)
    expect(
      hasNetworkAccessWidened(current, {
        rules: [{ domain: "api.example.com", methods: ["GET"], paths: ["/v1*"] }],
      })
    ).toBe(true)
  })

  it("reviews domain-only authority even when request rules are unchanged", () => {
    const current = { ...scoped, allowedDomains: ["api.example.com"] }
    expect(hasNetworkAccessWidened(current, { ...current, allowedDomains: ["*"] })).toBe(true)
    expect(
      hasNetworkAccessWidened(scoped, { ...scoped, allowedDomains: ["api.example.com"] })
    ).toBe(true)
    expect(
      hasNetworkAccessWidened(scoped, { ...scoped, allowedDomains: ["other.example.com"] })
    ).toBe(true)
    expect(hasNetworkAccessWidened({ ...scoped, allowedDomains: ["*"] }, current)).toBe(false)
  })

  it.each(["observe", undefined] as const)(
    "reviews literal credential policy loosening to %s",
    (literalCredentials) => {
      expect(
        hasNetworkAccessWidened(
          { ...scoped, literalCredentials: "inspect" },
          { ...scoped, literalCredentials }
        )
      ).toBe(true)
      expect(
        hasNetworkAccessWidened(
          { ...scoped, literalCredentials },
          { ...scoped, literalCredentials: "inspect" }
        )
      ).toBe(false)
    }
  )
})

describe("matchHost (mirrors Rust network_host_allowed)", () => {
  it("matches an exact host", () => {
    expect(matchHost("api.example.com", ["api.example.com"])).toBe(true)
  })

  it("matches a subdomain of a declared apex", () => {
    expect(matchHost("api.example.com", ["example.com"])).toBe(true)
    expect(matchHost("a.b.example.com", ["example.com"])).toBe(true)
  })

  it("does NOT match a sibling/unrelated host", () => {
    expect(matchHost("evil.com", ["example.com"])).toBe(false)
    // suffix-string but not a domain boundary: notexample.com must NOT match
    expect(matchHost("notexample.com", ["example.com"])).toBe(false)
  })

  it("treats '*' as any-host", () => {
    expect(matchHost("anything.dev", ["*"])).toBe(true)
  })

  it("ignores blank and 'none' entries", () => {
    expect(matchHost("example.com", ["none"])).toBe(false)
    expect(matchHost("example.com", ["", "  "])).toBe(false)
    expect(matchHost("example.com", [])).toBe(false)
  })

  it("normalizes case, trailing dots on host and leading dots on entries", () => {
    expect(matchHost("API.Example.COM.", [".example.com"])).toBe(true)
  })

  it("denies an empty host (fail-closed)", () => {
    expect(matchHost("", ["*"])).toBe(false)
    expect(matchHost("   ", ["example.com"])).toBe(false)
  })
})

describe("hostFromUrl", () => {
  it("extracts the hostname", () => {
    expect(hostFromUrl("https://api.example.com/v1?x=1")).toBe("api.example.com")
  })

  it("returns null for an unparseable URL", () => {
    expect(hostFromUrl("not a url")).toBeNull()
    expect(hostFromUrl("http://")).toBeNull()
  })
})

describe("evaluateEgress", () => {
  it("flags an unparseable URL as bad-url", () => {
    expect(evaluateEgress("http://", { allowedDomains: ["*"] })).toEqual({
      allowed: false,
      reason: "bad-url",
    })
  })

  it("denies non-HTTP schemes and private targets even when a wildcard is declared", () => {
    expect(evaluateEgress("file://example.com/private", { allowedDomains: ["*"] })).toEqual({
      allowed: false,
      reason: "bad-scheme",
    })
    expect(evaluateEgress("http://169.254.169.254/latest", { allowedDomains: ["*"] })).toEqual({
      allowed: false,
      reason: "private-host",
    })
  })

  describe("no declaration", () => {
    it("is denied under balanced posture (fail-closed)", () => {
      expect(evaluateEgress("https://x.com", undefined, "balanced")).toEqual({
        allowed: false,
        reason: "no-declaration",
      })
      expect(evaluateEgress("https://x.com", {}, "balanced")).toEqual({
        allowed: false,
        reason: "no-declaration",
      })
    })

    it("is denied under strict posture", () => {
      expect(evaluateEgress("https://x.com", undefined, "strict")).toEqual({
        allowed: false,
        reason: "strict-no-declaration",
      })
    })

    it("is denied when posture omitted (defaults to balanced, fail-closed)", () => {
      expect(evaluateEgress("https://x.com", undefined).allowed).toBe(false)
    })
  })

  it("allows any host with a wildcard declaration", () => {
    expect(evaluateEgress("https://random.io", { allowedDomains: ["*"] })).toEqual({
      allowed: true,
      reason: "wildcard",
    })
  })

  it("allows a declared host / subdomain", () => {
    expect(evaluateEgress("https://api.github.com/x", { allowedDomains: ["github.com"] })).toEqual({
      allowed: true,
      reason: "host-match",
    })
  })

  it("denies an undeclared host even with an allowlist present", () => {
    expect(evaluateEgress("https://evil.com", { allowedDomains: ["github.com"] })).toEqual({
      allowed: false,
      reason: "host-denied",
    })
  })

  it("denies all when the allowlist is empty or ['none']", () => {
    expect(evaluateEgress("https://x.com", { allowedDomains: [] }).allowed).toBe(false)
    expect(evaluateEgress("https://x.com", { allowedDomains: [] }, "balanced").allowed).toBe(false)
    expect(evaluateEgress("https://x.com", { allowedDomains: ["none"] }).allowed).toBe(false)
  })

  describe("strict posture", () => {
    it("refuses a host only the wildcard admitted", () => {
      expect(evaluateEgress("https://random.io", { allowedDomains: ["*"] }, "strict")).toEqual({
        allowed: false,
        reason: "strict-wildcard",
      })
      expect(
        evaluateEgress(
          "https://random.io",
          { rules: [{ domain: "*", methods: ["GET"], paths: ["*"] }] },
          "strict"
        )
      ).toEqual({ allowed: false, reason: "strict-wildcard" })
    })

    it("still admits the named domains beside the wildcard", () => {
      const access = { allowedDomains: ["*", "api.a.com"] }
      expect(evaluateEgress("https://x.api.a.com/v1", access, "strict")).toEqual({
        allowed: true,
        reason: "host-match",
      })
      expect(evaluateEgress("https://b.com/", access, "strict").reason).toBe("strict-wildcard")
    })

    it("leaves a named allowlist alone", () => {
      expect(
        evaluateEgress("https://api.github.com/", { allowedDomains: ["github.com"] }, "strict")
      ).toEqual({ allowed: true, reason: "host-match" })
      expect(
        evaluateEgress("https://evil.com/", { allowedDomains: ["github.com"] }, "strict")
      ).toEqual({ allowed: false, reason: "host-denied" })
    })
  })
})

describe("hasWildcardEgress", () => {
  it("is true for a wildcard no named entry narrows", () => {
    expect(hasWildcardEgress({ allowedDomains: ["*"] })).toBe(true)
    expect(hasWildcardEgress({ allowedDomains: [" * ", "a.com"] })).toBe(true)
    expect(hasWildcardEgress({ rules: [{ domain: "*", methods: ["GET"], paths: ["*"] }] })).toBe(
      true
    )
    expect(
      hasWildcardEgress({
        allowedDomains: ["*"],
        rules: [{ domain: "*", methods: ["GET"], paths: ["*"] }],
      })
    ).toBe(true)
  })

  it("is false for named entries, no declaration and a wildcard clamped to names", () => {
    expect(hasWildcardEgress(undefined)).toBe(false)
    expect(hasWildcardEgress({})).toBe(false)
    expect(hasWildcardEgress({ allowedDomains: ["a.com"] })).toBe(false)
    expect(
      hasWildcardEgress({
        allowedDomains: ["*"],
        rules: [{ domain: "api.a.com", methods: ["GET"], paths: ["*"] }],
      })
    ).toBe(false)
    expect(
      hasWildcardEgress({
        allowedDomains: ["a.com"],
        rules: [{ domain: "*", methods: ["GET"], paths: ["*"] }],
      })
    ).toBe(false)
  })
})

describe("applySecurityPostureToNetworkAccess", () => {
  it("changes nothing under balanced or without a wildcard", () => {
    const wildcard: NetworkAllowlist = { allowedDomains: ["*"] }
    const named: NetworkAllowlist = { allowedDomains: ["a.com"] }
    expect(applySecurityPostureToNetworkAccess(wildcard, "balanced")).toBe(wildcard)
    expect(applySecurityPostureToNetworkAccess(named, "strict")).toBe(named)
    expect(applySecurityPostureToNetworkAccess(undefined, "strict")).toBeUndefined()
  })

  it("drops the wildcard and keeps the named domains under strict", () => {
    expect(
      applySecurityPostureToNetworkAccess(
        { allowedDomains: ["*", "a.com", "none"], reasoning: "r" },
        "strict"
      )
    ).toEqual({ allowedDomains: ["a.com"], reasoning: "r" })
    const onlyWildcard = applySecurityPostureToNetworkAccess({ allowedDomains: ["*"] }, "strict")
    expect(onlyWildcard).toEqual({ allowedDomains: [] })
    expect(evaluateEgress("https://a.com/", onlyWildcard, "balanced").allowed).toBe(false)
  })

  it("keeps the reach of a wildcard that only clamped named rules", () => {
    const rules = [{ domain: "api.a.com", methods: ["GET" as const], paths: ["/v1/*"] }]
    expect(applySecurityPostureToNetworkAccess({ allowedDomains: ["*"], rules }, "strict")).toEqual(
      { allowedDomains: ["api.a.com"], rules }
    )
  })

  it("narrows a wildcard rule to the named domains it was clamped to", () => {
    const access: NetworkAllowlist = {
      allowedDomains: ["a.com", "b.com"],
      rules: [{ domain: "*", methods: ["GET"], paths: ["/x/*"], ports: [8443] }],
    }
    const strict = applySecurityPostureToNetworkAccess(access, "strict")
    expect(strict).toEqual({
      allowedDomains: ["a.com", "b.com"],
      rules: [
        { domain: "a.com", methods: ["GET"], paths: ["/x/*"], ports: [8443] },
        { domain: "b.com", methods: ["GET"], paths: ["/x/*"], ports: [8443] },
      ],
    })
    expect(hasNetworkAccessWidened(access, strict)).toBe(false)
  })

  it("removes a wildcard rule nothing named clamps, so its methods cannot widen a named rule", () => {
    const access: NetworkAllowlist = {
      rules: [
        { domain: "*", methods: ["POST"], paths: ["*"] },
        { domain: "b.com", methods: ["GET"], paths: ["/read/*"] },
      ],
    }
    const strict = applySecurityPostureToNetworkAccess(access, "strict")
    expect(strict).toEqual({ rules: [{ domain: "b.com", methods: ["GET"], paths: ["/read/*"] }] })
    expect(evaluateNetworkRequest("https://b.com/write", "POST", access, "balanced").allowed).toBe(
      true
    )
    expect(evaluateNetworkRequest("https://b.com/write", "POST", access, "strict").allowed).toBe(
      false
    )
    expect(evaluateNetworkRequest("https://b.com/read/1", "GET", access, "strict").allowed).toBe(
      true
    )
  })

  it("keeps the domains a person added to a wildcard declaration", () => {
    const effective = applyNetworkAllowlistOverrides(
      { allowedDomains: ["*"] },
      { added: ["granted.com"], removed: [] }
    )
    const strict = applySecurityPostureToNetworkAccess(effective, "strict")
    expect(strict?.allowedDomains).toEqual(["granted.com"])
    expect(evaluateEgress("https://granted.com/", strict, "strict").allowed).toBe(true)
    expect(evaluateEgress("https://other.com/", strict, "strict").allowed).toBe(false)
  })

  it("is idempotent", () => {
    const access: NetworkAllowlist = {
      allowedDomains: ["*", "a.com"],
      rules: [{ domain: "*", methods: ["GET"], paths: ["*"] }],
    }
    const once = applySecurityPostureToNetworkAccess(access, "strict")
    expect(applySecurityPostureToNetworkAccess(once, "strict")).toBe(once)
  })
})

describe("assertEgressAllowed", () => {
  it("does not throw for an allowed target", () => {
    expect(() =>
      assertEgressAllowed("p", "https://api.example.com", { allowedDomains: ["example.com"] })
    ).not.toThrow()
  })

  it("throws PluginEgressError for a denied target", () => {
    try {
      assertEgressAllowed("my-plugin", "https://evil.com/x", {
        allowedDomains: ["example.com"],
      })
      throw new Error("expected to throw")
    } catch (e) {
      expect(e).toBeInstanceOf(PluginEgressError)
      const err = e as PluginEgressError
      expect(err.pluginId).toBe("my-plugin")
      expect(err.host).toBe("evil.com")
      expect(err.reason).toBe("host-denied")
      expect(err.message).toContain("evil.com")
      expect(err.message).toContain("my-plugin")
    }
  })

  it("throws for an undeclared allowlist under balanced (fail-closed)", () => {
    try {
      assertEgressAllowed("p", "https://anything.dev/x", undefined, "balanced")
      throw new Error("expected to throw")
    } catch (e) {
      expect(e).toBeInstanceOf(PluginEgressError)
      expect((e as PluginEgressError).reason).toBe("no-declaration")
    }
  })

  it("uses the raw url as host when unparseable", () => {
    try {
      assertEgressAllowed("p", "http://", { allowedDomains: ["x.com"] })
      throw new Error("expected to throw")
    } catch (e) {
      expect((e as PluginEgressError).host).toBe("http://")
      expect((e as PluginEgressError).reason).toBe("bad-url")
    }
  })
})

describe("method and path policy", () => {
  const policy = {
    rules: [
      {
        domain: "api.example.com",
        methods: ["GET" as const],
        paths: ["/api/logs/*", "/api/metrics"],
        protocols: ["https" as const],
        ports: [443],
      },
    ],
  }

  it("derives the domain allowlist from rules", () => {
    expect(evaluateEgress("https://api.example.com/api/logs/recent", policy)).toEqual({
      allowed: true,
      reason: "host-match",
    })
  })

  it("matches method and pathname together", () => {
    expect(
      evaluateNetworkRequest("https://api.example.com/api/logs/recent?limit=5", "GET", policy)
        .allowed
    ).toBe(true)
    expect(
      evaluateNetworkRequest("https://api.example.com/api/logs/recent", "DELETE", policy).allowed
    ).toBe(false)
    expect(evaluateNetworkRequest("https://api.example.com/api/admin", "GET", policy).allowed).toBe(
      false
    )
  })

  it("throws a policy-specific error after the domain has matched", () => {
    expect(() =>
      assertNetworkRequestAllowed(
        "sre-plugin",
        "https://api.example.com/api/logs/recent",
        "POST",
        policy
      )
    ).toThrow(PluginNetworkPolicyError)
  })

  it("defaults least-privilege rules to HTTPS/443 and honors explicit protocol and ports", () => {
    const defaulted = {
      rules: [{ domain: "api.example.com", methods: ["GET" as const], paths: ["/*"] }],
    }
    expect(evaluateNetworkRequest("https://api.example.com/data", "GET", defaulted).allowed).toBe(
      true
    )
    expect(evaluateNetworkRequest("http://api.example.com/data", "GET", defaulted)).toMatchObject({
      allowed: false,
      reason: "protocol-denied",
    })
    expect(
      evaluateNetworkRequest("https://api.example.com:8443/data", "GET", defaulted)
    ).toMatchObject({ allowed: false, reason: "port-denied" })

    const explicit = {
      rules: [
        {
          domain: "api.example.com",
          methods: ["GET" as const],
          paths: ["/*"],
          protocols: ["http" as const],
          ports: [8080],
        },
      ],
    }
    expect(
      evaluateNetworkRequest("http://api.example.com:8080/data", "GET", explicit).allowed
    ).toBe(true)
  })
})

describe("normalizeAllowlistDomain", () => {
  it.each([
    ["api.example.com", "api.example.com"],
    ["  API.Example.COM ", "api.example.com"],
    ["https://api.example.com/v1?x=1", "api.example.com"],
    [".example.com", "example.com"],
    ["*", "*"],
    ["10.0.0.1", "10.0.0.1"],
  ])("accepts %j as %j", (input, expected) => {
    expect(normalizeAllowlistDomain(input)).toBe(expected)
  })

  it.each([
    "",
    "none",
    "*.example.com",
    "example.com.",
    "example.com:8080",
    "https://example.com:8443/",
    "example.com/path",
    "-bad.example.com",
    "bad_label.example.com",
    "http://",
    `${"a".repeat(64)}.com`,
  ])("refuses %j", (input) => {
    expect(normalizeAllowlistDomain(input)).toBeNull()
  })
})

describe("declaredNetworkDomains", () => {
  it("reads allowedDomains, normalized and deduplicated, without none", () => {
    expect(
      declaredNetworkDomains({ allowedDomains: ["A.com", ".a.com", "none", " ", "b.com"] })
    ).toEqual(["a.com", "b.com"])
  })

  it("falls back to the rules' domains and is empty without a declaration", () => {
    expect(
      declaredNetworkDomains({
        rules: [{ domain: "api.x.com", methods: ["GET"], paths: ["/*"] }],
      })
    ).toEqual(["api.x.com"])
    expect(declaredNetworkDomains(undefined)).toEqual([])
  })
})

describe("applyNetworkAllowlistOverrides", () => {
  const declared: NetworkAllowlist = {
    allowedDomains: ["api.a.com", "cdn.b.com"],
    reasoning: "r",
  }

  it("returns the declaration itself without edits", () => {
    expect(applyNetworkAllowlistOverrides(declared, undefined)).toBe(declared)
    expect(applyNetworkAllowlistOverrides(declared, { added: [], removed: [] })).toBe(declared)
  })

  it("takes removed domains away and grants added ones", () => {
    const effective = applyNetworkAllowlistOverrides(declared, {
      added: ["new.c.com", "https://api.a.com/x", "not a host"],
      removed: ["CDN.b.com"],
    })
    expect(effective).toEqual({ allowedDomains: ["api.a.com", "new.c.com"], reasoning: "r" })
    expect(evaluateEgress("https://new.c.com/x", effective).allowed).toBe(true)
    expect(evaluateEgress("https://cdn.b.com/x", effective).allowed).toBe(false)
    expect(effectiveNetworkDomains(effective)).toEqual(["api.a.com", "new.c.com"])
  })

  it("denies all egress once every declared domain is removed", () => {
    const effective = applyNetworkAllowlistOverrides(declared, {
      added: [],
      removed: ["api.a.com", "cdn.b.com"],
    })
    expect(effective?.allowedDomains).toEqual([])
    expect(evaluateEgress("https://api.a.com/", effective).allowed).toBe(false)
  })

  it("gives a plugin that declared nothing exactly the added domains", () => {
    const effective = applyNetworkAllowlistOverrides(undefined, {
      added: ["granted.com"],
      removed: [],
    })
    expect(effective).toEqual({ allowedDomains: ["granted.com"] })
    expect(evaluateEgress("https://granted.com/", effective).allowed).toBe(true)
    expect(evaluateEgress("https://other.com/", effective).allowed).toBe(false)
  })

  it("drops a removed domain's rules and grants an added domain a full rule on a rules-only manifest", () => {
    const rulesOnly: NetworkAllowlist = {
      rules: [
        { domain: "api.a.com", methods: ["GET"], paths: ["/v1/*"] },
        { domain: "old.b.com", methods: ["POST"], paths: ["/*"] },
      ],
    }
    const effective = applyNetworkAllowlistOverrides(rulesOnly, {
      added: ["new.c.com"],
      removed: ["old.b.com"],
    })
    expect(effective?.allowedDomains).toBeUndefined()
    expect(effective?.rules).toEqual([
      { domain: "api.a.com", methods: ["GET"], paths: ["/v1/*"] },
      {
        domain: "new.c.com",
        methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"],
        paths: ["*"],
        protocols: ["http", "https"],
      },
    ])
    expect(evaluateNetworkRequest("https://new.c.com/any/path", "DELETE", effective).allowed).toBe(
      true
    )
    expect(evaluateNetworkRequest("https://old.b.com/x", "POST", effective).allowed).toBe(false)
    expect(effectiveNetworkDomains(effective)).toEqual(["api.a.com", "new.c.com"])
  })

  it("matches multi-wildcard path patterns linearly without backtracking", () => {
    const allowlist: NetworkAllowlist = {
      rules: [
        {
          domain: "api.example.com",
          methods: ["GET"],
          paths: ["/a*b*c*d*e*f*g*h*i*j*k*end"],
        },
      ],
    }
    const adversarial = `https://api.example.com/${"a".repeat(200)}b${"c".repeat(200)}no-match`
    const start = Date.now()
    expect(evaluateNetworkRequest(adversarial, "GET", allowlist).allowed).toBe(false)
    expect(Date.now() - start).toBeLessThan(100)
    expect(
      evaluateNetworkRequest("https://api.example.com/a1b2c3d4e5f6g7h8i9j0k_end", "GET", allowlist)
        .allowed
    ).toBe(true)
  })
})
