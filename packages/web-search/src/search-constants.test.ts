import {
  domainWithin,
  extractNormalizedHost,
  normalizeCustomSearchSource,
  normalizeSearchDomain,
  SEARCH_SOURCES,
} from "./search-constants"

describe("SEARCH_SOURCES", () => {
  it("contains only built-in domain research sources", () => {
    expect(SEARCH_SOURCES).toHaveLength(4)
    expect(SEARCH_SOURCES.map((source) => source.id)).not.toContain("duckduckgo")
    expect(SEARCH_SOURCES.map((source) => source.id)).not.toContain("bing")
  })

  it("each source has id, name, icon and domain strings", () => {
    for (const source of SEARCH_SOURCES) {
      expect(typeof source.id).toBe("string")
      expect(source.id.length).toBeGreaterThan(0)
      expect(typeof source.name).toBe("string")
      expect(typeof source.icon).toBe("string")
      expect(source.kind).toBe("domain")
      expect(source.domain.length).toBeGreaterThan(0)
    }
  })

  it("declares hard domain constraints for built-in sources", () => {
    expect(SEARCH_SOURCES).toEqual([
      expect.objectContaining({
        id: "wikipedia",
        kind: "domain",
        domain: "wikipedia.org",
      }),
      expect.objectContaining({ id: "arxiv", kind: "domain", domain: "arxiv.org" }),
      expect.objectContaining({ id: "github", kind: "domain", domain: "github.com" }),
      expect.objectContaining({
        id: "stackoverflow",
        kind: "domain",
        domain: "stackoverflow.com",
      }),
    ])
  })
})

describe("extractNormalizedHost & domainWithin", () => {
  it("strips leading www. and trailing root dots", () => {
    expect(extractNormalizedHost("https://www.Example.com./path")).toBe("example.com")
    expect(extractNormalizedHost("not a url")).toBeNull()
    expect(domainWithin("sub.blocked.com.", ["blocked.com"])).toBe(true)
    expect(domainWithin("evil-blocked.com", ["blocked.com"])).toBe(false)
  })
})

describe("normalizeCustomSearchSource", () => {
  it("normalizes a new custom source domain", () => {
    expect(
      normalizeCustomSearchSource({
        id: "docs",
        name: "Docs",
        domain: "HTTPS://Docs.Example.com/a",
      })
    ).toEqual({ id: "docs", name: "Docs", domain: "docs.example.com" })
  })

  it("upgrades a legacy source when its name is a domain", () => {
    expect(
      normalizeCustomSearchSource({ id: "legacy", name: "docs.example.com", icon: "📘" })
    ).toEqual({ id: "legacy", name: "docs.example.com", icon: "📘", domain: "docs.example.com" })
  })

  it("returns null for a legacy label that cannot be interpreted as a domain", () => {
    expect(normalizeCustomSearchSource({ id: "legacy", name: "My private docs" })).toBeNull()
  })
})

describe("normalizeSearchDomain", () => {
  it("normalizes URLs and rejects unsafe or invalid source values", () => {
    expect(normalizeSearchDomain("https://www.Docs.Example.com/path")).toBe("docs.example.com")
    expect(normalizeSearchDomain("https://alice:secret@example.com")).toBeNull()
    expect(normalizeSearchDomain("javascript:alert(1)")).toBeNull()
    expect(normalizeSearchDomain("internal handbook")).toBeNull()
  })
})
