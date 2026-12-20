/**
 * Which agent package sources travel, and how each host spells them.
 *
 * A Cogpack names agent packages so the importer's hosts can fetch them
 * again, which only works for sources another machine can reach: an npm
 * spec, a git remote, or a `<plugin>@<marketplace>` the host installs through
 * a marketplace it can add. A local path names a directory on the exporter's
 * machine and never travels. Each host accepts only the kinds its own
 * installer takes:
 *
 * | Host        | Kinds                 | Installer                                   |
 * | ----------- | --------------------- | ------------------------------------------- |
 * | pi          | npm, git (Pi's spec)  | `pi install <spec>` (Cognia runs it)        |
 * | claude-code | marketplace           | `claude plugin install <plugin>@<mkt>`      |
 * | codex       | marketplace           | `codex plugin add <plugin>@<mkt>`           |
 * | gemini-cli  | git                   | `gemini extensions install <url>`           |
 * | opencode    | npm                   | `opencode plugin add <spec>`                |
 * | cursor      | marketplace, git      | Cursor's Customize panel (no CLI)           |
 *
 * `validateCogpackManifest` uses `agentPackageSourceProblem` to refuse
 * anything else, and the export picker uses `cogpackAgentPackageFromHost` to
 * say why a package cannot be carried.
 */

