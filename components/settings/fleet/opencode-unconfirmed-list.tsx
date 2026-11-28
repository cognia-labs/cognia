"use client"

/**
 * Prompts the island sent to OpenCode whose delivery could not be confirmed
 * (ADR-0040, F31). The outbox never redelivers them on its own: the person
 * resends one that is missing from the session, or discards it. A resend of a
 * prompt whose outcome was lost keeps its OpenCode message id, so OpenCode
 * still admits it at most once.
 */

import { useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { toast } from "@/components/ui/sonner"
import {
  fleetOpencodeOutboxResolve,
  type OpencodeOutboxStatus,
  type OpencodeUnconfirmedCommand,
} from "@/lib/tauri/fleet"

export interface OpencodeUnconfirmedListProps {
  unconfirmed: readonly OpencodeUnconfirmedCommand[]
  /** Another Fleet action is running. */
  disabled?: boolean
  /** The outbox as it stands after a resend or discard. */
  onResolved: (status: OpencodeOutboxStatus) => void
}

export function OpencodeUnconfirmedList({
  unconfirmed,
  disabled = false,
  onResolved,
}: OpencodeUnconfirmedListProps) {
  const t = useTranslations("settings.fleet.opencode.outbox.unconfirmed")
  const format = useFormatter()
  const [pending, setPending] = useState<string | null>(null)
  if (unconfirmed.length === 0) return null

  const resolve = async (id: string, action: "resend" | "discard") => {
    setPending(id)
    try {
      const status = await fleetOpencodeOutboxResolve(id, action)
      onResolved(status)
      toast.success(t(action === "resend" ? "resent" : "discarded"))
    } catch (error) {
      toast.error(t("failed", { detail: String(error) }))
    } finally {
      setPending(null)
    }
  }

  return (
    <section
      aria-label={t("title")}
      className="mt-2 space-y-1.5 rounded-md border border-amber-500/40 p-2"
      data-testid="fleet-opencode-unconfirmed"
    >
      <p className="text-[11px] font-medium">{t("title")}</p>
      <p className="text-[11px] text-muted-foreground">{t("desc")}</p>
      <ul className="space-y-1.5">
        {unconfirmed.map((command) => {
          const busy = disabled || pending !== null
          return (
            <li
              key={command.id}
              className="flex items-start justify-between gap-2"
              data-testid={`fleet-opencode-unconfirmed-${command.id}`}
            >
              <div className="min-w-0 space-y-0.5">
                <p className="truncate text-[11px]">{command.excerpt || t("empty")}</p>
                <p className="text-[10px] text-muted-foreground">
                  {t("meta", {
                    session: command.sessionId,
                    time: format.dateTime(new Date(command.createdAt), {
                      dateStyle: "short",
                      timeStyle: "short",
                    }),
                    reason: t(`reason.${command.reason}`),
                  })}
                </p>
              </div>
              <div className="flex shrink-0 gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  aria-label={t("resendLabel", { session: command.sessionId })}
                  onClick={() => void resolve(command.id, "resend")}
                  data-testid={`fleet-opencode-unconfirmed-resend-${command.id}`}
                >
                  {t("resend")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={t("discardLabel", { session: command.sessionId })}
                  onClick={() => void resolve(command.id, "discard")}
                  data-testid={`fleet-opencode-unconfirmed-discard-${command.id}`}
                >
                  {t("discard")}
                </Button>
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
