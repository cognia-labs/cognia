import path from "node:path"
import os from "node:os"
import nodeFs from "node:fs"
import nodeFsP from "node:fs/promises"
import {
  installFromGithubRef,
  stageFromGithubRef,
  bundleFingerprint,
  type InstallFs,
} from "./install"
import { GITHUB_RAW, githubRepository, type GithubFiles } from "../test-support/github-repository"

const MANIFEST = JSON.stringify({
  id: "demo.plugin",
  name: "Demo",
  version: "1.0.0",
  type: "frontend",
  main: "main.js",
})

function installGlobalFetch(...repository: Parameters<typeof githubRepository>): jest.Mock {
  const impl = jest.fn(githubRepository(...repository))
  ;(globalThis as { fetch: unknown }).fetch = impl
  return impl
}

const homes: string[] = []
function tempHome(): string {
  const home = nodeFs.mkdtempSync(path.join(os.tmpdir(), "cognia-install-"))
  homes.push(home)
  return home
}
afterEach(async () => {
  for (const home of homes.splice(0)) await nodeFsP.rm(home, { recursive: true, force: true })
})

/** The real filesystem, with every write recorded and an optional failure hook. */
function recordingFs(
  failWrite?: (p: string) => boolean
): InstallFs & { writes: Map<string, string | Uint8Array> } {
  const writes = new Map<string, string | Uint8Array>()
  return {
    writes,
    mkdir: (p, o) => nodeFsP.mkdir(p, o),
    writeFile: async (p, c) => {
      if (failWrite?.(p)) throw new Error(`disk full writing ${path.basename(p)}`)
      writes.set(p, c)
      await nodeFsP.writeFile(p, c)
    },
    mkdtemp: (prefix) => nodeFsP.mkdtemp(prefix),
    rename: (from, to) => nodeFsP.rename(from, to),
    rm: (p, o) => nodeFsP.rm(p, o),
    exists: async (p) => nodeFs.existsSync(p),
  }
}

/** Every file under `dir`, relative and `/`-separated, sorted. */
function treeOf(dir: string): string[] {
  const out: string[] = []
  const visit = (rel: string) => {
    for (const entry of nodeFs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) visit(child)
      else out.push(child)
    }
  }
  visit("")
  return out.sort()
}

