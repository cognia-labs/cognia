"use client"

import { useTransition } from "react"
import { Button } from "@/components/ui/button"
import { useSandboxRuntimeAvailability } from "@/hooks/sandbox/use-sandbox-runtime-availability"
import { refreshCodeSandboxStatus } from "@/lib/ai/code-mode/sandbox-status"
import { currentRuntimeProfile } from "@/lib/plugin/character-pack/platform-availability"
import { SANDBOXED_TOOLS_PLUGIN_ID } from "@/lib/sandbox/container-turn"
import { useTranslations } from "next-intl"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { collectPluginRuntimeProfileDiagnostics } from "@/lib/plugin/core/runtime-compatibility"
import { resolveAuthMethodSupport } from "@/lib/external-services/runtime-support"
import { useExternalServiceRuntimeProfile } from "@/hooks/plugins/use-external-service-runtime-profile"
import { RuntimeSupportNotice } from "../auth/runtime-support-notice"

function LocalSandboxStatus() {
  const t = useTranslations("settings.sandbox.plugin")
  const { os } = useSandboxRuntimeAvailability()
  const [checking, startCheck] = useTransition()
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span role="status">
        {checking
          ? t("checking")
          : os.available
            ? t("verified", { backend: os.backend })
            : t(os.reason === "probe-failed" ? "failed" : "unverified")}
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={checking}
        onClick={() =>
          startCheck(async () => {
            await refreshCodeSandboxStatus()
          })
        }
      >
        {t("retry")}
      </Button>
    </div>
  )
}

/** Keep the complete method list available without expanding the fixed header. */
export function PluginRuntimeSupportSection({ manifest }: { manifest: PluginManifest }) {
  const t = useTranslations("plugins.auth.runtimeSupport")
  const context = useExternalServiceRuntimeProfile()
  const profile = context.local
  const sandbox = useTranslations("settings.sandbox.plugin")
  if (manifest.id === SANDBOXED_TOOLS_PLUGIN_ID) {
    const client = currentRuntimeProfile()
    if (client === "mobile" || client === "browser") {
      const reason =
        client === "mobile" ? "mobile" : context.gateway === "tauri" ? "paired" : "browser"
      return (
        <p role="status" className="text-xs">
          {sandbox(reason)}
        </p>
      )
    }
    return <LocalSandboxStatus />
  }
  if (!manifest.authProviders?.length) return null
  const diagnostics = collectPluginRuntimeProfileDiagnostics(manifest, profile, context)
  return (
    <details className="text-xs">
      <summary className="cursor-pointer">{t("title", { profile })}</summary>
      <ul className="max-h-60 space-y-3 overflow-y-auto py-2">
        {manifest.authProviders.flatMap((provider) =>
          (provider.methods ?? ["oauth-pkce"]).map((method) => {
            const support = resolveAuthMethodSupport(method, context, provider)
            const diagnostic = diagnostics.find(
              (item) => item.code === `runtime.${profile}.auth.${provider.id}.${method}`
            )
            return (
              <li key={`${provider.id}:${method}`}>
                <p>
                  {provider.label} · {t(`methods.${method}`)} ·{" "}
                  {t(`availability.${support.availability}`)}
                </p>
                <RuntimeSupportNotice
                  support={{
                    ...support,
                    reason: (diagnostic?.reason as typeof support.reason) ?? support.reason,
                  }}
                />
              </li>
            )
          })
        )}
      </ul>
    </details>
  )
}
