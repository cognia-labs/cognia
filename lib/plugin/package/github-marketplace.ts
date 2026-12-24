// GitHub "marketplace repo" catalog — mimics Claude Code's plugin dispatch:
// a repo ships a `marketplace.json` listing plugins, each pointing at a
// repo-relative directory that holds a cognia `plugin.json`. We fetch + parse
// the catalog into browse-grid entries; install of any entry routes through
// the GitHub source adapter (`makeGithubMarketplaceClient`) using the entry's
// `{ owner, repo, ref, subdir }` origin.
//
// A catalog may also list cogpacks (ADR-0271 §10): `{ name, description?,
// version?, url, sha256, publisherKey }`. Each one pins the file's bytes and the
// key its signature must verify against, so Discover can shelve it and the
// download is refused unless both match (`../cogpack/catalog-cogpack.ts`).
// Report malformed pins in `rejectedCogpacks` so the catalog's author can
// see why the entry is missing.

import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"
import { decodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import {
  parseGithubPluginRef,
  fetchGithubFile,
  githubRepoUrl,
  GITHUB_RATE_LIMIT_MESSAGE,
  type GithubPluginRef,
} from "./github-source"

/** Where a marketplace catalog may live, in priority order. */
const CATALOG_PATHS = [
  "marketplace.json",
  ".cognia/marketplace.json",
  ".claude-plugin/marketplace.json",
]

/** One plugin listed in a `marketplace.json` catalog. */
interface CatalogPlugin {
  name: string
  /** Repo-relative directory holding this plugin's `plugin.json`. */
  source: string
  /** Optional cognia plugin id (falls back to a synthetic key when absent). */
  id?: string
  description?: string
  version?: string
  author?: string
}

/**
 * A `presets` entry: a named bundle of plugins from the same catalog.
 * `plugins` references catalog plugins by their `name` field (the Aiden /
 * Claude marketplace convention), not by id.
 */
interface CatalogPreset {
  name: string
  description?: string
  plugins?: unknown
}

interface CatalogFile {
  name?: string
  owner?: { name?: string } | string
  plugins?: CatalogPlugin[]
  presets?: CatalogPreset[]
  cogpacks?: unknown
}

/** Why a catalog could not be read. Stable codes the UI translates. */
export type MarketplaceCatalogErrorCode = "no-catalog" | "invalid-json" | "no-listing"

const CATALOG_ERROR_MESSAGES: Record<MarketplaceCatalogErrorCode, string> = {
  "no-catalog": "no marketplace.json found in this repository",
  "invalid-json": "marketplace.json is not valid JSON",
  "no-listing": "marketplace.json has neither a `plugins` nor a `cogpacks` array",
}

/** A catalog that could not be read, with a code the UI can word. */
export class MarketplaceCatalogError extends Error {
  readonly code: MarketplaceCatalogErrorCode

  constructor(code: MarketplaceCatalogErrorCode) {
    super(CATALOG_ERROR_MESSAGES[code])
    this.name = "MarketplaceCatalogError"
    this.code = code
  }
}

/**
 * A failure the UI has words for. `rate-limited` says nothing about the
 * catalog, so it never becomes a `MarketplaceCatalogError`: one of those drops
 * the catalog read before it.
 */
export type SourceFailureCode = MarketplaceCatalogErrorCode | "rate-limited"

/**
 * The code behind a stored failure message. A source row persists only the
 * message text, so this is how a surface that reads the row words a known
 * failure in the person's language instead of echoing the English sentence.
 */
export function sourceFailureCode(message: string): SourceFailureCode | null {
  if (message === GITHUB_RATE_LIMIT_MESSAGE) return "rate-limited"
  for (const [code, text] of Object.entries(CATALOG_ERROR_MESSAGES)) {
    if (text === message) return code as MarketplaceCatalogErrorCode
  }
  return null
}

/** Where a catalog cogpack's file is fetched from. */
export type CatalogCogpackLocation =
  /** A path inside the catalog's repository, read at the catalog's ref. */
  | { kind: "repository"; path: string; github: GithubPluginRef }
  /** An HTTPS URL anywhere else. */
  | { kind: "https"; url: string }

/** A cogpack a catalog lists, with the pins its download must satisfy. */
export interface CatalogCogpack {
  /** `${owner/repo}:${name}` — unique within one catalog. */
  id: string
  name: string
  description?: string
  version?: string
  location: CatalogCogpackLocation
  /** Lower-case hex SHA-256 of the file's bytes. */
  sha256: string
  /** Base64 Ed25519 public key the cogpack's signature must verify against. */
  publisherKey: string
  /** The catalog that listed it (`owner/repo[@ref]`). */
  catalogId: string
}

/** Why a catalog's cogpack entry was not shelved. */
export type CatalogCogpackIssue =
  "missing-name" | "duplicate-name" | "invalid-url" | "invalid-sha256" | "invalid-publisher-key"

export interface RejectedCatalogCogpack {
  /** Position in the catalog's `cogpacks` array. */
  index: number
  name?: string
  issue: CatalogCogpackIssue
}

/** A browse-grid entry that carries its GitHub origin for install routing. */
export interface GithubMarketplaceEntry extends PluginMarketplaceEntry {
  github: GithubPluginRef
}

/**
 * A named bundle of catalog plugins with its members already resolved against
 * the same catalog's entries (preset `plugins` reference catalog `name`s).
 */
export interface MarketplacePreset {
  /** `${repoLabel}:${preset.name}` — unique within one catalog. */
  id: string
  name: string
  description?: string
  /** Member entries in the order the preset declares them. */
  members: GithubMarketplaceEntry[]
  /**
   * Names the preset listed that no catalog plugin carries. Kept rather than
   * silently dropped so the UI can say the bundle is partially unsatisfiable.
   */
  missingPlugins: string[]
}

export interface MarketplaceCatalog {
  /** Canonical `owner/repo[@ref]` the catalog was read from. */
  id: string
  /** Display name from the catalog, or the repo reference as a fallback. */
  name: string
  /** Catalog `owner` (string or `{ name }` form), when the file declares one. */
  owner?: string
  /** Which of the `CATALOG_PATHS` candidates actually matched. */
  catalogPath: string
  /** Browser URL for the repo — what "Open on GitHub" opens. */
  repoUrl: string
  entries: GithubMarketplaceEntry[]
  presets: MarketplacePreset[]
  /** Cogpacks whose pins parsed, in catalog order. */
  cogpacks: CatalogCogpack[]
  /** Cogpack entries left off the shelf, and why. */
  rejectedCogpacks: RejectedCatalogCogpack[]
}

function normalizeSubdir(source: string): string | undefined {
  const trimmed = source
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
  return trimmed || undefined
}

const ED25519_PUBLIC_KEY_BYTES = 32
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** The repository path or HTTPS URL a cogpack entry names, or null when neither. */
function parseCogpackLocation(
  value: unknown,
  github: GithubPluginRef
): CatalogCogpackLocation | null {
  if (typeof value !== "string") return null
  const raw = value.trim()
  if (!raw) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return null
    }
    // Plain HTTP would let anyone on the path swap the file; the sha256 pin
    // would refuse it, but there is no reason to ask. Credentials in a URL
    // would be copied into every catalog reader's history.
    if (url.protocol !== "https:" || url.username || url.password) return null
    return { kind: "https", url: url.toString() }
  }
  const path = raw.replace(/^\.\/+/, "")
  if (path.startsWith("/") || path.includes("\\")) return null
  const segments = path.split("/")
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null
  }
  return { kind: "repository", path, github }
}

