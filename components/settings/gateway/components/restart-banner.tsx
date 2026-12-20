"use client"

/**
 * "The running listener is not serving what you saved" — pinned above every
 * gateway panel while Rust reports bind-time edits.
 *
 * Optionally renders exact `from → to` diff chips when the bound values are
 * known (e.g. `boundPort` vs `config.port`, `status.bindInterface` vs
 * `config.bindInterface`) so operators can inspect what restarting will apply.
 */

import { useFormatter, useTranslations } from "next-intl"
import { RotateCwIcon } from "lucide-react"

import { MotionCollapse } from "@/components/chat/motion/motion-reveal"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import type { GatewayBindTimeField } from "@/types/gateway"

export const BIND_TIME_FIELD_NAME_KEYS: Record<GatewayBindTimeField, string> = {
  port: "bindTimeFieldNames.port",
  bindInterface: "bindTimeFieldNames.bindInterface",
  allowlist: "bindTimeFieldNames.allowlist",
  rateLimitPerMin: "bindTimeFieldNames.rateLimitPerMin",
  connectTimeoutSecs: "bindTimeFieldNames.connectTimeoutSecs",
}

export interface GatewayRestartFieldDiff {
  field: GatewayBindTimeField
  from: string
  to: string
}

export interface GatewayRestartBannerProps {
  pending: readonly GatewayBindTimeField[]
  diffs?: readonly GatewayRestartFieldDiff[]
  restarting: boolean
  onRestart: () => void
}

export function GatewayRestartBanner({
  pending,
  diffs = [],
  restarting,
  onRestart,
}: GatewayRestartBannerProps) {
  const t = useTranslations("settings.gateway")
  const format = useFormatter()
  const open = pending.length > 0

  return (
    <MotionCollapse open={open}>
      {open ? (
        <div
          role="status"
          className="flex flex-col gap-2 border-b bg-warning/10 px-3 py-2.5 @md/gateway-shell:flex-row @md/gateway-shell:items-center"
          data-testid="gateway-restart-banner"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <RotateCwIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium">
                {t("restartBannerTitle", { count: pending.length })}
              </p>
              <p className="text-xs text-muted-foreground">
                {t("restartBannerFields", {
                  fields: format.list(
                    pending.map((field) => t(BIND_TIME_FIELD_NAME_KEYS[field])),
                    { type: "conjunction" }
                  ),
                })}
              </p>
              {diffs.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 pt-0.5" data-testid="gateway-restart-diffs">
                  {diffs.map((diff) => (
                    <span
                      key={diff.field}
                      className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5 font-mono text-[11px]"
                    >
                      <span className="font-sans text-muted-foreground">
                        {t(BIND_TIME_FIELD_NAME_KEYS[diff.field])}:
                      </span>
                      <span className="text-muted-foreground line-through">{diff.from}</span>
                      <span aria-hidden>→</span>
                      <span className="font-semibold text-warning-ink">{diff.to}</span>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
          <Button
            size="sm"
            className="self-end @md/gateway-shell:self-auto"
            disabled={restarting}
            onClick={onRestart}
            data-testid="gateway-restart-listener"
          >
            {restarting ? (
              <Spinner className="mr-1.5 size-3.5" aria-hidden />
            ) : (
              <RotateCwIcon className="mr-1.5 size-3.5" aria-hidden />
            )}
            {t("restartListener")}
          </Button>
        </div>
      ) : null}
    </MotionCollapse>
  )
}
