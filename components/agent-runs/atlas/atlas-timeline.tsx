"use client"

/**
 * Who worked when: a lane per member with every attempt, what waited for a
 * person above them, and messages and handoffs as lines between lanes.
 */

import { useMemo, useState } from "react"
import { useNow, useTranslations } from "next-intl"
import { ZoomInIcon, ZoomOutIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { layoutTimeline, type TimelineLane } from "@/lib/execution/atlas/layout"
import { usageOf, type AtlasSpan } from "@/lib/execution/atlas/model"
import { cn } from "@/lib/utils"
import { MemberAvatar, memberColor } from "./atlas-tones"
import { isSelected, type AtlasViewProps } from "./atlas-view"

const ROW = 24
const LANE_PADDING = 8
const HOST_LANE = 30
/** Lines drawn between lanes; the rest are still in the list of what happened. */
const LINES = 200
const MAX_SCALE = 16

/** Lanes one under another, as tall as the rows they hold. */
function stackLanes(
  lanes: readonly TimelineLane[]
): (TimelineLane & { top: number; height: number })[] {
  const placed: (TimelineLane & { top: number; height: number })[] = []
  for (const lane of lanes) {
    const above = placed.at(-1)
    placed.push({
      ...lane,
      top: above ? above.top + above.height : HOST_LANE,
      height: lane.rows.length * ROW + LANE_PADDING * 2,
    })
  }
  return placed
}

export default function AtlasTimeline({
  atlas,
  frame,
  text,
  selection,
  onSelect,
  kept,
  showTokens,
}: AtlasViewProps) {
  const t = useTranslations("runAtlas")
  const [scale, setScale] = useState(1)
  const running = frame.live && atlas.source.run.completedAt === undefined
  const now = useNow({ updateInterval: running ? 5_000 : 3_600_000 }).getTime()

  const start = atlas.startedAt
  const end = Math.max(start + 1_000, running ? Math.max(atlas.endedAt, now) : atlas.endedAt)
  const until = frame.live ? end : frame.at
  const at = (moment: number) => ((Math.min(moment, end) - start) / (end - start)) * 100

  const lanes = useMemo(() => stackLanes(layoutTimeline(frame)), [frame])
  const height = (lanes.at(-1)?.top ?? 0) + (lanes.at(-1)?.height ?? HOST_LANE)
  const centre = new Map(lanes.map((lane) => [lane.memberId, lane.top + lane.height / 2]))
  const roster = new Map(atlas.members.map((member, index) => [member.id, { member, index }]))

  const lines = [
    ...frame.messages.flatMap(({ id, at: moment, fromId, toId }) =>
      toId ? [{ id, moment, fromId, toId, handoff: false }] : []
    ),
    ...frame.handoffs.map(({ id, at: moment, fromId, toId }) => ({
      id,
      moment,
      fromId,
      toId,
      handoff: true,
    })),
  ]
    .filter((line) => centre.has(line.fromId) && centre.has(line.toId))
    .sort((a, b) => a.moment - b.moment)
    .slice(-LINES)
  const controls = atlas.happenings.slice(0, frame.happened).filter((it) => it.kind === "control")
  const ticks = Array.from({ length: scale * 4 + 1 }, (_, index) => index / (scale * 4))

  if (lanes.length === 0)
    return (
      <p className="grid size-full place-items-center p-4 text-center text-sm text-muted-foreground">
        {t("timelineEmpty")}
      </p>
    )

  return (
    <div className="flex size-full flex-col" data-testid="atlas-timeline">
      <div className="flex justify-end gap-1 border-b px-2 py-1">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t("zoomOut")}
          title={t("zoomOut")}
          disabled={scale === 1}
          onClick={() => setScale(scale / 2)}
        >
          <ZoomOutIcon aria-hidden="true" />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t("zoomIn")}
          title={t("zoomIn")}
          disabled={scale === MAX_SCALE}
          onClick={() => setScale(scale * 2)}
        >
          <ZoomInIcon aria-hidden="true" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="relative flex min-w-full" style={{ width: `${scale * 100}%` }}>
          <div className="sticky left-0 z-20 w-24 shrink-0 border-r bg-card">
            <div
              className="truncate px-2 text-xs text-muted-foreground"
              style={{ height: HOST_LANE, lineHeight: `${HOST_LANE}px` }}
            >
              {t("hostLane")}
            </div>
            {lanes.map((lane) => {
              const { member, index } = roster.get(lane.memberId)!
              return (
                <button
                  key={lane.memberId}
                  type="button"
                  onClick={() => onSelect({ kind: "member", id: member.id })}
                  aria-pressed={isSelected(selection, "member", member.id)}
                  className="flex w-full items-center gap-1.5 border-t px-2 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-accent"
                  style={{ height: lane.height }}
                >
                  <MemberAvatar name={member.name} index={index} size={20} />
                  <span className="truncate">{member.name}</span>
                </button>
              )
            })}
          </div>

          <div className="relative mx-2 flex-1" style={{ height }}>
            {ticks.map((tick) => (
              <span
                key={tick}
                aria-hidden="true"
                className="absolute inset-y-0 border-l border-border/60"
                style={{ left: `${tick * 100}%` }}
              />
            ))}
            {lanes.map((lane) => (
              <span
                key={lane.memberId}
                aria-hidden="true"
                className="absolute inset-x-0 border-t"
                style={{ top: lane.top }}
              />
            ))}

            {frame.approvals.map((approval) => {
              const answered = approval.resolvedAt !== undefined && approval.resolvedAt <= until
              const label = t(answered ? "approvalSpan" : "approvalSpanOpen", {
                from: text.clock(approval.createdAt),
                to: text.clock(answered ? approval.resolvedAt! : until),
              })
              return (
                <span
                  key={approval.id}
                  role="img"
                  aria-label={label}
                  title={label}
                  className="absolute top-1.5 h-4 min-w-1.5 rounded-sm border border-warning bg-warning/30"
                  style={{
                    left: `${at(approval.createdAt)}%`,
                    width: `${at(answered ? approval.resolvedAt! : until) - at(approval.createdAt)}%`,
                  }}
                />
              )
            })}
            {controls.map((control) => {
              const label = `${text.clock(control.at)} ${text.happening(control)}`
              return (
                <span
                  key={control.id}
                  role="img"
                  aria-label={label}
                  title={label}
                  className="absolute top-2.5 size-2 -translate-x-1/2 rotate-45 bg-foreground/60"
                  style={{ left: `${at(control.at)}%` }}
                />
              )
            })}

            {lanes.map((lane) =>
              lane.rows.map((row, rowIndex) =>
                row.map((span) => (
                  <Span
                    key={span.id}
                    span={span}
                    top={lane.top + LANE_PADDING + rowIndex * ROW}
                    left={at(span.queuedAt)}
                    startedAt={at(span.startedAt ?? span.endedAt ?? until)}
                    right={at(span.endedAt ?? until)}
                    color={memberColor(roster.get(lane.memberId)!.index)}
                    selected={isSelected(selection, "task", span.taskId)}
                    dimmed={kept !== undefined && !kept.has(span.taskId)}
                    title={text.task(span.taskId)}
                    label={t(`span.${span.outcome ?? (span.startedAt ? "running" : "queued")}`, {
                      task: text.task(span.taskId),
                      number: span.number,
                      from: text.clock(span.startedAt ?? span.queuedAt),
                      to: text.clock(span.endedAt ?? until),
                    })}
                    tokens={
                      showTokens && span.endedAt !== undefined
                        ? text.tokens(usageOf([span]))
                        : undefined
                    }
                    onSelect={() => onSelect({ kind: "task", id: span.taskId })}
                  />
                ))
              )
            )}

            <svg
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-10 size-full overflow-visible"
            >
              {lines.map(({ id, moment, fromId, toId, handoff }) => {
                const x = `${at(moment)}%`
                const color = handoff ? "var(--info)" : "var(--muted-foreground)"
                return (
                  <g key={id} stroke={color} fill={color} opacity={handoff ? 1 : 0.7}>
                    <line
                      x1={x}
                      x2={x}
                      y1={centre.get(fromId)}
                      y2={centre.get(toId)}
                      strokeWidth={handoff ? 2 : 1}
                      strokeDasharray={handoff ? undefined : "3 3"}
                    />
                    <circle cx={x} cy={centre.get(toId)} r={handoff ? 4 : 2.5} />
                  </g>
                )
              })}
            </svg>

            {!frame.live && (
              <span
                aria-hidden="true"
                className="absolute inset-y-0 z-20 w-0.5 bg-primary"
                style={{ left: `${at(frame.at)}%` }}
              />
            )}
          </div>
        </div>
      </div>
      <div className="flex justify-between border-t px-2 py-1 pl-26 text-xs text-muted-foreground tabular-nums">
        <time dateTime={new Date(start).toISOString()}>{text.clock(start)}</time>
        <time dateTime={new Date(end).toISOString()}>{text.clock(end)}</time>
      </div>
    </div>
  )
}