/** A base64 Ed25519 public key, as the cogpack signature block spells it. */
function isEd25519PublicKey(value: string): boolean {
  if (value.length % 4 !== 0 || !BASE64.test(value)) return false
  try {
    return decodeBase64(value).byteLength === ED25519_PUBLIC_KEY_BYTES
  } catch {
    return false
  }
}

function parseCatalogCogpacks(
  value: unknown,
  github: GithubPluginRef,
  repoLabel: string,
  catalogId: string
): { cogpacks: CatalogCogpack[]; rejected: RejectedCatalogCogpack[] } {
  const cogpacks: CatalogCogpack[] = []
  const rejected: RejectedCatalogCogpack[] = []
  if (!Array.isArray(value)) return { cogpacks, rejected }
  const names = new Set<string>()
  value.forEach((item: unknown, index) => {
    const entry = (item && typeof item === "object" ? item : {}) as Record<string, unknown>
    const name = typeof entry.name === "string" ? entry.name.trim() : ""
    const reject = (issue: CatalogCogpackIssue) =>
      rejected.push({ index, ...(name ? { name } : {}), issue })
    if (!name) return reject("missing-name")
    if (names.has(name)) return reject("duplicate-name")
    const location = parseCogpackLocation(entry.url, github)
    if (!location) return reject("invalid-url")
    const sha256 = typeof entry.sha256 === "string" ? entry.sha256.trim().toLowerCase() : ""
    if (!/^[0-9a-f]{64}$/.test(sha256)) return reject("invalid-sha256")
    const publisherKey = typeof entry.publisherKey === "string" ? entry.publisherKey.trim() : ""
    if (!isEd25519PublicKey(publisherKey)) return reject("invalid-publisher-key")
    names.add(name)
    const description =
      typeof entry.description === "string" && entry.description.trim()
        ? entry.description.trim()
        : undefined
    const version =
      typeof entry.version === "string" && entry.version.trim() ? entry.version.trim() : undefined
    cogpacks.push({
      id: `${repoLabel}:${name}`,
      name,
      ...(description ? { description } : {}),
      ...(version ? { version } : {}),
      location,
      sha256,
      publisherKey,
      catalogId,
    })
  })
  return { cogpacks, rejected }
}