import type {
  AgentPackageHost,
  CogpackAgentPackage,
  CogpackAgentPackageSource,
  CogpackAgentPackageSourceKind,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import { parsePiSource, piPackageIdentity } from "../identity"
import type { HostPackage } from "./types"

/** npm's naming rule for new packages, optionally scoped. */
const NPM_NAME = /^(?:@[a-z0-9-*~][a-z0-9-*._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/
const NPM_NAME_MAX = 214
const MARKETPLACE_ID = /^[^\s@/\\]+@[^\s@/\\]+$/
/** GitHub's owner rule (alphanumerics and hyphens, no leading hyphen) and repo rule. */
const GITHUB_REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/
const SCP_GIT = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._~/-]+$/

const HOST_SOURCE_KINDS: Readonly<
  Record<AgentPackageHost, readonly CogpackAgentPackageSourceKind[]>
> = {
  pi: ["npm", "git"],
  "claude-code": ["marketplace"],
  codex: ["marketplace"],
  "gemini-cli": ["git"],
  opencode: ["npm"],
  cursor: ["marketplace", "git"],
}

/** The source kinds a host's installer takes. */
export function agentPackageSourceKinds(
  host: AgentPackageHost
): readonly CogpackAgentPackageSourceKind[] {
  return HOST_SOURCE_KINDS[host]
}

/** `name` or `name@version`, the version being any non-blank token. */
export function parseNpmPackageSpec(spec: string): { name: string; version?: string } | null {
  const trimmed = spec.trim()
  if (!trimmed || /\s/.test(trimmed)) return null
  const at = trimmed.indexOf("@", 1)
  const name = at === -1 ? trimmed : trimmed.slice(0, at)
  const version = at === -1 ? undefined : trimmed.slice(at + 1)
  if (version !== undefined && version.length === 0) return null
  if (name.length > NPM_NAME_MAX || !NPM_NAME.test(name)) return null
  return version === undefined ? { name } : { name, version }
}

function isHttpsUrl(text: string): boolean {
  try {
    return new URL(text).protocol === "https:"
  } catch {
    return false
  }
}

function isGitRemote(text: string): boolean {
  return isHttpsUrl(text) || SCP_GIT.test(text)
}

/** Where a marketplace can be added from on another machine. */
function isPortableMarketplace(text: string): boolean {
  return GITHUB_REPO.test(text) || isGitRemote(text)
}

/**
 * Why `source` cannot be installed by `host`, or null when it can. The
 * message completes the sentence "<field> …".
 */
export function agentPackageSourceProblem(
  host: AgentPackageHost,
  source: CogpackAgentPackageSource
): string | null {
  if (!HOST_SOURCE_KINDS[host].includes(source.kind)) {
    return `kind ${source.kind} is not installable by ${host}`
  }
  if (source.marketplace !== undefined) {
    if (source.kind !== "marketplace") return "names a marketplace for a non-marketplace source"
    if (!isPortableMarketplace(source.marketplace)) {
      return "marketplace must be a GitHub owner/repo or a git remote"
    }
  }
  if (host === "pi") {
    const parsed = parsePiSource(source.spec)
    if (parsed.kind !== source.kind) return `spec is not a Pi ${source.kind} spec`
    if (parsed.kind === "npm") {
      if (!parsed.name || !NPM_NAME.test(parsed.name) || parsed.name.length > NPM_NAME_MAX) {
        return "spec does not name a valid npm package"
      }
      if (parsed.version !== undefined && !parsed.version.trim()) {
        return "spec has an empty version"
      }
    } else if (!parsed.host || !parsed.path) {
      return "spec does not name a git host and repository"
    }
    return null
  }
  switch (source.kind) {
    case "npm":
      return parseNpmPackageSpec(source.spec) ? null : "spec is not an npm package spec"
    case "git":
      return isGitRemote(source.spec) ? null : "spec must be an https or ssh git remote"
    case "marketplace":
      return MARKETPLACE_ID.test(source.spec) ? null : "spec must be <plugin>@<marketplace>"
  }
}

/**
 * What makes two entries of one host the same package: Pi's own identity
 * rule, the npm name without its version, or the spec itself.
 */
export function agentPackageIdentity(
  host: AgentPackageHost,
  source: Pick<CogpackAgentPackageSource, "kind" | "spec">
): string {
  if (host === "pi") return piPackageIdentity(source.spec)
  if (source.kind === "npm") return `npm:${parseNpmPackageSpec(source.spec)?.name ?? source.spec}`
  return `${source.kind}:${source.spec.trim()}`
}

/** Why an installed package cannot be carried in a Cogpack. */
export type AgentPackageUnportableReason =
  /** Installed from a path on this machine. */
  | "local-source"
  /** The host did not record where it came from. */
  | "unknown-source"
  /** Its marketplace is a directory on this machine. */
  | "local-marketplace"
  /** The recorded source is not one this host's installer takes. */
  | "unsupported-source"

export type CogpackAgentPackageExport =
  { ok: true; entry: CogpackAgentPackage } | { ok: false; reason: AgentPackageUnportableReason }

function marketplaceSpec(pkg: HostPackage): string | undefined | null {
  const marketplace = pkg.source.marketplace
  if (!marketplace) return undefined
  if (marketplace.kind === "local") return null
  return marketplace.spec
}

/**
 * The Cogpack entry for an installed package, or why there is none. Every
 * entry it returns passes `agentPackageSourceProblem`.
 */
export function cogpackAgentPackageFromHost(pkg: HostPackage): CogpackAgentPackageExport {
  const raw = pkg.source
  let source: CogpackAgentPackageSource
  if (raw.kind === "local") return { ok: false, reason: "local-source" }
  if (raw.kind === "unknown" || !raw.spec.trim()) return { ok: false, reason: "unknown-source" }
  if (raw.kind === "marketplace") {
    const marketplace = marketplaceSpec(pkg)
    if (marketplace === null) return { ok: false, reason: "local-marketplace" }
    source = { kind: "marketplace", spec: raw.spec, ...(marketplace ? { marketplace } : {}) }
  } else if (raw.kind === "npm" || raw.kind === "git" || raw.kind === "github-release") {
    // A GitHub release installs from the same repository URL.
    source = { kind: raw.kind === "npm" ? "npm" : "git", spec: raw.spec }
  } else {
    return { ok: false, reason: "unsupported-source" }
  }
  if (agentPackageSourceProblem(pkg.host, source)) {
    return { ok: false, reason: "unsupported-source" }
  }
  return {
    ok: true,
    entry: {
      host: pkg.host,
      name: pkg.name,
      ...(pkg.version ? { version: pkg.version } : {}),
      scope: pkg.scope,
      source,
      ...(pkg.enabled !== null ? { enabled: pkg.enabled } : {}),
    },
  }
}

/**
 * The marketplace source a Cogpack's `marketplace` string names: a GitHub
 * `owner/repo`, otherwise a git remote.
 */
export function marketplaceSourceFromSpec(spec: string): { kind: "github" | "git"; spec: string } {
  return { kind: GITHUB_REPO.test(spec) ? "github" : "git", spec }
}
