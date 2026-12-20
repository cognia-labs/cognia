"use client"

/**
 * Settings → Gateway → Route tickets (ADR-0090).
 *
 * Session-scoped frozen routes with Working Rule 7 explicit dormancy, status
 * filtering (`all` / `active` / `ended`), inline token budget progress bars on
 * each ticket card, expandable metadata, and confirmed revocation.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useFormatter, useNow, useTranslations } from "next-intl"
import {
  AlertTriangleIcon,
  ChevronRightIcon,
  FilterXIcon,
  RefreshCwIcon,
  TicketIcon,
} from "lucide-react"
import { toast } from "sonner"

import { MotionCollapse, MotionReveal } from "@/components/chat/motion/motion-reveal"
import { SettingsEmptyState } from "@/components/settings/common/settings-section"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldContent, FieldDescription, FieldLabel } from "@/components/ui/field"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@/components/ui/item"
import { Progress } from "@/components/ui/progress"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { useAgentExecutionFlag } from "@/hooks/agent/use-agent-execution-flag"
import { setAgentExecutionFlag } from "@/lib/ai/agent/execution/feature-flags"
import { gatewayListRouteTickets, gatewayRevokeRouteTicket } from "@/lib/tauri/gateway"
import { cn } from "@/lib/utils"
import type { GatewayRouteTicket, GatewayTicketOperation } from "@/types/gateway"

import { GatewayPanelSection, GatewayPanelStack } from "../shared/panel-section"
import { SinceTime } from "../shared/since-time"

const TICKET_POLL_MS = 15_000
const BUDGET_WARN_RATIO = 0.8

type TicketFilter = "all" | "active" | "ended"

/** What a ticket minted before operation scoping existed may do (Rust default). */
export const LEGACY_TICKET_OPERATIONS: readonly GatewayTicketOperation[] = [
  "chat",
  "count-tokens",
  "models",
]