/**
 * Fetch + parse a marketplace repo's catalog into browse-grid entries.
 * Throws a `MarketplaceCatalogError` when no catalog is found, it is not JSON,
 * or it lists neither plugins nor cogpacks.
 */
export async function fetchMarketplaceCatalog(repoRef: string): Promise<MarketplaceCatalog> {
  const ref = parseGithubPluginRef(repoRef)

  let raw: string | null = null
  let catalogPath = CATALOG_PATHS[0]
  for (const path of CATALOG_PATHS) {
    raw = await fetchGithubFile(ref, path)
    if (raw !== null) {
      catalogPath = path
      break
    }
  }
  if (raw === null) {
    throw new MarketplaceCatalogError("no-catalog")
  }

  let catalog: CatalogFile
  try {
    catalog = JSON.parse(raw) as CatalogFile
  } catch {
    throw new MarketplaceCatalogError("invalid-json")
  }
  if (!catalog || typeof catalog !== "object") {
    throw new MarketplaceCatalogError("no-listing")
  }
  // A catalog that only shelves cogpacks is a catalog too.
  if (!Array.isArray(catalog.plugins) && !Array.isArray(catalog.cogpacks)) {
    throw new MarketplaceCatalogError("no-listing")
  }

  const ownerName = typeof catalog.owner === "string" ? catalog.owner : catalog.owner?.name
  const repoLabel = `${ref.owner}/${ref.repo}`
  const catalogId = `${repoLabel}${ref.ref ? `@${ref.ref}` : ""}`

  const entries: GithubMarketplaceEntry[] = (Array.isArray(catalog.plugins) ? catalog.plugins : [])
    .filter(
      (p): p is CatalogPlugin => !!p && typeof p.name === "string" && typeof p.source === "string"
    )
    .map((p) => {
      const subdir = normalizeSubdir(p.source)
      return {
        id: p.id ?? `${repoLabel}:${p.name}`,
        name: p.name,
        version: p.version ?? "",
        description: p.description,
        author: p.author ?? ownerName,
        type: "plugin",
        source: "git",
        github: { owner: ref.owner, repo: ref.repo, ref: ref.ref, subdir },
      }
    })

  // Preset membership resolves by catalog `name` — the field preset authors
  // write — not by entry id (which may be a synthetic `repo:name` key).
  const entriesByName = new Map(entries.map((e) => [e.name, e]))
  const presets: MarketplacePreset[] = (Array.isArray(catalog.presets) ? catalog.presets : [])
    .filter((p): p is CatalogPreset => !!p && typeof p.name === "string")
    .map((p) => {
      const memberNames = Array.isArray(p.plugins)
        ? p.plugins.filter((n): n is string => typeof n === "string")
        : []
      const members: GithubMarketplaceEntry[] = []
      const missingPlugins: string[] = []
      for (const memberName of memberNames) {
        const entry = entriesByName.get(memberName)
        if (entry) members.push(entry)
        else missingPlugins.push(memberName)
      }
      return {
        id: `${repoLabel}:${p.name}`,
        name: p.name,
        description: typeof p.description === "string" ? p.description : undefined,
        members,
        missingPlugins,
      }
    })

  const { cogpacks, rejected: rejectedCogpacks } = parseCatalogCogpacks(
    catalog.cogpacks,
    { owner: ref.owner, repo: ref.repo, ref: ref.ref },
    repoLabel,
    catalogId
  )

  return {
    id: catalogId,
    name: (typeof catalog.name === "string" ? catalog.name.trim() : "") || repoLabel,
    owner: ownerName?.trim() || undefined,
    catalogPath,
    repoUrl: githubRepoUrl({ owner: ref.owner, repo: ref.repo, ref: ref.ref }),
    entries,
    presets,
    cogpacks,
    rejectedCogpacks,
  }
}

