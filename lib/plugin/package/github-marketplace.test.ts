import {
  fetchAllSourceEntries,
  fetchMarketplaceCatalog,
  fetchSourceResult,
  MarketplaceCatalogError,
  sourceFailureCode,
} from "./github-marketplace"
import { GITHUB_RATE_LIMIT_MESSAGE } from "./github-source"

const fetchGithubFileMock = jest.fn()
jest.mock("./github-source", () => ({
  ...jest.requireActual("./github-source"),
  fetchGithubFile: (...a: unknown[]) => fetchGithubFileMock(...a),
}))

const CATALOG = JSON.stringify({
  name: "Acme Plugins",
  owner: { name: "Acme" },
  plugins: [
    { name: "Alpha", source: "./packages/alpha", description: "First", version: "1.0.0" },
    { name: "Beta", source: "packages/beta", id: "acme.beta" },
  ],
})

describe("fetchMarketplaceCatalog", () => {
  beforeEach(() => fetchGithubFileMock.mockReset())

  it("parses the catalog into entries carrying their github origin", async () => {
    fetchGithubFileMock.mockImplementation(async (_ref: unknown, path: string) =>
      path === "marketplace.json" ? CATALOG : null
    )
    const catalog = await fetchMarketplaceCatalog("acme/store")
    expect(catalog.name).toBe("Acme Plugins")
    expect(catalog.entries).toHaveLength(2)
    expect(catalog.id).toBe("acme/store")
    expect(catalog.owner).toBe("Acme")
    expect(catalog.catalogPath).toBe("marketplace.json")
    expect(catalog.repoUrl).toBe("https://github.com/acme/store")

    const alpha = catalog.entries[0]
    expect(alpha.id).toBe("acme/store:Alpha") // no explicit id → synthetic key
    expect(alpha.author).toBe("Acme")
    expect(alpha.github).toEqual({
      owner: "acme",
      repo: "store",
      ref: undefined,
      subdir: "packages/alpha", // leading ./ stripped
    })

    const beta = catalog.entries[1]
    expect(beta.id).toBe("acme.beta") // explicit id honoured
    expect(beta.github.subdir).toBe("packages/beta")
  })

  it("falls back to .cognia/marketplace.json and reports where it found it", async () => {
    fetchGithubFileMock.mockImplementation(async (_ref: unknown, path: string) =>
      path === ".cognia/marketplace.json" ? CATALOG : null
    )
    const catalog = await fetchMarketplaceCatalog("acme/store")
    expect(catalog.entries).toHaveLength(2)
    expect(catalog.catalogPath).toBe(".cognia/marketplace.json")
  })

  it("carries a pinned ref into the id and the repo URL", async () => {
    fetchGithubFileMock.mockImplementation(async (_ref: unknown, path: string) =>
      path === "marketplace.json" ? CATALOG : null
    )
    const catalog = await fetchMarketplaceCatalog("acme/store@next")
    expect(catalog.id).toBe("acme/store@next")
    expect(catalog.repoUrl).toBe("https://github.com/acme/store/tree/next")
  })

  it("throws a coded error when no catalog exists", async () => {
    fetchGithubFileMock.mockResolvedValue(null)
    const error = await fetchMarketplaceCatalog("acme/empty").catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MarketplaceCatalogError)
    expect((error as MarketplaceCatalogError).code).toBe("no-catalog")
    expect((error as Error).message).toMatch(/no marketplace.json/i)
  })

  it("throws on invalid JSON", async () => {
    fetchGithubFileMock.mockResolvedValue("{not json")
    await expect(fetchMarketplaceCatalog("acme/bad")).rejects.toThrow(/valid JSON/i)
  })

  it("throws when the catalog lists neither plugins nor cogpacks", async () => {
    fetchGithubFileMock.mockResolvedValue(JSON.stringify({ name: "x" }))
    await expect(fetchMarketplaceCatalog("acme/x")).rejects.toMatchObject({ code: "no-listing" })
    fetchGithubFileMock.mockResolvedValue("null")
    await expect(fetchMarketplaceCatalog("acme/x")).rejects.toMatchObject({ code: "no-listing" })
  })

  it("resolves presets against catalog plugin names, keeping missing ones", async () => {
    fetchGithubFileMock.mockImplementation(async (_ref: unknown, path: string) =>
      path === "marketplace.json"
        ? JSON.stringify({
            name: "Acme Plugins",
            plugins: [
              { name: "Alpha", source: "./packages/alpha" },
              { name: "Beta", source: "packages/beta" },
            ],
            presets: [
              {
                name: "starter",
                description: "The essentials",
                plugins: ["Beta", "Alpha", "Ghost"],
              },
            ],
          })
        : null
    )
    const catalog = await fetchMarketplaceCatalog("acme/store")
    expect(catalog.presets).toHaveLength(1)
    const preset = catalog.presets[0]
    expect(preset.id).toBe("acme/store:starter")
    expect(preset.description).toBe("The essentials")
    // Members resolve to entries in the preset's declared order, not the
    // catalog's — "Beta" is listed before "Alpha".
    expect(preset.members.map((m) => m.name)).toEqual(["Beta", "Alpha"])
    expect(preset.members[0].github.subdir).toBe("packages/beta")
    // A name no catalog plugin carries is reported, not silently dropped.
    expect(preset.missingPlugins).toEqual(["Ghost"])
  })

  it("produces an empty preset list when the catalog declares none", async () => {
    fetchGithubFileMock.mockImplementation(async (_ref: unknown, path: string) =>
      path === "marketplace.json" ? CATALOG : null
    )
    const catalog = await fetchMarketplaceCatalog("acme/store")
    expect(catalog.presets).toEqual([])
  })

  it("drops malformed presets but keeps well-formed ones", async () => {
    fetchGithubFileMock.mockImplementation(async (_ref: unknown, path: string) =>
      path === "marketplace.json"
        ? JSON.stringify({
            plugins: [{ name: "Alpha", source: "./a" }],
            presets: [
              42, // no name → dropped
              { name: "ok", plugins: "Alpha" }, // plugins not an array → no members
              { name: "real", plugins: ["Alpha", 7] }, // non-string filtered
            ],
          })
        : null
    )
    const catalog = await fetchMarketplaceCatalog("acme/store")
    expect(catalog.presets.map((p) => p.name)).toEqual(["ok", "real"])
    expect(catalog.presets[0].members).toEqual([])
    expect(catalog.presets[1].members.map((m) => m.name)).toEqual(["Alpha"])
  })

  it("falls back to owner/repo when the catalog names nobody", async () => {
    fetchGithubFileMock.mockResolvedValue(
      JSON.stringify({ name: "   ", owner: {}, plugins: [{ name: "Alpha", source: "./" }] })
    )
    const catalog = await fetchMarketplaceCatalog("acme/store")
    expect(catalog.name).toBe("acme/store")
    expect(catalog.owner).toBeUndefined()
    // A plugin at the repo root has no subdir to point the installer at.
    expect(catalog.entries[0].github.subdir).toBeUndefined()
    expect(catalog.entries[0].author).toBeUndefined()
  })
})

