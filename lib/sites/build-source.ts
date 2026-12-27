/**
 * What a Sites build was made from, recorded before it runs.
 *
 * The digest covers the contents of every changed file, not just its name: two
 * edits of the same file used to produce one fingerprint, so a version could
 * not be told apart from the one before it.
 */
import { canonicalStringify } from "@/lib/data/migrate"
import { sha256Hex } from "@/lib/share/hash"
import { localTransport } from "@/lib/tauri/transport-instance"
import { sha256Bytes } from "@/lib/utils/hash"
import { mapBounded } from "@/lib/utils/map-bounded"
import type { GitCommit, GitRepoState, GitStatus } from "@cognia/plugin-contract/types/git/index"
import type { SiteProjectRow, SiteSourceSnapshot } from "@cognia/plugin-contract/types/sites"
import type { SiteHostingManifest } from "./manifest"
import { SITE_LOCKFILES } from "./manifest-scaffold"
import { openSiteSource, type OpenSiteSource, type SiteSourceFiles } from "./source-files"

/** Larger than this, a changed file is told apart by size and time instead of read. */
const MAX_HASHED_BYTES = 16 * 1024 * 1024
const CONCURRENT_READS = 8

export interface SiteGitSnapshot {
  /** The repository's top folder. Status paths start there, not at the Site's root. */
  root: string
  commit: GitCommit | undefined
  status: GitStatus
}

export interface SiteBuildSourceDeps {
  openSource: OpenSiteSource
  /** `undefined` when the folder is not in a Git repository. */
  gitSnapshot: (repoPath: string) => Promise<SiteGitSnapshot | undefined>
}

async function gitSnapshot(repoPath: string): Promise<SiteGitSnapshot | undefined> {
  const { rootDir } = await localTransport.call<GitRepoState>("git_repo_state", { repoPath })
  if (!rootDir) return undefined
  const [commits, status] = await Promise.all([
    localTransport.call<GitCommit[]>("git_log", { repoPath, maxCount: 1, skip: 0 }),
    localTransport.call<GitStatus>("git_status", { repoPath }),
  ])
  return { root: rootDir, commit: commits[0], status }
}

/** `apps/docs/web` → `["apps/docs/web/", "apps/docs/", "apps/", ""]`. */
function upToRoot(subpath: string): string[] {
  const parts = subpath.split("/").filter(Boolean)
  return Array.from({ length: parts.length + 1 }, (_, index) =>
    parts
      .slice(0, parts.length - index)
      .map((part) => `${part}/`)
      .join("")
  )
}

async function digestOf(path: string, files: SiteSourceFiles): Promise<string> {
  // The Host refuses a link that leads out of the repository. That must not
  // stop the build: the link has no content of its own either way.
  const stat = await files.stat(path).catch(() => undefined)
  if (!stat) return "not-a-file"
  const { exists, isDir, isSymlink, size, mtimeMs } = stat
  if (!exists) return "deleted"
  // A submodule or a link: Git names it, but there is no content of its own.
  if (isDir || isSymlink) return "not-a-file"
  if (size > MAX_HASHED_BYTES) return `${size}@${mtimeMs ?? ""}`
  return sha256Bytes(await files.readBytes(path, size))
}

/**
 * The lockfile the install step reads: the nearest one above the Site's folder.
 * A nested project with its own lockfile used to be recorded with the
 * workspace's, or with none.
 */
async function findLockfile(
  site: SiteProjectRow,
  files: SiteSourceFiles
): Promise<{ digest: string; path: string } | undefined> {
  for (const folder of upToRoot(site.sourceSubpath)) {
    for (const name of SITE_LOCKFILES) {
      const path = `${folder}${name}`
      const { exists, isDir } = await files.stat(path)
      if (exists && !isDir) return { digest: await digestOf(path, files), path }
    }
  }
  return undefined
}

/**
 * A folder outside Git is a valid source. It has no commit and nothing to
 * compare against, so it is recorded as `unversioned` and dirty: the archive's
 * own digest is what identifies such a version.
 */
export async function resolveSiteBuildSource(
  site: SiteProjectRow,
  manifest: SiteHostingManifest,
  dependencies?: Partial<SiteBuildSourceDeps>
): Promise<SiteSourceSnapshot> {
  const deps: SiteBuildSourceDeps = { openSource: openSiteSource, gitSnapshot, ...dependencies }
  const git = await deps.gitSnapshot(site.sourceRoot)
  const commitSha = git?.commit?.hash ?? "unversioned"
  let changed: Array<[path: string, digest: string]> = []
  if (git) {
    const { staged, changes, merge } = git.status
    const paths = [
      ...new Set([...staged, ...changes, ...merge].map((change) => change.path)),
    ].sort()
    const repository = deps.openSource(git.root)
    changed = await mapBounded(paths, CONCURRENT_READS, async (path) => [
      path,
      await digestOf(path, repository),
    ])
  }
  const lockfile = await findLockfile(site, deps.openSource(site.sourceRoot))
  return {
    commitSha,
    dirty: !git || changed.length > 0,
    lockfileDigest: lockfile?.digest ?? (await sha256Hex("no-lockfile")),
    ...(lockfile ? { lockfilePath: lockfile.path } : {}),
    inputDigest: await sha256Hex(canonicalStringify({ manifest, commitSha, changed })),
  }
}
