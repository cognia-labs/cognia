import {
  formatGithubPluginRef,
  parseGithubPluginRef,
  fetchGithubFile,
  fetchGithubPluginFiles,
  fetchGithubPluginPreview,
  GITHUB_RATE_LIMIT_MESSAGE,
  makeGithubMarketplaceClient,
  type GithubPluginPreview,
} from "./github-source"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import * as ecosystem from "@/lib/plugin/convert/ecosystem"

jest.mock("@/lib/plugin/convert/ecosystem", () => {
  const actual = jest.requireActual("@/lib/plugin/convert/ecosystem")
  return { ...actual, convertPluginBundle: jest.fn(actual.convertPluginBundle) }
})

const installPluginFromGithub = jest.fn()
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({ installPluginFromGithub }),
}))

const mockMirrored = jest.fn(() => false)
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => mockMirrored(),
}))
const installOnHost = jest.fn()
jest.mock("@/lib/plugin/lifecycle/paired-host-packages", () => ({
  installGithubPluginOnHost: (...args: unknown[]) => installOnHost(...args),
}))

const MANIFEST = { id: "demo.plugin", name: "Demo", version: "1.0.0", type: "frontend" }

const COMMIT = "0123456789abcdef0123456789abcdef01234567"

function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
  const status = init.status ?? 200
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(init.headers),
    json: async () => body,
    arrayBuffer: async () => {
      const bytes = typeof body === "string" ? Buffer.from(body) : (body as Uint8Array)
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    },
  } as unknown as Response
}

const notFound = () => json({}, { status: 404 })
const contentsFile = (text: string) =>
  json({ type: "file", encoding: "base64", content: Buffer.from(text, "utf-8").toString("base64") })

type TreeEntry = { path?: string; type: string; mode?: string; size?: number; sha?: string }

/** The recursive listing GitHub gives for `files`, directories included. */
function treeOf(files: Record<string, string>): TreeEntry[] {
  const directories = new Set<string>()
  for (const path of Object.keys(files)) {
    const segments = path.split("/").slice(0, -1)
    segments.forEach((_, index) => directories.add(segments.slice(0, index + 1).join("/")))
  }
  return [
    ...[...directories].map((path) => ({ path, type: "tree", mode: "040000" })),
    ...Object.entries(files).map(([path, text]) => ({
      path,
      type: "blob",
      mode: "100644",
      size: Buffer.byteLength(text),
    })),
  ]
}

const API = "https://api.github.com/"
const RAW = "https://raw.githubusercontent.com/"
const rawPath = (url: string) =>
  decodeURIComponent(url.slice(RAW.length).split("/").slice(3).join("/"))

/** A repository holding `files`. `override` answers first where it returns a response. */
function repositoryFetch(
  files: Record<string, string>,
  override: (url: string) => Response | undefined | Promise<Response | undefined> = () => undefined
) {
  return jest.fn(async (url: string) => {
    const overridden = await override(url)
    if (overridden) return overridden
    if (url.includes("/commits/")) return json({ sha: COMMIT })
    if (url.includes("/git/trees/")) return json({ tree: treeOf(files), truncated: false })
    if (url.startsWith(RAW)) {
      const path = rawPath(url)
      return Object.hasOwn(files, path) ? json(files[path]) : notFound()
    }
    const path = decodeURIComponent(url.split("/contents/")[1]?.split("?")[0] ?? "")
    return Object.hasOwn(files, path) ? contentsFile(files[path]) : notFound()
  })
}

