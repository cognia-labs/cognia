// GitHub plugin source — parse a repo reference, fetch a build-free preview
// (manifest + README + LICENSE) of a public repository, and expose a
// `MarketplaceClient`-shaped adapter so the existing pre-install chain
// (`runMarketplaceInstall` / `usePluginPreInstall`) drives a GitHub install
// with no special-casing.
//
// The actual disk install is done by the Rust `plugin_install_from_github`
// command: here via `getPluginManager().installPluginFromGithub`, or on the
// Host a phone or web page is paired to (`paired-host-packages.ts`). This
// module only handles parsing + the read-only preview the UI shows before
// install.
//
// Every call uses `proxyFetch`: `api.github.com` is not on the packaged
// shell's `connect-src` allowlist, so a renderer `fetch` never leaves the
// WebView — and a user behind a corporate proxy reaches GitHub only through
// it.

import { decodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { runWithConcurrency } from "@/lib/plugin/core/concurrency"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import {
  convertPluginBundle,
  type PluginConversionReport,
  type PluginEcosystem,
} from "@/lib/plugin/convert/ecosystem"
import {
  MAX_SNAPSHOT_ENTRIES,
  MAX_TEXT_FILE_BYTES,
  generatedFilesFrom,
  isSnapshotTextFile,
} from "@/lib/plugin/convert/source-snapshot"

const GITHUB_API = "https://api.github.com"
/**
 * Serves a public repository's files outside the REST API's anonymous allowance
 * (60 requests an hour per address), so a preview costs the same few API
 * requests however many files the plugin has.
 */
const GITHUB_RAW = "https://raw.githubusercontent.com"
/** How long a raw read may take before the contents API is asked instead. */
const RAW_TIMEOUT_MS = 10_000
/** File reads in flight at once while a plugin's source is collected. */
const FILE_READ_CONCURRENCY = 8

/** Message of a request GitHub refused for its rate limit. Worded for people by the UI. */
export const GITHUB_RATE_LIMIT_MESSAGE = "GitHub API rate limit reached"

/** The error for a failed API response, telling an exhausted rate limit from other refusals. */
function githubApiError(res: Response, what: string): Error {
  const exhausted =
    res.status === 429 ||
    (res.status === 403 && res.headers?.get("x-ratelimit-remaining")?.trim() === "0")
  return new Error(exhausted ? GITHUB_RATE_LIMIT_MESSAGE : `GitHub API ${res.status} ${what}`)
}

/** A parsed GitHub plugin reference. Mirrors the Rust-side parser. */
export interface GithubPluginRef {
  owner: string
  repo: string
  /** Branch / tag / commit. Undefined → the repo's default branch. */
  ref?: string
  /** Repo-relative directory holding `plugin.json` (monorepo layouts). */
  subdir?: string
}

export interface GithubPluginPreview {
  manifest: PluginManifest
  /** Source ecosystem detected before conversion. */
  sourceFormat: PluginEcosystem
  /** Explicit fidelity/loss report produced by the shared converter. */
  conversionReport: PluginConversionReport
  /** Files the installer must overlay after extracting the source tree. */
  generatedFiles: Record<string, string>
  /** Raw README markdown, or null when the repo ships none. */
  readme: string | null
  /** Raw LICENSE text, or null when the repo ships none. */
  license: string | null
  /** The reference with `subdir` resolved to where `plugin.json` was found. */
  ref: GithubPluginRef
}

const PLUGIN_MARKERS: Array<{ format: PluginEcosystem; path: string }> = [
  { format: "cognia", path: "plugin.json" },
  { format: "claude-code", path: ".claude-plugin/plugin.json" },
  { format: "codex", path: ".codex-plugin/plugin.json" },
  { format: "gemini-cli", path: "gemini-extension.json" },
  { format: "cursor", path: ".cursor-plugin/plugin.json" },
  { format: "copilot", path: ".github/plugin/plugin.json" },
  { format: "devin", path: ".devin-plugin/plugin.json" },
  { format: "factory-droid", path: ".factory-plugin/plugin.json" },
  { format: "qoder", path: ".qoder-plugin/plugin.json" },
  { format: "codebuddy", path: ".codebuddy-plugin/plugin.json" },
  { format: "codebuddy", path: ".workbuddy-plugin/plugin.json" },
  { format: "auggie", path: ".augment-plugin/plugin.json" },
  { format: "open-plugins", path: ".plugin/plugin.json" },
  { format: "open-plugins", path: ".goose-plugin/plugin.json" },
  { format: "opencode", path: "opencode.json" },
  { format: "opencode", path: "opencode.jsonc" },
  { format: "pi", path: "package.json" },
]

function acceptsMarker(path: string, text: string): boolean {
  if (path !== "package.json") return true
  try {
    const parsed = JSON.parse(text) as { pi?: unknown }
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      parsed.pi !== null &&
      typeof parsed.pi === "object" &&
      !Array.isArray(parsed.pi)
    )
  } catch {
    return false
  }
}

