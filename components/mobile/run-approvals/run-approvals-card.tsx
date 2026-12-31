"use client"

/**
 * What the host's unattended runs are waiting on, answered from the phone
 * (ADR-0224).
 *
 * An always-on host runs Bots and scheduled tasks with nobody at the desk. A
 * tool request the run's permission profile keeps for a person (an outbound
 * message, secret use, a host change, workspace work outside a verified
 * sandbox) parks the run, and so does a Bot's own approval step. Both arrive
 * here: the push names only the kind of decision, and this card, opened from
 * it, reads the rest with `execution_run_approval_list` (walking every page)
 * once the phone is unlocked and paired.
 *
 * Modelled on the workflow `PendingApprovalsCard`: a direct
 * `transport.call` rather than the offline outbound queue, because an answer
 * that lands after the park expired is no answer, and the live
 * `run://approval-pending` / `-resolved` frames reload the list. The answer
 * is `execution_run_approval_respond`, which the host routes through the run
 * control gate as this device; it carries no admin lease (a headless host has
 * nobody to approve one).
 *
 * A parked outbound tool request (ADR-0239) names its recipients, as the
 * desktop card does, and offers "allow for this request" when every recipient
 * can be named; a deny fences them for the rest of the request.
 *
 * The approval a tapped notification was about (`linkedId`) comes first and is
 * marked. One beyond the end of the list is asked for by its id. When it no
 * longer waits, or could not be read, the card says so instead of leaving the
 * tap without an answer.
 *
 * Renders nothing while nothing waits, so mounting it on a page costs that
 * page no space.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  BotIcon,
  CheckIcon,
  ClockIcon,
  HandshakeIcon,
  ShieldAlertIcon,
  XIcon,
} from "lucide-react"

import { PeerRequestDetail } from "@/components/agent-runs/peer-request-detail"
import { OutboundRecipients } from "@/components/chat/decisions/outbound-recipients"
import { LinkedNotice, LinkedRow, linkedFirst } from "@/components/mobile/linked-row"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { useReloadOnReconnect } from "@/hooks/companion/use-reload-on-reconnect"
import type { RunApprovalRespondOutcome, RunApprovalSummary } from "@/lib/execution/run-approvals"
import { isPage, walkPages, type Page } from "@/lib/tauri/companion-paging"
import { transport } from "@/lib/tauri/transport-instance"
import { cn } from "@/lib/utils"

export const RUN_APPROVAL_EVENT_CHANNELS = [
  "run://approval-pending",
  "run://approval-resolved",
] as const

/** More than a phone card should ever hold; a walk stops here rather than draining. */
const MAX_APPROVALS = 200

async function fetchApprovalPage(
  request: { pageToken?: string } | { interruptId: string }
): Promise<Page<RunApprovalSummary>> {
  const result = await transport.call("execution_run_approval_list", request)
  // An older host answers something else; treat it as nothing waiting
  // rather than rendering a shape this card does not know.
  return isPage(result) ? (result as Page<RunApprovalSummary>) : { items: [] }
}

