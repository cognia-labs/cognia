import {
  extractDomain,
  getRootDomain,
  determineSourceType,
  calculateCredibilityScore,
  getCredibilityLevel,
  getTrustIndicators,
  getWarningIndicators,
  verifySource,
  verifySearchResults,
  applySourceVerificationPolicy,
} from "./source-verification"
import type { SearchResult } from "./types"

function makeResult(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    title: "Result",
    url: "https://example.com/page",
    content: "Some content here.",
    score: 1,
    ...overrides,
  }
}

describe("extractDomain", () => {
  it("strips www and lowercases", () => {
    expect(extractDomain("https://WWW.Example.com/path")).toBe("example.com")
  })

  it("returns lowercase fallback for invalid URL", () => {
    expect(extractDomain("not a url")).toBe("not a url")
  })
})

describe("getRootDomain", () => {
  it("returns same value for short domains", () => {
    expect(getRootDomain("example.com")).toBe("example.com")
  })

  it("returns last 2 parts for normal subdomain", () => {
    expect(getRootDomain("api.example.com")).toBe("example.com")
  })

  it("preserves third part for special TLDs", () => {
    expect(getRootDomain("subdomain.example.co.uk")).toBe("example.co.uk")
    expect(getRootDomain("foo.gov.uk")).toBe("foo.gov.uk")
  })
})

describe("determineSourceType", () => {
  it("recognizes government domains", () => {
    expect(determineSourceType("cdc.gov")).toBe("government")
    expect(determineSourceType("gov.cn")).toBe("government")
    expect(determineSourceType("foo.gov.uk")).toBe("government")
  })

  it("recognizes academic domains", () => {
    expect(determineSourceType("mit.edu")).toBe("academic")
    expect(determineSourceType("arxiv.org")).toBe("academic")
    expect(determineSourceType("foo.ac.uk")).toBe("academic")
  })

  it("recognizes news domains", () => {
    expect(determineSourceType("nytimes.com")).toBe("news")
  })

  it("recognizes encyclopedia domains", () => {
    expect(determineSourceType("en.wikipedia.org")).toBe("encyclopedia")
  })

  it("recognizes social, blog, forum, ecommerce", () => {
    expect(determineSourceType("twitter.com")).toBe("social")
    expect(determineSourceType("medium.com")).toBe("blog")
    expect(determineSourceType("stackoverflow.com")).toBe("forum")
  })

  it("falls back to unknown", () => {
    expect(determineSourceType("randomsite12345.zzz")).toBe("unknown")
  })
})

describe("calculateCredibilityScore", () => {
  it("rewards high-trust types and HTTPS", () => {
    const govScore = calculateCredibilityScore("cdc.gov", "government", true)
    const blogScore = calculateCredibilityScore("medium.com", "blog", true)
    expect(govScore).toBeGreaterThan(blogScore)
  })

  it("penalizes non-HTTPS", () => {
    const a = calculateCredibilityScore("example.com", "official", true)
    const b = calculateCredibilityScore("example.com", "official", false)
    expect(a).toBeGreaterThan(b)
  })

  it("penalizes suspicious patterns", () => {
    const score = calculateCredibilityScore("free-download12345.tk", "unknown", true)
    expect(score).toBeLessThan(50)
  })

  it("clamps to [0, 100]", () => {
    const high = calculateCredibilityScore("cdc.gov", "government", true)
    const low = calculateCredibilityScore("a".repeat(60), "unknown", false)
    expect(high).toBeLessThanOrEqual(100)
    expect(low).toBeGreaterThanOrEqual(0)
  })

  it("penalizes excessive subdomains", () => {
    const a = calculateCredibilityScore("example.com", "unknown", true)
    const b = calculateCredibilityScore("a.b.c.d.example.com", "unknown", true)
    expect(a).toBeGreaterThan(b)
  })
})

describe("getCredibilityLevel", () => {
  it("buckets correctly", () => {
    expect(getCredibilityLevel(90)).toBe("high")
    expect(getCredibilityLevel(60)).toBe("medium")
    expect(getCredibilityLevel(30)).toBe("low")
    expect(getCredibilityLevel(10)).toBe("unknown")
  })
})

describe("getTrustIndicators / getWarningIndicators", () => {
  it("trust indicators include HTTPS", () => {
    const ind = getTrustIndicators("example.com", "official", true)
    expect(ind).toContain("Secure HTTPS connection")
  })

  it("warning indicators include non-HTTPS", () => {
    const w = getWarningIndicators("example.com", "unknown", false)
    expect(w).toContain("Not using secure HTTPS connection")
  })

  it("warns about suspicious domain patterns", () => {
    const w = getWarningIndicators("free-download.tk", "unknown", true)
    expect(w.some((x) => x.includes("suspicious"))).toBe(true)
  })

  it("warns about complex domain structure", () => {
    const w = getWarningIndicators("a.b.c.d.e.com", "unknown", true)
    expect(w.some((x) => x.includes("complex"))).toBe(true)
  })

  it("includes type-specific labels", () => {
    expect(getTrustIndicators("cdc.gov", "government", true)).toEqual(
      expect.arrayContaining([expect.stringContaining("government")])
    )
    expect(getTrustIndicators("mit.edu", "academic", true)).toEqual(
      expect.arrayContaining([expect.stringContaining("Academic")])
    )
    expect(getTrustIndicators("nytimes.com", "news", true)).toEqual(
      expect.arrayContaining([expect.stringContaining("news")])
    )
    expect(getTrustIndicators("wikipedia.org", "encyclopedia", true)).toEqual(
      expect.arrayContaining([expect.stringContaining("encyclopedia")])
    )
  })

  it("includes well-known platform marker", () => {
    expect(getTrustIndicators("github.com", "official", true)).toEqual(
      expect.arrayContaining([expect.stringContaining("Well-established")])
    )
  })

  it("warns about social/blog/forum/unknown sources", () => {
    expect(getWarningIndicators("twitter.com", "social", true)).toEqual(
      expect.arrayContaining([expect.stringContaining("Social media")])
    )
    expect(getWarningIndicators("medium.com", "blog", true)).toEqual(
      expect.arrayContaining([expect.stringContaining("Personal blog")])
    )
    expect(getWarningIndicators("reddit.com", "forum", true)).toEqual(
      expect.arrayContaining([expect.stringContaining("Forum")])
    )
    expect(getWarningIndicators("xyz.zzz", "unknown", true)).toEqual(
      expect.arrayContaining([expect.stringContaining("Unknown")])
    )
  })
})