const README_CANDIDATES = [
  "README.md",
  "readme.md",
  "README",
  "readme",
  "README.txt",
  "README.markdown",
]
const LICENSE_CANDIDATES = [
  "LICENSE",
  "LICENSE.md",
  "LICENSE.txt",
  "license",
  "license.md",
  "LICENCE",
  "COPYING",
]

/**
 * Parse a GitHub plugin reference. Accepts the same forms as the Rust parser:
 *   - `owner/repo`
 *   - `owner/repo@ref`
 *   - `owner/repo/sub/dir`
 *   - `owner/repo@ref/sub/dir`
 *   - `https://github.com/owner/repo`
 *   - `https://github.com/owner/repo/tree/<ref>/<sub...>`
 * Throws on input that doesn't contain at least `owner/repo`.
 */
export function parseGithubPluginRef(input: string): GithubPluginRef {
  let s = input.trim()
  if (!s) throw new Error("empty repository reference")

  for (const prefix of ["https://", "http://", "git@"]) {
    if (s.startsWith(prefix)) {
      s = s.slice(prefix.length)
      break
    }
  }
  for (const host of ["github.com/", "www.github.com/", "github.com:"]) {
    if (s.startsWith(host)) {
      s = s.slice(host.length)
      break
    }
  }

  const segs = s.split("/").filter(Boolean)
  if (segs.length < 2) {
    throw new Error(`expected 'owner/repo', got '${input}'`)
  }

  const owner = segs[0]
  let repoToken = segs[1]
  let ref: string | undefined
  const atIndex = repoToken.indexOf("@")
  if (atIndex !== -1) {
    const rf = repoToken.slice(atIndex + 1).trim()
    repoToken = repoToken.slice(0, atIndex)
    if (rf) ref = rf
  }
  const repo = repoToken.replace(/\.git$/, "")
  if (!owner || !repo) {
    throw new Error(`expected 'owner/repo', got '${input}'`)
  }

  let subdir: string | undefined
  const rest = segs.slice(2)
  if (rest.length > 0) {
    if ((rest[0] === "tree" || rest[0] === "blob") && rest.length >= 2) {
      ref = rest[1]
      if (rest.length > 2) subdir = rest.slice(2).join("/")
    } else {
      subdir = rest.join("/")
    }
  }

  return { owner, repo, ref, subdir }
}

/**
 * The reference string {@link parseGithubPluginRef} reads back as `ref`.
 *
 * A pinned reference with a subdirectory uses the `/tree/<ref>/` form, which
 * keeps a subdirectory whose first segment is `tree` or `blob` intact. Refs
 * containing `/` (a `feature/x` branch) have no unambiguous form in this
 * grammar; pinned commits never do.
 */
export function formatGithubPluginRef(ref: GithubPluginRef): string {
  const base = `${ref.owner}/${ref.repo}`
  if (ref.ref) return ref.subdir ? `${base}/tree/${ref.ref}/${ref.subdir}` : `${base}@${ref.ref}`
  return ref.subdir ? `${base}/${ref.subdir}` : base
}

/**
 * Browser URL for a parsed reference — what "Open on GitHub" navigates to.
 * A pinned `ref` becomes a `/tree/<ref>` path (plus the subdir when present),
 * which is the form GitHub itself produces, so the round trip
 * `parseGithubPluginRef(githubRepoUrl(r))` yields `r` back.
 */
export function githubRepoUrl(ref: GithubPluginRef): string {
  const base = `https://github.com/${ref.owner}/${ref.repo}`
  if (!ref.ref) return ref.subdir ? `${base}/tree/HEAD/${ref.subdir}` : base
  const tree = `${base}/tree/${ref.ref}`
  return ref.subdir ? `${tree}/${ref.subdir}` : tree
}

