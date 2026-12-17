/**
 * Executors for the `global` diagnostic actions when they are clicked from a
 * persisted notification row.
 *
 * `toNotificationActions` projects every global {@link DiagnosticAction} onto a
 * `NotificationAction` whose `command` is `diagnostic.<kind>`. This module is
 * the other half of that projection: one handler per global kind, so persisted
 * rows in the notification center can execute their remediation actions days
 * later without a live host surface. Kinds that need live host state (`retry`,
 * `reset-boundary`, …) are never projected.
 *
 * `copy-report` / `report-issue` build the unified support report from the
 * notification's own record (its diagnostic code + preserved `rawMessage`), so
 * a report filed from a row days later still names the exact failure.
 */

import type { DiagnosticActionKind } from "@cognia/diagnostics"
import {
  registerNotificationCommand,
  type NotificationActionContext,
} from "@/lib/notifications/action-registry"
import type { buildSupportReport } from "@/lib/support-report/build"
import type { deliverSupportReport } from "@/lib/support-report/channels"
import type { NotificationRecord } from "@/types/notifications"

import { diagnosticActionCommand } from "./actions"

export interface DiagnosticCommandDeps {
  /** Route navigation — supplied by the mounting hook, which owns the router. */
  navigate: (path: string) => void
  openSettings: (section: string) => void
  reload: () => void
  exportCrashLog: () => Promise<void>
  openExternal: (url: string) => Promise<void>
  writeClipboard: (text: string) => Promise<void>
  restartSidecar: () => Promise<void>
  getNotification: (id: string) => Promise<NotificationRecord | undefined>
  removeNotification: (id: string) => Promise<void>
  buildReport: typeof buildSupportReport
  deliverReport: typeof deliverSupportReport
}

/** Everything but `navigate` has a shell-neutral default; tests inject fakes. */
export type DiagnosticCommandOptions = Pick<DiagnosticCommandDeps, "navigate"> &
  Partial<Omit<DiagnosticCommandDeps, "navigate">>

export const defaultDiagnosticCommandDeps: Omit<DiagnosticCommandDeps, "navigate"> = {
  openSettings: (section) => {
    void import("@/stores/ui").then(({ useUIStore }) =>
      useUIStore.getState().requestOpenSettings(section)
    )
  },
  reload: () => {
    window.location.reload()
  },
  exportCrashLog: async () => {
    const { exportCrashLogBundleNow } = await import("@/lib/logging/crash-log")
    await exportCrashLogBundleNow()
  },
  openExternal: async (url) => {
    const { openExternal } = await import("@/lib/tauri/opener")
    await openExternal(url)
  },
  writeClipboard: async (text) => {
    const { writeClipboardText } = await import("@/lib/tauri/clipboard")
    await writeClipboardText(text)
  },
  restartSidecar: async () => {
    const { restartSidecar } = await import("@/lib/native/local-runtime")
    await restartSidecar()
  },
  getNotification: async (id) => {
    const { getNotification } = await import("@/lib/db/notifications")
    return getNotification(id)
  },
  removeNotification: async (id) => {
    const { useNotificationStore } = await import("@/stores/notifications/notification-store")
    await useNotificationStore.getState().remove(id)
  },
  buildReport: async (options) => {
    const { buildSupportReport } = await import("@/lib/support-report/build")
    return buildSupportReport(options)
  },
  deliverReport: async (channelId, report, deps) => {
    const { deliverSupportReport } = await import("@/lib/support-report/channels")
    await deliverSupportReport(channelId, report, deps)
  },
}

/**
 * Canonical settings-section targets for global diagnostic actions that route
 * into a fixed settings panel. Shared by `notification-commands.ts` and
 * `use-default-diagnostic-handlers.ts`, and pinned against `SETTINGS_NAV` in
 * `lib/diagnostics/settings-sections.test.ts`.
 */
export const GLOBAL_DIAGNOSTIC_SETTINGS_SECTIONS = {
  reauth: "ai-connections",
  "reconnect-adapter": "connections",
  "reconnect-external-agent": "external-bridge",
  "locate-binary": "external-bridge",
} as const satisfies Readonly<Record<string, string>>

/** The kinds this module can execute — every `global` `diagnostic.*` action has a surface-free executor. */
export const EXECUTABLE_DIAGNOSTIC_ACTION_KINDS = [
  "open-settings",
  "reauth",
  "reconnect-adapter",
  "reconnect-external-agent",
  "locate-binary",
  "view-logs",
  "reload-app",
  "export-crash-log",
  "open-external",
  "copy-install-command",
  "restart-sidecar",
  "copy-report",
  "report-issue",
  "dismiss",
] as const satisfies readonly DiagnosticActionKind[]

