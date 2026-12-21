/**
 * Whether the plugin installed here is the revision a cogpack member pins
 * (ADR-0209).
 *
 * A member names a plugin by id and version and also by where its bytes come
 * from: a registry checksum, a commit, an Open VSX build, a bundle hash, or
 * the files themselves. The same version from another place, commit or
 * platform, or with other files, is not what the cogpack's author tested, so
 * the import review shows the difference instead of calling it installed.
 */

import { resolvePluginOrigin } from "@/lib/plugin/origin/install-origin"
import type {
  CogpackMember,
  PluginInstallOrigin,
  PluginInstallOriginRecord,
  ReproducibleInstallOrigin,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

/** How an installed copy at the member's version differs from what the member pins. */
export type CogpackRevisionDifference =
  /** Another place: another kind of source, registry, repository, bundle URL or extension. */
  | "source"
  /** The same repository at another commit. */
  | "commit"
  /** The same Open VSX version built for another platform. */
  | "platform"
  /** The same place and version with other bytes. */
  | "content"
  /** Where the installed copy came from was not recorded, so it cannot be compared. */
  | "unknown"

/** What this host knows about the installed copy of a member. */
export interface InstalledRevision {
  row: { path?: string; version: string }
  /** Its recorded install origin, if any. */
  record: PluginInstallOriginRecord | undefined
  /**
   * The installed files' sha256 by path relative to the plugin root. Read only
   * for an embedded member, whose pin is its files; absent when they could not
   * be read.
   */
  files?: ReadonlyMap<string, string>
}

const sameText = (a: string | undefined, b: string | undefined) =>
  (a ?? "").toLowerCase() === (b ?? "").toLowerCase()

/** Open VSX omits the platform of a build that runs everywhere. */
const platformOf = (origin: { targetPlatform?: string }) => origin.targetPlatform ?? "universal"

/**
 * The origin of the installed copy, when it describes the installed version.
 * A record written for another version describes an earlier install; the
 * cogpack export reads it the same way.
 */
export function installedOriginOf(installed: InstalledRevision): PluginInstallOrigin | undefined {
  const origin = resolvePluginOrigin(installed.row, installed.record)
  if (!origin) return undefined
  if (origin.kind !== "builtin" && installed.record?.version !== installed.row.version)
    return undefined
  return origin
}

function compareOrigins(
  pinned: ReproducibleInstallOrigin,
  installed: PluginInstallOrigin
): CogpackRevisionDifference | null {
  switch (pinned.kind) {
    case "builtin":
      return installed.kind === "builtin" ? null : "source"
    case "github":
      if (
        installed.kind !== "github" ||
        !sameText(installed.owner, pinned.owner) ||
        !sameText(installed.repo, pinned.repo) ||
        (installed.subdir ?? "") !== (pinned.subdir ?? "")
      )
        return "source"
      return sameText(installed.commit, pinned.commit) ? null : "commit"
    case "git":
      if (installed.kind !== "git" || installed.url !== pinned.url) return "source"
      return sameText(installed.commit, pinned.commit) ? null : "commit"
    case "registry":
      if (installed.kind !== "registry" || installed.registryUrl !== pinned.registryUrl)
        return "source"
      if (installed.version !== pinned.version) return "content"
      // A pinned checksum the installed copy cannot confirm is not the same bytes.
      return !pinned.checksum || sameText(installed.checksum, pinned.checksum) ? null : "content"
    case "url":
      if (installed.kind !== "url" || installed.bundleUrl !== pinned.bundleUrl) return "source"
      return sameText(installed.sha256, pinned.sha256) ? null : "content"
    case "openvsx":
      if (
        installed.kind !== "openvsx" ||
        !sameText(installed.namespace, pinned.namespace) ||
        !sameText(installed.name, pinned.name)
      )
        return "source"
      if (platformOf(installed) !== platformOf(pinned)) return "platform"
      if (installed.version !== pinned.version) return "content"
      return sameText(installed.sha256, pinned.sha256) ? null : "content"
  }
}

/**
 * How the installed copy differs from the revision `member` pins, or `null`
 * when it is that revision. Only meaningful when the installed version is the
 * member's version; a different version is a different version.
 */
export function compareInstalledRevision(
  member: CogpackMember,
  installed: InstalledRevision
): CogpackRevisionDifference | null {
  const source = member.source
  if (source.kind === "embedded") {
    // The files are the pin, wherever the installed copy came from.
    if (!installed.files) return "unknown"
    if (installed.files.size !== source.files.length) return "content"
    const root = `${source.root}/`
    for (const file of source.files) {
      const relative = file.path.startsWith(root) ? file.path.slice(root.length) : file.path
      if (!sameText(installed.files.get(relative), file.sha256)) return "content"
    }
    return null
  }
  const origin = installedOriginOf(installed)
  return origin ? compareOrigins(source, origin) : "unknown"
}
