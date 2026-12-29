/**
 * Resolve each cogpack member to a manifest the user can review and an install
 * pinned to exactly what the cogpack names (ADR-0209).
 *
 * Every source kind reuses the installer that already exists for it, driven
 * with the pinned revision: the GitHub installer at the commit, the registry
 * at the version, the signed-bundle installer at the bundle hash, Open VSX at
 * the version (its download is checked against the registry's digest), git at
 * the commit, and embedded files through the directory installer. Resolving
 * fetches previews, so nothing is installed until the import runs `install`.
 */

import { loggers } from "@cognia/logging"

import { getPlugin } from "@/lib/db/plugins"
import type { WasmCapabilityGrantDecision } from "@/lib/plugin/security/wasm-grant"
import {
  PluginInstallCancelledError,
  throwIfInstallCancelled,
} from "@/lib/plugin/lifecycle/install-cancellation"
import { isTauri } from "@/lib/tauri"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import type {
  CogpackMember,
  CogpackProvenance,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import type { EmbeddedPluginInstall } from "./plugin-tree"

/**
 * Why a member cannot be installed on this host. `pin-mismatch`: its source
 * no longer serves what the cogpack pinned (another checksum, VSIX or
 * platform build).
 */
export type CogpackUnavailableReason =
  | "builtin-missing"
  | "registry-mismatch"
  | "preview-failed"
  | "desktop-only"
  | "invalid-embedded"
  | "pin-mismatch"

/** What a git member's staged package shows for its capability review. */
export interface StagedWasmReview {
  manifest: PluginManifest
  authorFingerprint?: string
}

export interface CogpackInstallContext {
  viaCogpack: CogpackProvenance
  /** The WASM capability grant the user approved in the combined review. */
  grantDecision?: WasmCapabilityGrantDecision
  /**
   * Review a git member's capabilities once its package is staged, before it
   * replaces anything. `null` means the user declined; the old package stays.
   */
  reviewStagedWasm?: (staged: StagedWasmReview) => Promise<WasmCapabilityGrantDecision | null>
  /** Stops the install before its commit, with a `PluginInstallCancelledError`. */
  signal?: AbortSignal
}

export interface MemberResolution {
  /** The manifest the review shows. Absent for git, which cannot be previewed. */
  manifest?: PluginManifest
  unavailable?: { reason: CogpackUnavailableReason; detail?: string }
  /**
   * Install at the pinned revision. Absent when unavailable or nothing to
   * install. An embedded member is its files: the import installs all of them
   * in one replacement (`installEmbeddedPlugins`).
   */
  install?: ((context: CogpackInstallContext) => Promise<void>) | EmbeddedPluginInstall
}

function failed(reason: CogpackUnavailableReason, error?: unknown): MemberResolution {
  return {
    unavailable: {
      reason,
      ...(error !== undefined
        ? { detail: error instanceof Error ? error.message : String(error) }
        : {}),
    },
  }
}

/**
 * Two paths a case-insensitive file system (APFS, NTFS) stores as one file.
 * The host refuses such a tree, since `PLUGIN.JSON` would overwrite the
 * `plugin.json` this review reads; refusing here keeps the review honest.
 */
function hasCaseCollision(files: ReadonlyMap<string, Uint8Array>): boolean {
  const seen = new Set<string>()
  for (const path of files.keys()) {
    const key = path.replaceAll("\\", "/").toLowerCase()
    if (seen.has(key)) return true
    seen.add(key)
  }
  return false
}

function parseEmbeddedManifest(files: ReadonlyMap<string, Uint8Array>): PluginManifest | null {
  if (hasCaseCollision(files)) return null
  const bytes = files.get("plugin.json")
  if (!bytes) return null
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as PluginManifest
  } catch {
    return null
  }
}

/** Why `manifest` is not the plugin the signed member pins; null when it is. */
function otherThanPinned(member: CogpackMember, manifest: PluginManifest): string | null {
  return manifest.id === member.id && manifest.version === member.version
    ? null
    : `The source holds ${manifest.id}@${manifest.version}, not the pinned ${member.id}@${member.version}`
}

