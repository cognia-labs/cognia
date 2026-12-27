import {
  parseAppRules,
  parseHostnameRules,
  parseSelectionToolbarMode,
  normalizeSelectionActionLayout,
} from "./preferences"

describe("parseSelectionToolbarMode", () => {
  it("keeps a valid persisted mode", () => {
    expect(parseSelectionToolbarMode("manual")).toBe("manual")
    expect(parseSelectionToolbarMode("automatic")).toBe("automatic")
    expect(parseSelectionToolbarMode("off")).toBe("off")
  })

  it("fails closed for an absent or malformed persisted mode", () => {
    expect(parseSelectionToolbarMode(undefined)).toBe("off")
    expect(parseSelectionToolbarMode(null)).toBe("off")
    expect(parseSelectionToolbarMode("always")).toBe("off")
  })
})

describe("parseHostnameRules", () => {
  it("keeps only the normalized hostname of a rule", () => {
    expect(
      parseHostnameRules([
        "Example.COM",
        "*.Docs.Example.com",
        "https://accounts.example.com/path?token=secret#fragment",
        "example.com",
        "",
        "https://user:pass@example.net/private",
      ])
    ).toEqual({
      rules: ["example.com", "*.docs.example.com", "accounts.example.com", "example.net"],
      rejected: [],
    })
  })

  it("reports lines that cannot be enforced instead of dropping them", () => {
    expect(
      parseHostnameRules([
        "example.com",
        " https://example.com:8443 ",
        "file:///tmp/private",
        "*.not a host",
      ])
    ).toEqual({
      rules: ["example.com"],
      rejected: ["https://example.com:8443", "file:///tmp/private", "*.not a host"],
    })
  })
})

it("trims and deduplicates application names", () => {
  expect(parseAppRules([" 1Password", "Authy", "", "1Password "])).toEqual(["1Password", "Authy"])
})

describe("normalizeSelectionActionLayout", () => {
  it("deduplicates ids and retains disabled-plugin layout entries", () => {
    expect(
      normalizeSelectionActionLayout({
        ordered: ["copy", "plugin:a", "copy"],
        hidden: ["plugin:b", "plugin:b"],
        pinned: ["plugin:a", "plugin:a"],
      })
    ).toEqual({
      ordered: ["copy", "plugin:a"],
      hidden: ["plugin:b"],
      pinned: ["plugin:a"],
    })
  })

  it("fails closed for malformed persisted layout values", () => {
    expect(normalizeSelectionActionLayout(null)).toEqual({
      ordered: [],
      hidden: [],
      pinned: [],
    })
    expect(normalizeSelectionActionLayout({ ordered: ["copy", "", 42], hidden: "copy" })).toEqual({
      ordered: ["copy"],
      hidden: [],
      pinned: [],
    })
  })
})