function refQuery(ref?: string): string {
  return ref ? `?ref=${encodeURIComponent(ref)}` : ""
}

/** Resolve `ref.ref` (a branch, tag or HEAD) to the full commit it names right now. */
export async function resolveGithubCommit(
  ref: GithubPluginRef
): Promise<GithubPluginRef & { ref: string }> {
  const requested = ref.ref ?? "HEAD"
  const url = `${GITHUB_API}/repos/${ref.owner}/${ref.repo}/commits/${encodeURIComponent(requested)}`
  const res = await proxyFetch(url, { headers: { Accept: "application/vnd.github+json" } })
  if (!res.ok) throw githubApiError(res, `while resolving ${requested}`)
  const json = (await res.json()) as { sha?: unknown }
  if (typeof json.sha !== "string" || !/^[0-9a-f]{40}$/i.test(json.sha)) {
    throw new Error(`GitHub returned an invalid commit for ${requested}`)
  }
  return { ...ref, ref: json.sha }
}

function encodeRepoPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/")
}

function assertTextSize(path: string, bytes: number): void {
  if (bytes > MAX_TEXT_FILE_BYTES) {
    throw new Error(`plugin text file is too large to convert safely: ${path}`)
  }
}

/** One repo file over the contents API. Null when it is absent or not a file. */
async function fetchGithubContents(ref: GithubPluginRef, path: string): Promise<Uint8Array | null> {
  const url = `${GITHUB_API}/repos/${ref.owner}/${ref.repo}/contents/${encodeRepoPath(path)}${refQuery(ref.ref)}`
  const res = await proxyFetch(url, { headers: { Accept: "application/vnd.github+json" } })
  if (res.status === 404) return null
  if (!res.ok) throw githubApiError(res, `for ${path}`)
  const json = (await res.json()) as
    { type?: string; content?: string; encoding?: string } | unknown[]
  if (Array.isArray(json) || json.type !== "file" || typeof json.content !== "string") {
    return null
  }
  // A file over 1 MB answers with empty content and the encoding "none".
  if (json.encoding !== "base64")
    throw new Error(`GitHub file content is incomplete or has unsupported encoding: ${path}`)
  return decodeBase64(json.content.replace(/\s/g, ""))
}

/** Reads a repo file, or null when the repository has none at that path. */
type GithubReader<T> = (path: string) => Promise<T | null>
type GithubFileReader = GithubReader<string>

/**
 * A reader for one repository revision. Files come from the raw host; the
 * contents API answers for the rest of the reader's life once that host fails,
 * because some networks reach only one of the two.
 */
function githubByteReader(ref: GithubPluginRef): GithubReader<Uint8Array> {
  let rawReachable = true
  const readRaw = async (path: string): Promise<{ bytes: Uint8Array | null } | null> => {
    const url = `${GITHUB_RAW}/${ref.owner}/${ref.repo}/${encodeRepoPath(ref.ref ?? "HEAD")}/${encodeRepoPath(path)}`
    try {
      const res = await proxyFetch(url, { timeout: RAW_TIMEOUT_MS })
      if (res.status === 404) return { bytes: null }
      if (res.ok) return { bytes: new Uint8Array(await res.arrayBuffer()) }
    } catch {
      // Unreachable: the contents API reports what is wrong if it fails too.
    }
    rawReachable = false
    return null
  }
  return async (path) => {
    const raw = rawReachable ? await readRaw(path) : null
    return raw ? raw.bytes : fetchGithubContents(ref, path)
  }
}

/** {@link githubByteReader} for UTF-8 text files of a size a preview may hold. */
function githubFileReader(ref: GithubPluginRef): GithubFileReader {
  const read = githubByteReader(ref)
  return async (path) => {
    const bytes = await read(path)
    if (bytes === null) return null
    assertTextSize(path, bytes.byteLength)
    return new TextDecoder("utf-8").decode(bytes)
  }
}

/**
 * Read one repo file. Exported so the marketplace-catalog fetcher shares the
 * default-branch handling. The raw host may serve a branch's file up to five
 * minutes after it changed.
 */
