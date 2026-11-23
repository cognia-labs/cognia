"use client"

import { useFormatter, useTranslations } from "next-intl"

import type { PolicyAuditEntry } from "@cognia/logging/startup-policy"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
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
  const model = startupShellModel(policy.status)
  const busy = probing || policy.pending
  // Skipping only helps when this start would load user plugins at all.
  const canSkip = Boolean(model && !model.untrusted && !policy.status?.decision.skipUserPlugins)

  const skipAndStart = async () => {
    if (await policy.apply({ action: "skipUserPluginsOnce" })) await onStart()
  }

  if (!model && !choiceRequired) return null

  return (
    <Card data-testid="safe-mode-startup">
      <CardHeader>
        <CardTitle className="text-base">{t("title")}</CardTitle>
        <CardDescription>{choiceRequired ? t("unknownCause") : t("description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!model ? <p className="text-muted-foreground text-sm">{t("unavailable")}</p> : null}

        {model?.untrusted ? (
          <div className="space-y-2 rounded-md border border-destructive/40 px-3 py-2">
            <p className="text-sm">{t("untrusted")}</p>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void policy.reset()}>
              {t("actions.resetPolicy")}
            </Button>
          </div>
        ) : null}

        {(choiceRequired || canSkip) && (
          <div className="flex flex-wrap gap-2">
            {canSkip ? (
              <Button
                size="sm"
                variant={choiceRequired ? "default" : "outline"}
                disabled={busy}
                onClick={() => void skipAndStart()}
              >
                {t("actions.skipUserPlugins")}
              </Button>
            ) : null}
            {choiceRequired ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void onStart()}>
                {t("actions.startNormally")}
              </Button>
            ) : null}
          </div>
        )}

        {model?.safeBoot ? (
          <div className="flex flex-wrap items-center gap-3 rounded-md border px-3 py-2">
            <p className="flex-1 text-sm">{t("safeBoot")}</p>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void policy.apply({ action: "leaveSafeBoot" })}
            >
              {t("actions.leaveSafeBoot")}
            </Button>
          </div>
        ) : null}

        {model?.replaysHeld ? (
          <div className="flex flex-wrap items-center gap-3 rounded-md border px-3 py-2">
            <p className="flex-1 text-sm">{t("replaysHeld")}</p>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void policy.apply({ action: "resumeReplays" })}
            >
              {t("actions.resumeTasks")}
            </Button>
          </div>
        ) : null}

        {model && model.suspects.length > 0 ? (
          <section className="space-y-2" aria-labelledby="safe-mode-suspects">
            <h3 id="safe-mode-suspects" className="text-sm font-medium">
              {t("suspects.title")}
            </h3>
            <ul className="space-y-2">
              {model.suspects.map((suspect) => (
                <li
                  key={suspect.pluginId}
                  data-plugin={suspect.pluginId}
                  className="flex flex-wrap items-center gap-3 rounded-md border px-3 py-2"
                >
                  <span className="font-mono text-sm">{suspect.pluginId}</span>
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
                    className="ms-auto"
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
            <p className="text-muted-foreground text-xs">{t("suspects.note")}</p>
          </section>
        ) : null}

        {model && !model.untrusted ? (
          <section className="space-y-2" aria-labelledby="safe-mode-audit">
            <h3 id="safe-mode-audit" className="text-sm font-medium">
              {t("audit.title")}
            </h3>
            {model.audit.length === 0 ? (
              <p className="text-muted-foreground text-sm">{t("audit.empty")}</p>
            ) : (
              <ol className="space-y-1 text-sm">
                {model.audit.map((entry) => (
                  <li
                    key={`${entry.revisionAfter}-${entry.at}`}
                    className="flex flex-wrap gap-x-3 gap-y-0.5"
                  >
                    <time
                      className="text-muted-foreground text-xs tabular-nums"
                      dateTime={new Date(entry.at).toISOString()}
                    >
                      {format.dateTime(new Date(entry.at), {
                        dateStyle: "short",
                        timeStyle: "short",
                      })}
                    </time>
                    <span>
                      {t(`audit.change.${entry.change.kind}`, { plugin: pluginOf(entry) })}
                    </span>
                    <span className="text-muted-foreground text-xs">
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
            )}
          </section>
        ) : null}

        {policy.error ? (
          <p role="alert" className="text-destructive text-xs">
            {t("error", { error: policy.error })}
          </p>
        ) : null}
      </CardContent>
    </Card>
  )
}