/** The production resolver. `embedded` is the member's files when it has any. */
export async function resolveCogpackMember(
  member: CogpackMember,
  embedded: ReadonlyMap<string, Uint8Array> | undefined
): Promise<MemberResolution> {
  const source = member.source
  if (source.kind === "builtin") {
    // Nothing to install: the app ships it or it does not.
    const row = await getPlugin(member.id)
    return row ? { manifest: row.manifest as unknown as PluginManifest } : failed("builtin-missing")
  }
  if (!isTauri()) return failed("desktop-only")

  switch (source.kind) {
    case "embedded": {
      const manifest = embedded ? parseEmbeddedManifest(embedded) : null
      // The plan and the cogset's expectedVersion read the pin, so the files
      // must match it.
      if (!embedded || !manifest || otherThanPinned(member, manifest))
        return failed("invalid-embedded")
      return {
        manifest,
        install: {
          pluginId: member.id,
          pluginName: member.name,
          version: member.version,
          files: embedded,
        },
      }
    }
    case "github": {
      try {
        const { fetchGithubPluginPreview } = await import("@/lib/plugin/package/github-source")
        const preview = await fetchGithubPluginPreview({
          owner: source.owner,
          repo: source.repo,
          ref: source.commit,
          subdir: source.subdir,
        })
        const other = otherThanPinned(member, preview.manifest)
        if (other) return failed("pin-mismatch", other)
        return {
          manifest: preview.manifest,
          install: async ({ viaCogpack, signal }) => {
            const { getPluginManager } = await import("@/lib/plugin/core/manager")
            await getPluginManager().installPluginFromGithub(
              `${preview.ref.owner}/${preview.ref.repo}`,
              preview.ref.ref,
              preview.ref.subdir,
              preview.generatedFiles,
              { viaCogpack, signal }
            )
          },
        }
      } catch (error) {
        return failed("preview-failed", error)
      }
    }
    case "registry": {
      const { getPluginMarketplace } = await import("@/lib/plugin/package/marketplace")
      const marketplace = getPluginMarketplace()
      if (marketplace.getRegistryUrl() !== source.registryUrl) return failed("registry-mismatch")
      try {
        // The install reads the plugin's details too; without them it would fail.
        if (!(await marketplace.getPlugin(member.id))) return failed("preview-failed")
        const published = (await marketplace.getVersions(member.id, { strict: true })).find(
          (candidate) => candidate.version === source.version
        )
        if (!published)
          return failed("preview-failed", `${member.id}@${source.version} is not published`)
        if (source.checksum && published.checksum?.toLowerCase() !== source.checksum.toLowerCase())
          return failed(
            "pin-mismatch",
            `${member.id}@${source.version} is published with checksum ` +
              `${published.checksum ?? "(none)"}, not the pinned ${source.checksum}`
          )
        // Those details describe the latest version. What the pinned one asks
        // for is only in its own package.
        const staged = await marketplace.stagePluginUpdate(member.id, published)
        await marketplace.discardStagedPluginUpdate(staged).catch((error: unknown) => {
          loggers.plugin.warn(`[cogpack] could not discard ${member.id}'s review package`, {
            error: error instanceof Error ? error.message : String(error),
          })
        })
        // A cogpack that pins no checksum installs the one published at review.
        const checksum = source.checksum ?? published.checksum
        return {
          manifest: staged.manifest,
          install: async ({ viaCogpack, signal }) => {
            const result = await marketplace.installPlugin(member.id, source.version, {
              // The review already listed what is missing; nothing is pulled in silently.
              installDependencies: false,
              viaCogpack,
              // Checked again at install: the registry may change in between.
              ...(checksum ? { expectedChecksum: checksum } : {}),
              signal,
            })
            if (result.cancelled) throw new PluginInstallCancelledError(result.error)
            if (!result.success) throw new Error(result.error ?? "Registry install failed")
          },
        }
      } catch (error) {
        return failed("preview-failed", error)
      }
    }
    case "url": {
      const args = {
        bundleUrl: source.bundleUrl,
        signatureUrl: source.signatureUrl,
        expectedPublicKeyBase64: source.publicKey,
        expectedBundleSha256: source.sha256,
      }
      try {
        const { previewBundleManifest } = await import("@/lib/plugin/package/http-installer")
        const preview = await previewBundleManifest(args)
        const other = otherThanPinned(member, preview.manifest)
        if (other) return failed("pin-mismatch", other)
        return {
          manifest: preview.manifest,
          install: async ({ viaCogpack, grantDecision, signal }) => {
            const { getPluginManager } = await import("@/lib/plugin/core/manager")
            await getPluginManager().installWasmPluginFromUrl(args, grantDecision, {
              viaCogpack,
              signal,
            })
          },
        }
      } catch (error) {
        return failed("preview-failed", error)
      }
    }
    case "openvsx": {
      const flow = await import("@/lib/plugin/vscode-shim/openvsx-install-flow")
      try {
        let viaCogpack: CogpackProvenance | undefined
        const client = flow.createOpenVsxInstallClient({
          requestedVersion: source.version,
          // Staging (now for the review, again if the install re-stages)
          // refuses any build but the pinned one.
          pinnedRoot: {
            sha256: source.sha256,
            ...(source.targetPlatform ? { targetPlatform: source.targetPlatform } : {}),
          },
          get viaCogpack() {
            return viaCogpack
          },
        })
        const entry = await client.getPlugin(member.id)
        if (!entry) return failed("preview-failed")
        const other = otherThanPinned(member, entry.manifest)
        if (other) return failed("pin-mismatch", other)
        return {
          manifest: entry.manifest,
          install: async (context) => {
            viaCogpack = context.viaCogpack
            // Its downloads happened for the review; the commit follows directly.
            throwIfInstallCancelled(context.signal)
            await client.installPlugin(member.id, source.version)
          },
        }
      } catch (error) {
        return failed(
          error instanceof flow.OpenVsxPinMismatchError ? "pin-mismatch" : "preview-failed",
          error
        )
      }
    }
    case "git":
      return {
        install: async ({ viaCogpack, reviewStagedWasm, signal }) => {
          // Git cannot be previewed, so the review runs against the staged
          // package: nothing replaces the installed one until it is approved.
          if (!reviewStagedWasm) throw new Error("A git member needs a capability review")
          const { getPluginManager } = await import("@/lib/plugin/core/manager")
          const installed = await getPluginManager().installWasmPluginFromGit(
            { repoUrl: source.url, commit: source.commit, viaCogpack },
            async (staged) => {
              const other = otherThanPinned(member, staged.manifest)
              if (other) throw new Error(other)
              const grant = await reviewStagedWasm({
                manifest: staged.manifest,
                ...(staged.authorFingerprint
                  ? { authorFingerprint: staged.authorFingerprint }
                  : {}),
              })
              return grant && { grant }
            },
            { signal }
          )
          // `null` covers both: the import was cancelled, or this review was.
          if (!installed) throwIfInstallCancelled(signal)
          if (!installed) throw new Error("Capability review cancelled")
        },
      }
  }
}