export async function fetchGithubFile(ref: GithubPluginRef, path: string): Promise<string | null> {
  return githubFileReader(ref)(path)
}

interface GithubTreeEntry {
  path?: string
  type?: string
  mode?: string
  size?: number
  sha?: string
}

async function fetchGithubTree(
  ref: GithubPluginRef,
  sha: string,
  recursive: boolean
): Promise<{ entries: GithubTreeEntry[]; truncated: boolean }> {
  // Any value turns `recursive` on, `0` and `false` included.
  const url = `${GITHUB_API}/repos/${ref.owner}/${ref.repo}/git/trees/${sha}${recursive ? "?recursive=1" : ""}`
  const res = await proxyFetch(url, { headers: { Accept: "application/vnd.github+json" } })
  if (!res.ok) throw githubApiError(res, "while listing the repository")
  const json = (await res.json()) as { tree?: unknown; truncated?: unknown }
  if (!json || !Array.isArray(json.tree)) throw new Error("GitHub repository listing is incomplete")
  return { entries: json.tree as GithubTreeEntry[], truncated: json.truncated === true }
}

/** The tree SHA of `directory`, one level at a time. Null when it does not exist. */
async function resolveSubtree(
  ref: GithubPluginRef,
  commit: string,
  directory: string
): Promise<string | null> {
  let sha = commit
  for (const segment of directory.split("/")) {
    const { entries, truncated } = await fetchGithubTree(ref, sha, false)
    const next = entries.find((entry) => entry.type === "tree" && entry.path === segment)
    if (!next?.sha) {
      if (truncated) throw new Error("GitHub repository listing is incomplete")
      return null
    }
    sha = next.sha
  }
  return sha
}

/**
 * Every entry under `root` (default: the whole repository), by repo path.
 *
 * One request for all but the largest repositories. GitHub cuts a listing off
 * at 100,000 entries; the plugin's own directory is then listed by itself.
 */
async function listGithubSource(
  ref: GithubPluginRef,
  commit: string,
  root: string
): Promise<Map<string, GithubTreeEntry>> {
  const prefix = root ? `${root}/` : ""
  let { entries, truncated } = await fetchGithubTree(ref, commit, true)
  if (truncated && root) {
    const sha = await resolveSubtree(ref, commit, root)
    if (sha === null) return new Map()
    const subtree = await fetchGithubTree(ref, sha, true)
    truncated = subtree.truncated
    entries = subtree.entries.map((entry) => ({
      ...entry,
      path: typeof entry.path === "string" ? `${prefix}${entry.path}` : undefined,
    }))
  }
  if (truncated) {
    throw new Error("GitHub repository listing is truncated; choose a narrower subdir")
  }
  const listed = new Map<string, GithubTreeEntry>()
  for (const entry of entries) {
    const { path } = entry
    if (typeof path === "string" && prefix && !path.startsWith(prefix)) continue
    // Only regular files and directories: the installer refuses links, and an
    // archive carries no submodule content.
    if (
      typeof path !== "string" ||
      !path ||
      path.startsWith("/") ||
      path.includes("\\") ||
      path.split("/").includes("..") ||
      !(entry.type === "tree" || (entry.type === "blob" && entry.mode !== "120000"))
    ) {
      throw new Error(
        `GitHub repository contains an unsupported or invalid entry: ${path || "(unnamed)"}`
      )
    }
    listed.set(path, entry)
  }
  if (listed.size > MAX_SNAPSHOT_ENTRIES) {
    throw new Error(
      `plugin source contains more than ${MAX_SNAPSHOT_ENTRIES} entries; choose a narrower subdir`
    )
  }
  return listed
}

function joinRepoPath(dir: string, path: string): string {
  return dir ? `${dir}/${path}` : path
}

type PluginMarker = (typeof PLUGIN_MARKERS)[number]
interface FoundManifest {
  root: string
  marker: PluginMarker
  text: string
}

async function readListedFile<T>(read: GithubReader<T>, path: string): Promise<T> {
  const content = await read(path)
  if (content === null) throw new Error(`plugin source file could not be read completely: ${path}`)
  return content
}

