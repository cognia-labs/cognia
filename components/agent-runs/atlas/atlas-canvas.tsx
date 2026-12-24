"use client"

/**
 * The pannable, zoomable surface under the map and the dependency graph.
 *
 * Positions are ours, so nothing on it can be dragged. The nodes hold ordinary
 * buttons: tab order, focus and activation come from the browser, and React
 * Flow's own keyboard layer (which selects wrappers, and speaks English) is
 * off. The page keeps the wheel unless the atlas fills the screen.
 */

import { useEffect, useRef, type RefObject } from "react"
import { useTranslations } from "next-intl"
import {
  Handle,
  Panel,
  Position,
  ReactFlow,
  useNodesInitialized,
  useReactFlow,
  useStore,
  type Edge,
  type EdgeTypes,
  type Node,
  type NodeTypes,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { MaximizeIcon, ZoomInIcon, ZoomOutIcon, type LucideIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

const PRO_OPTIONS = { hideAttribution: true } as const
/** Below this, names stop being readable: a large map starts in part, to be panned. */
const FIT = { padding: 0.03, minZoom: 0.65, maxZoom: 1.15 } as const

/** Where lines meet a node. React Flow measures them on the page, so every node draws them. */
export function Anchors({ down = false }: { down?: boolean }) {
  return (
    <>
      <Handle
        type="target"
        position={down ? Position.Top : Position.Left}
        isConnectable={false}
        className="invisible"
      />
      <Handle
        type="source"
        position={down ? Position.Bottom : Position.Right}
        isConnectable={false}
        className="invisible"
      />
    </>
  )
}

export interface AtlasCanvasProps {
  label: string
  nodes: Node[]
  edges: Edge[]
  nodeTypes: NodeTypes
  edgeTypes?: EdgeTypes
  /** Everything is brought into view again when this changes, and only then. */
  fitKey: string
  /** The wheel zooms instead of scrolling the page. */
  wheelZooms: boolean
  className?: string
}

/** A node drawn before it was measured: its size and anchors are known in advance. */
export function placedNode<T extends Record<string, unknown>>({
  down = false,
  ...node
}: {
  id: string
  type: string
  position: { x: number; y: number }
  width: number
  height: number
  data: T
  zIndex?: number
  /** Lines come in from above and leave below, instead of from side to side. */
  down?: boolean
}): Node<T> {
  const size = { width: 1, height: 1 }
  const x = node.width / 2
  const y = node.height / 2
  return {
    ...node,
    draggable: false,
    selectable: false,
    connectable: false,
    handles: down
      ? [
          { type: "source", position: Position.Bottom, x, y: node.height, ...size },
          { type: "target", position: Position.Top, x, y: 0, ...size },
        ]
      : [
          { type: "source", position: Position.Right, x: node.width, y, ...size },
          { type: "target", position: Position.Left, x: 0, y, ...size },
        ],
  }
}

export function AtlasCanvas({
  label,
  nodes,
  edges,
  nodeTypes,
  edgeTypes,
  fitKey,
  wheelZooms,
  className,
}: AtlasCanvasProps) {
  // Set once the user panned or zoomed: from then on the view is theirs.
  const movedRef = useRef(false)
  return (
    <ReactFlow
      aria-label={label}
      className={cn("[&_.react-flow__pane]:cursor-grab", className)}
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      fitView
      fitViewOptions={FIT}
      minZoom={0.15}
      maxZoom={2.5}
      nodesDraggable={false}
      nodesConnectable={false}
      nodesFocusable={false}
      edgesFocusable={false}
      elementsSelectable={false}
      deleteKeyCode={null}
      disableKeyboardA11y
      zoomOnDoubleClick={false}
      zoomOnScroll={wheelZooms}
      preventScrolling={wheelZooms}
      proOptions={PRO_OPTIONS}
      onMoveStart={(event) => {
        // Moves of our own carry no event.
        if (event) movedRef.current = true
      }}
    >
      <Viewport fitKey={fitKey} movedRef={movedRef} />
    </ReactFlow>
  )
}

/** Everything stays in view through a new picture or another size, until the user moves it. */
function Viewport({ fitKey, movedRef }: { fitKey: string; movedRef: RefObject<boolean> }) {
  const t = useTranslations("runAtlas")
  const { fitView, zoomIn, zoomOut } = useReactFlow()
  const ready = useNodesInitialized()
  const room = useStore(({ width, height }) => `${Math.round(width)}x${Math.round(height)}`)
  const fitted = useRef({ fitKey, room })

  useEffect(() => {
    const last = fitted.current
    if (!ready || (last.fitKey === fitKey && last.room === room)) return
    fitted.current = { fitKey, room }
    // The first size is what React Flow's own first fit used.
    if (last.fitKey === fitKey && (movedRef.current || last.room === "0x0")) return
    movedRef.current = false
    void fitView({ ...FIT, duration: 200 })
  }, [ready, fitKey, room, fitView, movedRef])

  return (
    <Panel position="bottom-right" className="flex gap-1">
      <ViewButton
        icon={ZoomInIcon}
        label={t("zoomIn")}
        onClick={() => {
          movedRef.current = true
          void zoomIn()
        }}
      />
      <ViewButton
        icon={ZoomOutIcon}
        label={t("zoomOut")}
        onClick={() => {
          movedRef.current = true
          void zoomOut()
        }}
      />
      <ViewButton
        icon={MaximizeIcon}
        label={t("zoomFit")}
        onClick={() => {
          movedRef.current = false
          void fitView({ ...FIT, duration: 200 })
        }}
      />
    </Panel>
  )
}

function ViewButton({
  icon: Icon,
  label,
  onClick,
}: {
  icon: LucideIcon
  label: string
  onClick: () => void
}) {
  return (
    <Button
      size="icon-sm"
      variant="outline"
      className="bg-card"
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Icon aria-hidden="true" />
    </Button>
  )
}
