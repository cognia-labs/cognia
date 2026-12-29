"use client"

/**
 * Install a plugin package that was fetched or picked already: a ZIP file, a
 * ZIP behind a URL, or a Git repository. It runs the same review as the
 * marketplace, so none of these sources skips the conflicts, dependencies,
 * programs or settings of the plugin. A WASM plugin gets its capability sheet
 * in place of the plain permission list.
 */

import { useCallback, useMemo, type ReactNode } from "react"

import { PluginPreInstallDialog } from "@/components/plugins/dialogs/plugin-pre-install-dialog"
import { validatePluginManifest } from "@/lib/plugin/core/validation"
import type { RunMarketplaceInstallResult } from "@/lib/plugin/marketplace/install-flow"
import { shortFingerprint } from "@/lib/plugin/security/signature"
import type { WasmCapabilityGrantDecision } from "@/lib/plugin/security/wasm-grant"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import { usePluginPreInstall } from "./use-plugin-pre-install"
import { useWasmCapabilityGrant } from "./use-wasm-capability-grant"

export interface BundleInstallRequest {
  /** The manifest of the exact package that `commit` installs. */
  manifest: PluginManifest
  /** Only for a verified signature. */
  authorFingerprint?: string
  /**
   * Called once, after the whole review, with the capabilities of a WASM plugin
   * and the settings to save in the same transaction as the package.
   */
  commit: (
    grant: WasmCapabilityGrantDecision | undefined,
    config: Record<string, unknown> | undefined
  ) => Promise<unknown>
}

export interface UseBundleInstall {
  install: (request: BundleInstallRequest) => Promise<RunMarketplaceInstallResult>
  /** End the review. A package that is being written is not affected. */
  cancel: () => void
  /** Render once, next to the surface that starts the install. */
  dialogs: ReactNode
}

export function useBundleInstall(): UseBundleInstall {
  const { requestGrant, cancel: cancelGrant, sheet } = useWasmCapabilityGrant()
  const {
    install: runReview,
    cancelInstall,
    target,
    resolveContinue,
    resolveCancel,
  } = usePluginPreInstall(null)

  const install = useCallback(
    ({ manifest, authorFingerprint, commit }: BundleInstallRequest) => {
      let grant: WasmCapabilityGrantDecision | undefined
      return runReview(manifest.id, manifest.version, manifest.name, {
        getPlugin: async () => {
          // The review acts on what the manifest says, for one it looks for the
          // programs that it names, so a malformed one goes no further.
          const { valid, errors } = validatePluginManifest(manifest)
          if (!valid) throw new Error(`Invalid plugin manifest: ${errors.join(", ")}`)
          return { manifest, name: manifest.name }
        },
        supportsTransactionalConfig: true,
        ...(manifest.type === "wasm"
          ? {
              reviewPermissions: async () => {
                const reviewed = await requestGrant({
                  manifest,
                  ...(authorFingerprint
                    ? { authorFingerprint: shortFingerprint(authorFingerprint) }
                    : {}),
                  persist: false,
                })
                grant = reviewed?.decision
                return grant !== undefined
              },
            }
          : {}),
        installPlugin: (_id, _version, options) => commit(grant, options?.config),
      })
    },
    [requestGrant, runReview]
  )

  const cancel = useCallback(() => {
    cancelGrant()
    cancelInstall()
  }, [cancelGrant, cancelInstall])

  return useMemo(
    () => ({
      install,
      cancel,
      dialogs: (
        <>
          {sheet}
          <PluginPreInstallDialog
            target={target}
            onContinue={resolveContinue}
            onCancel={resolveCancel}
          />
        </>
      ),
    }),
    [install, cancel, sheet, target, resolveContinue, resolveCancel]
  )
}