function serve(...args: Parameters<typeof repositoryFetch>) {
  const fetchMock = repositoryFetch(...args)
  global.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

const urls = (fetchMock: jest.Mock) => fetchMock.mock.calls.map(([url]) => String(url))

describe("formatGithubPluginRef", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567"
  it.each([
    { owner: "o", repo: "r" },
    { owner: "o", repo: "r", subdir: "plugins/demo" },
    { owner: "o", repo: "r", ref: sha },
    { owner: "o", repo: "r", ref: sha, subdir: "plugins/demo" },
    { owner: "o", repo: "r", ref: sha, subdir: "tree/demo" },
  ])("round-trips %j through parseGithubPluginRef", (ref) => {
    expect(parseGithubPluginRef(formatGithubPluginRef(ref))).toEqual({
      ref: undefined,
      subdir: undefined,
      ...ref,
    })
  })
})

describe("parseGithubPluginRef", () => {
  it("parses owner/repo shorthand", () => {
    expect(parseGithubPluginRef("acme/cool")).toEqual({
      owner: "acme",
      repo: "cool",
      ref: undefined,
      subdir: undefined,
    })
  })

  it("reads @ref and strips .git", () => {
    expect(parseGithubPluginRef("acme/cool.git@v2")).toEqual({
      owner: "acme",
      repo: "cool",
      ref: "v2",
      subdir: undefined,
    })
  })

  it("parses a shorthand subdir", () => {
    expect(parseGithubPluginRef("acme/mono/packages/a")).toEqual({
      owner: "acme",
      repo: "mono",
      ref: undefined,
      subdir: "packages/a",
    })
  })

  it("parses a github tree URL with ref + subdir", () => {
    expect(parseGithubPluginRef("https://github.com/acme/mono/tree/main/packages/a")).toEqual({
      owner: "acme",
      repo: "mono",
      ref: "main",
      subdir: "packages/a",
    })
  })

  it("throws on a bare token", () => {
    expect(() => parseGithubPluginRef("nope")).toThrow()
    expect(() => parseGithubPluginRef("")).toThrow()
  })
})

