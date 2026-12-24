"use client"

/**
 * The island map: a work stage is an island, the members stand on the island
 * they are working on, and the runs this one came from and went to are docks
 * at the edge.
 */

import { memo, useMemo } from "react"
import { useTranslations } from "next-intl"
import {
  BaseEdge,
  type Edge,
  type EdgeProps,
  type EdgeTypes,
  type Node,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react"
import { AnchorIcon, ExternalLinkIcon, MegaphoneIcon } from "lucide-react"

import {
  APART_HEADING,
  arrangeMap,
  DOCK,
  ISLAND,
  layoutMembers,
  stageRoutes,
  type Point,
} from "@/lib/execution/atlas/layout"
import { recentLinks, type AtlasMemberState } from "@/lib/execution/atlas/model"
import { cn } from "@/lib/utils"
import { Anchors, AtlasCanvas, placedNode } from "./atlas-canvas"
import styles from "./atlas-map.module.css"
import { memberColor, initialOf, MEMBER_DOTS, TaskStateLabel } from "./atlas-tones"
import { isSelected, type AtlasViewProps } from "./atlas-view"
import { dockStatusLabel } from "./dock-status"
import { buildingFor, IslandArtwork } from "./island-artwork"

const AVATAR = 30

interface StageNodeData extends Record<string, unknown> {
  name: string
  state: React.ComponentProps<typeof TaskStateLabel>["state"]
  stateLabel: string
  progress?: string
  tokens?: string
  building: string
  selected: boolean
  dimmed: boolean
  label: string
  onSelect: () => void
}

const StageNode = memo(function StageNode({ data }: NodeProps<Node<StageNodeData>>) {
  return (
    <>
      <Anchors />
      <button
        type="button"
        onClick={data.onSelect}
        aria-pressed={data.selected}
        aria-label={data.label}
        className={cn(
          "nopan pointer-events-auto flex size-full cursor-pointer flex-col items-center rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring",
          data.dimmed && "opacity-35"
        )}
      >
        <svg
          viewBox="-88 -81 176 123"
          className={cn(styles.island, "w-[154px]")}
          aria-hidden="true"
        >
          <use href="#atlas-island" />
          <use href={`#${data.building}`} />
        </svg>
        <span
          className={cn(
            styles.label,
            // Wider than its island when the state needs it; islands stand further apart than that.
            "flex max-w-[204px] flex-col items-center rounded-lg px-2.5 py-1 text-xs leading-snug",
            data.selected && "ring-2 ring-ring"
          )}
        >
          <span className="max-w-full truncate text-[13px] font-medium">{data.name}</span>
          <span className="flex max-w-full items-center gap-1.5">
            <TaskStateLabel state={data.state} label={data.stateLabel} className="min-w-0" />
            {data.progress && (
              <span className="shrink-0 tabular-nums opacity-75">{data.progress}</span>
            )}
          </span>
          {data.tokens && <span className="tabular-nums opacity-75">{data.tokens}</span>}
        </span>
      </button>
    </>
  )
})

interface MemberNodeData extends Record<string, unknown> {
  name: string
  index: number
  state: AtlasMemberState
  selected: boolean
  dimmed: boolean
  label: string
  onSelect: () => void
}

const MemberNode = memo(function MemberNode({ data }: NodeProps<Node<MemberNodeData>>) {
  return (
    <>
      <Anchors />
      <button
        type="button"
        onClick={data.onSelect}
        aria-pressed={data.selected}
        aria-label={data.label}
        title={data.label}
        style={{ background: memberColor(data.index) }}
        className={cn(
          "nopan pointer-events-auto relative grid size-full cursor-pointer place-items-center rounded-full border-2 border-card text-xs font-semibold text-white shadow outline-none focus-visible:ring-2 focus-visible:ring-ring",
          data.selected && "ring-2 ring-ring",
          data.dimmed && "opacity-35"
        )}
      >
        {initialOf(data.name)}
        <span
          aria-hidden="true"
          className={cn(
            "absolute -right-1 -bottom-1 size-3 rounded-full border-2 border-card",
            MEMBER_DOTS[data.state]
          )}
        />
      </button>
    </>
  )
})

interface DockNodeData extends Record<string, unknown> {
  name: string
  status: string
  link: "request" | "notice" | "started"
  subject?: string
  selected: boolean
  label: string
  onSelect: () => void
}

const DOCK_ICONS = { request: ExternalLinkIcon, notice: MegaphoneIcon, started: AnchorIcon }

const DockNode = memo(function DockNode({ data }: NodeProps<Node<DockNodeData>>) {
  const Icon = DOCK_ICONS[data.link]
  return (
    <>
      <Anchors />
      <button
        type="button"
        onClick={data.onSelect}
        aria-pressed={data.selected}
        aria-label={data.label}
        className={cn(
          styles.label,
          "nopan pointer-events-auto flex size-full cursor-pointer flex-col justify-center rounded-lg border border-dashed border-current/30 px-2.5 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
          data.selected && "ring-2 ring-ring"
        )}
      >
        <span className="flex items-center gap-1 font-medium">
          <Icon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{data.name}</span>
        </span>
        {data.subject && <span className="truncate opacity-75">{data.subject}</span>}
        <span className="truncate opacity-75">{data.status}</span>
      </button>
    </>
  )
})

const ApartNode = memo(function ApartNode({ data }: NodeProps<Node<{ label: string }>>) {
  return (
    <span className={cn(styles.label, "rounded px-1.5 py-0.5 text-[11px] whitespace-nowrap")}>
      {data.label}
    </span>
  )
})

interface LineData extends Record<string, unknown> {
  from: Point
  to: Point
  /** How far the line stays from each centre. */
  gap: number
  look: "route" | "message" | "handoff"
  dimmed?: boolean
}

/** A gentle arc between two centres, stopping short of both. */
export function arcBetween({ from, to, gap }: Pick<LineData, "from" | "to" | "gap">): string {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.hypot(dx, dy) || 1
  const trim = Math.min(gap, length / 2.5)
  const start = { x: from.x + (dx / length) * trim, y: from.y + (dy / length) * trim }
  const end = { x: to.x - (dx / length) * trim, y: to.y - (dy / length) * trim }
  const bend = 0.12
  const middle = { x: (start.x + end.x) / 2 - dy * bend, y: (start.y + end.y) / 2 + dx * bend }
  return `M${start.x} ${start.y}Q${middle.x} ${middle.y} ${end.x} ${end.y}`
}

const LINE_COLORS = {
  route: "var(--atlas-route)",
  message: "var(--atlas-talk)",
  handoff: "var(--atlas-talk)",
} as const

function Line({ id, data, markerEnd }: EdgeProps<Edge<LineData>>) {
  if (!data) return null
  return (
    <BaseEdge
      id={id}
      path={arcBetween(data)}
      markerEnd={markerEnd}
      className={cn(data.look !== "route" && styles.talk)}
      style={{
        stroke: LINE_COLORS[data.look],
        strokeWidth: data.look === "route" ? 1.6 : 2.4,
        opacity: data.dimmed ? 0.25 : 1,
      }}
    />
  )
}

const NODE_TYPES: NodeTypes = {
  stage: StageNode,
  member: MemberNode,
  dock: DockNode,
  apart: ApartNode,
}
const EDGE_TYPES: EdgeTypes = { line: Line }

const line = (id: string, source: string, target: string, data: LineData): Edge<LineData> => ({
  id,
  source,
  target,
  type: "line",
  data,
  markerEnd: { type: "arrowclosed" as never, color: LINE_COLORS[data.look], width: 14, height: 14 },
  zIndex: data.look === "route" ? 0 : 5,
})

export default function AtlasMap({
  atlas,
  frame,
  text,
  selection,
  onSelect,
  kept,
  showTokens,
  width,
  height,
  wheelZooms,
}: AtlasViewProps & { width: number; height: number; wheelZooms: boolean }) {
  const t = useTranslations("runAtlas")
  const { docks } = atlas.source

  const routes = useMemo(() => stageRoutes(atlas, frame), [atlas, frame])
  const {
    key,
    islands,
    docks: quays,
  } = useMemo(() => arrangeMap(atlas, routes, { width, height }), [atlas, routes, width, height])

  const nodes = useMemo(() => {
    const places = layoutMembers(frame, islands, quays)
    const rosterIndex = new Map(atlas.members.map((member, index) => [member.id, index]))
    const stages = frame.stages.map((stage, index) => {
      const name = text.stage(stage)
      const stateLabel = stage.total === 0 ? t("stageNotYet") : text.taskState(stage.state)
      const progress = t("stageProgress", { done: stage.done, total: stage.total })
      return placedNode<StageNodeData>({
        id: stage.id,
        type: "stage",
        position: islands.get(stage.id)!,
        ...ISLAND,
        data: {
          name,
          state: stage.state,
          stateLabel,
          ...(stage.total > 0
            ? { progress: t("stageCount", { done: stage.done, total: stage.total }) }
            : {}),
          ...(showTokens ? { tokens: text.tokens(stage) } : {}),
          building: buildingFor(index, frame.stages.length),
          selected: isSelected(selection, "stage", stage.id),
          dimmed: kept !== undefined && !stage.taskIds.some((id) => kept.has(id)),
          label: t("stageLabel", { stage: name, state: stateLabel, progress }),
          onSelect: () => onSelect({ kind: "stage", id: stage.id }),
        },
      })
    })
    const members = frame.members.flatMap((member) => {
      const position = places.get(member.id)
      if (!position) return []
      const state = t(`memberState.${member.state}`)
      return [
        placedNode<MemberNodeData>({
          id: `member:${member.id}`,
          type: "member",
          position,
          width: AVATAR,
          height: AVATAR,
          zIndex: 10,
          data: {
            name: member.name,
            index: rosterIndex.get(member.id) ?? 0,
            state: member.state,
            selected: isSelected(selection, "member", member.id),
            dimmed: kept !== undefined && !(member.taskId && kept.has(member.taskId)),
            label: member.taskId
              ? t("memberLabelTask", { member: member.name, state, task: text.task(member.taskId) })
              : t("memberLabel", { member: member.name, state }),
            onSelect: () => onSelect({ kind: "member", id: member.id }),
          },
        }),
      ]
    })
    const quayNodes = docks.map((dock) => {
      const status = dockStatusLabel(t, dock)
      return placedNode<DockNodeData>({
        id: `dock:${dock.id}`,
        type: "dock",
        position: quays.get(dock.id)!,
        ...DOCK,
        data: {
          name: dock.name,
          status,
          link: dock.link,
          ...(dock.subject ? { subject: dock.subject } : {}),
          selected: isSelected(selection, "dock", dock.id),
          label: t(`dockLabel.${dock.side}`, { name: dock.name, status }),
          onSelect: () => onSelect({ kind: "dock", id: dock.id }),
        },
      })
    })
    const apart = frame.members.find((member) => !member.stageId)
    const first = apart && places.get(apart.id)
    const heading = first && [
      placedNode({
        id: "apart",
        type: "apart",
        position: { x: first.x, y: first.y - 24 },
        ...APART_HEADING,
        data: { label: t("withoutTask") },
      }),
    ]
    return { all: [...stages, ...quayNodes, ...(heading ?? []), ...members], places }
  }, [atlas, frame, islands, quays, docks, text, t, showTokens, selection, onSelect, kept])

  const edges = useMemo(() => {
    const centre = (id: string): Point => {
      const { x, y } = islands.get(id)!
      return { x: x + ISLAND.width / 2, y: y + 66 }
    }
    const lines: Edge<LineData>[] = routes.map(({ from, to }) =>
      line(`route:${from}:${to}`, from, to, {
        from: centre(from),
        to: centre(to),
        gap: 74,
        look: "route",
        dimmed: kept !== undefined,
      })
    )
    const ends = frame.stages.filter((stage) => stage.total > 0)
    for (const dock of docks) {
      const quay = quays.get(dock.id)!
      const at = { x: quay.x + DOCK.width / 2, y: quay.y + DOCK.height / 2 }
      const stage = dock.side === "upstream" ? ends.at(0) : ends.at(-1)
      if (!stage) continue
      const [from, to, source, target] =
        dock.side === "upstream"
          ? [at, centre(stage.id), `dock:${dock.id}`, stage.id]
          : [centre(stage.id), at, stage.id, `dock:${dock.id}`]
      lines.push(
        line(`dock:${dock.id}`, source, target, { from, to, gap: 80, look: "route", dimmed: true })
      )
    }
    for (const link of recentLinks(frame, atlas)) {
      const from = nodes.places.get(link.fromId)
      const to = nodes.places.get(link.toId)
      if (!from || !to) continue
      const middle = ({ x, y }: Point) => ({ x: x + AVATAR / 2, y: y + AVATAR / 2 })
      lines.push(
        line(`link:${link.id}`, `member:${link.fromId}`, `member:${link.toId}`, {
          from: middle(from),
          to: middle(to),
          gap: 20,
          look: link.kind,
        })
      )
    }
    return lines
  }, [atlas, frame, routes, islands, quays, docks, nodes, kept])

  return (
    <div className="relative size-full" data-testid="atlas-map">
      <IslandArtwork />
      <AtlasCanvas
        label={t("views.map")}
        className={styles.sea}
        nodes={nodes.all}
        edges={edges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        fitKey={`${key}:${atlas.stages.length}:${docks.length}`}
        wheelZooms={wheelZooms}
      />
    </div>
  )
}
