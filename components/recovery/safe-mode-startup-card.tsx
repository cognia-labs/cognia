"use client"

import { useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { ChevronDown, ChevronRight, History, Play, RefreshCw, ShieldAlert } from "lucide-react"

import type { PolicyAuditEntry } from "@cognia/logging/startup-policy"
import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { useStartupPolicy } from "@/hooks/recovery/use-startup-policy"
import { startupShellModel } from "@/lib/recovery/startup-actions"

/**
 * How the next start loads, chosen from the diagnostics shell (ADR-0260 §4).
 * Every action writes the native startup policy through one request; the
 * shell itself still decides nothing. When the cause of the failed starts is
 * unknown the shell waits here for the person instead of starting on its own.
 */
export interface SafeModeStartupCardProps {
  /** The cause is unknown: nothing starts until the person picks a way. */
  choiceRequired: boolean
  probing: boolean
  /** Run the checks and start the app once they pass. */
  onStart: () => void | Promise<void>
}

const PANEL_SURFACE =
  "rounded-stage border border-foreground/10 bg-card text-card-foreground shadow-(--card-shadow) dark:bg-[color-mix(in_oklab,var(--foreground)_4%,var(--card))]"

const SUBTLE_BORDER = "border-foreground/10"
const CONTROL_BORDER = "border-foreground/15"

function pluginOf(entry: PolicyAuditEntry): string {
  return "pluginId" in entry.change ? entry.change.pluginId : ""
}

export function SafeModeStartupCard({
  choiceRequired,
  probing,
  onStart,
}: SafeModeStartupCardProps) {
  const t = useTranslations("safeMode.startup")
  const format = useFormatter()
  const policy = useStartupPolicy()
  const [auditCollapsed, setAuditCollapsed] = useState(false)
  const [pendingAction, setPendingAction] = useState<"skip" | "normal" | null>(null)
  const model = startupShellModel(policy.status)
  const busy = probing || policy.pending
  // Skipping only helps when this start would load user plugins at all.
  const canSkip = Boolean(model && !model.untrusted && !policy.status?.decision.skipUserPlugins)

  const skipAndStart = async () => {
    setPendingAction("skip")
    try {
      if (await policy.apply({ action: "skipUserPluginsOnce" })) await onStart()
    } finally {
      setPendingAction(null)
    }
  }

  const startNormally = async () => {
    setPendingAction("normal")
    try {
      await onStart()
    } finally {
      setPendingAction(null)
    }
  }

  if (!model && !choiceRequired) return null

  return (
    <Surface
      as="section"
      data-testid="safe-mode-startup"
      aria-labelledby="safe-mode-startup-title"
      className={cn("flex flex-col gap-3.5 p-4 xl:p-5", PANEL_SURFACE)}
    >
      <div className="space-y-1">
        <h2 id="safe-mode-startup-title" className="text-sm font-semibold tracking-tight">
          {t("title")}
        </h2>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {choiceRequired ? t("unknownCause") : t("description")}
        </p>
      </div>

      {!model ? (
        <p className="text-xs leading-relaxed text-muted-foreground">{t("unavailable")}</p>
      ) : null}

      {model?.untrusted ? (
        <Surface className="space-y-2 rounded-lg border border-destructive/25 bg-destructive/[0.08] p-3">
          <p className="text-xs leading-relaxed">{t("untrusted")}</p>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void policy.reset()}
            className={cn("h-8 text-xs", CONTROL_BORDER)}
          >
            {t("actions.resetPolicy")}
          </Button>
        </Surface>
      ) : null}

      {(choiceRequired || canSkip) && (
        <div className="space-y-1.5">
          <div className="flex flex-col gap-2">
            {canSkip ? (
              <Button
                size="default"
                variant="default"
                disabled={busy}
                aria-busy={busy && pendingAction === "skip"}
                onClick={() => void skipAndStart()}
                className="w-full"
              >
                {busy && pendingAction === "skip" ? (
                  <RefreshCw className="size-3.5 motion-safe:animate-spin" aria-hidden />
                ) : (
                  <Play className="size-3.5" aria-hidden />
                )}
                {t("actions.skipUserPlugins")}
              </Button>
            ) : null}
            {choiceRequired ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                aria-busy={busy && pendingAction === "normal"}
                onClick={() => void startNormally()}
                className={cn("h-9 w-full", CONTROL_BORDER)}
              >
                {busy && pendingAction === "normal" ? (
                  <RefreshCw className="size-3.5 motion-safe:animate-spin" aria-hidden />
                ) : null}
                {t("actions.startNormally")}
              </Button>
            ) : null}
          </div>
          {canSkip ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{t("skipHint")}</p>
          ) : null}
        </div>
      )}

      {model?.safeBoot ? (
        <Surface className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2.5">
          <ShieldAlert className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          <p className="min-w-0 flex-1 text-xs leading-snug">{t("safeBoot")}</p>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void policy.apply({ action: "leaveSafeBoot" })}
            className={cn("h-7 text-xs", CONTROL_BORDER)}
          >
            {t("actions.leaveSafeBoot")}
          </Button>
        </Surface>
      ) : null}

      {model?.replaysHeld ? (
        <Surface className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2.5">
          <ShieldAlert className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          <p className="min-w-0 flex-1 text-xs leading-snug">{t("replaysHeld")}</p>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void policy.apply({ action: "resumeReplays" })}
            className={cn("h-7 text-xs", CONTROL_BORDER)}
          >
            {t("actions.resumeTasks")}
          </Button>
        </Surface>
      ) : null}

      {model && model.suspects.length > 0 ? (
        <section
          className={cn("space-y-2 border-t pt-3", SUBTLE_BORDER)}
          aria-labelledby="safe-mode-suspects"
        >
          <h3 id="safe-mode-suspects" className="text-xs font-medium text-foreground">
            {t("suspects.title")}
          </h3>
          <ul className="space-y-1.5">
            {model.suspects.map((suspect) => (
              <li
                key={suspect.pluginId}
                data-plugin={suspect.pluginId}
                className={cn(
                  "flex flex-wrap items-center gap-2 rounded-lg border bg-foreground/[0.025] px-3 py-2",
                  SUBTLE_BORDER
                )}
              >
                <span className="min-w-0 truncate font-mono text-xs font-medium">
                  {suspect.pluginId}
                </span>
                <Badge
                  variant={suspect.hold === "pendingQuarantine" ? "destructive" : "secondary"}
                  className="text-[10px]"
                >
                  {suspect.hold
                    ? t(`hold.${suspect.hold}`)
                    : t("suspects.history", { count: suspect.suspicions })}
                </Badge>
                <Button
                  size="sm"
                  variant="destructive"
                  className="ms-auto h-7 px-2.5 text-xs"
                  disabled={busy}
                  onClick={() =>
                    void policy.apply({
                      action: "quarantine",
                      pluginId: suspect.pluginId,
                      version: suspect.version,
                    })
                  }
                >
                  {t("actions.quarantine")}
                </Button>
              </li>
            ))}
          </ul>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("suspects.note")}</p>
        </section>
      ) : null}

      {model && !model.untrusted ? (
        <section className={cn("border-t pt-3", SUBTLE_BORDER)} aria-labelledby="safe-mode-audit">
          {model.audit.length === 0 ? (
            <div className="flex items-center justify-between gap-2 text-xs">
              <h3
                id="safe-mode-audit"
                className="flex items-center gap-1.5 font-medium text-muted-foreground"
              >
                <History className="size-3.5 shrink-0" aria-hidden />
                {t("audit.title")}
              </h3>
              <span className="text-muted-foreground/80">{t("audit.empty")}</span>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3
                  id="safe-mode-audit"
                  className="flex items-center gap-1.5 text-xs font-medium text-foreground"
                >
                  <History className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  {t("audit.title")}
                  <Badge variant="secondary" className="text-[10px] tabular-nums">
                    {t("audit.count", { count: model.audit.length })}
                  </Badge>
                </h3>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-expanded={!auditCollapsed}
                  aria-label={auditCollapsed ? t("audit.toggleShow") : t("audit.toggleHide")}
                  onClick={() => setAuditCollapsed((prev) => !prev)}
                  className="size-6 p-0 text-muted-foreground"
                >
                  {auditCollapsed ? (
                    <ChevronRight className="size-3.5" aria-hidden />
                  ) : (
                    <ChevronDown className="size-3.5" aria-hidden />
                  )}
                </Button>
              </div>
              {!auditCollapsed ? (
                <ol className="max-h-40 space-y-1.5 overflow-y-auto pr-1 text-xs">
                  {model.audit.map((entry) => (
                    <li
                      key={`${entry.revisionAfter}-${entry.at}`}
                      className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5"
                    >
                      <time
                        className="font-mono text-[11px] text-muted-foreground tabular-nums"
                        dateTime={new Date(entry.at).toISOString()}
                      >
                        {format.dateTime(new Date(entry.at), {
                          dateStyle: "short",
                          timeStyle: "short",
                        })}
                      </time>
                      <span className="min-w-0 flex-1 text-foreground/90">
                        {t(`audit.change.${entry.change.kind}`, { plugin: pluginOf(entry) })}
                      </span>
                      <span className="text-[11px] text-muted-foreground">
                        {entry.actor
                          ? t("audit.entryBy", {
                              entry: t(`audit.entry.${entry.entry}`),
                              actor: entry.actor,
                            })
                          : t(`audit.entry.${entry.entry}`)}
                      </span>
                    </li>
                  ))}
                </ol>
              ) : null}
            </div>
          )}
        </section>
      ) : null}

      {policy.error ? (
        <p role="alert" className="text-xs text-destructive">
          {t("error", { error: policy.error })}
        </p>
      ) : null}
    </Surface>
  )
}