async function findManifestMarker(
  listed: ReadonlyMap<string, GithubTreeEntry>,
  read: GithubFileReader,
  requestedRoot: string
): Promise<FoundManifest> {
  const isFile = (path: string) => listed.get(path)?.type === "blob"
  const probeRoot = async (root: string): Promise<FoundManifest | null> => {
    for (const marker of PLUGIN_MARKERS) {
      const path = joinRepoPath(root, marker.path)
      if (!isFile(path)) continue
      const text = await readListedFile(read, path)
      if (acceptsMarker(marker.path, text)) return { root, marker, text }
    }
    return null
  }

  const direct = await probeRoot(requestedRoot)
  if (direct) return direct
  if (requestedRoot) {
    throw new Error(`no supported plugin manifest found under ${requestedRoot}`)
  }

  // Monorepos: look at every directory before choosing, so that a sibling
  // plugin is never picked by listing order.
  const roots = new Set<string>()
  const longestFirst = [...PLUGIN_MARKERS].sort((a, b) => b.path.length - a.path.length)
  for (const path of listed.keys()) {
    // A nested .cursor-plugin/plugin.json is one marker, not an additional
    // generic plugin.json rooted inside .cursor-plugin.
    const marker = longestFirst.find((candidate) => path.endsWith(`/${candidate.path}`))
    if (marker && isFile(path)) roots.add(path.slice(0, -(marker.path.length + 1)))
  }
  const candidates: FoundManifest[] = []
  await runWithConcurrency([...roots], FILE_READ_CONCURRENCY, async (root) => {
    const found = await probeRoot(root)
    if (found) candidates.push(found)
  })
  if (candidates.length === 0) {
    throw new Error(
      `no supported plugin manifest found (${PLUGIN_MARKERS.map((marker) => marker.path).join(", ")})`
    )
  }
  if (candidates.length > 1) {
    const names = candidates.map((candidate) => candidate.root).sort()
    throw new Error(`multiple plugin roots found (${names.join(", ")}); specify the plugin subdir`)
  }
  return candidates[0]
}

async function readPluginSnapshot(
  listed: ReadonlyMap<string, GithubTreeEntry>,
  read: GithubFileReader,
  found: FoundManifest
): Promise<Map<string, string>> {
  const prefix = found.root ? `${found.root}/` : ""
  const files = [...listed].filter(
    ([path, entry]) => entry.type === "blob" && path.startsWith(prefix)
  )
  // Seeded in listing order: the reads below finish in any order.
  const snapshot = new Map<string, string>([[found.marker.path, found.text]])
  const texts: string[] = []
  for (const [path, entry] of files) {
    const relative = path.slice(prefix.length)
    if (relative === found.marker.path) continue
    // A binary keeps its path so resource-bearing skills stay bundles. The
    // installer takes the original from the archive; it is never overlaid.
    snapshot.set(relative, "")
    if (!isSnapshotTextFile(relative)) continue
    if (typeof entry.size === "number") assertTextSize(relative, entry.size)
    texts.push(relative)
  }
  await runWithConcurrency(texts, FILE_READ_CONCURRENCY, async (relative) => {
    snapshot.set(relative, await readListedFile(read, `${prefix}${relative}`))
  })
  return snapshot
}

/** Text of the first of `names` the plugin ships at its root, else null. */
async function firstRootFile(
  listed: ReadonlyMap<string, GithubTreeEntry>,
  read: GithubFileReader,
  snapshot: ReadonlyMap<string, string>,
  root: string,
  names: string[]
): Promise<string | null> {
  const name = names.find((candidate) => listed.get(joinRepoPath(root, candidate))?.type === "blob")
  if (!name) return null
  if (isSnapshotTextFile(name)) return snapshot.get(name) ?? null
  return readListedFile(read, joinRepoPath(root, name))
}

/**
 * Fetch a build-free install preview: the manifest plus README / LICENSE
 * text. When `subdir` is omitted and the repo root has no manifest, the whole
 * repository is searched for the one plugin it holds; several are an error.
 */
