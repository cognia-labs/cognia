"use client"

/**
 * Workflow editor canvas — wires React Flow to the per-editor Zustand+zundo
 * store. The component manages: node/edge state sync, selection, viewport,
 * undo/redo keyboard shortcuts, save-on-Ctrl+S, and connect-on-drag.
 *
 * Custom node visual polish (status pills, last-run badges, etc.) is owned
 * by the per-kind components in `./nodes/`. Phase 2 ships a single
 * `WorkflowNodeComponent` that renders every kind with shadcn-styled cards;
 * Phase 9 adds the runtime-state badges.
 */

import { copyTextToClipboard, writeTextToClipboardOrThrow } from "@/hooks/ui/use-copy"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ReactFlowProvider, type ReactFlowInstance, type Viewport } from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { useShallow } from "zustand/react/shallow"
import { toast } from "sonner"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import type {
  VisualWorkflow,
  WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import { WorkflowSaveConflictError } from "@/lib/db/workflows"
import { workflowDefinitionDigest } from "@/lib/workflow/remote/definition"
import { unusedDeletionScope } from "@/lib/workflow/publish/deletion-impact"
import { createAuthoredWorkflow, deleteAuthoredWorkflows } from "@/lib/workflow/remote/host-writes"
import { extractSubworkflow } from "@/lib/workflow/editor/extract-subworkflow"
import { runAutoLayoutForStore } from "@/lib/workflow/editor/auto-layout"
import { defaultLabelFor, type EditorStore, type EditorState } from "@/lib/workflow/editor/store"
import { persistEditorWorkflow, reloadStoredWorkflow } from "@/lib/workflow/editor/persist-workflow"
import { downloadWorkflowJson, importWorkflowJson } from "@/lib/workflow/editor/workflow-json"
import { outputHandlesFor } from "@/lib/workflow/editor/node-handles"
import { useRunStatusBridge } from "@/lib/workflow/runtime/run-status-bridge"
import { useLastRunSummaryByStep } from "@/lib/workflow/runtime/last-run-summary"
import { workflowRunHref } from "@/lib/workflow/runs/run-href"
import { classifyRunResultFeedback } from "@/lib/workflow/runs/run-progress-toast"
import {
  buildClipboardEnvelope,
  parseClipboard,
  serializeClipboard,
} from "@/lib/workflow/editor/clipboard"
import { EditorStoreProvider } from "@/lib/workflow/editor/store-context"
import { paneCenterScreenPoint } from "@/lib/workflow/editor/pane-center"
import { buildSelectionReferencePrompt } from "@/lib/workflow/editor/quick-action-prompts"
import { useEffectivePerfTier } from "@/hooks/workflow/use-effective-perf-tier"
import { useWorkflowCommandPaletteShortcut } from "@/hooks/workflow/use-workflow-command-palette-shortcut"
import { CanvasContextMenu, type ContextTarget } from "./canvas-context-menu"
import { SpotlightSearch } from "./spotlight-search"
import { ConnectionLineGhostFactory } from "./connection-overlay"
import { FlowCanvas } from "./flow-canvas"
import { EditorToolbar } from "./toolbar"
import { CanvasToolbar, type CanvasBackgroundVariant } from "./canvas-toolbar"
import { SelectionToolbar } from "./selection-toolbar"
import { exportWorkflowImage, renderWorkflowImageBlob } from "@/lib/workflow/editor/export-image"
import { ShareLinkDialog } from "@/components/share/share-link-dialog"
import { workflowImagePayload } from "@/lib/share/payload"
import { EditorEmptyState } from "./empty-state"
import { NodeSearchSidebar, NODE_DRAG_MIME } from "./node-search-sidebar"
import { usePalettePreferencesStore } from "@/stores/workflow"
import { RightSidebar } from "./right-sidebar"
import { CommandPalette } from "./command-palette"
import { ShortcutsCheatsheet } from "./shortcuts-cheatsheet"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import type { PanelImperativeHandle } from "react-resizable-panels"
import {
  magnetAsPercent,
  snapPanelSize,
  wideWorkbenchPercent,
  workbenchModeForPercent,
} from "@/lib/ui/panel-snap"
import { CONTEXT_WORKBENCH_SPLIT_MIN_WIDTH } from "@/stores/context-workbench/context-workbench-store"
import type { ContextPanelMode } from "@cognia/plugin-contract/types/context-workbench"
import { SHELL_DOCK_TIMING_CLASS } from "@/lib/ui/shell-dock-motion"
import { useEdgePanelTransition } from "@/hooks/shell/use-edge-panel-transition"
import { WORKBENCH_RAIL_WIDTH_PX } from "@cognia/plugin-contract/types/shell/workbench-rail"
import { useEffectiveWorkbenchRailPersistent as useWorkbenchRailPersistent } from "@/components/shell/use-workbench-rail-layout"
import type { NodeCatalogEntry } from "@/lib/workflow/nodes/catalog"
import { useBreakpoint } from "@/hooks/ui/use-breakpoint"
import { cn } from "@/lib/utils"
import { takeCopilotRequest } from "@/lib/workflow/editor/copilot-handoff"
import { DerivedWorkflowBanner } from "./derived-workflow-banner"
import { ReproSessionBanner } from "./repro-session-banner"
import { useRunInputs } from "./run-inputs"
import { usePreviewRun } from "./use-preview-run"
import { useReloadLatest } from "./use-reload-latest"

/** The right rail's shipped width and floor, as percentages of the editor. */
const WORKFLOW_RIGHT_DEFAULT_PERCENT = 28
const WORKFLOW_RIGHT_MIN_PERCENT = 20
/** The right rail's ceiling, and the floor the canvas keeps beside it. */
const WORKFLOW_RIGHT_MAX_PERCENT = 42
const WORKFLOW_CENTER_MIN_PERCENT = 30
/**
 * What the workbench header's Narrow and Wide resize the right rail to. Narrow
 * is the shipped width; Wide is widened further on a small editor so the
 * workbench can hold its vertical split (`wideWorkbenchPercent`).
 */
const WORKFLOW_RIGHT_MODE_PERCENT = { narrow: WORKFLOW_RIGHT_DEFAULT_PERCENT, wide: 38 } as const
/**
 * The workbench's floor on a tablet, in pixels. A percentage floor is the
 * right unit on a wide window and the wrong one on a narrow: 20% of 768px is
 * ~215px, which fits neither a panel's content nor its tab strip.
 */
const WORKFLOW_RIGHT_MIN_PX = 300

interface CanvasInnerProps {
  store: EditorStore
  onReady?: () => void
}

function CanvasInner({ store, onReady }: CanvasInnerProps) {
  const useStore = store
  const t = useTranslations("workflows.canvasToast")
  const tValidation = useTranslations("workflows.validation")
  const tToolbar = useTranslations("workflows.toolbar")
  const tPlaybook = useTranslations("workflows.playbook")
  // The editor route forks to `MobileWorkflowEditor` below `md`, so this
  // component only ever renders on tablet or desktop. Tablet is the branch it
  // never had: at 768px a 20%/56%/28% split leaves ~108px of palette and
  // ~215px of workbench, both unusable, so the palette starts collapsed and
  // the workbench gets a pixel floor instead of a percentage one.
  const breakpoint = useBreakpoint()
  const isTablet = breakpoint === "tablet"

  // Chrome slice — everything the editor *frame* needs that does NOT
  // change on every drag frame. Crucially this NO LONGER subscribes to
  // `nodes` / `edges`: those churn ~60×/s during a drag and used to re-render
  // this whole component (and its toolbars/sidebars/dialogs) with them. The
  // per-frame graph now lives entirely inside `<FlowCanvas>`. `viewport` is
  // kept because the store only updates it at `onMoveEnd` (once per pan), and
  // the toolbar's bookmark UI needs the live value; `nodeCount` (a primitive)
  // drives the empty-state and changes only on add/remove.
  const {
    dirty,
    viewport,
    workflowName,
    workflowId,
    nodeCount,
    setSelectedNodes,
    setName,
    toWorkflow,
    readOnly,
    derivedFrom,
    reproSession,
    clearReproSession,
  } = useStore(
    useShallow((s: EditorState) => ({
      dirty: s.dirty,
      viewport: s.viewport,
      workflowName: s.baseWorkflow.name,
      workflowId: s.baseWorkflow.id,
      readOnly: s.baseWorkflow.readOnly === true,
      derivedFrom: s.baseWorkflow.derivedFrom,
      reproSession: s.reproSession,
      clearReproSession: s.clearReproSession,
      nodeCount: s.nodes.length,
      setSelectedNodes: s.setSelectedNodes,
      setName: s.setName,
      toWorkflow: s.toWorkflow,
    }))
  )

  // Snap toggle is owned by the canvas toolbar (chrome); the live `snapToGrid`
  // value is also subscribed inside `<FlowCanvas>` for React Flow.
  const snapToGrid = useStore((s) => s.snapToGrid)
  const setSnapToGrid = useStore((s) => s.setSnapToGrid)
  const setLastRunByStepId = useStore((s) => s.setLastRunByStepId)

  const perfTier = useEffectivePerfTier(useStore)

  // Custom connection-line component is created once per store instance —
  // its closure captures `useStore` so it can read connectionState while
  // the user is drawing an edge.
  const connectionLineGhost = useMemo(() => ConnectionLineGhostFactory(useStore), [useStore])

  // Wire the live run-status bridge so the canvas reflects what the
  // orchestrator is doing in real time.
  useRunStatusBridge(workflowId, useStore)
  // Aggregate per-step "last run" summaries across every run of this workflow
  // (Dexie liveQuery). Renders as the "Ran 12s ago · 1.4s" footer on each
  // node; runs in parallel with the live bridge above.
  const lastRunByStepId = useLastRunSummaryByStep(workflowId)

  // Mirror the Dexie-derived `lastRunByStepId` into the editor store
  // so per-node `useNodeDecoration` can pick it up via fine-grained
  // subscriptions. Identity comparison inside the action prevents churn
  // when liveQuery returns an unchanged snapshot.
  useEffect(() => {
    setLastRunByStepId(lastRunByStepId)
  }, [lastRunByStepId, setLastRunByStepId])

  const [saving, setSaving] = useState(false)
  const [reactFlowInstance, setReactFlowInstance] = useState<ReactFlowInstance | null>(null)
  useEffect(() => {
    if (reactFlowInstance) onReady?.()
  }, [reactFlowInstance, onReady])

  // Collapsible side panels (palette / right sidebar). Imperative collapse —
  // never a key-remount, which would tear down React Flow. `onResize` keeps
  // the flags in sync when the user drags a divider past the min size (the
  // panels snap collapsed) so the toolbar toggles always reflect reality.
  const leftPanelRef = useRef<PanelImperativeHandle | null>(null)
  const rightPanelRef = useRef<PanelImperativeHandle | null>(null)
  const rightPanelElementRef = useRef<HTMLDivElement | null>(null)
  const latestRightPercentRef = useRef(WORKFLOW_RIGHT_DEFAULT_PERCENT)
  // The width to come back to. Distinct from `latestRightPercentRef`, which
  // follows the pointer and reads back the rail's own width once the panel has
  // collapsed — reopening at that is reopening at nothing.
  const lastExpandedRightPercentRef = useRef(WORKFLOW_RIGHT_DEFAULT_PERCENT)
  const rightDragStartCollapsedRef = useRef(false)
  const [leftCollapsed, setLeftCollapsed] = useState(false)
  const [rightCollapsed, setRightCollapsed] = useState(false)
  // The preset the rail actually sits at, for the workbench header's
  // highlight. A state of its own (not the percentage) so a divider drag only
  // re-renders the editor when it crosses the midpoint.
  const [rightMode, setRightMode] = useState<"narrow" | "wide">("narrow")
  const railPersistent = useWorkbenchRailPersistent()
  // Collapsed means "shrunk to the activity rail" unless the user switched the
  // persistent rail off — the same contract as the chat dock and Canvas.
  const rightCollapsedSize = railPersistent ? `${WORKBENCH_RAIL_WIDTH_PX}px` : "0%"
  const handleLeftPanelResize = useCallback(
    (size: { asPercentage: number }) => setLeftCollapsed(size.asPercentage === 0),
    []
  )
  // Asked of the panel rather than compared against 0: a collapse now settles
  // at the activity rail's width, not at nothing, so the old `=== 0` test went
  // permanently false and the toolbar toggle lost track of the real state.
  const handleRightPanelResize = useCallback((size: { asPercentage: number }) => {
    latestRightPercentRef.current = size.asPercentage
    const collapsed = rightPanelRef.current?.isCollapsed() ?? false
    if (!collapsed && size.asPercentage >= WORKFLOW_RIGHT_MIN_PERCENT) {
      lastExpandedRightPercentRef.current = size.asPercentage
      setRightMode(workbenchModeForPercent(size.asPercentage, WORKFLOW_RIGHT_MODE_PERCENT))
    }
    setRightCollapsed(collapsed)
  }, [])
  const toggleLeftPanel = useCallback(() => {
    const panel = leftPanelRef.current
    if (!panel) return
    if (panel.isCollapsed()) panel.expand()
    else panel.collapse()
  }, [])
  const toggleRightPanel = useCallback(() => {
    const panel = rightPanelRef.current
    if (!panel) return
    if (panel.isCollapsed()) panel.expand()
    else panel.collapse()
  }, [])
  const collapseRightWorkbench = useCallback(() => {
    rightPanelRef.current?.collapse()
  }, [])
  const revealRightWorkbench = useCallback(() => {
    rightPanelRef.current?.expand()
  }, [])
  // The workbench header's Narrow/Wide. Same contract as the chat dock: a hint
  // that names a panel is a panel activation and moves nothing, and Focus is a
  // takeover with no width of its own.
  const hintRightWidth = useCallback((mode: ContextPanelMode, panelId?: string) => {
    if (mode === "focus" || panelId) return
    const panel = rightPanelRef.current
    if (!panel) return
    const groupWidthPx = rightPanelElementRef.current?.parentElement?.offsetWidth ?? 0
    const left = leftPanelRef.current?.getSize().asPercentage ?? 0
    const target =
      mode === "wide"
        ? wideWorkbenchPercent({
            preferred: WORKFLOW_RIGHT_MODE_PERCENT.wide,
            groupWidthPx,
            minimumPx: CONTEXT_WORKBENCH_SPLIT_MIN_WIDTH + WORKBENCH_RAIL_WIDTH_PX,
            max: Math.min(WORKFLOW_RIGHT_MAX_PERCENT, 100 - WORKFLOW_CENTER_MIN_PERCENT - left),
          })
        : WORKFLOW_RIGHT_MODE_PERCENT.narrow
    if (panel.isCollapsed()) panel.expand()
    panel.resize(`${target}%`)
  }, [])

  // One clock for every collapsing panel (`lib/ui/shell-dock-motion.ts`). The
  // rails are sized by react-resizable-panels through `flex-grow`/`flex-basis`,
  // so that is the property the transition names; it is armed only for the
  // width of one collapse/expand so a divider drag never rubber-bands.
  const leftPanelElementRef = useRef<HTMLDivElement | null>(null)
  const animatingLeft = useEdgePanelTransition(!leftCollapsed, {
    element: leftPanelElementRef,
  })
  const animatingRight = useEdgePanelTransition(!rightCollapsed, {
    element: rightPanelElementRef,
  })
  const panelMotionClass = `transition-[flex-grow,flex-basis] ${SHELL_DOCK_TIMING_CLASS}`

  /** Release-snap for the right rail — see `lib/ui/panel-snap.ts`. */
  const handleRightResizeRelease = useCallback(() => {
    const panel = rightPanelRef.current
    if (!panel) return
    const groupWidthPx = rightPanelElementRef.current?.parentElement?.offsetWidth ?? 0
    const wasCollapsed = rightDragStartCollapsedRef.current
    const snapped = snapPanelSize(latestRightPercentRef.current, {
      presets: [WORKFLOW_RIGHT_DEFAULT_PERCENT],
      floor: WORKFLOW_RIGHT_MIN_PERCENT,
      // Dragging a collapsed rail back open reopens it at the width it was
      // left at, per ADR-0098 — not at the shipped default, which threw away
      // whatever the user had chosen.
      expandTo: lastExpandedRightPercentRef.current,
      wasCollapsed,
      magnet: magnetAsPercent(groupWidthPx),
    })
    if (snapped.kind === "collapsed") {
      panel.collapse()
      return
    }
    if (wasCollapsed) panel.expand()
    panel.resize(`${snapped.size}%`)
  }, [])
  // Canvas-toolbar view state. Local to this editor instance (the store is
  // recreated per workflow, so these reset on navigation) — see canvas-toolbar.
  // `interactive` mirrors React Flow's native lock; `minimapVisible` and
  // `backgroundVariant` were previously fixed and are now user-toggleable.
  /**
   * Open the AI panel. `refine` carries the current selection so the request is
   * scoped to it (Coze's Reference); `create` opens it empty for a fresh graph.
   */
  // A Copilot request prepared before this editor existed: the draft of a
  // workflow opened from a skill without a flow (ADR-0254 §2).
  useEffect(() => {
    const pending = takeCopilotRequest(workflowId)
    if (pending !== undefined) useStore.getState().requestCopilot(pending)
  }, [useStore, workflowId])
  const handleAskCopilot = useCallback(
    (mode: "create" | "refine") => {
      const state = useStore.getState()
      state.requestCopilot(mode === "refine" ? (buildSelectionReferencePrompt(state) ?? "") : "")
    },
    [useStore]
  )
  const [interactive, setInteractive] = useState(true)
  const [minimapVisible, setMinimapVisible] = useState(true)
  const [backgroundVariant, setBackgroundVariant] = useState<CanvasBackgroundVariant>("dots")
  const toggleInteractive = useCallback(() => setInteractive((v) => !v), [])
  // Canvas context menu state — driven by React Flow's pane/node/edge
  // context-menu callbacks below.
  const [ctxMenu, setCtxMenu] = useState<{
    open: boolean
    position: { x: number; y: number } | null
    target: ContextTarget | null
  }>({ open: false, position: null, target: null })
  // The canvas wrapper element — Lasso overlay hooks pointerdown here so it
  // can intercept Alt+drag without fighting React Flow's selection box.
  const canvasWrapperRef = useRef<HTMLDivElement | null>(null)
  const closeCtxMenu = useCallback(
    () => setCtxMenu({ open: false, position: null, target: null }),
    []
  )

  // Track undo/redo availability so the toolbar can disable its buttons.
  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)
  useEffect(() => {
    const temporal = useStore.temporal
    const update = () => {
      const s = temporal.getState()
      setCanUndo(s.pastStates.length > 0)
      setCanRedo(s.futureStates.length > 0)
    }
    update()
    return temporal.subscribe(update)
  }, [useStore])

  // Mini-toolbar "More" signal → open the canvas context menu at the
  // anchor coordinates the toolbar reported, then clear the request so the
  // same click doesn't re-trigger on the next render.
  useEffect(
    () =>
      useStore.subscribe(({ requestedContextMenu: request, clearRequestedContextMenu }) => {
        if (!request) return
        setCtxMenu({ open: true, position: request.screenAnchor, target: request.target })
        clearRequestedContextMenu()
      }),
    [useStore]
  )

  // React Flow change/connect/drag/move handlers now live inside
  // `<FlowCanvas>` (the only per-frame subscriber). See flow-canvas.tsx.

  // ── Context menu callbacks ──────────────────────────────────────────────
  const handlePaneContextMenu = useCallback(
    (event: React.MouseEvent | MouseEvent) => {
      event.preventDefault()
      const flowPos = reactFlowInstance
        ? reactFlowInstance.screenToFlowPosition({
            x: event.clientX,
            y: event.clientY,
          })
        : { x: 0, y: 0 }
      setCtxMenu({
        open: true,
        position: { x: event.clientX, y: event.clientY },
        target: { kind: "pane", flowPos },
      })
    },
    [reactFlowInstance]
  )

  const handleNodeContextMenu = useCallback((event: React.MouseEvent, node: { id: string }) => {
    event.preventDefault()
    setCtxMenu({
      open: true,
      position: { x: event.clientX, y: event.clientY },
      target: { kind: "node", nodeId: node.id },
    })
  }, [])

  const handleEdgeContextMenu = useCallback((event: React.MouseEvent, edge: { id: string }) => {
    event.preventDefault()
    setCtxMenu({
      open: true,
      position: { x: event.clientX, y: event.clientY },
      target: { kind: "edge", edgeId: edge.id },
    })
  }, [])

  // useState declarations hoisted above the callbacks that capture their
  // setters — the React Compiler flags "access before declaration" otherwise.
  // The matching declarations further down were removed; do not re-introduce.
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [spotlightOpen, setSpotlightOpen] = useState(false)

  // Add-node-from-handle (C2): a connection released on the empty pane stages a
  // pendingConnectFrom, which shows the palette so the user can pick the kind;
  // `handleAddFromPalette` creates + connects it. Closing the palette clears it.
  const connecting = useStore((s) => s.pendingConnectFrom !== null)
  const paletteShown = paletteOpen || connecting
  const handlePaletteOpenChange = useCallback(
    (open: boolean) => {
      setPaletteOpen(open)
      if (!open) useStore.getState().setPendingConnectFrom(null)
    },
    [useStore]
  )

  // Context-menu action thunks.
  const ctxAddNodeAtPosition = useCallback(
    (flowPos: { x: number; y: number }) => {
      useStore.getState().setPalettePrefillPosition(flowPos)
      setPaletteOpen(true)
    },
    [useStore]
  )
  const ctxResetView = useCallback(() => {
    reactFlowInstance?.fitView({
      duration: perfTier.flags.edgeAnimations ? 240 : 0,
      padding: 0.2,
    })
  }, [perfTier.flags.edgeAnimations, reactFlowInstance])
  const ctxConfigureNode = useCallback(
    (nodeId: string) => {
      setSelectedNodes([nodeId])
      // Explicit configure gesture — reveal the inspector even over a pinned
      // right-sidebar tab (the plain click auto-switch respects pins), and
      // pop the sidebar back open if the user had collapsed it.
      if (rightPanelRef.current?.isCollapsed()) rightPanelRef.current.expand()
      useStore.getState().requestInspectorPanel()
    },
    [setSelectedNodes, useStore]
  )
  // Node double-click = the same explicit configure gesture as the context
  // menu's "Configure" — surfaces the form when a pinned Chat/Runs tab would
  // otherwise swallow the selection silently.
  const handleNodeDoubleClick = useCallback(
    (_e: React.MouseEvent, node: { id: string }) => ctxConfigureNode(node.id),
    [ctxConfigureNode]
  )
  // Both go through the store's request slots, which `usePreviewRun` consumes.
  const ctxRunFromNode = useCallback(
    (nodeId: string) => useStore.getState().requestRunFromStep(nodeId),
    [useStore]
  )
  const ctxRunSingleNode = useCallback(
    (nodeId: string) => {
      useStore.getState().requestRunSingleStep(nodeId)
    },
    [useStore]
  )
  const ctxCopyNode = useCallback(
    async (nodeId: string) => {
      const state = useStore.getState()
      const envelope = buildClipboardEnvelope(state.nodes, state.edges, [nodeId])
      if (envelope.nodes.length === 0) return
      try {
        await writeTextToClipboardOrThrow(serializeClipboard(envelope))
      } catch {
        /* best effort */
      }
    },
    [useStore]
  )
  const ctxEditEdgeLabel = useCallback(
    (edgeId: string) => {
      useStore.getState().setEditingEdgeIdInline(edgeId)
    },
    [useStore]
  )
  const ctxPaste = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText()
      const envelope = parseClipboard(text)
      if (envelope) useStore.getState().pasteFromEnvelope(envelope)
    } catch {
      /* best effort — Clipboard API may be unavailable */
    }
  }, [useStore])

  const reloadLatest = useReloadLatest(useStore)
  const handleSave = useCallback(async () => {
    if (saving) return
    // A compiled playbook workflow is never saved (ADR-0254); say how to get
    // an editable copy instead of surfacing the persistence refusal.
    if (readOnly) {
      toast.info(tPlaybook("readOnlySave"))
      return
    }
    setSaving(true)
    try {
      // Shared persist path (toWorkflow → replaceWorkflow → trigger sync →
      // markSaved → revalidate); the mobile editor uses the same helper.
      const { issueCount, publicationInvalidated, triggerRegistration } =
        await persistEditorWorkflow(useStore)
      if (triggerRegistration && !triggerRegistration.ok) {
        toast.error(t("triggerRegistrationFailed"))
      } else if (publicationInvalidated) {
        toast.warning(t("publicationInvalidated"))
      } else if (issueCount > 0) {
        toast.warning(tValidation("blockedSaveTitle", { count: issueCount }))
      } else {
        toast.success(t("savedOk"))
      }
    } catch (err) {
      if (err instanceof WorkflowSaveConflictError) {
        toast.error(t("saveConflict"), {
          action: { label: t("reloadLatest"), onClick: () => void reloadLatest() },
        })
      } else {
        toast.error(err instanceof Error ? err.message : t("saveFailed"))
      }
    } finally {
      setSaving(false)
    }
  }, [saving, readOnly, useStore, reloadLatest, t, tValidation, tPlaybook])

  const router = useRouter()
  const { ask: askRunInputs, dialog: runInputsDialog } = useRunInputs(useStore)
  const {
    running,
    run,
    dialog: previewDialog,
  } = usePreviewRun(useStore, {
    askInputs: askRunInputs,
    onBlocked: () => {
      if (rightPanelRef.current?.isCollapsed()) rightPanelRef.current.expand()
    },
    onStarted: async ({ workflowId: startedId, runId, completion }) => {
      if (!completion) {
        toast.success(t("startedOnHost"), {
          action: {
            label: t("openRun"),
            onClick: () => router.push(workflowRunHref(startedId, runId)),
          },
        })
        return
      }
      const toastId = toast.loading(`${t("running")} ${useStore.getState().baseWorkflow.name}`)
      try {
        const { status, error } = await completion
        const { tone, key } = classifyRunResultFeedback(status)
        const text =
          error?.message && (tone === "info" || tone === "error")
            ? `${t(key)}: ${error.message}`
            : t(key)
        toast[tone](text, { id: toastId })
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("runFailed"), { id: toastId })
      }
    },
  })
  const handleRun = useCallback(() => void run({ mode: "full" }), [run])

  const handleRevert = useCallback(async () => {
    // False for a workflow that was never saved: nothing to revert to.
    if (await reloadStoredWorkflow(useStore)) toast.success(tToolbar("reverted"))
  }, [useStore, tToolbar])

  // Extract the current node selection into a new sub-workflow (C5): build a
  // child workflow from the selected subset + their internal edges, persist it,
  // and replace the selection on this canvas with one flow.subworkflow node
  // that rewires the boundary edges.
  const handleExtractToSubworkflow = useCallback(async () => {
    // The step that calls the new workflow could not be put in its place.
    if (readOnly) {
      toast.info(tPlaybook("readOnlySave"))
      return
    }
    const { editRevision, selectedNodeIds, toWorkflow: snapshot } = useStore.getState()
    const workflow = snapshot()
    const extraction = extractSubworkflow(workflow, selectedNodeIds, {
      trigger: defaultLabelFor("trigger.manual"),
      output: defaultLabelFor("io.output"),
    })
    if ("reason" in extraction) {
      const stepId = "stepId" in extraction ? extraction.stepId : undefined
      const step = workflow.nodes.find((node) => node.id === stepId)?.data.label ?? ""
      toast.error(t(`extractRefused.${extraction.reason}`, { step }))
      return
    }
    try {
      const child = await createAuthoredWorkflow({
        name: t("extractedName", { name: workflowName }),
        ...extraction.child,
      })
      const state = useStore.getState()
      // The canvas stays open while the sub-workflow is created. Looking
      // around is fine; an edit means the two no longer fit together.
      const definition = (wf: VisualWorkflow) =>
        workflowDefinitionDigest({ ...wf, viewport: undefined })
      if (
        state.editRevision !== editRevision &&
        definition(state.toWorkflow()) !== definition(workflow)
      ) {
        toast.warning(t("extractChanged", { name: child.name }), {
          duration: Infinity,
          action: {
            label: t("extractChangedOpen"),
            onClick: () => router.push(`/workflows/editor?id=${encodeURIComponent(child.id)}`),
          },
          cancel: {
            label: t("extractChangedDelete"),
            onClick: () =>
              void deleteAuthoredWorkflows([child], {
                seen: { [child.id]: unusedDeletionScope(child) },
              }).then(
                ([outcome]) => {
                  if (outcome.status === "changed") {
                    toast.warning(t("extractChangedKept", { name: child.name }))
                  } else if (outcome.status !== "deleted") {
                    toast.error(outcome.error)
                  }
                },
                (error) => toast.error(error instanceof Error ? error.message : String(error))
              ),
          },
        })
        return
      }
      const { workflow: parent, callId } = extraction.withCall({
        workflowId: child.id,
        label: child.name,
      })
      if (!state.applyWorkflowTransaction(parent)) throw new Error(t("saveFailed"))
      state.setSelectedNodes([callId])
      toast.success(t("extracted", { name: child.name }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("saveFailed"))
    }
  }, [readOnly, useStore, router, workflowName, t, tPlaybook])

  const handleUndo = useCallback(() => useStore.temporal.getState().undo(), [useStore])
  const handleRedo = useCallback(() => useStore.temporal.getState().redo(), [useStore])

  const handleAutoLayout = useCallback(async () => {
    const outcome = await runAutoLayoutForStore(useStore)
    if (outcome === "unavailable") {
      toast.error(t("layoutUnavailable"))
      return
    }
    if (outcome === "applied") {
      requestAnimationFrame(() => reactFlowInstance?.fitView({ duration: 250, padding: 0.2 }))
    }
  }, [useStore, reactFlowInstance, t])

  // ── JSON export / import ──────────────────────────────────────────────────
  const handleExportJson = useCallback(() => {
    downloadWorkflowJson(toWorkflow())
    toast.success(t("exported"))
  }, [toWorkflow, t])

  const [shareImageOpen, setShareImageOpen] = useState(false)

  const handleExportImage = useCallback(async () => {
    const el = canvasWrapperRef.current
    if (!el) return
    try {
      await exportWorkflowImage({
        flowEl: el,
        nodes: useStore.getState().nodes,
        fileName: workflowName.replace(/[^a-z0-9-_]+/gi, "_") || "workflow",
        backgroundColor: null,
      })
      toast.success(t("imageExported"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("imageExportFailed"))
    }
  }, [useStore, workflowName, t])

  const buildImageSharePayload = useCallback(async () => {
    const el = canvasWrapperRef.current
    if (!el) throw new Error("Canvas not ready")
    const blob = await renderWorkflowImageBlob({
      flowEl: el,
      nodes: useStore.getState().nodes,
      backgroundColor: null,
    })
    return workflowImagePayload(blob, workflowName || "workflow")
  }, [useStore, workflowName])

  const handleImportJson = useCallback(
    (jsonText: string) => {
      if (readOnly) {
        toast.info(tPlaybook("readOnlySave"))
        return
      }
      try {
        importWorkflowJson(useStore, jsonText)
        toast.success(t("imported"))
        requestAnimationFrame(() => reactFlowInstance?.fitView({ duration: 240, padding: 0.2 }))
      } catch (err) {
        toast.error(
          err instanceof Error ? `${t("importFailed")}: ${err.message}` : t("importFailed")
        )
      }
    },
    [readOnly, useStore, reactFlowInstance, t, tPlaybook]
  )

  const handleAddFromPalette = useCallback(
    (kind: WorkflowNodeKind) => {
      // From a dragged handle (C2): create the node at the drop point and wire
      // the source → it. Falls back to a free node if the connection is illegal.
      const pending = useStore.getState().pendingConnectFrom
      if (pending) {
        const connectedId =
          useStore.getState().addNodeConnected(kind, pending.dropPos, {
            sourceId: pending.sourceId,
            sourceHandle: pending.sourceHandle,
          }) ?? useStore.getState().addNode(kind, pending.dropPos)
        useStore.getState().setPendingConnectFrom(null)
        setSelectedNodes([connectedId])
        return
      }
      const center = reactFlowInstance?.screenToFlowPosition(
        paneCenterScreenPoint(canvasWrapperRef.current?.getBoundingClientRect())
      )
      const id = useStore.getState().addNode(kind, center ?? { x: 80, y: 80 })
      setSelectedNodes([id])
    },
    [reactFlowInstance, useStore, setSelectedNodes]
  )

  // Stable callbacks for the chrome toolbars. These let the memoized
  // CanvasToolbar / EditorToolbar skip the per-frame re-render that
  // CanvasInner fires during a node drag (setNodes + alignment-guide state) —
  // inline arrows here would defeat the memo by changing identity each render.
  const handleOpenPalette = useCallback(() => setPaletteOpen(true), [])
  const togglePalette = useCallback(
    () => handlePaletteOpenChange(!paletteShown),
    [handlePaletteOpenChange, paletteShown]
  )
  const handleOpenSpotlight = useCallback(() => setSpotlightOpen(true), [])
  const handleOpenShortcuts = useCallback(() => setShortcutsOpen(true), [])
  const handleAddSticky = useCallback(
    () => handleAddFromPalette("annotation.note"),
    [handleAddFromPalette]
  )
  const handleAddGroup = useCallback(
    () => handleAddFromPalette("annotation.group"),
    [handleAddFromPalette]
  )
  const handleRestoreViewport = useCallback(
    (vp: Viewport) =>
      reactFlowInstance?.setViewport(vp, {
        duration: perfTier.flags.edgeAnimations ? 400 : 0,
      }),
    [reactFlowInstance, perfTier.flags.edgeAnimations]
  )

  // Ctrl/Cmd+K → the editor's command palette. Registered on the shared
  // dispatcher (not the raw listener below) because the global search claims
  // the same chord app-wide; the two descriptors carry opposite `when` clauses
  // so exactly one fires. See ADR-0129.
  useWorkflowCommandPaletteShortcut(togglePalette)

  // Keyboard shortcuts: Ctrl/Cmd+S, Z/Shift-Z/Y — plus clipboard/group
  // family (A/C/X/V/D/G). Skip when focus is in an input / textarea / CM
  // editor so typing in the inspector doesn't fight the canvas shortcuts.
  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false
      const tag = target.tagName
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
      if (target.isContentEditable) return true
      // CodeMirror's host wraps a contenteditable inside `.cm-editor`.
      if (target.closest(".cm-editor")) return true
      return false
    }
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey
      // Ctrl+/ (or just `?` when not typing) opens the shortcuts cheatsheet.
      if (mod && e.key === "/") {
        e.preventDefault()
        setShortcutsOpen((v) => !v)
        return
      }
      // Tab → keyboard create+connect (C3): with exactly one node selected,
      // stage a node to its right wired from its default output handle. The
      // palette shows while one is pending, to pick the kind.
      if (e.key === "Tab" && !mod && !e.shiftKey) {
        if (isEditableTarget(e.target)) return
        const state = useStore.getState()
        if (state.selectedNodeIds.length !== 1) return
        const node = state.nodes.find((n) => n.id === state.selectedNodeIds[0])
        if (!node) return
        e.preventDefault()
        const handles = outputHandlesFor({
          kind: node.data.kind as WorkflowNodeKind,
          params: (node.data.params as Record<string, unknown>) ?? {},
        })
        state.setPendingConnectFrom({
          sourceId: node.id,
          sourceHandle: handles && handles.length > 0 ? handles[0].id : null,
          dropPos: { x: node.position.x + 320, y: node.position.y },
        })
        return
      }
      if (!mod) return
      const key = e.key.toLowerCase()
      // Save / undo / redo / palette — never blocked even when the inspector
      // has focus, because they're idempotent saves / history nav.
      if (key === "s") {
        e.preventDefault()
        void handleSave()
        return
      }
      if (key === "z" && !e.shiftKey) {
        e.preventDefault()
        handleUndo()
        return
      }
      if ((key === "z" && e.shiftKey) || key === "y") {
        e.preventDefault()
        handleRedo()
        return
      }
      // Ctrl/Cmd+K is NOT handled here — it goes through the shared app
      // shortcut dispatcher (`useWorkflowCommandPaletteShortcut`) so it can
      // never double-fire with the global search that owns the same chord.
      // Ctrl/Cmd+B / Ctrl/Cmd+J — toggle the node palette / right sidebar.
      // Mirrors the Canvas-guild (VS Code) bindings so muscle memory carries
      // over; reclaims ~34% width on laptop screens.
      if (key === "b" && !e.shiftKey) {
        e.preventDefault()
        toggleLeftPanel()
        return
      }
      if (key === "j" && !e.shiftKey) {
        e.preventDefault()
        toggleRightPanel()
        return
      }
      // Ctrl/Cmd+F → in-canvas Spotlight search. Skipped when typing into
      // an inspector field so the browser's native find UI still works
      // for `<input>` values.
      if (key === "f" && !e.shiftKey) {
        if (isEditableTarget(e.target)) return
        e.preventDefault()
        setSpotlightOpen((v) => !v)
        return
      }
      // Clipboard + selection family — do nothing while the user is typing
      // inside an inspector field; the browser's native handling owns it.
      if (isEditableTarget(e.target)) return
      const state = useStore.getState()
      if (key === "a") {
        e.preventDefault()
        state.selectAll()
        return
      }
      if (key === "c") {
        const selected = state.selectedNodeIds
        if (selected.length === 0) return
        e.preventDefault()
        const env = buildClipboardEnvelope(state.nodes, state.edges, selected)
        void copyTextToClipboard(serializeClipboard(env), { scope: "workflow" })
        return
      }
      if (key === "x") {
        const selected = state.selectedNodeIds
        if (selected.length === 0) return
        e.preventDefault()
        // The writer has a fallback even where the canvas cannot paste.
        if (typeof navigator.clipboard?.readText !== "function") return
        const env = buildClipboardEnvelope(state.nodes, state.edges, selected)
        void copyTextToClipboard(serializeClipboard(env), { scope: "workflow" }).then((copied) => {
          if (copied) state.removeNodes(selected)
        })
        return
      }
      if (key === "v") {
        e.preventDefault()
        void ctxPaste()
        return
      }
      if (key === "d") {
        const selected = state.selectedNodeIds
        if (selected.length === 0) return
        e.preventDefault()
        state.duplicateNodes(selected)
        return
      }
      if (key === "g") {
        const selected = state.selectedNodeIds
        if (selected.length < 2) return
        e.preventDefault()
        state.groupSelected(selected)
        return
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [handleSave, handleUndo, handleRedo, useStore, toggleLeftPanel, toggleRightPanel, ctxPaste])

  const addManualTrigger = useCallback(() => {
    const id = useStore.getState().addNode("trigger.manual", { x: 80, y: 80 })
    setSelectedNodes([id])
  }, [useStore, setSelectedNodes])

  // Drop a sidebar entry onto the canvas. We project the cursor coords into
  // React Flow's coordinate system and call the store's addNode there.
  const handleDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault()
      const kind = event.dataTransfer.getData(NODE_DRAG_MIME)
      if (!kind || !reactFlowInstance) return
      const position = reactFlowInstance.screenToFlowPosition({
        x: event.clientX,
        y: event.clientY,
      })
      // Hit-test: did the drop land on an edge? If so, split it
      // (source → new → target) instead of dropping a free node.
      let id: string | null = null
      const el =
        typeof document !== "undefined"
          ? document.elementFromPoint(event.clientX, event.clientY)
          : null
      const edgeId = (el?.closest?.(".react-flow__edge") as HTMLElement | null)?.getAttribute(
        "data-id"
      )
      if (edgeId) {
        id = useStore.getState().insertNodeOnEdge(edgeId, kind as WorkflowNodeKind, position)
      }
      if (!id) {
        id = useStore.getState().addNode(kind as WorkflowNodeKind, position)
      }
      usePalettePreferencesStore.getState().recordUsed(kind)
      setSelectedNodes([id])
    },
    [reactFlowInstance, useStore, setSelectedNodes]
  )

  const handleDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault()
    event.dataTransfer.dropEffect = "move"
  }, [])

  // Sidebar entry click → drop at center of viewport (works without DnD).
  const handleAddAtCenter = useCallback(
    (entry: NodeCatalogEntry) => {
      if (!reactFlowInstance) return
      const center = reactFlowInstance.screenToFlowPosition(
        paneCenterScreenPoint(canvasWrapperRef.current?.getBoundingClientRect())
      )
      const id = useStore.getState().addNode(entry.kind, center)
      usePalettePreferencesStore.getState().recordUsed(entry.kind)
      setSelectedNodes([id])
    },
    [reactFlowInstance, useStore, setSelectedNodes]
  )

  const showEmpty = nodeCount === 0

  const minimapNodeColor = useCallback((n: { data?: { kind?: WorkflowNodeKind } }) => {
    const kind = n.data?.kind
    if (!kind) return "#94a3b8"
    if (kind.startsWith("trigger.")) return "#10b981"
    if (kind.startsWith("action.")) return "#0ea5e9"
    if (kind.startsWith("ai.")) return "#8b5cf6"
    if (kind.startsWith("flow.")) return "#f59e0b"
    if (kind.startsWith("data.")) return "#f43f5e"
    if (kind.startsWith("io.")) return "#06b6d4"
    return "#71717a"
  }, [])

  // Open the file picker programmatically when the command palette asks us to.
  const importInputRef = useRef<HTMLInputElement | null>(null)
  const handleImportRequest = useCallback(() => {
    importInputRef.current?.click()
  }, [])
  const handleImportInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0]
      e.target.value = ""
      if (!file) return
      const reader = new FileReader()
      reader.onload = () => {
        const text = typeof reader.result === "string" ? reader.result : ""
        if (text) handleImportJson(text)
      }
      reader.readAsText(file)
    },
    [handleImportJson]
  )

  return (
    <div className="flex h-full w-full flex-col">
      <EditorToolbar
        workflowName={workflowName}
        onRename={setName}
        dirty={dirty}
        saving={saving || running}
        onSave={handleSave}
        onRun={handleRun}
        onRevert={handleRevert}
        onExportJson={handleExportJson}
        onExportImage={handleExportImage}
        onShareImage={() => setShareImageOpen(true)}
        onImportJson={handleImportJson}
        onOpenCommandPalette={handleOpenPalette}
        onOpenShortcuts={handleOpenShortcuts}
        onToggleLeftPanel={toggleLeftPanel}
        leftPanelCollapsed={leftCollapsed}
        onToggleRightPanel={toggleRightPanel}
        rightPanelCollapsed={rightCollapsed}
        readOnly={readOnly}
      />
      {derivedFrom ? <DerivedWorkflowBanner workflow={{ id: workflowId, derivedFrom }} /> : null}
      {reproSession ? (
        <ReproSessionBanner
          session={reproSession}
          onRunPreview={handleRun}
          onExit={clearReproSession}
        />
      ) : null}
      <ShareLinkDialog
        open={shareImageOpen}
        onOpenChange={setShareImageOpen}
        buildPayload={buildImageSharePayload}
      />
      <input
        ref={importInputRef}
        type="file"
        accept="application/json,.json"
        className="hidden"
        onChange={handleImportInputChange}
      />
      <ResizablePanelGroup
        orientation="horizontal"
        resizeTargetMinimumSize={{ coarse: 28, fine: 20 }}
        // `h-auto` overrides the shared group's `h-full`: this group is the
        // flex child *under* the toolbar, so a full-height claim would push the
        // editor past its container.
        className="h-auto min-h-0 flex-1 overflow-hidden"
        id="cognia-workflow-editor-layout"
      >
        <ResizablePanel
          panelRef={leftPanelRef}
          elementRef={leftPanelElementRef}
          defaultSize={isTablet ? "0%" : "20%"}
          minSize="14%"
          maxSize="32%"
          collapsible
          collapsedSize="0%"
          onResize={handleLeftPanelResize}
          className={cn("overflow-hidden", animatingLeft && panelMotionClass)}
        >
          <NodeSearchSidebar onAddNodeAtCenter={handleAddAtCenter} />
        </ResizablePanel>
        <ResizableHandle withHandle className={leftCollapsed ? "hidden" : undefined} />
        <ResizablePanel
          defaultSize={isTablet ? "72%" : "56%"}
          minSize={`${WORKFLOW_CENTER_MIN_PERCENT}%`}
        >
          <FlowCanvas
            store={useStore}
            perfTier={perfTier}
            reactFlowInstance={reactFlowInstance}
            setReactFlowInstance={setReactFlowInstance}
            canvasWrapperRef={canvasWrapperRef}
            interactive={interactive}
            minimapVisible={minimapVisible}
            backgroundVariant={backgroundVariant}
            minimapNodeColor={minimapNodeColor}
            connectionLineGhost={connectionLineGhost}
            onDrop={handleDrop}
            onDragOver={handleDragOver}
            onPaneContextMenu={handlePaneContextMenu}
            onNodeContextMenu={handleNodeContextMenu}
            onEdgeContextMenu={handleEdgeContextMenu}
            onNodeDoubleClick={handleNodeDoubleClick}
            overlays={
              <>
                <SelectionToolbar
                  store={useStore}
                  reactFlowInstance={reactFlowInstance}
                  motionEnabled={perfTier.flags.edgeAnimations}
                  onExtractToSubworkflow={handleExtractToSubworkflow}
                />
                <CanvasToolbar
                  onAddNode={handleOpenPalette}
                  onOpenSearch={handleOpenSpotlight}
                  onAddSticky={handleAddSticky}
                  onAddGroup={handleAddGroup}
                  onUndo={handleUndo}
                  onRedo={handleRedo}
                  canUndo={canUndo}
                  canRedo={canRedo}
                  onAutoLayout={handleAutoLayout}
                  interactive={interactive}
                  onToggleInteractive={toggleInteractive}
                  snapToGrid={snapToGrid}
                  onToggleSnap={setSnapToGrid}
                  minimapVisible={minimapVisible}
                  minimapAvailable={perfTier.flags.showMinimap}
                  onToggleMinimap={setMinimapVisible}
                  backgroundVariant={backgroundVariant}
                  onBackgroundChange={setBackgroundVariant}
                  motionEnabled={perfTier.flags.edgeAnimations}
                  performanceTier={perfTier.userChoice}
                  effectivePerformanceTier={perfTier.effective}
                  onPerformanceTierChange={perfTier.setUserChoice}
                  workflowId={workflowId}
                  currentViewport={viewport}
                  onRestoreViewport={handleRestoreViewport}
                />
                {showEmpty ? (
                  <EditorEmptyState
                    onAddNode={addManualTrigger}
                    onAskCopilot={() => useStore.getState().requestCopilot()}
                  />
                ) : null}
              </>
            }
          />
        </ResizablePanel>
        {/* Stays grabbable over a persistent rail: dragging this edge outward
            is how the collapsed workbench is reopened. The wider `after:` hit
            area is why this handle keeps its own className. */}
        <ResizableHandle
          withHandle
          className={cn("z-20 after:w-5", rightCollapsed && !railPersistent && "hidden")}
          onPointerDown={() => {
            rightDragStartCollapsedRef.current = rightCollapsed
          }}
          onPointerUp={handleRightResizeRelease}
        />
        <ResizablePanel
          panelRef={rightPanelRef}
          elementRef={rightPanelElementRef}
          defaultSize={`${WORKFLOW_RIGHT_DEFAULT_PERCENT}%`}
          // A tablet's 20% floor is ~215px, which the workbench cannot use.
          // Pixels there, percent on desktop.
          minSize={isTablet ? `${WORKFLOW_RIGHT_MIN_PX}px` : `${WORKFLOW_RIGHT_MIN_PERCENT}%`}
          maxSize={`${WORKFLOW_RIGHT_MAX_PERCENT}%`}
          collapsible
          collapsedSize={rightCollapsedSize}
          onResize={handleRightPanelResize}
          className={cn("overflow-hidden", animatingRight && panelMotionClass)}
        >
          <RightSidebar
            useStore={store}
            className="h-full w-full"
            reactFlowInstance={reactFlowInstance}
            // Desktop used to pass neither, so its collapse fell through to
            // the per-scope `mode: "collapsed"` while the panel around it
            // had its own zero-width collapse — two notions of "shut" for
            // one column. The host owns it now, like every other surface.
            onCollapse={collapseRightWorkbench}
            onEnsureVisible={revealRightWorkbench}
            railOnly={rightCollapsed && railPersistent}
            onModeWidthHint={hintRightWidth}
            resolvedMode={rightMode}
          />
        </ResizablePanel>
      </ResizablePanelGroup>
      <CommandPalette
        open={paletteShown}
        onOpenChange={handlePaletteOpenChange}
        currentWorkflowId={workflowId}
        onAddNode={handleAddFromPalette}
        onSave={handleSave}
        onRun={handleRun}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onAutoLayout={handleAutoLayout}
        onExportJson={handleExportJson}
        onImportJsonRequest={handleImportRequest}
        onAskCopilot={handleAskCopilot}
      />
      <ShortcutsCheatsheet open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
      <SpotlightSearch
        open={spotlightOpen}
        onOpenChange={setSpotlightOpen}
        store={useStore}
        reactFlowInstance={reactFlowInstance}
        animationsEnabled={perfTier.flags.edgeAnimations}
      />
      <CanvasContextMenu
        open={ctxMenu.open}
        position={ctxMenu.position}
        target={ctxMenu.target}
        store={useStore}
        onClose={closeCtxMenu}
        onAddNodeAtPosition={ctxAddNodeAtPosition}
        onResetView={ctxResetView}
        onConfigureNode={ctxConfigureNode}
        onRunFromNode={ctxRunFromNode}
        onRunSingleNode={ctxRunSingleNode}
        onCopyNode={ctxCopyNode}
        onEditEdgeLabel={ctxEditEdgeLabel}
        onPaste={ctxPaste}
      />
      {runInputsDialog}
      {previewDialog}
    </div>
  )
}

export interface WorkflowEditorCanvasProps {
  onReady?: () => void
  store: EditorStore
}

export function WorkflowEditorCanvas({ store, onReady }: WorkflowEditorCanvasProps) {
  return (
    <ReactFlowProvider>
      <EditorStoreProvider store={store}>
        <CanvasInner store={store} onReady={onReady} />
      </EditorStoreProvider>
    </ReactFlowProvider>
  )
}
