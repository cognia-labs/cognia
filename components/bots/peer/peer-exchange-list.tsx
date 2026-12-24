"use client"

/**
 * What one Bot or Squad sent and received, newest first (ADR-0278): who, how
 * it stands, and behind a click the words, the materials and the answer. A
 * request that waits for a person is answered here, an open one called off.
 */

import { useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { ChevronRightIcon, MoveDownLeftIcon, MoveUpRightIcon } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import type { PeerExchange } from "@/hooks/bots/use-peer-connections"
import { cancelPeerRequest, peerApprovalId } from "@/lib/bot/peer/requests"
import { isOpenPeerRequest, type PeerMaterial, type PeerMessageRow } from "@/lib/db/peer-messages"
import { respondRunApproval } from "@/lib/execution/run-approvals"
import { formatBytes } from "@/lib/storage/usage"

import { useBotRelativeTime } from "../bot-visuals"

/** How a message stands, as a person tells the states apart. */
export type PeerExchangeState =
  | "delivered"
  | "read"
  | "needsYou"
  | "waiting"
  | "running"
  | "completed"
  | "failed"
  | "declined"
  | "expired"
  | "cancelled"

export function peerExchangeState(
  row: Pick<PeerMessageRow, "kind" | "status" | "readAt">
): PeerExchangeState {
  switch (row.status) {
    case "stored":
      return row.readAt === undefined ? "delivered" : "read"
    case "awaiting_approval":
      return "needsYou"
    case "accepted":
    case "approved":
    case "starting":
      return "waiting"
    default:
      return row.status
  }
}

/** Why a request ended or waits, where there are words for it. Anything else is shown as it is. */
const REASONS = [
  "not_allowed",
  "sender_stopped",
  "busy",
  "unavailable",
  "budget_held",
  "budget_exhausted",
  "deadline_exceeded",
  "pricing_unknown",
  "unmetered",
  "cancelled_by_sender",
  "cancelled_by_person",
  "personal_data",
  "too_large",
  "failed",
] as const
type Reason = (typeof REASONS)[number]

const VARIANT: Partial<Record<PeerExchangeState, "default" | "destructive" | "secondary">> = {
  needsYou: "default",
  running: "secondary",
  completed: "secondary",
  failed: "destructive",
}

export function PeerExchangeList({ exchanges }: { exchanges: readonly PeerExchange[] }) {
  const t = useTranslations("bots")
  if (exchanges.length === 0) return null
  return (
    <section aria-label={t("peers.messages.title")} className="space-y-1.5">
      <h4 className="text-xs font-medium">{t("peers.messages.title")}</h4>
      <ul className="divide-y" data-testid="peer-exchanges">
        {exchanges.map((exchange) => (
          <ExchangeRow key={exchange.message.id} exchange={exchange} />
        ))}
      </ul>
    </section>
  )
}

function ExchangeRow({ exchange: { message, direction, reply } }: { exchange: PeerExchange }) {
  const t = useTranslations("bots")
  const relative = useBotRelativeTime()
  const [busy, setBusy] = useState(false)
  const state = peerExchangeState(message)
  const other = direction === "out" ? message.toName : message.fromName
  const Arrow = direction === "out" ? MoveUpRightIcon : MoveDownLeftIcon
  const run = message.targetRunId ?? message.delegationRunId
  const error = reply?.error ?? message.error
  const reason = (code: string) =>
    (REASONS as readonly string[]).includes(code)
      ? t(`peers.messages.reason.${code as Reason}`)
      : code

  const act = async (work: () => Promise<boolean>) => {
    setBusy(true)
    try {
      if (!(await work())) toast.info(t("peers.messages.gone"))
    } catch {
      toast.error(t("peers.messages.actionFailed"))
    } finally {
      setBusy(false)
    }
  }
  const answer = (decision: "approve" | "deny") =>
    act(
      async () =>
        (
          await respondRunApproval({
            interruptId: peerApprovalId(message.id),
            decision,
            callerDeviceId: "local-peer-messages",
          })
        ).ok
    )

  return (
    <li data-testid={`peer-exchange-${message.id}`} data-state={state}>
      <Collapsible>
        <CollapsibleTrigger className="group flex w-full min-w-0 items-center gap-2 rounded-md py-2 text-left hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none"
          />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5 text-sm">
              <Arrow aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="sr-only">{t(`peers.messages.${direction}`)}</span>
              <span className="max-w-[40%] shrink-0 truncate font-medium">{other}</span>
              <span className="min-w-0 truncate">{message.subject}</span>
            </span>
            <span className="block text-[11px] text-muted-foreground">
              {t(`peers.messages.kind.${message.kind === "request" ? "request" : "notice"}`)}
              {" · "}
              {relative(message.createdAt)}
            </span>
          </span>
          <Badge variant={VARIANT[state] ?? "outline"} className="shrink-0 font-normal">
            {t(`peers.messages.state.${state}`)}
          </Badge>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-2 pb-3 pl-5.5 text-xs">
          <Words text={message.text} purged={message.contentPurgedAt !== undefined} />
          <Materials materials={message.materials} />
          {error ? <p className="text-muted-foreground">{reason(error)}</p> : null}
          {reply && (reply.text || reply.contentPurgedAt !== undefined) ? (
            <div className="space-y-1 border-l-2 pl-2.5">
              <p className="font-medium">{t("peers.messages.answer", { name: reply.fromName })}</p>
              <Words text={reply.text} purged={reply.contentPurgedAt !== undefined} />
              <Materials materials={reply.materials} />
            </div>
          ) : null}
          {run ? (
            <Link
              href={`/agent-runs?run=${encodeURIComponent(run)}`}
              className="inline-block text-primary hover:underline"
            >
              {t("peers.messages.openRun")}
            </Link>
          ) : null}
        </CollapsibleContent>
      </Collapsible>
      {state === "needsYou" || isOpenPeerRequest(message) ? (
        <div className="flex flex-wrap gap-2 pb-2 pl-5.5">
          {state === "needsYou" ? (
            <>
              <Button size="xs" disabled={busy} onClick={() => void answer("approve")}>
                {t("peers.messages.approve")}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void answer("deny")}
              >
                {t("peers.messages.deny")}
              </Button>
            </>
          ) : (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void act(() => cancelPeerRequest(message.id, "cancelled_by_person"))}
            >
              {t(state === "running" ? "peers.messages.stop" : "peers.messages.withdraw")}
            </Button>
          )}
        </div>
      ) : null}
    </li>
  )
}

function Words({ text, purged }: { text: string; purged: boolean }) {
  const t = useTranslations("bots")
  return purged ? (
    <p className="text-muted-foreground italic">{t("peers.messages.purged")}</p>
  ) : (
    <p className="max-h-60 overflow-y-auto break-words whitespace-pre-wrap">{text}</p>
  )
}

function Materials({ materials }: { materials: readonly PeerMaterial[] }) {
  if (materials.length === 0) return null
  return (
    <ul className="flex flex-wrap gap-1.5">
      {materials.map(({ name, bytes }) => (
        <li key={name} className="max-w-full truncate rounded border px-1.5 py-0.5">
          {name} <span className="text-muted-foreground">{formatBytes(bytes)}</span>
        </li>
      ))}
    </ul>
  )
}
