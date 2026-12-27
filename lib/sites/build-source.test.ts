import { sha256Hex } from "@/lib/share/hash"
import type { GitFileChange, GitStatus } from "@cognia/plugin-contract/types/git/index"
import type { SiteProjectRow } from "@cognia/plugin-contract/types/sites"
import { resolveSiteBuildSource, type SiteGitSnapshot } from "./build-source"
import type { SiteHostingManifest } from "./manifest"
import type { SiteSourceFiles, SiteSourceStat } from "./source-files"

const site = { sourceRoot: "/repo/web", sourceSubpath: "apps/docs" } as SiteProjectRow
const manifest = { schemaVersion: 1 } as SiteHostingManifest

function change(path: string): GitFileChange {
  return { path, origPath: null, status: "modified", staged: false, group: "changes" }
}

function git(paths: string[], root = "/repo"): SiteGitSnapshot {
  const status: GitStatus = {
    branch: "main",
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    changes: paths.map(change),
    merge: [],
    isRebasing: false,
    isMerging: false,
  }
  return { root, commit: { hash: "abc123" } as SiteGitSnapshot["commit"], status }
}

/** Files by absolute path. A partial stat overrides what the text implies. */
type Disk = Record<string, string | Partial<SiteSourceStat> | Error>

function resolve(disk: Disk, snapshot: SiteGitSnapshot | undefined) {
  const openSource = (root: string): SiteSourceFiles => {
    const at = (path: string) => disk[`${root}/${path}`]
    return {
      stat: async (path) => {
        const file = at(path)
        if (file instanceof Error) throw file
        const text = typeof file === "string" ? file : ""
        return {
          exists: file !== undefined,
          isDir: false,
          size: text.length,
          mtimeMs: 1,
          ...(typeof file === "object" ? file : {}),
        }
      },
      readBytes: async (path) => {
        const file = at(path)
        if (typeof file !== "string") throw new Error(`read ${path}`)
        return new TextEncoder().encode(file)
      },
      readText: async () => "",
      list: async () => [],
      write: async () => undefined,
    }
  }
  return resolveSiteBuildSource(site, manifest, { openSource, gitSnapshot: async () => snapshot })
}

it("tells two edits of the same file apart", async () => {
  const first = await resolve({ "/repo/web/a.ts": "one" }, git(["web/a.ts"]))
  const second = await resolve({ "/repo/web/a.ts": "two" }, git(["web/a.ts"]))
  const again = await resolve({ "/repo/web/a.ts": "one" }, git(["web/a.ts"]))

  expect(first).toMatchObject({ commitSha: "abc123", dirty: true })
  expect(second.inputDigest).not.toBe(first.inputDigest)
  expect(again.inputDigest).toBe(first.inputDigest)
})

it("is clean when Git reports no change", async () => {
  await expect(resolve({}, git([]))).resolves.toMatchObject({ commitSha: "abc123", dirty: false })
})

it("records deleted files, folders and links without reading them", async () => {
  const disks: Disk[] = [
    {},
    { "/repo/x": { isDir: true } },
    // The Host refuses a link that leads out of the repository.
    { "/repo/x": new Error("path escapes workspace") },
  ]
  const digests = await Promise.all(disks.map((disk) => resolve(disk, git(["x"]))))
  expect(digests.every((source) => source.dirty)).toBe(true)
  expect(digests[0].inputDigest).not.toBe(digests[1].inputDigest)
  expect(digests[2].inputDigest).toBe(digests[1].inputDigest)
})

it("tells a very large file apart by size and time instead of reading it", async () => {
  const large = (mtimeMs: number) =>
    resolve({ "/repo/x": { size: 32 * 1024 * 1024, mtimeMs } }, git(["x"]))
  expect((await large(1)).inputDigest).not.toBe((await large(2)).inputDigest)
})

it("records the lockfile nearest to the Site's own folder", async () => {
  const workspace = { "/repo/web/pnpm-lock.yaml": "workspace" }
  await expect(resolve(workspace, git([]))).resolves.toMatchObject({
    lockfilePath: "pnpm-lock.yaml",
    lockfileDigest: await sha256Hex("workspace"),
  })
  await expect(
    resolve({ ...workspace, "/repo/web/apps/docs/package-lock.json": "own" }, git([]))
  ).resolves.toMatchObject({
    lockfilePath: "apps/docs/package-lock.json",
    lockfileDigest: await sha256Hex("own"),
  })
  const none = await resolve({}, git([]))
  expect(none).not.toHaveProperty("lockfilePath")
  expect(none.lockfileDigest).toBe(await sha256Hex("no-lockfile"))
})

it("takes a folder outside Git as an unversioned source", async () => {
  await expect(resolve({}, undefined)).resolves.toMatchObject({
    commitSha: "unversioned",
    dirty: true,
  })
})