// 32 bytes of 0x01, base64 — a well-formed Ed25519 public key.
const KEY = Buffer.alloc(32, 1).toString("base64")
const SHA = "a".repeat(64)

describe("catalog cogpacks", () => {
  beforeEach(() => fetchGithubFileMock.mockReset())

  const withCatalog = (catalog: unknown) =>
    fetchGithubFileMock.mockImplementation(async (_ref: unknown, path: string) =>
      path === "marketplace.json" ? JSON.stringify(catalog) : null
    )

  it("shelves pinned cogpacks from the repository and from HTTPS", async () => {
    withCatalog({
      plugins: [],
      cogpacks: [
        {
          name: "Starter",
          description: " The basics ",
          version: "1.2.0",
          url: "./packs/starter.cogpack",
          sha256: SHA.toUpperCase(),
          publisherKey: KEY,
        },
        { name: "Remote", url: "https://example.com/r.cogpack", sha256: SHA, publisherKey: KEY },
      ],
    })
    const catalog = await fetchMarketplaceCatalog("acme/store@v1")
    expect(catalog.rejectedCogpacks).toEqual([])
    expect(catalog.cogpacks).toEqual([
      {
        id: "acme/store:Starter",
        name: "Starter",
        description: "The basics",
        version: "1.2.0",
        location: {
          kind: "repository",
          path: "packs/starter.cogpack",
          github: { owner: "acme", repo: "store", ref: "v1" },
        },
        // The pin is compared case-insensitively, so it is stored lower-case.
        sha256: SHA,
        publisherKey: KEY,
        catalogId: "acme/store@v1",
      },
      {
        id: "acme/store:Remote",
        name: "Remote",
        location: { kind: "https", url: "https://example.com/r.cogpack" },
        sha256: SHA,
        publisherKey: KEY,
        catalogId: "acme/store@v1",
      },
    ])
  })

  it("accepts a catalog that lists only cogpacks", async () => {
    withCatalog({ cogpacks: [{ name: "Only", url: "a.cogpack", sha256: SHA, publisherKey: KEY }] })
    const catalog = await fetchMarketplaceCatalog("acme/store")
    expect(catalog.entries).toEqual([])
    expect(catalog.cogpacks.map((c) => c.name)).toEqual(["Only"])
  })

  it("reports every malformed pin instead of shelving it", async () => {
    withCatalog({
      plugins: [],
      cogpacks: [
        { url: "a.cogpack", sha256: SHA, publisherKey: KEY },
        { name: "Http", url: "http://example.com/a.cogpack", sha256: SHA, publisherKey: KEY },
        { name: "Creds", url: "https://u:p@example.com/a", sha256: SHA, publisherKey: KEY },
        { name: "Escape", url: "../outside.cogpack", sha256: SHA, publisherKey: KEY },
        { name: "Absolute", url: "/etc/a.cogpack", sha256: SHA, publisherKey: KEY },
        { name: "Scheme", url: "file:///a.cogpack", sha256: SHA, publisherKey: KEY },
        { name: "ShortSha", url: "a.cogpack", sha256: "abc", publisherKey: KEY },
        { name: "BadKey", url: "a.cogpack", sha256: SHA, publisherKey: "not base64!" },
        {
          name: "ShortKey",
          url: "a.cogpack",
          sha256: SHA,
          publisherKey: Buffer.alloc(16).toString("base64"),
        },
        { name: "Good", url: "a.cogpack", sha256: SHA, publisherKey: KEY },
        { name: "Good", url: "b.cogpack", sha256: SHA, publisherKey: KEY },
        7,
      ],
    })
    const catalog = await fetchMarketplaceCatalog("acme/store")
    expect(catalog.cogpacks.map((c) => c.name)).toEqual(["Good"])
    expect(catalog.rejectedCogpacks).toEqual([
      { index: 0, issue: "missing-name" },
      { index: 1, name: "Http", issue: "invalid-url" },
      { index: 2, name: "Creds", issue: "invalid-url" },
      { index: 3, name: "Escape", issue: "invalid-url" },
      { index: 4, name: "Absolute", issue: "invalid-url" },
      { index: 5, name: "Scheme", issue: "invalid-url" },
      { index: 6, name: "ShortSha", issue: "invalid-sha256" },
      { index: 7, name: "BadKey", issue: "invalid-publisher-key" },
      { index: 8, name: "ShortKey", issue: "invalid-publisher-key" },
      { index: 10, name: "Good", issue: "duplicate-name" },
      { index: 11, issue: "missing-name" },
    ])
  })

  it("leaves the shelf empty when the catalog has no cogpacks array", async () => {
    withCatalog({ plugins: [], cogpacks: "nope" })
    const catalog = await fetchMarketplaceCatalog("acme/store")
    expect(catalog.cogpacks).toEqual([])
    expect(catalog.rejectedCogpacks).toEqual([])
  })
})