export async function fetchGithubPluginPreview(ref: GithubPluginRef): Promise<GithubPluginPreview> {
  const requestedRoot = ref.subdir?.replace(/^\/+|\/+$/g, "") ?? ""
  if (requestedRoot.split(/[\\/]/).includes("..") || requestedRoot.includes("\\"))
    throw new Error("plugin subdir must stay within the repository")
  // Pin every preview request and the later installer handoff to one commit.
  // Otherwise a mutable branch could change after the user approves the
  // generated manifest but before the Rust installer downloads the archive.
  const pinnedRef = await resolveGithubCommit(ref)
  const listed = await listGithubSource(pinnedRef, pinnedRef.ref, requestedRoot)
  const read = githubFileReader(pinnedRef)
  const found = await findManifestMarker(listed, read, requestedRoot)
  const snapshot = await readPluginSnapshot(listed, read, found)
  let converted
  try {
    converted = convertPluginBundle(snapshot, "cognia")
  } catch (error) {
    if (found.marker.format === "cognia" && error instanceof SyntaxError) {
      throw new Error("plugin.json is not valid JSON")
    }
    throw error
  }
  const generatedFiles = generatedFilesFrom(snapshot, converted.files)

  const readme = await firstRootFile(listed, read, snapshot, found.root, README_CANDIDATES)
  const license = await firstRootFile(listed, read, snapshot, found.root, LICENSE_CANDIDATES)

  return {
    manifest: converted.manifest,
    sourceFormat: converted.source,
    conversionReport: converted.report,
    generatedFiles,
    readme,
    license,
    ref: { ...pinnedRef, subdir: found.root || undefined },
  }
}

/**
 * Every file of the plugin a preview resolved to, byte for byte, by path
 * inside its directory. For a host without the Rust installer; `ref` is the
 * preview's own, so what is installed is what was reviewed.
 */
export async function fetchGithubPluginFiles(
  ref: GithubPluginRef,
  signal?: AbortSignal
): Promise<Map<string, Uint8Array>> {
  if (!ref.ref) throw new Error("plugin files are read at a resolved commit only")
  signal?.throwIfAborted()
  const root = ref.subdir ?? ""
  const listed = await listGithubSource(ref, ref.ref, root)
  const read = githubByteReader(ref)
  const paths = [...listed].filter(([, entry]) => entry.type === "blob").map(([path]) => path)
  const files = new Map<string, Uint8Array>()
  await runWithConcurrency(paths, FILE_READ_CONCURRENCY, async (path) => {
    signal?.throwIfAborted()
    files.set(root ? path.slice(root.length + 1) : path, await readListedFile(read, path))
  })
  return files
}

/**
 * The minimal `MarketplaceClient` shape the pre-install chain consumes
 * (`{ getPlugin, installPlugin }`). `getPlugin` returns the already-fetched
 * preview manifest (the chain only needs it for permission / config / binary
 * gating); `installPlugin` delegates to the manager's GitHub install path,
 * which does the authoritative download + validation + disk write, or on a
 * paired client to the Host, which does the same there.
 */
export interface GithubMarketplaceClient {
  getPlugin: (id: string) => Promise<{ manifest: PluginManifest; name?: string } | null>
  supportsTransactionalConfig: true
  onPairedHost?: true
  installPlugin: (
    id: string,
    version?: string,
    options?: { config?: Record<string, unknown>; signal?: AbortSignal; trustFrontend?: true }
  ) => Promise<unknown>
}

export function makeGithubMarketplaceClient(
  _ref: GithubPluginRef,
  preview: GithubPluginPreview
): GithubMarketplaceClient {
  const getPlugin = async () => ({ manifest: preview.manifest, name: preview.manifest.name })
  if (isMirroredPluginClient()) {
    return {
      getPlugin,
      supportsTransactionalConfig: true,
      onPairedHost: true,
      installPlugin: async (_id, _version, options) => {
        const { installGithubPluginOnHost } =
          await import("@/lib/plugin/lifecycle/paired-host-packages")
        return installGithubPluginOnHost(preview, {
          signal: options?.signal,
          trustFrontend: options?.trustFrontend,
        })
      },
    }
  }
  return {
    getPlugin,
    supportsTransactionalConfig: true,
    installPlugin: async (_id, _version, options) => {
      const { getPluginManager } = await import("@/lib/plugin/core/manager")
      const args = [
        `${preview.ref.owner}/${preview.ref.repo}`,
        preview.ref.ref,
        preview.ref.subdir,
        preview.generatedFiles,
      ] as const
      return options?.config === undefined
        ? getPluginManager().installPluginFromGithub(...args)
        : getPluginManager().installPluginFromGithub(...args, { config: options.config })
    },
  }
}
