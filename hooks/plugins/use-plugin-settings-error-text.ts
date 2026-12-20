"use client"

/**
 * One sentence for a failed plugin settings call (configuration scopes,
 * credentials, tool switches, the network allowlist, the connection test).
 *
 * Those APIs throw `PluginSettingsError` with a stable `code`; its `message`
 * is English and meant for logs. Every settings surface in the detail pane
 * turns the code into copy here, so the Configure, Capabilities and
 * Permissions tabs explain the same failure the same way. Anything that is
 * not a settings error keeps its own message, which is still the most
 * specific thing there is.
 */

import { useCallback } from "react"
import { useTranslations } from "next-intl"

import {
  isPluginSettingsError,
  type PluginSettingsErrorCode,
} from "@/lib/plugin/core/plugin-settings-error"

/** The `plugins.settingsErrors` key for each code (ICU keys cannot hold a hyphen). */
const KEY_OF_CODE: Record<PluginSettingsErrorCode, string> = {
  "not-installed": "notInstalled",
  "mirrored-client": "mirroredClient",
  "invalid-domain": "invalidDomain",
  "unknown-tool": "unknownTool",
  "secret-store-unavailable": "secretStoreUnavailable",
  "workspace-unavailable": "workspaceUnavailable",
  "not-a-member": "notAMember",
  "invalid-path": "invalidPath",
  "no-config-test": "noConfigTest",
  "invalid-config": "invalidConfig",
  "environment-unsupported": "environmentUnsupported",
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

export function usePluginSettingsErrorText(): (error: unknown) => string {
  const t = useTranslations("plugins.settingsErrors")
  return useCallback(
    (error: unknown) => {
      if (isPluginSettingsError(error)) {
        const key = KEY_OF_CODE[error.code]
        if (error.code === "invalid-domain") {
          const entries = [
            ...stringList(error.details?.invalid),
            ...stringList(error.details?.undeclared),
          ]
          return t(key, { entries: entries.join(", ") })
        }
        if (error.code === "invalid-config") {
          return t(key, { fields: stringList(error.details?.fields).join(", ") })
        }
        return t(key)
      }
      const message = error instanceof Error ? error.message : String(error ?? "")
      return message ? t("unknown", { message }) : t("unknownEmpty")
    },
    [t]
  )
}