describe("sourceFailureCode", () => {
  it("recovers the code behind a stored message, and nothing else", () => {
    expect(sourceFailureCode(new MarketplaceCatalogError("no-catalog").message)).toBe("no-catalog")
    expect(sourceFailureCode(new MarketplaceCatalogError("invalid-json").message)).toBe(
      "invalid-json"
    )
    expect(sourceFailureCode("GitHub API 500 for marketplace.json")).toBeNull()
    expect(sourceFailureCode(GITHUB_RATE_LIMIT_MESSAGE)).toBe("rate-limited")
  })
})

describe("fetchSourceResult", () => {
  beforeEach(() => fetchGithubFileMock.mockReset())

  it("carries the failure code so the UI can word a missing catalog", async () => {
    fetchGithubFileMock.mockResolvedValue(null)
    await expect(fetchSourceResult("acme/none")).resolves.toEqual({
      repoRef: "acme/none",
      ok: false,
      message: "no marketplace.json found in this repository",
      code: "no-catalog",
    })
  })

  it("has no code for a transport failure", async () => {
    fetchGithubFileMock.mockRejectedValue(new Error("GitHub API 500 for marketplace.json"))
    const result = await fetchSourceResult("acme/down")
    expect(result).toEqual({
      repoRef: "acme/down",
      ok: false,
      message: "GitHub API 500 for marketplace.json",
    })
  })
})

describe("fetchAllSourceEntries", () => {
  beforeEach(() => fetchGithubFileMock.mockReset())

  it("merges entries and isolates per-source failures", async () => {
    fetchGithubFileMock.mockImplementation(async (ref: { repo: string }, path: string) => {
      if (ref.repo === "good" && path === "marketplace.json") return CATALOG
      return null // "bad" repo → no catalog → error
    })
    const { entries, errors, cogpacks } = await fetchAllSourceEntries(["acme/good", "acme/bad"])
    expect(entries).toHaveLength(2)
    expect(cogpacks).toEqual([])
    expect(errors).toHaveLength(1)
    expect(errors[0].repoRef).toBe("acme/bad")
  })

  it("attributes every outcome to its source, successes included", async () => {
    fetchGithubFileMock.mockImplementation(async (ref: { repo: string }, path: string) => {
      if (ref.repo === "good" && path === "marketplace.json") return CATALOG
      return null
    })
    const { results } = await fetchAllSourceEntries(["acme/good", "acme/bad"])
    // Attribution is what lets a caller clear a source's stale error once it
    // starts succeeding again — `errors` alone can only ever say what failed.
    expect(results).toHaveLength(2)
    const good = results.find((r) => r.repoRef === "acme/good")
    expect(good?.ok).toBe(true)
    expect(good?.ok === true && good.catalog.entries).toHaveLength(2)
    expect(results.find((r) => r.repoRef === "acme/bad")?.ok).toBe(false)
  })

  it("stringifies a non-Error rejection rather than reporting undefined", async () => {
    fetchGithubFileMock.mockRejectedValue("network down")
    const { errors } = await fetchAllSourceEntries(["acme/x"])
    expect(errors).toEqual([{ repoRef: "acme/x", message: "network down" }])
  })
})