describe("installFromGithubRef", () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    ;(globalThis as { fetch: unknown }).fetch = realFetch
  })

  it("writes the plugin tree under ~/.cognia/plugins/<id>, whatever its size, for three API requests", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 90 }, (_, index) => [`lib/part-${index}.js`, `export default ${index}`])
    )
    const fetchMock = installGlobalFetch({
      "plugin.json": MANIFEST,
      "main.js": "export default { manifest: {}, activate: () => ({}) }",
      ...many,
    })
    const home = tempHome()
    const result = await installFromGithubRef("owner/repo", { home, fs: recordingFs() })

    expect(result.id).toBe("demo.plugin")
    expect(result.dir).toBe(path.join(home, ".cognia", "plugins", "demo.plugin"))
    expect(treeOf(result.dir)).toEqual([...Object.keys(many), "main.js", "plugin.json"].sort())
    const apiRequests = fetchMock.mock.calls.filter(([url]) => String(url).includes("api.github"))
    expect(apiRequests).toHaveLength(3)
    // The staging area is emptied once the tree is live.
    expect(nodeFs.readdirSync(path.join(home, ".cognia", "plugin-staging"))).toEqual([])
  })

  it("returns a stable SHA-256 fingerprint of the installed bundle", async () => {
    installGlobalFetch({ "plugin.json": MANIFEST, "main.js": "export default {}" })
    const a = await installFromGithubRef("owner/repo", { home: tempHome() })
    const b = await installFromGithubRef("owner/repo", { home: tempHome() })
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(a.fingerprint).toBe(b.fingerprint)
  })

  it("preserves binary files without UTF-8 decoding", async () => {
    const binary = Buffer.from([0x00, 0xff, 0x80, 0x50, 0x4e, 0x47])
    installGlobalFetch({ "plugin.json": MANIFEST, "asset.bin": binary })
    const result = await installFromGithubRef("owner/repo", { home: tempHome() })

    expect(nodeFs.readFileSync(path.join(result.dir, "asset.bin"))).toEqual(binary)
  })

  it("writes the generated Cognia overlay for a foreign plugin", async () => {
    installGlobalFetch({
      ".claude-plugin/plugin.json": JSON.stringify({
        name: "claude-review",
        version: "1.0.0",
        skills: "./skills",
      }),
      "skills/review/SKILL.md": "---\nname: Review\n---\nReview every changed line.",
    })
    const result = await installFromGithubRef("owner/repo", { home: tempHome() })

    const manifestPath = path.join(result.dir, "plugin.json")
    const distPath = path.join(result.dir, "dist", "index.js")
    expect(nodeFs.readFileSync(manifestPath, "utf8")).toContain('"id": "claude-review"')
    expect(nodeFs.readFileSync(distPath, "utf8")).toContain("claude-review")
  })

  it("bundleFingerprint is order-independent but content-sensitive", () => {
    const f1 = bundleFingerprint([
      { rel: "a.js", content: "1" },
      { rel: "b.js", content: "2" },
    ])
    const f2 = bundleFingerprint([
      { rel: "b.js", content: "2" },
      { rel: "a.js", content: "1" },
    ])
    const f3 = bundleFingerprint([
      { rel: "a.js", content: "1" },
      { rel: "b.js", content: "CHANGED" },
    ])
    expect(f1).toBe(f2)
    expect(f1).not.toBe(f3)
  })

  it.each([
    ["the server fails", new Response(null, { status: 500 }), /GitHub API 500/],
    [
      "the file is too large for the contents API",
      Response.json({ type: "file", encoding: "none", content: "" }),
      /incomplete.*asset\.bin/,
    ],
    ["the file is gone", Response.json({ type: "dir" }), /read completely: asset\.bin/],
  ])("writes nothing when the raw host is blocked and %s", async (_label, response, error) => {
    installGlobalFetch({ "plugin.json": MANIFEST, "asset.bin": "x" }, (url) => {
      if (!url.includes("asset.bin")) return undefined
      return url.startsWith(GITHUB_RAW) ? new Response(null, { status: 503 }) : response
    })
    const home = tempHome()
    const fs = recordingFs()
    await expect(installFromGithubRef("owner/repo", { home, fs })).rejects.toThrow(error)
    expect(fs.writes.size).toBe(0)
    expect(nodeFs.existsSync(path.join(home, ".cognia", "plugins"))).toBe(false)
  })

  it("rejects a non-frontend plugin as unsupported in CLI", async () => {
    installGlobalFetch({
      "plugin.json": JSON.stringify({
        id: "py.plugin",
        name: "Py",
        version: "1.0.0",
        type: "python",
      }),
    })
    await expect(installFromGithubRef("owner/repo", { home: tempHome() })).rejects.toThrow(
      /unsupported in CLI/i
    )
  })

  it("resolves a monorepo subdir + pinned ref and rebases paths", async () => {
    installGlobalFetch({
      "plugins/demo/plugin.json": MANIFEST,
      "plugins/demo/main.js": "export default {}",
    })
    const home = tempHome()
    const result = await installFromGithubRef("owner/repo@main/plugins/demo", { home })
    expect(result.id).toBe("demo.plugin")
    // The subdir prefix is stripped so files land at the plugin root.
    expect(nodeFs.existsSync(path.join(home, ".cognia", "plugins", "demo.plugin", "main.js"))).toBe(
      true
    )
  })

  it.each([
    [{ message: "Server Error" }, /listing is incomplete/],
    [{ tree: [{ type: "blob" }] }, /unsupported or invalid entry/],
    [{ tree: [{ type: "blob", mode: "120000", path: "link" }] }, /unsupported.*link/],
  ])("rejects the repository listing %j before writing", async (listing, error) => {
    installGlobalFetch({ "plugin.json": MANIFEST }, (url) =>
      url.includes("/git/trees/") ? Response.json(listing) : undefined
    )
    const fs = recordingFs()
    await expect(installFromGithubRef("owner/repo", { home: tempHome(), fs })).rejects.toThrow(
      error
    )
    expect(fs.writes.size).toBe(0)
  })

  it("writes through the real default fs when none is injected", async () => {
    installGlobalFetch({ "plugin.json": MANIFEST, "main.js": "export default {}" })
    const home = nodeFs.mkdtempSync(path.join(os.tmpdir(), "cognia-install-"))
    try {
      const result = await installFromGithubRef("owner/repo", { home })
      expect(nodeFs.existsSync(path.join(result.dir, "main.js"))).toBe(true)
      expect(nodeFs.existsSync(path.join(result.dir, "plugin.json"))).toBe(true)
    } finally {
      await nodeFsP.rm(home, { recursive: true, force: true })
    }
  })
})