export function RunApprovalsCard({
  className,
  linkedId,
}: {
  className?: string
  /** The approval a tapped notification was about. */
  linkedId?: string
}) {
  const t = useTranslations("mobile.runApprovals")
  const [approvals, setApprovals] = useState<RunApprovalSummary[]>([])
  /** The list holds more than was read; the rest come up as these are answered. */
  const [more, setMore] = useState(false)
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set())
  const underWay = useRef(new Set<string>())
  const [load, setLoad] = useState<"pending" | "ready" | "failed">("pending")
  // Answered on this card. A list that was read before that still has them.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set())
  const currentLoad = useRef<symbol | null>(null)

  const reload = useCallback(async () => {
    const turn = Symbol()
    currentLoad.current = turn
    try {
      const { items, stoppedAt } = await walkPages(
        (pageToken) => fetchApprovalPage(pageToken ? { pageToken } : {}),
        { maxItems: MAX_APPROVALS }
      )
      const beyond =
        stoppedAt && linkedId && !items.some((row) => row.interruptId === linkedId)
          ? await fetchApprovalPage({ interruptId: linkedId }).catch(() => null)
          : { items: [] }
      if (turn !== currentLoad.current) return
      setApprovals([...(beyond?.items ?? []), ...items])
      setMore(stoppedAt !== undefined)
      setLoad(beyond ? "ready" : "failed")
    } catch {
      // Host unreachable: keep what was last seen. The connection banners
      // tell that story; a card that blanked would read as "nothing waits".
      if (turn === currentLoad.current) setLoad("failed")
    }
  }, [linkedId])

  useEffect(() => {
    // Deferred a tick for the same reason as the workflow card: the lint rule
    // cannot see that `reload` only sets state after the RPC resolves.
    const kickoff = setTimeout(() => void reload(), 0)
    const unsubs = RUN_APPROVAL_EVENT_CHANNELS.map((channel) =>
      transport.subscribe(channel, () => void reload())
    )
    return () => {
      currentLoad.current = null
      clearTimeout(kickoff)
      for (const off of unsubs) off()
    }
  }, [reload])

  useReloadOnReconnect(reload)

  const respond = useCallback(
    async (interruptId: string, decision: "approve" | "deny", forRequest?: boolean) => {
      // One answer at a time for each, whatever is under way for the others.
      if (underWay.current.has(interruptId)) return
      underWay.current.add(interruptId)
      setBusyIds(new Set(underWay.current))
      try {
        const result = (await transport.call("execution_run_approval_respond", {
          interruptId,
          decision,
          ...(forRequest ? { forRequest: true } : {}),
        })) as RunApprovalRespondOutcome | null
        if (result?.ok) {
          setAnswered((prev) => new Set(prev).add(interruptId))
          toast.success(result.status === "approved" ? t("approvedToast") : t("deniedToast"))
          if (more) void reload()
        } else if (result?.reason === "gone") {
          // Answered elsewhere, or expired and denied: the list is stale.
          toast.info(t("goneToast"))
          void reload()
        } else {
          toast.error(t("refusedToast"), {
            ...(result?.reason ? { description: result.reason } : {}),
          })
          void reload()
        }
      } catch {
        toast.error(t("respondFailedToast"))
      } finally {
        underWay.current.delete(interruptId)
        setBusyIds(new Set(underWay.current))
      }
    },
    [more, reload, t]
  )

  const waiting = approvals.filter((row) => !answered.has(row.interruptId))
  const isLinked = (a: RunApprovalSummary) => a.interruptId === linkedId
  const linkedMissing =
    linkedId !== undefined &&
    !answered.has(linkedId) &&
    load !== "pending" &&
    !waiting.some(isLinked)

  if (waiting.length === 0 && !linkedMissing && !more) return null

  return (
    <Card className={cn("space-y-3 p-3", className)} data-testid="run-approvals-card">
      {linkedMissing ? (
        <LinkedNotice
          text={load === "failed" ? t("linkedUnread") : t("linkedSettled")}
          {...(load === "failed" ? { retry: { label: t("retry"), onRetry: reload } } : {})}
        />
      ) : null}
      {waiting.length > 0 ? (
        <div className="flex items-center gap-2 text-sm font-semibold">
          <ShieldAlertIcon className="size-4 text-amber-500" aria-hidden="true" />
          {t("heading", { count: waiting.length })}
        </div>
      ) : null}
      {more ? (
        <p role="status" className="text-xs text-muted-foreground">
          {t("more")}
        </p>
      ) : null}
      <ul className="space-y-4 empty:hidden">
        {linkedFirst(waiting, isLinked).map((a) => (
          <li key={a.interruptId} data-testid={`run-approval-${a.interruptId}`}>
            <LinkedRow linked={isLinked(a)} className={cn("space-y-1.5", isLinked(a) && "p-2")}>
              {isLinked(a) ? <Badge variant="secondary">{t("linked")}</Badge> : null}
              <div className="flex flex-wrap items-center gap-1.5">
                {a.type === "bot_approval" ? (
                  <Badge variant="secondary" className="gap-1 font-normal">
                    <BotIcon className="size-3" aria-hidden="true" />
                    {t("kind.bot")}
                  </Badge>
                ) : a.type === "delegation_approval" ? (
                  <Badge variant="secondary" className="gap-1 font-normal">
                    <HandshakeIcon className="size-3" aria-hidden="true" />
                    {t("kind.peer")}
                  </Badge>
                ) : (
                  <Badge variant="secondary" className="font-normal">
                    {a.permissionClass ? t(`class.${a.permissionClass}`) : t("kind.tool")}
                  </Badge>
                )}
                {a.risk ? (
                  <Badge
                    variant={a.risk === "high" ? "destructive" : "outline"}
                    className="font-normal"
                  >
                    {t(`risk.${a.risk}`)}
                  </Badge>
                ) : null}
              </div>
              <p className="text-sm font-medium leading-tight">{a.title}</p>
              <p className="text-xs text-muted-foreground">{a.runTitle}</p>
              {a.type === "delegation_approval" ? (
                <PeerRequestDetail message={a.message} detail={a.detail} />
              ) : a.message ? (
                <p className="line-clamp-4 text-xs">{a.message}</p>
              ) : null}
              {a.detail && a.type !== "delegation_approval" ? (
                <pre
                  className="max-h-32 overflow-auto rounded bg-muted p-2 text-[11px] leading-snug"
                  data-testid={`run-approval-detail-${a.interruptId}`}
                >
                  {JSON.stringify(a.detail, null, 2)}
                </pre>
              ) : null}
              {a.detailTruncated ? (
                <p className="text-[11px] text-muted-foreground">{t("detailTruncated")}</p>
              ) : null}
              {a.outbound ? (
                <OutboundRecipients targets={a.outbound.recipients} fenceNotice />
              ) : null}
              <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
                <ClockIcon className="size-3" aria-hidden="true" />
                {t("expires", { time: new Date(a.expiresAt) })}
              </p>
              <div className="flex gap-2 pt-0.5">
                <Button
                  size="sm"
                  className="flex-1"
                  disabled={busyIds.has(a.interruptId)}
                  onClick={() => void respond(a.interruptId, "approve")}
                  data-testid={`run-approval-approve-${a.interruptId}`}
                >
                  <CheckIcon className="size-4" aria-hidden="true" />
                  {t("approve")}
                </Button>
                {a.outbound?.allowForRequest ? (
                  <Button
                    size="sm"
                    variant="outline"
                    className="flex-1"
                    disabled={busyIds.has(a.interruptId)}
                    onClick={() => void respond(a.interruptId, "approve", true)}
                    data-testid={`run-approval-allow-request-${a.interruptId}`}
                  >
                    {t("allowForRequest")}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  className="flex-1"
                  disabled={busyIds.has(a.interruptId)}
                  onClick={() => void respond(a.interruptId, "deny")}
                  data-testid={`run-approval-deny-${a.interruptId}`}
                >
                  <XIcon className="size-4" aria-hidden="true" />
                  {t("deny")}
                </Button>
              </div>
            </LinkedRow>
          </li>
        ))}
      </ul>
    </Card>
  )
}