/** Per-source outcome of a catalog fetch. */
export type SourceFetchResult =
  | { repoRef: string; ok: true; catalog: MarketplaceCatalog }
  | { repoRef: string; ok: false; message: string; code?: MarketplaceCatalogErrorCode }

/**
 * Fetch every saved source's catalog, returning the merged entry list.
 * Per-source failures are swallowed (a removed / renamed repo shouldn't blank
 * the whole grid) and reported via the returned `errors` list.
 *
 * `results` keeps the outcome attributed to its source, which is what lets a
 * caller record per-source health — `errors` alone can say a fetch failed but
 * not that the other three succeeded, and a source that stops failing has to
 * be able to clear its own error.
 */
export async function fetchAllSourceEntries(repoRefs: string[]): Promise<{
  entries: GithubMarketplaceEntry[]
  cogpacks: CatalogCogpack[]
  errors: Array<{ repoRef: string; message: string }>
  results: SourceFetchResult[]
}> {
  const results = await Promise.all(repoRefs.map(fetchSourceResult))
  const entries = results.flatMap((r) => (r.ok ? r.catalog.entries : []))
  const cogpacks = results.flatMap((r) => (r.ok ? r.catalog.cogpacks : []))
  const errors = results
    .filter((r): r is Extract<SourceFetchResult, { ok: false }> => !r.ok)
    .map((r) => ({ repoRef: r.repoRef, message: r.message }))
  return { entries, cogpacks, errors, results }
}

/** One source's catalog fetch as an outcome rather than a throw. */
export async function fetchSourceResult(repoRef: string): Promise<SourceFetchResult> {
  try {
    return { repoRef, ok: true, catalog: await fetchMarketplaceCatalog(repoRef) }
  } catch (err) {
    return {
      repoRef,
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      ...(err instanceof MarketplaceCatalogError ? { code: err.code } : {}),
    }
  }
}
