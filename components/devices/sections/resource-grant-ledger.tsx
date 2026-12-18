"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Check, Clock, ShieldOff } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export interface ResourceGrantItem {
  grantId: string
  direction: "outgoing" | "incoming"
  resourceLabel: string
  resourceGeneration: number
  counterpartyLabel: string
  deviceLabel: string
  actions: readonly string[]
  purpose: string
  remainingMinutes: number
  confirmedByRecipient: boolean
}

export interface ResourceGrantLedgerProps {
  grants: readonly ResourceGrantItem[]
  onConfirmIncoming?: (grantId: string) => void
  onRevokeGrant?: (grantId: string) => void
  className?: string
}

/**
 * Unified cross-member short-term resource grant ledger with explicit recipient
 * confirmation and immediate standing-stream revocation (ADR-0272 §3.1 / §8.1 / Page 04).
 */
export function ResourceGrantLedger({
  grants,
  onConfirmIncoming,
  onRevokeGrant,
  className,
}: ResourceGrantLedgerProps) {
  const t = useTranslations("multiUserIsolation.devices")
  const [tab, setTab] = useState<"outgoing" | "incoming">("outgoing")

  const outgoing = grants.filter((g) => g.direction === "outgoing")
  const incoming = grants.filter((g) => g.direction === "incoming")
  const visible = tab === "outgoing" ? outgoing : incoming

  return (
    <section
      aria-label={t("grantLedgerTitle")}
      className={cn(
        "rounded-xl border border-border bg-card p-3.5 text-card-foreground shadow-xs",
        className
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5">
        <div>
          <h3 className="text-xs font-semibold">{t("grantLedgerTitle")}</h3>
          <p className="text-[11px] text-muted-foreground">{t("permanentGrantForbidden")}</p>
        </div>
        <div className="flex items-center gap-1.5" role="tablist">
          <Button
            type="button"
            role="tab"
            aria-selected={tab === "outgoing"}
            size="sm"
            variant={tab === "outgoing" ? "default" : "outline"}
            onClick={() => setTab("outgoing")}
          >
            {t("tabOutgoing", { count: outgoing.length })}
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={tab === "incoming"}
            size="sm"
            variant={tab === "incoming" ? "default" : "outline"}
            onClick={() => setTab("incoming")}
          >
            {t("tabIncoming", { count: incoming.length })}
          </Button>
        </div>
      </div>

      {visible.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
          {t("grantEmpty")}
        </p>
      ) : (
        <ul className="space-y-2">
          {visible.map((grant) => (
            <li
              key={grant.grantId}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/80 bg-background p-2.5 text-xs"
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">{grant.resourceLabel}</span>
                  <span className="font-mono text-[10.5px] text-muted-foreground">
                    {t("grantGeneration", { generation: grant.resourceGeneration })}
                  </span>
                  <Badge variant={grant.confirmedByRecipient ? "secondary" : "outline"}>
                    {grant.confirmedByRecipient ? t("grantConfirmedBadge") : t("grantPendingBadge")}
                  </Badge>
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {grant.counterpartyLabel} · {grant.deviceLabel} · {grant.purpose}
                </div>
                <div className="flex flex-wrap gap-1">
                  {grant.actions.map((action) => (
                    <Badge key={action} variant="secondary" className="font-mono text-[10px]">
                      {action}
                    </Badge>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground tabular-nums">
                  <Clock className="size-3" aria-hidden="true" />
                  {t("grantExpiresIn", { minutes: grant.remainingMinutes })}
                </span>
                {grant.direction === "incoming" && !grant.confirmedByRecipient ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => onConfirmIncoming?.(grant.grantId)}
                  >
                    <Check className="mr-1 size-3" aria-hidden="true" />
                    {t("confirmGrant")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  onClick={() => onRevokeGrant?.(grant.grantId)}
                >
                  <ShieldOff className="mr-1 size-3" aria-hidden="true" />
                  {t("revokeGrant")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