describe("verifySource", () => {
  it("returns a complete verification result", () => {
    const r = verifySource("https://www.example.com/path")
    expect(r.url).toBe("https://www.example.com/path")
    expect(r.domain).toBe("example.com")
    expect(r.isHttps).toBe(true)
    expect(typeof r.credibilityScore).toBe("number")
  })
})

describe("verifySearchResults", () => {
  it("verifies all results", () => {
    const results = [makeResult({ url: "https://a.com" }), makeResult({ url: "https://b.com" })]
    expect(verifySearchResults(results)).toHaveLength(2)
  })
})

describe("spoofing & trailing-dot regressions", () => {
  it("does not classify spoofed .gov. / .edu. / .ac. subdomains as government or academic", () => {
    expect(determineSourceType("fake.gov.attacker.com")).toBe("unknown")
    expect(determineSourceType("evil.edu.phishing.xyz")).toBe("unknown")
    expect(determineSourceType("x.ac.evil.com")).toBe("unknown")
    expect(determineSourceType("data.gov.uk")).toBe("government")
    expect(determineSourceType("cs.ox.ac.uk")).toBe("academic")
  })

  it("does not award well-established platform indicator to substring-spoofed domains", () => {
    const indicators = getTrustIndicators("evil-github.com.attacker.xyz", "unknown", true)
    expect(indicators).not.toContain("Well-established platform")
    expect(getTrustIndicators("docs.github.com", "official", true)).toContain(
      "Well-established platform"
    )
  })

  it("strips trailing root dots in extractDomain", () => {
    expect(extractDomain("https://blocked.example./page")).toBe("blocked.example")
  })
})

describe("applySourceVerificationPolicy", () => {
  const high = makeResult({ url: "https://cdc.gov/health" })
  const unknown = makeResult({ url: "https://news.unknown-example.test/story" })

  it("is a no-op when verification is disabled or legacy mode is disabled", () => {
    const results = [unknown, high]
    expect(applySourceVerificationPolicy(results, { enabled: false })).toBe(results)
    expect(applySourceVerificationPolicy(results, { enabled: true, mode: "disabled" })).toBe(
      results
    )
  })

  it("preserves provider relevance ordering instead of re-sorting by static credibility", () => {
    const results = [unknown, high]
    expect(
      applySourceVerificationPolicy(results, {
        enabled: true,
        autoFilterLowCredibility: false,
      }).map((r) => r.url)
    ).toEqual([unknown.url, high.url])
  })

  it("blocks exact domains, subdomains, and trailing-dot URLs", () => {
    const results = [
      high,
      makeResult({ url: "https://spam.test/a" }),
      makeResult({ url: "https://sub.spam.test/b" }),
      makeResult({ url: "https://spam.test./c" }),
    ]
    expect(
      applySourceVerificationPolicy(results, {
        enabled: true,
        blockedDomains: ["HTTPS://SPAM.TEST/path"],
      }).map((result) => result.url)
    ).toEqual([high.url])
  })

  it("honors trustedDomains during low-credibility filtering and source verification", () => {
    const lowCustom = makeResult({ url: "http://internal-blog.custom.test/post" })
    expect(verifySource(lowCustom.url, { trustedDomains: ["custom.test"] })).toMatchObject({
      credibilityLevel: "high",
      credibilityScore: 100,
      userTrusted: true,
    })
    expect(
      applySourceVerificationPolicy([lowCustom, unknown, high], {
        enabled: true,
        autoFilterLowCredibility: true,
        minimumCredibilityScore: 0.75,
        trustedDomains: ["custom.test"],
      }).map((r) => r.url)
    ).toEqual([lowCustom.url, high.url])
  })

  it("applies normalized minimum credibility while preserving relevance order", () => {
    expect(
      applySourceVerificationPolicy([unknown, high], {
        enabled: true,
        autoFilterLowCredibility: true,
        minimumCredibilityScore: 0.75,
      }).map((result) => result.url)
    ).toEqual([high.url])
  })

  it("accepts a legacy 0-100 credibility threshold", () => {
    expect(
      applySourceVerificationPolicy([unknown, high], {
        enabled: true,
        autoFilterLowCredibility: true,
        minimumCredibilityScore: 75,
      }).map((result) => result.url)
    ).toEqual([high.url])
  })
})