export function GatewayRouteTicketsPanel() {
  const t = useTranslations("settings.gateway.tickets")
  const now = useNow({ updateInterval: 15_000 })
  const [tickets, setTickets] = useState<GatewayRouteTicket[]>([])
  const [loaded, setLoaded] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [statusFilter, setStatusFilter] = useState<TicketFilter>("all")
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  const enabled = useAgentExecutionFlag("gatewayAgentRouteTickets")

  const refresh = useCallback(
    () =>
      gatewayListRouteTickets()
        .then(setTickets)
        .catch(() => setTickets([]))
        .finally(() => setLoaded(true)),
    []
  )

  useEffect(() => {
    if (!enabled) return
    void refresh()
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") void refresh()
    }, TICKET_POLL_MS)
    return () => clearInterval(timer)
  }, [enabled, refresh])

  const onToggle = useCallback((next: boolean) => {
    setAgentExecutionFlag("gatewayAgentRouteTickets", next)
  }, [])

  const onManualRefresh = useCallback(() => {
    setRefreshing(true)
    void refresh().finally(() => setRefreshing(false))
  }, [refresh])

  const onRevoke = useCallback(
    async (ticketId: string) => {
      setRevokingId(ticketId)
      try {
        await gatewayRevokeRouteTicket(ticketId)
        setConfirmRevokeId(null)
        await refresh()
        toast.success(t("revoked"))
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e))
      } finally {
        setRevokingId(null)
      }
    },
    [refresh, t]
  )

  const nowMs = now.getTime()
  const filteredTickets = useMemo(() => {
    if (statusFilter === "all") return tickets
    return tickets.filter((ticket) => {
      const ended = Boolean(ticket.revoked) || ticket.expiresAtMs <= nowMs
      return statusFilter === "active" ? !ended : ended
    })
  }, [nowMs, statusFilter, tickets])

  return (
    <GatewayPanelStack>
      <GatewayPanelSection
        icon={<TicketIcon className="size-4" />}
        title={t("title")}
        description={t("description")}
        badge={t("experimentalBadge")}
        badgeVariant="outline"
      >
        <Alert>
          <AlertTriangleIcon />
          <AlertDescription>{t("routingWarning")}</AlertDescription>
        </Alert>

        <Field orientation="responsive">
          <FieldContent>
            <FieldLabel htmlFor="gw-route-tickets-enabled">{t("enableLabel")}</FieldLabel>
            <FieldDescription>{t("enableHelp")}</FieldDescription>
          </FieldContent>
          <Switch id="gw-route-tickets-enabled" checked={enabled} onCheckedChange={onToggle} />
        </Field>
      </GatewayPanelSection>

      <div>
        <MotionCollapse open={!enabled}>
          <SettingsEmptyState
            icon={<TicketIcon className="size-5" />}
            title={t("disabledTitle")}
            description={t("disabledDescription")}
          />
        </MotionCollapse>

        <MotionCollapse open={enabled}>
          <GatewayPanelSection
            title={t("activeHeading")}
            description={t("activeHelp")}
            badge={tickets.length > 0 ? String(tickets.length) : undefined}
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={refreshing}
                onClick={onManualRefresh}
                data-testid="gateway-tickets-refresh"
              >
                <RefreshCwIcon
                  className={cn("mr-1.5 size-3.5", refreshing && "animate-spin")}
                  aria-hidden
                />
                {t("refresh")}
              </Button>
            }
          >
            {loaded && tickets.length > 0 ? (
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                value={statusFilter}
                onValueChange={(value) => {
                  if (value) setStatusFilter(value as TicketFilter)
                }}
                aria-label={t("activeHeading")}
                data-testid="gateway-tickets-filter"
              >
                <ToggleGroupItem value="all">{t("filterAll")}</ToggleGroupItem>
                <ToggleGroupItem value="active">{t("filterActive")}</ToggleGroupItem>
                <ToggleGroupItem value="ended">{t("filterEnded")}</ToggleGroupItem>
              </ToggleGroup>
            ) : null}

            {!loaded ? (
              <div
                className="flex flex-col gap-2"
                data-testid="gateway-tickets-loading"
                aria-busy="true"
              >
                <Skeleton className="h-10" />
                <Skeleton className="h-10 w-2/3" />
              </div>
            ) : tickets.length === 0 ? (
              <div data-testid="gateway-tickets-empty">
                <SettingsEmptyState
                  icon={<TicketIcon className="size-5" />}
                  title={t("noneActive")}
                  className="py-6"
                />
              </div>
            ) : filteredTickets.length === 0 ? (
              <div data-testid="gateway-tickets-empty-filtered">
                <SettingsEmptyState
                  icon={<FilterXIcon className="size-5" />}
                  title={t("emptyFiltered")}
                  className="py-6"
                  action={
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setStatusFilter("all")}
                    >
                      {t("clearFilter")}
                    </Button>
                  }
                />
              </div>
            ) : (
              <ItemGroup className="gap-2" data-testid="gateway-tickets">
                {filteredTickets.map((ticket, index) => (
                  <MotionReveal key={ticket.ticketId} index={index}>
                    <TicketRow
                      ticket={ticket}
                      now={now}
                      expanded={expandedId === ticket.ticketId}
                      confirmingRevoke={confirmRevokeId === ticket.ticketId}
                      revoking={revokingId === ticket.ticketId}
                      onToggleExpanded={() =>
                        setExpandedId((cur) => (cur === ticket.ticketId ? null : ticket.ticketId))
                      }
                      onToggleRevoke={() =>
                        setConfirmRevokeId((cur) =>
                          cur === ticket.ticketId ? null : ticket.ticketId
                        )
                      }
                      onRevoke={() => void onRevoke(ticket.ticketId)}
                    />
                  </MotionReveal>
                ))}
              </ItemGroup>
            )}
          </GatewayPanelSection>
        </MotionCollapse>
      </div>
    </GatewayPanelStack>
  )
}

