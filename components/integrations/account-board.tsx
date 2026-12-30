"use client"

import { Fragment, useCallback, useEffect, useRef, useState } from "react"
import {
  CirclePauseIcon,
  CirclePlayIcon,
  EllipsisIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react"
import { useNow, useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useIsomorphicLayoutEffect } from "@/hooks/use-isomorphic-layout-effect"
import type {
  IntegrationAccountGroup,
  IntegrationAccountLane,
} from "@/lib/integrations/account-groups"
import { GITHUB_APP_PROVIDER_ID } from "@/lib/integrations/github-account"
import { githubHostOfConnection } from "@/lib/integrations/github-connection"
import { cn } from "@/lib/utils"

import { AccountAvatar } from "./account-avatar"
import styles from "./account-board.module.css"
import { ConditionMark, useConditionText, type ShownCondition } from "./account-condition"
import { routeWires, STACK_BELOW, type Box, type Wire } from "./account-wires"
import { TokenCard, TokenConsumers, type TokenCardActions } from "./token-card"

export interface AccountBoardActions {
  /** Asks the service about the account; absent while there is nothing to ask. */
  check?: () => void
  addToken?: () => void
  token: (lane: IntegrationAccountLane) => TokenCardActions | undefined
  togglePaused: () => void
  remove: () => void
}

export interface AccountBoardProps {
  group: IntegrationAccountGroup
  condition: ShownCondition
  lanes: IntegrationAccountLane[]
  icon?: string
  /** Tokens GitHub is being asked about right now, by lane id. */
  asking: ReadonlySet<string>
  /** Absent where accounts can only be looked at. */
  actions?: AccountBoardActions
}

/** Accounts whose cables were drawn in once; coming back to one shows it as it is. */
const drawnAccounts = new Set<string>()

export function AccountBoard({
  group,
  condition,
  lanes,
  icon,
  asking,
  actions,
}: AccountBoardProps) {
  const t = useTranslations("integrations.board")
  const conditionText = useConditionText()(condition, group)
  const { account, connection } = group
  const [open, setOpen] = useState<string>()
  const [pointed, setPointed] = useState<string>()
  const { board, stacked, wires } = useWires(lanes, asking)
  const [drawIn] = useState(() => !drawnAccounts.has(group.id))
  useEffect(() => void drawnAccounts.add(group.id), [group.id])
  // Tokens that were here when the board opened do not arrive.
  const [present, setPresent] = useState(() => new Set(lanes.map(({ id }) => id)))
  useEffect(() => {
    const timer = setTimeout(() => setPresent(new Set(lanes.map(({ id }) => id))), 600)
    return () => clearTimeout(timer)
  }, [lanes])

  // The card that had the focus is gone; stay on the board.
  const addButton = useRef<HTMLButtonElement>(null)
  const laneCount = useRef(lanes.length)
  useEffect(() => {
    const removed = lanes.length < laneCount.current
    laneCount.current = lanes.length
    if (removed && document.activeElement === document.body) addButton.current?.focus()
  }, [lanes])

  const facts = [
    ...(connection ? [new URL(githubHostOfConnection(connection).webBaseUrl).host] : []),
    ...(account.providerId === GITHUB_APP_PROVIDER_ID
      ? [t("installationId", { id: account.remoteAccountId })]
      : connection
        ? [t("userId", { id: connection.principalId })]
        : []),
  ]

  return (
    <section
      ref={board}
      data-stacked={stacked}
      aria-label={t("label", { account: account.label })}
      className={styles.board}
    >
      <svg aria-hidden className={styles.wires}>
        {wires.map(({ key, laneId, look, d, cutAt }) => (
          <Fragment key={key}>
            <path
              className={styles.wire}
              d={d}
              data-look={look}
              data-hot={(open ?? pointed) === laneId}
              data-draw={(drawIn || !present.has(laneId)) && look === "live"}
              // The drawing-in counts in shares of the cable, not in pixels.
              pathLength={look === "live" ? 1 : undefined}
            />
            {cutAt && (
              <g transform={`translate(${cutAt.x} ${cutAt.y})`}>
                <g className={styles.cut}>
                  <path d="M-3.6 -3.6L3.6 3.6M3.6 -3.6L-3.6 3.6" />
                </g>
              </g>
            )}
          </Fragment>
        ))}
      </svg>
      {wires.map(
        ({ key, laneId, part, d }) =>
          part === "in" &&
          asking.has(laneId) && (
            <span
              key={key}
              aria-hidden
              className={styles.pulse}
              style={{ offsetPath: `path("${d}")` }}
            />
          )
      )}
      <div className={styles.account}>
        <span data-account className="relative block shrink-0">
          <AccountAvatar group={group} icon={icon} size={stacked ? 52 : 64} badge />
          {condition.kind === "waiting" && <WaitRing until={condition.until} />}
        </span>
        <div className="min-w-0">
          <h2 className="text-xl leading-snug font-semibold tracking-tight [overflow-wrap:anywhere]">
            {account.label}
          </h2>
          {facts.map((fact) => (
            <p key={fact} className="text-[13px] leading-relaxed text-muted-foreground">
              {fact}
            </p>
          ))}
        </div>
        <div className={cn(styles.controls, "grid gap-3")}>
          <ConditionMark condition={condition} text={conditionText} className="text-[13px]">
            {condition.kind === "waiting" ? <WaitLeft until={condition.until} /> : undefined}
          </ConditionMark>
          {actions && condition.kind !== "removing" && (
            <div className="flex flex-wrap gap-1.5">
              {actions.check && (
                <Button
                  size="sm"
                  variant="outline"
                  className="bg-card"
                  disabled={condition.kind === "waiting"}
                  // Disabling it for the second it takes would lose the focus.
                  aria-disabled={asking.size > 0 || undefined}
                  aria-label={t("checkTarget", { account: account.label })}
                  onClick={() => !asking.size && actions.check?.()}
                >
                  <RefreshCwIcon aria-hidden className={asking.size ? "animate-spin" : undefined} />
                  {t("check")}
                </Button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon-sm"
                    variant="outline"
                    className="bg-card"
                    aria-label={t("more", { account: account.label })}
                  >
                    <EllipsisIcon aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem onSelect={actions.togglePaused}>
                    {condition.kind === "paused" ? (
                      <CirclePlayIcon aria-hidden />
                    ) : (
                      <CirclePauseIcon aria-hidden />
                    )}
                    {t(condition.kind === "paused" ? "resume" : "pause")}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <RemoveItem onSelect={actions.remove} />
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}
        </div>
      </div>
      <div className={styles.lanes}>
        {lanes.map((lane) => (
          <div
            key={lane.id}
            data-lane={lane.id}
            data-state={asking.has(lane.id) ? "checking" : lane.state}
            className={styles.lane}
            onPointerEnter={() => setPointed(lane.id)}
            onPointerLeave={() => setPointed(undefined)}
          >
            <TokenCard
              group={group}
              lane={lane}
              open={open === lane.id}
              onOpenChange={(next) => setOpen(next ? lane.id : undefined)}
              asking={asking.has(lane.id)}
              actions={condition.kind === "removing" ? undefined : actions?.token(lane)}
              arriving={!present.has(lane.id)}
            />
            <TokenConsumers lane={lane} />
          </div>
        ))}
        {actions?.addToken && condition.kind !== "removing" && (
          <button
            ref={addButton}
            type="button"
            onClick={actions.addToken}
            className={cn(
              styles.add,
              "group flex min-h-[2.875rem] items-center gap-2 rounded-xl border-[1.5px] border-dashed border-foreground/20 px-3.5 text-left text-sm text-muted-foreground transition-colors hover:border-foreground/40 hover:bg-card/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            )}
          >
            <PlusIcon
              aria-hidden
              className="size-4 shrink-0 transition-transform duration-(--duration-spring-pop) ease-spring-pop group-hover:rotate-90"
            />
            {t(lanes.length ? "addToken" : "addFirstToken")}
          </button>
        )}
      </div>
    </section>
  )
}

function RemoveItem({ onSelect }: { onSelect: () => void }) {
  const t = useTranslations("integrations.accounts.removal")
  return (
    <DropdownMenuItem variant="destructive" onSelect={onSelect}>
      <Trash2Icon aria-hidden />
      {t("confirm")}
    </DropdownMenuItem>
  )
}

const clock = (ms: number) => {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60)]
  const two = (value: number) => String(value).padStart(2, "0")
  return `${hours ? `${hours}:${two(minutes)}` : minutes}:${two(seconds % 60)}`
}

/** Counts down for the eye only; the notice says until when in words. */
function WaitLeft({ until }: { until: number }) {
  const t = useTranslations("integrations.board")
  const now = useNow({ updateInterval: 1_000 }).getTime()
  return (
    <span className="tabular-nums" aria-live="off">
      {t("waitLeft", { time: clock(until - now) })}
    </span>
  )
}

function WaitRing({ until }: { until: number }) {
  const now = useNow({ updateInterval: 1_000 }).getTime()
  const [start] = useState(now)
  const length = 2 * Math.PI * 47
  const left = Math.min(1, Math.max(0, (until - now) / Math.max(1, until - start)))
  return (
    <svg aria-hidden viewBox="0 0 100 100" className={styles.ring}>
      <circle cx="50" cy="50" r="47" />
      <circle
        cx="50"
        cy="50"
        r="47"
        strokeDasharray={length}
        strokeDashoffset={length * (1 - left)}
      />
    </svg>
  )
}

/** Routes the cables between the cards as they stand, and again while anything on the board moves. */
function useWires(lanes: IntegrationAccountLane[], asking: ReadonlySet<string>) {
  const [node, setNode] = useState<HTMLElement | null>(null)
  const [stacked, setStacked] = useState(false)
  const [wires, setWires] = useState<Wire[]>([])
  const drawn = useRef("")

  const measure = useCallback(() => {
    if (!node) return
    const origin = node.getBoundingClientRect()
    if (!origin.width) return
    const narrow = origin.width < STACK_BELOW
    setStacked(narrow)
    const boxOf = (element: Element): Box => {
      const { left, top, width, height } = element.getBoundingClientRect()
      return { x: left - origin.left, y: top - origin.top, width, height }
    }
    const account = node.querySelector("[data-account]")
    if (!account) return
    const next = routeWires(
      boxOf(account),
      lanes.flatMap((lane) => {
        const element = node.querySelector(`[data-lane="${CSS.escape(lane.id)}"]`)
        const token = element?.querySelector("[data-token]")
        if (!element || !token) return []
        return [
          {
            id: lane.id,
            state: asking.has(lane.id) ? ("checking" as const) : lane.state,
            token: boxOf(token),
            uses: [...element.querySelectorAll<HTMLElement>("[data-use]")].map((use) => ({
              id: use.dataset.use!,
              box: boxOf(use),
            })),
          },
        ]
      }),
      narrow
    )
    const signature = JSON.stringify(next)
    if (signature === drawn.current) return
    drawn.current = signature
    setWires(next)
  }, [node, lanes, asking])

  // Once for new content, once more after the layout switched between wide and stacked.
  useIsomorphicLayoutEffect(measure, [measure, stacked])
  useEffect(() => {
    if (!node || typeof ResizeObserver === "undefined") return
    // A card that folds open moves the ones below it, frame by frame.
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    for (const card of node.querySelectorAll("[data-token], [data-use]")) observer.observe(card)
    return () => observer.disconnect()
  }, [node, measure])

  return { board: setNode, stacked, wires }
}