function Span({
  span,
  top,
  left,
  startedAt,
  right,
  color,
  selected,
  dimmed,
  title,
  label,
  tokens,
  onSelect,
}: {
  span: AtlasSpan
  top: number
  left: number
  startedAt: number
  right: number
  color: string
  selected: boolean
  dimmed: boolean
  title: string
  label: string
  tokens?: string
  onSelect: () => void
}) {
  const failed = span.outcome === "failed"
  return (
    <>
      {startedAt > left && (
        <span
          aria-hidden="true"
          className={cn(
            "absolute rounded-l-sm border border-r-0 border-dashed",
            dimmed && "opacity-30"
          )}
          style={{
            top: top + 3,
            height: ROW - 10,
            left: `${left}%`,
            width: `${startedAt - left}%`,
            borderColor: color,
          }}
        />
      )}
      {span.startedAt !== undefined && (
        <button
          type="button"
          onClick={onSelect}
          aria-pressed={selected}
          aria-label={tokens ? `${label} · ${tokens}` : label}
          title={tokens ? `${label} · ${tokens}` : label}
          className={cn(
            "absolute min-w-1.5 cursor-pointer truncate rounded-sm px-1 text-left text-[11px] text-white outline-none focus-visible:ring-2 focus-visible:ring-ring",
            selected && "ring-2 ring-ring",
            dimmed && "opacity-30",
            failed && "border-2 border-destructive",
            span.endedAt === undefined && "rounded-r-none border-r-2 border-r-info"
          )}
          style={{
            top,
            height: ROW - 4,
            lineHeight: `${failed ? ROW - 8 : ROW - 4}px`,
            left: `${startedAt}%`,
            width: `${right - startedAt}%`,
            background: color,
          }}
        >
          {title}
          {tokens && <span className="opacity-80"> · {tokens}</span>}
        </button>
      )}
    </>
  )
}