export type ExecutableDiagnosticActionKind = (typeof EXECUTABLE_DIAGNOSTIC_ACTION_KINDS)[number]

/** Shared report builder + delivery helper for notification rows and inline diagnostic cards. */
export async function deliverDiagnosticReport(
  deps: Pick<DiagnosticCommandDeps, "buildReport" | "deliverReport">,
  channelId: "copy" | "issue",
  context: {
    surface: "notification" | "diagnostic"
    code: string
    source?: string
    message?: string
  }
): Promise<void> {
  const report = await deps.buildReport({
    context: {
      surface: context.surface,
      diagnostic: {
        code: context.code,
        ...(context.source ? { source: context.source } : {}),
        ...(context.message ? { message: context.message } : {}),
      },
    },
  })
  await deps.deliverReport(channelId, report)
}

async function reportFromNotification(
  deps: DiagnosticCommandDeps,
  notificationId: string,
  channelId: "copy" | "issue"
): Promise<void> {
  const record = await deps.getNotification(notificationId)
  const code = record?.meta?.diagnosticCode
  const rawMessage = record?.meta?.rawMessage
  const message =
    typeof rawMessage === "string" && rawMessage.length > 0 ? rawMessage : record?.body
  await deliverDiagnosticReport(deps, channelId, {
    surface: "notification",
    code: typeof code === "string" && code.length > 0 ? code : "unknown",
    ...(record?.source ? { source: record.source } : {}),
    ...(message ? { message } : {}),
  })
}

type Handler = (deps: DiagnosticCommandDeps, ctx: NotificationActionContext) => void | Promise<void>

/** Total over {@link EXECUTABLE_DIAGNOSTIC_ACTION_KINDS} — adding a kind there without a handler is a compile error. */
const HANDLERS: Record<ExecutableDiagnosticActionKind, Handler> = {
  "open-settings": (deps, { args }) => {
    const section = args?.section
    deps.openSettings(typeof section === "string" && section.length > 0 ? section : "general")
  },
  reauth: (deps) => {
    deps.openSettings(GLOBAL_DIAGNOSTIC_SETTINGS_SECTIONS.reauth)
  },
  "reconnect-adapter": (deps) => {
    deps.openSettings(GLOBAL_DIAGNOSTIC_SETTINGS_SECTIONS["reconnect-adapter"])
  },
  "reconnect-external-agent": (deps) => {
    deps.openSettings(GLOBAL_DIAGNOSTIC_SETTINGS_SECTIONS["reconnect-external-agent"])
  },
  "locate-binary": (deps) => {
    deps.openSettings(GLOBAL_DIAGNOSTIC_SETTINGS_SECTIONS["locate-binary"])
  },
  "view-logs": (deps) => {
    deps.navigate("/logs")
  },
  "reload-app": (deps) => {
    deps.reload()
  },
  "export-crash-log": async (deps) => {
    await deps.exportCrashLog()
  },
  "open-external": async (deps, { args }) => {
    const url = args?.url
    if (typeof url === "string" && url.length > 0) await deps.openExternal(url)
  },
  "copy-install-command": async (deps, { args }) => {
    const command = args?.command
    if (typeof command === "string" && command.length > 0) await deps.writeClipboard(command)
  },
  "restart-sidecar": async (deps) => {
    await deps.restartSidecar()
  },
  "copy-report": async (deps, { notificationId }) => {
    await reportFromNotification(deps, notificationId, "copy")
  },
  "report-issue": async (deps, { notificationId }) => {
    await reportFromNotification(deps, notificationId, "issue")
  },
  dismiss: async (deps, { notificationId }) => {
    await deps.removeNotification(notificationId)
  },
}

/**
 * Register every executable `diagnostic.*` command. Returns the disposer that
 * unregisters all of them; the mounting hook calls it on unmount.
 */
export function installDiagnosticNotificationCommands(
  options: DiagnosticCommandOptions
): () => void {
  const deps: DiagnosticCommandDeps = { ...defaultDiagnosticCommandDeps, ...options }
  const disposers = EXECUTABLE_DIAGNOSTIC_ACTION_KINDS.map((kind) =>
    registerNotificationCommand(diagnosticActionCommand(kind), (ctx) => HANDLERS[kind](deps, ctx))
  )
  return () => {
    for (const dispose of disposers) dispose()
  }
}
