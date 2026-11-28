"use client"

import { ShieldAlert } from "lucide-react"
import { useTranslations } from "next-intl"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useStartupHolds, type StartupHoldSubject } from "@/hooks/plugins/use-startup-holds"
import { useHostStartupStatus } from "@/hooks/recovery/use-host-startup-status"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import type { StartupHoldView } from "@/lib/plugin/core/startup-hold-view"
import { hostStartupConditions } from "@/lib/recovery/host-startup-status"
import { cn } from "@/lib/utils"

/**
 * ADR-0260: how the plugin page shows a plugin the startup policy holds back.
 * The badge says how this start treated it; the notice explains why, what the
 * next start will do, and offers the admin's actions. Both render nothing for
 * a plugin that started normally and is not held for the next start.
 *
 * On a paired client both show the Host's holds read-only (§8): no actions,
 * and a line that says where to change them. {@link PluginHostStartupNotice}
 * says what holds the Host as a whole (safe boot, an untrusted policy file, a
 * parked Brain).
 */
type HoldSubject = StartupHoldSubject

/** The state a badge or title names: this start's, else the next start's. */
function shownState(view: StartupHoldView) {
  if (view.heldNow && view.heldNow !== "skipOnce") return view.heldNow
  return view.nextStart ?? view.heldNow
}

export function PluginStartupHoldBadge({ plugin }: { plugin: HoldSubject }) {
  const t = useTranslations("plugins.startupHold")
  const holds = useStartupHolds()
  if (!holds.available) return null
  const state = shownState(holds.viewFor(plugin))
  if (!state) return null
  return (
    <Badge
      variant={
        state === "quarantined" || state === "pendingQuarantine" ? "destructive" : "secondary"
      }
      data-testid="plugin-startup-hold-badge"
      data-state={state}
    >
      {t(`badge.${state}`)}
    </Badge>
  )
}

export function PluginStartupHoldNotice({ plugin }: { plugin: HoldSubject }) {
  const t = useTranslations("plugins.startupHold")
  const holds = useStartupHolds()
  if (!holds.available) return null
  const view = holds.viewFor(plugin)
  const state = shownState(view)
  if (!state) return null

  const verdictHold = view.heldNow
  // Held this start by a hold that a person has since released.
  const released =
    (verdictHold === "pendingQuarantine" || verdictHold === "quarantined") && !view.nextStart
  const titleKey = released ? "released" : state
  const body = (() => {
    if (released) return t("body.released")
    if (state === "userPluginsHeld") {
      const reason = view.skipReason ?? "oneShot"
      return t(`body.userPluginsHeld.${reason}`)
    }
    if (state === "quarantined" && view.newerVersion) {
      return t("body.quarantinedNewer", {
        held: view.heldVersion ?? "",
        installed: plugin.version ?? "",
      })
    }
    return t(`body.${state}`)
  })()

  return (
    <Alert data-testid="plugin-startup-hold-notice" data-state={state}>
      <ShieldAlert aria-hidden />
      <AlertTitle>{t(`title.${titleKey}`)}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>{body}</p>
        {plugin.source === "builtin" && verdictHold ? <p>{t("builtinUnavailable")}</p> : null}
        {holds.readOnly ? (
          <p className="text-muted-foreground text-xs" data-testid="plugin-startup-hold-read-only">
            {t("readOnly")}
          </p>
        ) : null}
        {view.actions.length > 0 ? (
          <>
            <div className="flex flex-wrap gap-2">
              {view.actions.map((action) => (
                <Button
                  key={action}
                  size="sm"
                  variant={action === "confirmQuarantine" ? "destructive" : "outline"}
                  disabled={holds.pending}
                  onClick={() => void holds.act(action, plugin)}
                >
                  {t(`actions.${action}`)}
                </Button>
              ))}
            </div>
            <p className="text-muted-foreground text-xs">{t("appliesNextStart")}</p>
          </>
        ) : null}
        {holds.error ? (
          <p role="alert" className="text-destructive text-xs">
            {t("error", { error: holds.error })}
          </p>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}

/**
 * A paired client's notice for what holds its Host as a whole (ADR-0260 §8).
 * Renders nothing off a paired client, while the first read is out, and when
 * the Host's start is normal. Read-only like the per-plugin notices.
 */
export function PluginHostStartupNotice({ className }: { className?: string }) {
  const t = useTranslations("plugins.startupHold.host")
  const host = useHostStartupStatus(isMirroredPluginClient())
  if (host.unavailable === "outdated" || host.unavailable === "malformed") {
    return (
      <p
        className={cn("text-muted-foreground text-xs", className)}
        data-testid="plugin-host-startup-unavailable"
        data-reason={host.unavailable}
      >
        {t(`unavailable.${host.unavailable}`)}
      </p>
    )
  }
  const status = host.status
  if (!status) return null
  const conditions = hostStartupConditions(status)
  if (conditions.length === 0) return null
  const brain = status.brain
  const bodies = conditions.map((condition) =>
    condition === "brainParked"
      ? t(`body.brainParked.${brain?.parkedReason ?? "safeBootFailed"}`)
      : t(`body.${condition}`)
  )
  const heldReplays = brain?.heldReplays ?? 0
  return (
    <Alert
      className={className}
      data-testid="plugin-host-startup-notice"
      data-conditions={conditions.join(" ")}
    >
      <ShieldAlert aria-hidden />
      <AlertTitle>{t(`title.${conditions[0]}`)}</AlertTitle>
      <AlertDescription className="space-y-2">
        {bodies.map((body) => (
          <p key={body}>{body}</p>
        ))}
        {heldReplays > 0 ? <p>{t("heldReplays", { count: heldReplays })}</p> : null}
        <p className="text-muted-foreground text-xs">{t("readOnly")}</p>
      </AlertDescription>
    </Alert>
  )
}