function TicketRow({
  ticket,
  now,
  expanded,
  confirmingRevoke,
  revoking,
  onToggleExpanded,
  onToggleRevoke,
  onRevoke,
}: {
  ticket: GatewayRouteTicket
  now: Date
  expanded: boolean
  confirmingRevoke: boolean
  revoking: boolean
  onToggleExpanded: () => void
  onToggleRevoke: () => void
  onRevoke: () => void
}) {
  const t = useTranslations("settings.gateway.tickets")
  const format = useFormatter()
  const revoked = Boolean(ticket.revoked)
  const operations = ticket.operations ?? LEGACY_TICKET_OPERATIONS
  const budget = ticket.budget
  const bindings = Object.entries(ticket.modelBindings)
  const detailId = `gw-ticket-detail-${ticket.ticketId}`
  const tokenRatio =
    budget?.maxTokens != null && budget.maxTokens > 0
      ? Math.min((budget.spentTokens ?? 0) / budget.maxTokens, 1)
      : null

  return (
    <Item
      role="listitem"
      size="sm"
      variant="muted"
      className={cn("items-start", revoked && "opacity-70")}
    >
      <ItemContent className="min-w-0 basis-56 gap-1.5">
        <ItemTitle className="w-full min-w-0 flex-wrap">
          <span className="truncate font-mono text-xs">{ticket.ticketId}</span>
          <Badge variant={revoked ? "destructive" : "secondary"} className="text-[10px]">
            {revoked ? t("statusRevoked") : ticket.credentialAffinity}
          </Badge>
        </ItemTitle>
        <ItemDescription className="line-clamp-none text-[11px]">
          {ticket.expiresAtMs <= now.getTime()
            ? t("ticketMetaExpired", {
                session: ticket.sessionId,
                candidates: ticket.candidates.length,
              })
            : t("ticketMeta", {
                session: ticket.sessionId,
                candidates: ticket.candidates.length,
                expires: format.relativeTime(new Date(ticket.expiresAtMs), now),
              })}
        </ItemDescription>
        {tokenRatio != null && budget?.maxTokens != null ? (
          <div
            className="flex max-w-xs flex-col gap-1"
            data-testid={`gateway-ticket-bar-${ticket.ticketId}`}
          >
            <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
              <span>
                {t("budgetTokens", {
                  spent: format.number(budget.spentTokens ?? 0),
                  max: format.number(budget.maxTokens),
                })}
              </span>
              <span>{Math.round(tokenRatio * 100)}%</span>
            </div>
            <Progress
              value={Math.round(tokenRatio * 100)}
              aria-label={t("detailBudget")}
              className={cn(
                "h-1.5",
                tokenRatio >= 1
                  ? "[&_[data-slot=progress-indicator]]:bg-destructive"
                  : tokenRatio >= BUDGET_WARN_RATIO &&
                      "[&_[data-slot=progress-indicator]]:bg-warning"
              )}
            />
          </div>
        ) : null}
      </ItemContent>
      <ItemActions className="max-w-full flex-wrap justify-end">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onToggleExpanded}
          aria-expanded={expanded}
          aria-controls={detailId}
        >
          <ChevronRightIcon
            className={cn(
              "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
              expanded && "rotate-90"
            )}
            aria-hidden
          />
          {t("details")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={confirmingRevoke ? "secondary" : "ghost"}
          disabled={revoked || revoking}
          onClick={onToggleRevoke}
          aria-expanded={confirmingRevoke}
          aria-label={t("revokeAria", { id: ticket.ticketId })}
        >
          {t("revoke")}
        </Button>
      </ItemActions>

      <div className="w-full basis-full">
        <MotionCollapse open={confirmingRevoke}>
          {confirmingRevoke ? (
            <Alert variant="destructive" className="mt-1">
              <AlertDescription className="flex w-full flex-col gap-2 @md/gateway-pane:flex-row @md/gateway-pane:items-center">
                <p className="flex-1">{t("revokeConfirm")}</p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={revoking}
                    onClick={onRevoke}
                  >
                    {revoking ? <Spinner className="size-3.5" aria-hidden /> : null}
                    {t("revokeConfirmAction")}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" onClick={onToggleRevoke}>
                    {t("cancel")}
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          ) : null}
        </MotionCollapse>

        <MotionCollapse open={expanded}>
          <dl
            id={detailId}
            className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-t pt-2 text-[11px]"
            data-testid={`gateway-ticket-detail-${ticket.ticketId}`}
          >
            <dt className="text-muted-foreground">{t("detailPolicy")}</dt>
            <dd className="truncate">{ticket.routePolicy}</dd>

            {ticket.parentSessionId ? (
              <>
                <dt className="text-muted-foreground">{t("detailParentSession")}</dt>
                <dd className="truncate font-mono">{ticket.parentSessionId}</dd>
              </>
            ) : null}

            <dt className="text-muted-foreground">{t("detailOperations")}</dt>
            <dd className="flex flex-wrap gap-1">
              {operations.map((operation) => (
                <Badge key={operation} variant="outline" className="font-mono text-[10px]">
                  {operation}
                </Badge>
              ))}
            </dd>

            <dt className="text-muted-foreground">{t("detailBudget")}</dt>
            <dd data-testid={`gateway-ticket-budget-${ticket.ticketId}`}>
              {budget &&
              (budget.maxTokens != null ||
                budget.maxRequests != null ||
                budget.maxRequestsPerMin != null) ? (
                <ul className="flex flex-col gap-0.5">
                  {budget.maxTokens != null ? (
                    <li>
                      {t("budgetTokens", {
                        spent: format.number(budget.spentTokens ?? 0),
                        max: format.number(budget.maxTokens),
                      })}
                    </li>
                  ) : null}
                  {budget.maxRequests != null ? (
                    <li>
                      {t("budgetRequests", {
                        spent: format.number(budget.spentRequests ?? 0),
                        max: format.number(budget.maxRequests),
                      })}
                    </li>
                  ) : null}
                  {budget.maxRequestsPerMin != null ? (
                    <li>{t("budgetRate", { max: budget.maxRequestsPerMin })}</li>
                  ) : null}
                </ul>
              ) : (
                t("budgetUnmetered")
              )}
            </dd>

            <dt className="text-muted-foreground">{t("detailCandidates")}</dt>
            <dd>
              <ol className="flex flex-col gap-0.5">
                {ticket.candidates.map((candidate, index) => (
                  <li
                    key={`${candidate.deploymentId}-${candidate.modelId}`}
                    className="truncate font-mono"
                  >
                    <span className="text-muted-foreground tabular-nums">{index + 1}. </span>
                    {candidate.deploymentId} · {candidate.modelId}
                  </li>
                ))}
              </ol>
            </dd>

            {bindings.length > 0 ? (
              <>
                <dt className="text-muted-foreground">{t("detailBindings")}</dt>
                <dd className="flex flex-col gap-0.5">
                  {bindings.map(([selector, model]) => (
                    <span key={selector} className="truncate font-mono">
                      {selector} → {model}
                    </span>
                  ))}
                </dd>
              </>
            ) : null}

            <dt className="text-muted-foreground">{t("detailAuthFailover")}</dt>
            <dd>{ticket.allowAuthFailover ? t("yes") : t("no")}</dd>

            <dt className="text-muted-foreground">{t("detailIssued")}</dt>
            <dd>
              <SinceTime date={new Date(ticket.issuedAtMs)} now={now} />
            </dd>

            {ticket.profileVersion != null ? (
              <>
                <dt className="text-muted-foreground">{t("detailProfileVersion")}</dt>
                <dd className="tabular-nums">{ticket.profileVersion}</dd>
              </>
            ) : null}

            <dt className="text-muted-foreground">{t("detailFingerprint")}</dt>
            <dd className="truncate font-mono">{ticket.executionFingerprint}</dd>
          </dl>
        </MotionCollapse>
      </div>
    </Item>
  )
}
