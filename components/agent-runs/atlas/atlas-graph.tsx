"use client"

/** Which task waits for which, laid out in the order of the work. */

import { memo, useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import type { Edge, Node, NodeProps, NodeTypes } from "@xyflow/react"

import { Skeleton } from "@/components/ui/skeleton"
import {
  directionFor,
  graphKey,
  layoutTasks,
  TASK_CARD,
  type GraphDirection,
  type GraphLayouts,
} from "@/lib/execution/atlas/graph-layout"
import { relatedTasks, settledBranches, type AtlasTaskState } from "@/lib/execution/atlas/model"
import { cn } from "@/lib/utils"
import { Anchors, AtlasCanvas, placedNode } from "./atlas-canvas"
import { MemberAvatar, TaskStateLabel, taskTone } from "./atlas-tones"
import { isSelected, type AtlasViewProps } from "./atlas-view"

/** Above this many tasks, finished branches start folded. */
const FOLD_ABOVE = 40

interface TaskNodeData extends Record<string, unknown> {
  title: string
  state: AtlasTaskState
  stateLabel: string
  owner?: { name: string; index: number }
  tokens?: string
  direction: GraphDirection
  selected: boolean
  dimmed: boolean
  label: string
  onSelect: () => void
}

const TaskNode = memo(function TaskNode({ data }: NodeProps<Node<TaskNodeData>>) {
  return (
    <>
      <Anchors down={data.direction === "DOWN"} />
      <button
        type="button"
        onClick={data.onSelect}
        aria-pressed={data.selected}
        aria-label={data.label}
        className={cn(
          "nopan pointer-events-auto flex size-full cursor-pointer flex-col justify-between rounded-lg border border-l-4 bg-card px-2.5 py-1.5 text-left text-xs shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring",
          taskTone(data.state).bar,
          data.selected && "ring-2 ring-ring",
          data.dimmed && "opacity-35"
        )}
      >
        <span className="line-clamp-2 font-medium">{data.title}</span>
        <span className="flex items-center justify-between gap-2">
          <TaskStateLabel state={data.state} label={data.stateLabel} className="min-w-0" />
          <span className="flex shrink-0 items-center gap-1.5">
            {data.tokens && (
              <span className="text-muted-foreground tabular-nums">{data.tokens}</span>
            )}
            {data.owner && <MemberAvatar {...data.owner} size={18} />}
          </span>
        </span>
      </button>
    </>
  )
})

const NODE_TYPES: NodeTypes = { task: TaskNode }

export default function AtlasGraph({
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
  const [folded, setFolded] = useState<boolean>()
  const settled = useMemo(() => settledBranches(frame), [frame])
  const fold = folded ?? frame.tasks.length > FOLD_ABOVE
  const hidden = fold ? settled : undefined

  // The layout covers every task the run ever had, so a replay moves nothing;
  // folding is a different picture and is laid out as one.
  const drawn = hidden ? atlas.tasks.filter((task) => !hidden.has(task.id)) : atlas.tasks
  const key = graphKey(drawn)
  const [layout, setLayout] = useState<{ key: string; ways: GraphLayouts }>()
  useEffect(() => {
    let current = true
    void layoutTasks(drawn).then((ways) => {
      if (current) setLayout({ key, ways })
    })
    return () => {
      current = false
    }
    // The key says everything the layout depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  const direction = useMemo(
    () => (layout ? directionFor(layout.ways, { width, height }) : "RIGHT"),
    [layout, width, height]
  )
  const nodes = useMemo(() => {
    const members = new Map(atlas.members.map((member, index) => [member.id, { member, index }]))
    const related = selection?.kind === "task" ? relatedTasks(frame, selection.id) : undefined
    return frame.tasks.flatMap((task) => {
      const position = layout?.ways[direction].get(task.id)
      if (!position || hidden?.has(task.id)) return []
      const owner = task.ownerId ? members.get(task.ownerId) : undefined
      const stateLabel = text.taskState(task.state)
      return [
        placedNode<TaskNodeData>({
          id: task.id,
          type: "task",
          position,
          ...TASK_CARD,
          down: direction === "DOWN",
          data: {
            direction,
            title: task.title,
            state: task.state,
            stateLabel,
            ...(owner ? { owner: { name: owner.member.name, index: owner.index } } : {}),
            ...(showTokens ? { tokens: text.tokens(task) } : {}),
            selected: isSelected(selection, "task", task.id),
            dimmed: (kept && !kept.has(task.id)) || (related && !related.has(task.id)) || false,
            label: t("taskLabel", {
              task: task.title,
              state: stateLabel,
              member: owner?.member.name ?? t("nobody"),
            }),
            onSelect: () => onSelect({ kind: "task", id: task.id }),
          },
        }),
      ]
    })
  }, [atlas, frame, layout, direction, hidden, text, t, showTokens, selection, onSelect, kept])

  const edges = useMemo(() => {
    const shown = new Map(nodes.map((node) => [node.id, node.data.dimmed]))
    return frame.tasks.flatMap((task) =>
      task.dependencies
        .filter((id) => shown.has(id) && shown.has(task.id))
        .map((id): Edge => {
          const waiting = task.waitingFor.includes(id)
          const color = waiting ? "var(--warning)" : "var(--muted-foreground)"
          return {
            id: `${id}→${task.id}`,
            source: id,
            target: task.id,
            markerEnd: { type: "arrowclosed" as never, color, width: 14, height: 14 },
            style: {
              stroke: color,
              strokeWidth: waiting ? 2 : 1.4,
              opacity: shown.get(id) || shown.get(task.id) ? 0.25 : 1,
            },
          }
        })
    )
  }, [frame, nodes])

  if (!layout)
    return <Skeleton className="size-full rounded-none" data-testid="atlas-graph-loading" />
  return (
    <div className="relative size-full bg-muted/40" data-testid="atlas-graph">
      <AtlasCanvas
        label={t("views.graph")}
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        fitKey={`${direction}:${layout.key}`}
        wheelZooms={wheelZooms}
      />
      {settled.size > 0 && (
        <button
          type="button"
          aria-pressed={fold}
          onClick={() => setFolded(!fold)}
          className="absolute top-2 left-2 z-10 rounded-full border bg-card px-2.5 py-1 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:text-foreground"
        >
          {fold ? t("unfoldDone", { count: settled.size }) : t("foldDone", { count: settled.size })}
        </button>
      )}
    </div>
  )
}
