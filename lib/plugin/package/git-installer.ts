/**
 * Git-repo WASM plugin installer.
 *
 * Fetches a prebuilt WASM component through `plugin_wasm_install_from_git`.
 * Manager-owned installs defer replacement until capability review completes.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { canUseTauriInvoke } from "@/lib/native/utils"
import { isFullCommitSha, recordInstallOrigin } from "@/lib/plugin/origin/install-origin"
import type { CogpackProvenance } from "@cognia/plugin-contract/types/plugin/plugin-cogset"

export interface GitInstallArgs {
  /** HTTPS / SSH URL of the repository. */
  repoUrl: string
  /** Optional branch / tag to check out. Ignored when `commit` is set. */
  branch?: string
  /**
   * Exact 40-hex commit to install. The host fetches that commit and refuses
   * anything else; this is how a cogpack reinstalls a pinned revision.
   */
  commit?: string
  /** Set when a cogpack import drives this install (ADR-0209). */
  viaCogpack?: CogpackProvenance
  /** Stage for PluginManager without replacing an existing package. */
  deferCommit?: boolean
}

export interface GitInstallResult {
  manifest: PluginManifest
  path: string
  transactionId?: string
  authorPublicKey?: string
  authorFingerprint?: string
  /** The exact commit the host checked out. */
  resolvedCommit?: string
}

export class GitToolchainMissingError extends Error {
  readonly kind = "toolchain-missing"
  constructor(message: string) {
    super(message)
    this.name = "GitToolchainMissingError"
  }
}

let cachedInvoke: (<T>(cmd: string, args?: Record<string, unknown>) => Promise<T>) | undefined

async function getInvoke(): Promise<
  <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
> {
  if (cachedInvoke) return cachedInvoke
  const mod = await import("@tauri-apps/api/core")
  cachedInvoke = mod.invoke as <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
  return cachedInvoke
}

const TOOLCHAIN_HINTS = [
  "is git installed",
  "cargo component build failed",
  "is cargo-component installed",
]

function classifyError(message: string): Error {
  if (TOOLCHAIN_HINTS.some((hint) => message.toLowerCase().includes(hint))) {
    return new GitToolchainMissingError(message)
  }
  return new Error(message)
}

/**
 * Fetch an already-built WASM plugin from Git. Missing host toolchain errors
 * retain their structured type for the install dialog's help surface.
 */
export async function installFromGit(args: GitInstallArgs): Promise<GitInstallResult> {
  if (!canUseTauriInvoke()) {
    throw new Error(
      "Git plugin installs require the Tauri desktop runtime (clone + cargo build are filesystem-level)."
    )
  }
  if (!args.repoUrl.trim()) {
    throw new Error("repoUrl is empty")
  }
  const invoke = await getInvoke()
  try {
    const result = await invoke<GitInstallResult & { signatureVerified: boolean }>(
      "plugin_wasm_install_from_git",
      {
        repoUrl: args.repoUrl,
        branch: args.commit ? null : (args.branch ?? null),
        commit: args.commit ?? null,
        deferCommit: args.deferCommit ?? false,
      }
    )
    if (!args.deferCommit)
      await recordInstallOrigin({
        pluginId: result.manifest.id,
        version: result.manifest.version,
        origin: isFullCommitSha(result.resolvedCommit)
          ? { kind: "git", url: args.repoUrl, commit: result.resolvedCommit.toLowerCase() }
          : { kind: "local", via: "unpinned" },
        viaCogpack: args.viaCogpack,
      })
    return {
      manifest: result.manifest,
      path: result.path,
      transactionId: result.transactionId ?? undefined,
      authorPublicKey: result.authorPublicKey,
      authorFingerprint: result.authorFingerprint,
      ...(result.resolvedCommit ? { resolvedCommit: result.resolvedCommit } : {}),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw classifyError(message)
  }
}