describe("staged replacement (PL13, PL15)", () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    ;(globalThis as { fetch: unknown }).fetch = realFetch
  })

  function v2Tree(): GithubFiles {
    return {
      "plugin.json": JSON.stringify({ ...JSON.parse(MANIFEST), version: "2.0.0" }),
      "main.js": "export const v = 2",
    }
  }

  function installV1(home: string): string {
    const dir = path.join(home, ".cognia", "plugins", "demo.plugin")
    nodeFs.mkdirSync(path.join(dir, "old"), { recursive: true })
    nodeFs.writeFileSync(path.join(dir, "plugin.json"), MANIFEST)
    nodeFs.writeFileSync(path.join(dir, "main.js"), "export const v = 1")
    nodeFs.writeFileSync(path.join(dir, "old", "removed.js"), "gone in v2")
    return dir
  }

  it("leaves v1 untouched when a write fails halfway through v2", async () => {
    installGlobalFetch(v2Tree())
    const home = tempHome()
    const dir = installV1(home)
    const fs = recordingFs((p) => p.endsWith("main.js"))

    await expect(installFromGithubRef("owner/repo", { home, fs })).rejects.toThrow(/disk full/)

    expect(JSON.parse(nodeFs.readFileSync(path.join(dir, "plugin.json"), "utf8")).version).toBe(
      "1.0.0"
    )
    expect(nodeFs.readFileSync(path.join(dir, "main.js"), "utf8")).toBe("export const v = 1")
    expect(nodeFs.readdirSync(path.join(home, ".cognia", "plugin-staging"))).toEqual([])
  })

  it("replaces the whole tree, dropping files the new version no longer ships", async () => {
    installGlobalFetch(v2Tree())
    const home = tempHome()
    const dir = installV1(home)

    const result = await installFromGithubRef("owner/repo", { home })

    expect(treeOf(dir)).toEqual(["main.js", "plugin.json"])
    expect(result.fingerprint).toBe(
      bundleFingerprint(
        treeOf(dir).map((rel) => ({ rel, content: nodeFs.readFileSync(path.join(dir, rel)) }))
      )
    )
  })

  it("restores the old tree when the swap itself fails", async () => {
    installGlobalFetch(v2Tree())
    const home = tempHome()
    const dir = installV1(home)
    const fs = recordingFs()
    const rename = fs.rename
    fs.rename = async (from, to) => {
      if (to === dir && !from.endsWith(".previous")) throw new Error("EXDEV")
      return rename(from, to)
    }

    await expect(installFromGithubRef("owner/repo", { home, fs })).rejects.toThrow("EXDEV")

    expect(treeOf(dir)).toEqual(["main.js", "old/removed.js", "plugin.json"])
  })

  it("refuses a source that now names another plugin before writing anything (PL15)", async () => {
    installGlobalFetch(v2Tree())
    const home = tempHome()
    const fs = recordingFs()

    await expect(
      stageFromGithubRef("owner/repo", { home, fs, expectedId: "other.plugin" })
    ).rejects.toThrow(/provides plugin "demo\.plugin", not "other\.plugin"/)

    expect(fs.writes.size).toBe(0)
    expect(nodeFs.existsSync(path.join(home, ".cognia", "plugins"))).toBe(false)
  })

  it("stops before the swap once cancelled, and stages nothing live", async () => {
    installGlobalFetch(v2Tree())
    const home = tempHome()
    const dir = installV1(home)
    const controller = new AbortController()
    const staged = await stageFromGithubRef("owner/repo", { home, signal: controller.signal })
    controller.abort()

    await expect(staged.commit()).rejects.toThrow()
    await expect(
      installFromGithubRef("owner/repo", { home, signal: controller.signal })
    ).rejects.toThrow()
    await staged.discard()

    expect(treeOf(dir)).toEqual(["main.js", "old/removed.js", "plugin.json"])
    expect(nodeFs.readdirSync(path.join(home, ".cognia", "plugin-staging"))).toEqual([])
  })

  it("commits a staged tree only once", async () => {
    installGlobalFetch(v2Tree())
    const staged = await stageFromGithubRef("owner/repo", { home: tempHome() })
    await staged.commit()
    await expect(staged.commit()).rejects.toThrow(/committed/)
    await staged.discard()
    expect(nodeFs.existsSync(path.join(staged.dir, "main.js"))).toBe(true)
  })
})
