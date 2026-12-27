"use client"

import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import type { SelectionToolbarMode } from "@/lib/selection/preferences"
import { formatKeybinding } from "@/lib/shortcuts/utils"
import {
  repairSelectionToolbarPermission,
  type SelectionToolbarStatus,
} from "@/lib/tauri/selection-toolbar"

const PERMISSIONS = ["accessibility", "inputMonitoring", "screenRecording", "uia"] as const

export type SelectionToolbarRuntimeState =
  | "unsupported"
  | "off"
  | "running"
  | "shortcutsOnly"
  | "degraded"
  | "notRunning"
  | "stillRunning"
  | "cleanupPending"

/**
 * What the toolbar is doing, as opposed to the mode the user saved. The two
 * differ after a revoked permission, a failed start or a failed stop.
 */
export function selectionToolbarRuntimeState(
  mode: SelectionToolbarMode,
  status: SelectionToolbarStatus
): SelectionToolbarRuntimeState {
  if (!status.supported) return "unsupported"
  if (mode === "off") {
    if (status.running) return "stillRunning"
    return status.cleanupPending ? "cleanupPending" : "off"
  }
  if (!status.running) return "notRunning"
  if (mode === "automatic" && status.selectionEvents === "unavailable") return "shortcutsOnly"
  return status.failedShortcuts.length > 0 ? "degraded" : "running"
}

export interface SelectionToolbarHealthProps {
  mode: SelectionToolbarMode
  status: SelectionToolbarStatus
  busy: boolean
  onRefresh: () => void
  /** Apply the saved mode again: starts a stopped toolbar, stops a stuck one. */
  onReapply: () => void
  onExcludeApp: (app: string) => void
}

export function SelectionToolbarHealth({
  mode,
  status,
  busy,
  onRefresh,
  onReapply,
  onExcludeApp,
}: SelectionToolbarHealthProps) {
  const t = useTranslations("settings.desktop.selectionToolbar")
  const tToolbar = useTranslations("selectionToolbar")
  const state = selectionToolbarRuntimeState(mode, status)
  const { lastSource, lastFailure, failedShortcuts } = status
  return (
    <div className="space-y-2 border-t pt-3">
      <div className="flex items-center justify-between gap-3">
        <Label className="text-xs">{t("health")}</Label>
        <Button type="button" size="sm" variant="ghost" onClick={onRefresh}>
          {t("refreshStatus")}
        </Button>
      </div>
      <div role="status" className="flex items-center justify-between gap-3 text-xs">
        <span className={state === "running" || state === "off" ? undefined : "text-destructive"}>
          {t(`states.${state}`)}
        </span>
        {state === "notRunning" || state === "stillRunning" ? (
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onReapply}>
            {t(state === "notRunning" ? "startAgain" : "stopNow")}
          </Button>
        ) : null}
      </div>
      {PERMISSIONS.map((permission) => (
        <div key={permission} className="flex items-center justify-between gap-3 text-xs">
          <span>{t(`permissions.${permission}`)}</span>
          <div className="flex items-center gap-2">
            <span className="text-muted-foreground">{t(`probes.${status[permission]}`)}</span>
            {status[permission] === "missing" && permission !== "uia" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void repairSelectionToolbarPermission(permission)}
              >
                {t("openSettings")}
              </Button>
            ) : null}
          </div>
        </div>
      ))}
      <p className="text-xs text-muted-foreground">
        {status.ocrAvailable ? t("ocrAvailable") : t("ocrUnavailable")}
      </p>
      <div className="flex items-center justify-between gap-3 text-xs">
        <span>{t("shortcutScope")}</span>
        <span className="text-muted-foreground">
          {status.shortcutActivationActive ? t("shortcutActive") : t("shortcutInactive")}
        </span>
      </div>
      {failedShortcuts.length > 0 ? (
        <div className="space-y-1 text-xs text-destructive">
          <p>{t("shortcutsFailed", { count: failedShortcuts.length })}</p>
          <ul className="list-disc space-y-0.5 pl-4">
            {failedShortcuts.map((failure) => (
              <li key={failure.id}>
                <span className="font-mono">
                  {formatKeybinding(failure.chord, undefined, "global")}
                </span>{" "}
                {failure.error}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {lastSource ? (
        <div className="flex items-start justify-between gap-3 text-xs text-muted-foreground">
          <div>
            <p>{t("lastSource", { app: lastSource.app })}</p>
            <p>
              {lastSource.blockedBy
                ? t(`blockedBy.${lastSource.blockedBy}`)
                : t(lastSource.siteAvailable ? "siteRulesApply" : "siteRulesUnavailable")}
            </p>
          </div>
          {lastSource.blockedBy ? null : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="shrink-0 text-foreground"
              disabled={busy}
              onClick={() => onExcludeApp(lastSource.app)}
            >
              {t("excludeApp", { app: lastSource.app })}
            </Button>
          )}
        </div>
      ) : null}
      {lastFailure ? (
        <p className="text-xs text-muted-foreground">
          {t(`failures.${lastFailure.stage}`, {
            time: new Date(lastFailure.at).toLocaleTimeString(),
            // The other stages carry what the system said, which has no translation.
            reason:
              lastFailure.stage === "capture"
                ? tToolbar(`captureFailed.${lastFailure.reason}`)
                : lastFailure.reason,
          })}
        </p>
      ) : null}
    </div>
  )
}
