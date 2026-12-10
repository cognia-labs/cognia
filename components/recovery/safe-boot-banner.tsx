"use client"

import Link from "next/link"
import { useTranslations } from "next-intl"
import { useState } from "react"
import { ShieldAlert, X } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { refreshStartupPolicy, useStartupPolicy } from "@/hooks/recovery/use-startup-policy"
import { safeBootBannerModel, type BannerAction } from "@/lib/recovery/startup-actions"
import { cn } from "@/lib/utils"

/**
 * The banner over the normal app while this start holds every plugin that is
 * not built in (ADR-0260 §4): why, whether the next start holds them too, and
 * the same policy actions the diagnostics shell offers. Hidden for the rest of
 * the session once dismissed; it comes back on the next start that holds.
 */
export interface SafeBootBannerProps {
  /** The plugins subsystem is kept off in `recovery-state.json`. */
  pluginsKeptOff: boolean
  /** Retry the plugins check, which stops keeping them off. */
  onTurnPluginsBackOn: () => void | Promise<void>
  className?: string
}

/** Actions whose effect only shows on the next start. */
const NEXT_START: readonly BannerAction[] = ["resetPolicy", "leaveSafeBoot", "turnPluginsBackOn"]

export function SafeBootBanner({
  pluginsKeptOff,
  onTurnPluginsBackOn,
  className,
}: SafeBootBannerProps) {
  const t = useTranslations("safeMode.banner")
  const policy = useStartupPolicy()
  const [dismissed, setDismissed] = useState(false)
  const model = safeBootBannerModel(policy.claimed, policy.status, { pluginsKeptOff })
  if (!model || dismissed) return null

  const run = (action: BannerAction) => {
    switch (action) {
      case "resetPolicy":
        return policy.reset()
      case "leaveSafeBoot":
        return policy.apply({ action: "leaveSafeBoot" })
      case "resumeTasks":
        return policy.apply({ action: "resumeReplays" })
      case "turnPluginsBackOn":
        return Promise.resolve(onTurnPluginsBackOn()).then(() => refreshStartupPolicy())
    }
  }

  const isUntrusted = model.reason === "minimal"

  return (
    <Alert
      data-testid="safe-boot-banner"
      data-reason={model.reason}
      className={cn(
        "rounded-stage pe-10 shadow-(--card-shadow)",
        isUntrusted
          ? "bg-destructive/10 dark:bg-destructive/15 [&>svg]:text-destructive"
          : "bg-amber-500/10 dark:bg-amber-500/12 [&>svg]:text-amber-600 dark:[&>svg]:text-amber-400",
        className
      )}
    >
      <ShieldAlert aria-hidden />
      <AlertTitle>{t(`title.${model.reason}`)}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>{model.heldNextStart ? t(`body.${model.reason}`) : t("returnNextStart")}</p>
        {model.replaysHeld ? <p>{t("replaysHeld")}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          {model.actions.map((action) => (
            <Button
              key={action}
              size="sm"
              variant="outline"
              disabled={policy.pending}
              aria-busy={policy.pending}
              onClick={() => void run(action)}
              className="border-foreground/15"
            >
              {t(`actions.${action}`)}
            </Button>
          ))}
          <Button asChild size="sm" variant="ghost">
            <Link href="/plugins">{t("openPlugins")}</Link>
          </Button>
        </div>
        {model.actions.some((action) => NEXT_START.includes(action)) ? (
          <p className="text-muted-foreground text-xs">{t("appliesNextStart")}</p>
        ) : null}
        {policy.error ? (
          <p role="alert" className="text-destructive text-xs">
            {t("error", { error: policy.error })}
          </p>
        ) : null}
      </AlertDescription>
      <Button
        size="icon"
        variant="ghost"
        className="absolute end-2 top-2 size-7"
        aria-label={t("dismiss")}
        onClick={() => setDismissed(true)}
      >
        <X aria-hidden />
      </Button>
    </Alert>
  )
}