describe("fetchGithubPluginPreview", () => {
  afterEach(() => {
    jest.restoreAllMocks()
    jest
      .mocked(ecosystem.convertPluginBundle)
      .mockReset()
      .mockImplementation(jest.requireActual("@/lib/plugin/convert/ecosystem").convertPluginBundle)
  })

  it("fetches manifest + README + LICENSE at the repo root", async () => {
    serve({ "plugin.json": JSON.stringify(MANIFEST), "README.md": "# Demo", LICENSE: "MIT" })
    const preview = await fetchGithubPluginPreview({ owner: "acme", repo: "cool" })
    expect(preview.manifest.id).toBe("demo.plugin")
    expect(preview.readme).toBe("# Demo")
    expect(preview.license).toBe("MIT")
    expect(preview.ref.ref).toBe(COMMIT)
  })

  /**
   * Anonymous callers get 60 API requests an hour. One request per file put a
   * plugin of 60 files out of reach and allowed two or three installs an hour
   * for the rest.
   */
  it("spends the same two API requests whatever the size of the plugin", async () => {
    const files: Record<string, string> = { "plugins/big/plugin.json": JSON.stringify(MANIFEST) }
    for (let index = 0; index < 200; index++) {
      files[`plugins/big/skills/s${index}/SKILL.md`] = `skill ${index}`
    }
    const fetchMock = serve(files)
    const convert = jest.mocked(ecosystem.convertPluginBundle).mockClear()
    await fetchGithubPluginPreview({ owner: "acme", repo: "mono", subdir: "plugins/big" })
    expect(urls(fetchMock).filter((url) => url.startsWith(API))).toEqual([
      `${API}repos/acme/mono/commits/HEAD`,
      `${API}repos/acme/mono/git/trees/${COMMIT}?recursive=1`,
    ])
    expect(convert.mock.calls[0][0].get("skills/s199/SKILL.md")).toBe("skill 199")
    expect(convert.mock.calls[0][0].size).toBe(201)
  })

  it("reads over the API where the raw host cannot be reached, and stops asking it", async () => {
    const files: Record<string, string> = { "plugin.json": JSON.stringify(MANIFEST) }
    for (let index = 0; index < 20; index++) files[`docs/d${index}.md`] = `doc ${index}`
    const fetchMock = serve(files, (url) => {
      if (url.startsWith(RAW)) throw new TypeError("network unreachable")
      return undefined
    })
    const convert = jest.mocked(ecosystem.convertPluginBundle).mockClear()
    await fetchGithubPluginPreview({ owner: "acme", repo: "cool" })
    expect(convert.mock.calls[0][0].get("docs/d19.md")).toBe("doc 19")
    expect(urls(fetchMock).filter((url) => url.startsWith(RAW))).toHaveLength(1)
    expect(
      urls(fetchMock)
        .filter((url) => url.includes("/contents/"))
        .every((url) => url.endsWith(`?ref=${COMMIT}`))
    ).toBe(true)
  })

  it("finds the one plugin a repository holds, at any depth", async () => {
    for (const root of ["packages", "packages/deep"]) {
      serve({ [`${root}/plugin.json`]: JSON.stringify(MANIFEST), "README.md": "the repository's" })
      const preview = await fetchGithubPluginPreview({ owner: "acme", repo: "mono" })
      expect(preview.manifest.id).toBe("demo.plugin")
      expect(preview.ref.subdir).toBe(root)
      expect(preview.readme).toBeNull()
    }
  })

  it("requires a subdir when a repository holds several plugins", async () => {
    serve({
      "plugin-b/plugin.json": JSON.stringify({ ...MANIFEST, id: "plugin-b" }),
      "plugin-a/plugin.json": JSON.stringify({ ...MANIFEST, id: "plugin-a" }),
    })
    await expect(
      fetchGithubPluginPreview({ owner: "acme", repo: "plugin-collection" })
    ).rejects.toThrow(/multiple plugin roots.*plugin-a, plugin-b/i)
  })

  it("throws when no supported plugin manifest is found", async () => {
    serve({})
    await expect(fetchGithubPluginPreview({ owner: "a", repo: "b" })).rejects.toThrow(
      /no supported plugin manifest/i
    )
    serve({ "plugin.json": JSON.stringify(MANIFEST) })
    await expect(
      fetchGithubPluginPreview({ owner: "a", repo: "b", subdir: "packages/missing" })
    ).rejects.toThrow(/under packages\/missing/)
  })

  it("rejects an invalid resolved commit", async () => {
    serve({}, (url) => (url.includes("/commits/") ? json({ sha: "short" }) : undefined))
    await expect(fetchGithubPluginPreview({ owner: "a", repo: "b" })).rejects.toThrow(
      /invalid commit/
    )
  })

  it("rejects an oversized text file before reading it", async () => {
    const fetchMock = serve({
      "plugin.json": JSON.stringify(MANIFEST),
      "src/huge.ts": "x".repeat(1_000_001),
    })
    await expect(fetchGithubPluginPreview({ owner: "a", repo: "large" })).rejects.toThrow(
      /too large.*src\/huge\.ts/
    )
    expect(urls(fetchMock).some((url) => url.includes("huge.ts"))).toBe(false)
  })

  it("throws on invalid manifest JSON", async () => {
    serve({ "plugin.json": "not json{" })
    await expect(fetchGithubPluginPreview({ owner: "a", repo: "b" })).rejects.toThrow(/valid JSON/i)
  })

  it("auto-detects and converts a Claude Code plugin for preview and installation", async () => {
    serve({
      ".claude-plugin/plugin.json": JSON.stringify({
        name: "claude-review",
        version: "1.0.0",
        description: "Claude review helpers",
        skills: "./skills",
      }),
      "skills/review/SKILL.md":
        "---\nname: Review\ndescription: Review changes\n---\nReview every changed line.",
      "README.md": "# Claude Review",
    })
    const preview = await fetchGithubPluginPreview({ owner: "acme", repo: "claude-review" })
    expect(preview.sourceFormat).toBe("claude-code")
    expect(preview.manifest).toMatchObject({
      id: "claude-review",
      capabilities: ["skills"],
    })
    expect(preview.conversionReport.fidelity).toBe("structured")
    expect(preview.generatedFiles["plugin.json"]).toContain('"id": "claude-review"')
    expect(preview.generatedFiles["dist/index.js"]).toContain("claude-review")
  })

  it.each([
    [".cursor-plugin/plugin.json", "cursor"],
    [".github/plugin/plugin.json", "copilot"],
    [".devin-plugin/plugin.json", "devin"],
    [".factory-plugin/plugin.json", "factory-droid"],
    [".qoder-plugin/plugin.json", "qoder"],
    [".codebuddy-plugin/plugin.json", "codebuddy"],
    [".augment-plugin/plugin.json", "auggie"],
    [".plugin/plugin.json", "open-plugins"],
    ["opencode.json", "opencode"],
    ["opencode.jsonc", "opencode"],
    ["package.json", "pi"],
    ["plugin.json", "agent-plugins"],
  ] as const)("collects %s with binary resources at a nested root", async (marker, format) => {
    const manifest =
      marker === "package.json"
        ? { name: "demo", pi: { skills: ["./skills"] } }
        : marker === "plugin.json"
          ? { name: "demo", $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json" }
          : { name: "demo" }
    const tree = {
      "package.json": '{"name":"ordinary-repository"}',
      [`packages/deep/${marker}`]: JSON.stringify(manifest),
      "packages/deep/skills/review/SKILL.md": "# Review",
      "packages/deep/skills/review/logo.png": "BINARY",
    }
    const convert = jest
      .mocked(ecosystem.convertPluginBundle)
      .mockClear()
      .mockImplementation((snapshot) => ({
        source: format,
        target: "cognia",
        manifest: MANIFEST as PluginManifest,
        files: new Map([...snapshot, ["plugin.json", JSON.stringify(MANIFEST)]]),
        copies: [],
        report: { fidelity: "structured", converted: [], warnings: [], blocking: [] },
      }))
    const fetchMock = serve(tree)
    const preview = await fetchGithubPluginPreview({ owner: "acme", repo: "plugins", ref: "main" })
    expect(preview.ref.subdir).toBe("packages/deep")
    expect(preview.sourceFormat).toBe(format)
    expect(convert.mock.calls[0][0].get("skills/review/logo.png")).toBe("")
    expect(preview.generatedFiles["skills/review/logo.png"]).toBeUndefined()
    expect(
      urls(fetchMock)
        .filter((url) => url.startsWith(RAW))
        .every((url) => url.startsWith(`${RAW}acme/plugins/${COMMIT}/`))
    ).toBe(true)
  })

  it("does not treat an ordinary or keyword-only package.json as a Pi plugin", async () => {
    for (const packageJson of [
      '{"name":"app"}',
      '{"name":"app","keywords":["pi-package"]}',
      "broken",
    ]) {
      serve({ "package.json": packageJson })
      await expect(fetchGithubPluginPreview({ owner: "a", repo: "ordinary" })).rejects.toThrow(
        /no supported plugin manifest/
      )
    }
  })

  it("rejects mixed-depth plugin roots instead of selecting the shallow one", async () => {
    serve({
      "first/plugin.json": JSON.stringify(MANIFEST),
      "packages/deep/.cursor-plugin/plugin.json": '{"name":"deep"}',
    })
    await expect(fetchGithubPluginPreview({ owner: "a", repo: "multi" })).rejects.toThrow(
      /multiple plugin roots/
    )
  })

  it.each([404, 403, 503])("rejects a listing GitHub answers with HTTP %i", async (status) => {
    serve({ "plugin.json": JSON.stringify(MANIFEST) }, (url) =>
      url.includes("/git/trees/") ? json({}, { status }) : undefined
    )
    await expect(fetchGithubPluginPreview({ owner: "a", repo: "partial" })).rejects.toThrow(
      new RegExp(`GitHub API ${status}.*listing the repository`)
    )
  })

  it.each([
    { message: "no tree" },
    { tree: [{ type: "blob" }] },
    { tree: [{ type: "blob", mode: "120000", path: "outside" }] },
    { tree: [{ type: "commit", mode: "160000", path: "submodule" }] },
    { tree: [{ type: "blob", mode: "100644", path: "../outside" }] },
    { tree: [{ type: "blob", mode: "100644", path: "a\\b" }] },
  ])("rejects a listing it cannot trust %#", async (listing) => {
    serve({ "plugin.json": JSON.stringify(MANIFEST) }, (url) =>
      url.includes("/git/trees/") ? json(listing) : undefined
    )
    await expect(fetchGithubPluginPreview({ owner: "a", repo: "partial" })).rejects.toThrow(
      /incomplete|unsupported or invalid entry/
    )
  })

  it("ignores links outside the plugin's own directory", async () => {
    const files = { "packages/a/plugin.json": JSON.stringify(MANIFEST) }
    serve(files, (url) =>
      url.includes("/git/trees/")
        ? json({ tree: [...treeOf(files), { type: "blob", mode: "120000", path: "link" }] })
        : undefined
    )
    const preview = await fetchGithubPluginPreview({ owner: "a", repo: "b", subdir: "packages/a" })
    expect(preview.manifest.id).toBe("demo.plugin")
  })

  it("lists the plugin's own directory when the repository is too large to list", async () => {
    const plugin = { "plugin.json": JSON.stringify(MANIFEST), "skills/r/SKILL.md": "# R" }
    const files = Object.fromEntries(
      Object.entries(plugin).map(([path, text]) => [`packages/a/${path}`, text])
    )
    const trees: Record<string, unknown> = {
      [`${COMMIT}?recursive=1`]: { tree: [], truncated: true },
      [COMMIT]: { tree: [{ path: "packages", type: "tree", mode: "040000", sha: "t1" }] },
      t1: { tree: [{ path: "a", type: "tree", mode: "040000", sha: "t2" }] },
      "t2?recursive=1": { tree: treeOf(plugin), truncated: false },
    }
    serve(files, (url) =>
      url.includes("/git/trees/") ? json(trees[url.split("/git/trees/")[1]]) : undefined
    )
    const convert = jest.mocked(ecosystem.convertPluginBundle).mockClear()
    const preview = await fetchGithubPluginPreview({ owner: "a", repo: "b", subdir: "packages/a" })
    expect(preview.ref.subdir).toBe("packages/a")
    expect(convert.mock.calls[0][0].get("skills/r/SKILL.md")).toBe("# R")

    await expect(
      fetchGithubPluginPreview({ owner: "a", repo: "b", subdir: "packages/none" })
    ).rejects.toThrow(/no supported plugin manifest found under packages\/none/)
    await expect(fetchGithubPluginPreview({ owner: "a", repo: "b" })).rejects.toThrow(
      /truncated; choose a narrower subdir/
    )
  })

  it("refuses more entries than a plugin source may hold", async () => {
    const files: Record<string, string> = { "plugin.json": JSON.stringify(MANIFEST) }
    for (let index = 0; index < 2_000; index++) files[`f${index}.md`] = ""
    serve(files)
    await expect(fetchGithubPluginPreview({ owner: "a", repo: "b" })).rejects.toThrow(
      /more than 2000 entries/
    )
  })

  it("refuses a listed file that cannot be fetched", async () => {
    serve({ "plugin.json": JSON.stringify(MANIFEST), "skills/review/SKILL.md": "review" }, (url) =>
      url.endsWith("/skills/review/SKILL.md") ? notFound() : undefined
    )
    await expect(fetchGithubPluginPreview({ owner: "a", repo: "partial" })).rejects.toThrow(
      /could not be read completely/
    )
  })

  it("rejects a subdir that leaves the repository", async () => {
    serve({})
    await expect(
      fetchGithubPluginPreview({ owner: "a", repo: "b", subdir: "../escape" })
    ).rejects.toThrow(/within the repository/)
  })
})

describe("fetchGithubFile", () => {
  const repo = { owner: "a", repo: "b" }
  /** Only the contents API answers, as where the raw host is blocked. */
  const viaApi = (answer: () => Response) => {
    global.fetch = jest.fn(async (url: string) =>
      url.startsWith(RAW) ? json("", { status: 503 }) : answer()
    ) as unknown as typeof fetch
  }

  it("reads the default branch unless a ref is given, encoding the path", async () => {
    const fetchMock = serve({ "docs/a b#.md": "text" })
    await expect(fetchGithubFile(repo, "docs/a b#.md")).resolves.toBe("text")
    await expect(fetchGithubFile({ ...repo, ref: "feature/x" }, "none.md")).resolves.toBeNull()
    expect(urls(fetchMock)).toEqual([
      `${RAW}a/b/HEAD/docs/a%20b%23.md`,
      `${RAW}a/b/feature/x/none.md`,
    ])
  })

  it("answers over the contents API when the raw host fails", async () => {
    viaApi(() => contentsFile("over the API"))
    await expect(fetchGithubFile(repo, "a.md")).resolves.toBe("over the API")
    viaApi(() => json([{ type: "file", path: "directory/nested" }]))
    await expect(fetchGithubFile(repo, "directory")).resolves.toBeNull()
    viaApi(notFound)
    await expect(fetchGithubFile(repo, "none.md")).resolves.toBeNull()
    viaApi(() => json({ type: "file", encoding: "none", content: "" }))
    await expect(fetchGithubFile(repo, "large.md")).rejects.toThrow(/incomplete|encoding/)
  })

  it("tells an exhausted rate limit from other refusals", async () => {
    viaApi(() => json({}, { status: 403, headers: { "x-ratelimit-remaining": "0" } }))
    await expect(fetchGithubFile(repo, "a.md")).rejects.toThrow(GITHUB_RATE_LIMIT_MESSAGE)
    viaApi(() => json({}, { status: 429 }))
    await expect(fetchGithubFile(repo, "a.md")).rejects.toThrow(GITHUB_RATE_LIMIT_MESSAGE)
    viaApi(() => json({}, { status: 403, headers: { "x-ratelimit-remaining": "12" } }))
    await expect(fetchGithubFile(repo, "a.md")).rejects.toThrow("GitHub API 403 for a.md")
  })

  it("rejects content larger than a text file may be", async () => {
    serve({ "large.md": "\u4e2d".repeat(400_000) })
    await expect(fetchGithubFile(repo, "large.md")).rejects.toThrow(/too large/)
  })
})

describe("fetchGithubPluginFiles", () => {
  const ref = { owner: "a", repo: "b", ref: COMMIT, subdir: "plugins/demo" }
  const files = {
    "README.md": "of the repository",
    "plugins/demo/plugin.json": JSON.stringify(MANIFEST),
    "plugins/demo/dist/index.js": "export default {}",
    "plugins/demo/dist/empty.js": "",
  }

  it("downloads the plugin's own directory for one API request", async () => {
    const fetchMock = serve(files)
    const downloaded = await fetchGithubPluginFiles(ref)
    expect([...downloaded.keys()].sort()).toEqual(["dist/empty.js", "dist/index.js", "plugin.json"])
    expect(Buffer.from(downloaded.get("dist/index.js")!).toString()).toBe("export default {}")
    expect(downloaded.get("dist/empty.js")!.byteLength).toBe(0)
    expect(urls(fetchMock).filter((url) => url.startsWith(API))).toHaveLength(1)
  })

  it("keeps binary files as they are, larger than a preview may read as text", async () => {
    const binary = new Uint8Array(1_200_000).fill(0xff)
    serve(files, (url) => (url.endsWith("empty.js") ? json(binary) : undefined))
    const downloaded = await fetchGithubPluginFiles(ref)
    expect(Buffer.compare(downloaded.get("dist/empty.js")!, binary)).toBe(0)
  })

  it("fails instead of returning an empty file the contents API held back", async () => {
    serve(files, (url) => {
      if (url.startsWith(RAW)) return json("", { status: 503 })
      return url.includes("index.js")
        ? json({ type: "file", encoding: "none", content: "" })
        : undefined
    })
    await expect(fetchGithubPluginFiles(ref)).rejects.toThrow(/incomplete.*dist\/index\.js/)
  })

  it("needs a resolved commit and stops once cancelled", async () => {
    const fetchMock = serve(files)
    await expect(fetchGithubPluginFiles({ ...ref, ref: undefined })).rejects.toThrow(/commit/)
    await expect(fetchGithubPluginFiles(ref, AbortSignal.abort())).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe("makeGithubMarketplaceClient", () => {
  beforeEach(() => installPluginFromGithub.mockReset())

  const preview: GithubPluginPreview = {
    manifest: MANIFEST as unknown as PluginManifest,
    readme: "# Demo",
    license: "MIT",
    ref: { owner: "acme", repo: "cool", ref: "main", subdir: "packages/a" },
    sourceFormat: "cognia",
    conversionReport: {
      fidelity: "native-exact",
      converted: [],
      warnings: [],
      blocking: [],
    },
    generatedFiles: {},
  }

  it("getPlugin returns the preview manifest", async () => {
    const client = makeGithubMarketplaceClient(preview.ref, preview)
    const entry = await client.getPlugin("demo.plugin")
    expect(entry?.manifest.id).toBe("demo.plugin")
  })

  it("hands the install to the paired Host from a phone or web page", async () => {
    mockMirrored.mockReturnValue(true)
    installOnHost.mockResolvedValue({ pluginId: "demo.plugin", version: "1.0.0" })
    const client = makeGithubMarketplaceClient(preview.ref, preview)
    mockMirrored.mockReturnValue(false)
    expect(client.onPairedHost).toBe(true)
    const { signal } = new AbortController()
    await expect(
      client.installPlugin("demo.plugin", undefined, { signal, trustFrontend: true })
    ).resolves.toEqual({ pluginId: "demo.plugin", version: "1.0.0" })
    expect(installOnHost).toHaveBeenCalledWith(preview, { signal, trustFrontend: true })
    expect(installPluginFromGithub).not.toHaveBeenCalled()
  })

  it("installPlugin delegates to the manager with repo/ref/subdir", async () => {
    installPluginFromGithub.mockResolvedValue({ id: "demo.plugin" })
    const client = makeGithubMarketplaceClient(preview.ref, preview)
    await client.installPlugin("demo.plugin")
    expect(installPluginFromGithub).toHaveBeenCalledWith("acme/cool", "main", "packages/a", {})
    expect(client.supportsTransactionalConfig).toBe(true)
    await client.installPlugin("demo.plugin", undefined, { config: { token: "atomic" } })
    expect(installPluginFromGithub).toHaveBeenLastCalledWith(
      "acme/cool",
      "main",
      "packages/a",
      {},
      { config: { token: "atomic" } }
    )
  })

  it("uses the approved preview commit even if passed a mutable source reference", async () => {
    const pinned = {
      ...preview,
      ref: { ...preview.ref, ref: "0123456789abcdef0123456789abcdef01234567" },
    }
    const client = makeGithubMarketplaceClient({ ...preview.ref, ref: "main" }, pinned)
    await client.installPlugin("demo.plugin")
    expect(installPluginFromGithub).toHaveBeenCalledWith(
      "acme/cool",
      pinned.ref.ref,
      "packages/a",
      {}
    )
  })
})
