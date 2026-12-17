"use client"

import { useMemo } from "react"
import { useRouter } from "next/navigation"
import type { CogniaDiagnostic, DiagnosticAction } from "@cognia/diagnostics"
import { loggers } from "@cognia/logging"

import type { DiagnosticActionHandlers } from "@/components/error/diagnostic-actions"
import {
  defaultDiagnosticCommandDeps,
  deliverDiagnosticReport,
  GLOBAL_DIAGNOSTIC_SETTINGS_SECTIONS,
} from "@/lib/diagnostics/notification-commands"
import { toError } from "@/lib/error/serialize-error"

export interface DefaultDiagnosticHandlerDeps {
  openSettings?: (section: string, providerId?: string) => void
  navigate?: (path: string) => void
  reload?: () => void
  restartSidecar?: () => Promise<void>
  exportCrashLog?: () => Promise<void>
  openExternal?: (url: string) => Promise<void>
  writeClipboard?: (text: string) => Promise<void>
  deliverReport?: (channelId: "copy" | "issue", diagnostic: CogniaDiagnostic) => Promise<void>
}

function makeDefaultShellDeps(
  navigate: (path: string) => void
): Required<Omit<DefaultDiagnosticHandlerDeps, "navigate">> {
  return {
    openSettings: (section, providerId) => {
      if (section === GLOBAL_DIAGNOSTIC_SETTINGS_SECTIONS.reauth && providerId) {
        navigate(`/settings?section=${section}&provider=${encodeURIComponent(providerId)}`)
        return
      }
      defaultDiagnosticCommandDeps.openSettings(section)
    },
    reload: () => defaultDiagnosticCommandDeps.reload(),
    restartSidecar: () => defaultDiagnosticCommandDeps.restartSidecar(),
    exportCrashLog: () => defaultDiagnosticCommandDeps.exportCrashLog(),
    openExternal: (url) => defaultDiagnosticCommandDeps.openExternal(url),
    writeClipboard: (text) => defaultDiagnosticCommandDeps.writeClipboard(text),
    deliverReport: (channelId, diagnostic) =>
      deliverDiagnosticReport(defaultDiagnosticCommandDeps, channelId, {
        surface: "diagnostic",
        code: diagnostic.code,
        source: diagnostic.source,
        ...(diagnostic.message ? { message: diagnostic.message } : {}),
      }),
  }
}

function runSafely(label: string, fn: () => Promise<void>): void {
  void fn().catch((err: unknown) => {
    loggers.ui.error(label, toError(err))
  })
}

/**
 * Pure builder for all global `DiagnosticActionHandlers` so surfaces mounting
 * `<DiagnosticCard>` or diagnostic toasts never drop registry-prescribed global
 * actions (`reauth`, `reconnect-external-agent`, `copy-report`, `report-issue`,
 * `export-crash-log`, `locate-binary`, `copy-install-command`, `open-external`,
 * `restart-sidecar`, `open-settings`, `view-logs`, `reload-app`).
 *
 * Caller-supplied `overrides` take precedence (for surface-specific routing or
 * host-only actions like `retry`, `switch-to-builtin`, `shorten-input`).
 */
export function buildDefaultDiagnosticHandlers(
  diagnostic: CogniaDiagnostic | null | undefined,
  deps: DefaultDiagnosticHandlerDeps & { navigate: (path: string) => void },
  overrides: DiagnosticActionHandlers = {}
): DiagnosticActionHandlers {
  const resolved = { ...makeDefaultShellDeps(deps.navigate), ...deps }
  const providerId = diagnostic?.meta?.providerId

  const defaults: DiagnosticActionHandlers = {
    "open-settings": (action: DiagnosticAction) => {
      const section = action.kind === "open-settings" ? action.section : "general"
      resolved.openSettings(section, providerId)
    },
    reauth: (action: DiagnosticAction) => {
      const targetProvider =
        action.kind === "reauth" ? (action.providerId ?? providerId) : providerId
      resolved.openSettings(GLOBAL_DIAGNOSTIC_SETTINGS_SECTIONS.reauth, targetProvider)
    },
    "reconnect-adapter": () => {
      resolved.openSettings(GLOBAL_DIAGNOSTIC_SETTINGS_SECTIONS["reconnect-adapter"])
    },
    "reconnect-external-agent": () => {
      resolved.openSettings(GLOBAL_DIAGNOSTIC_SETTINGS_SECTIONS["reconnect-external-agent"])
    },
    "locate-binary": () => {
      resolved.openSettings(GLOBAL_DIAGNOSTIC_SETTINGS_SECTIONS["locate-binary"])
    },
    "view-logs": () => {
      resolved.navigate("/logs")
    },
    "reload-app": () => {
      resolved.reload()
    },
    "restart-sidecar": () => {
      runSafely("diagnostic restart-sidecar failed", () => resolved.restartSidecar())
    },
    "export-crash-log": () => {
      runSafely("diagnostic export-crash-log failed", () => resolved.exportCrashLog())
    },
    "copy-install-command": (action: DiagnosticAction) => {
      if (action.kind === "copy-install-command" && action.command) {
        runSafely("diagnostic copy-install-command failed", () =>
          resolved.writeClipboard(action.command)
        )
      }
    },
    "open-external": (action: DiagnosticAction) => {
      if (action.kind === "open-external" && action.url) {
        runSafely("diagnostic open-external failed", () => resolved.openExternal(action.url))
      }
    },
    ...(diagnostic
      ? {
          "copy-report": () => {
            runSafely("diagnostic copy-report failed", () =>
              resolved.deliverReport("copy", diagnostic)
            )
          },
          "report-issue": () => {
            runSafely("diagnostic report-issue failed", () =>
              resolved.deliverReport("issue", diagnostic)
            )
          },
        }
      : {}),
  }

  return { ...defaults, ...overrides }
}

/**
 * React hook wrapping {@link buildDefaultDiagnosticHandlers} with the active
 * App Router so any component can wire every global diagnostic action cleanly.
 */
export function useDefaultDiagnosticHandlers(
  diagnostic: CogniaDiagnostic | null | undefined,
  overrides?: DiagnosticActionHandlers,
  deps?: Omit<DefaultDiagnosticHandlerDeps, "navigate">
): DiagnosticActionHandlers {
  const router = useRouter()
  return useMemo(
    () =>
      buildDefaultDiagnosticHandlers(
        diagnostic,
        { ...(deps ?? {}), navigate: (path) => router.push(path) },
        overrides
      ),
    [diagnostic, deps, overrides, router]
  )
}
