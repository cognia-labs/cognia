"use client"

/**
 * Canvas Side Panels — the Canvas guild's right rail, a `ContextWorkbench`
 * host (ADR-0083).
 *
 * One shell. The pre-0083 Tabs container that used to switch between
 * Suggestions / History / Comments / Collaboration / Execution is gone; each of
 * those is a panel definition below, grouped onto the shared activity rail, and
 * routing lives in `contextWorkbenchStore`. The panel *bodies* (`SuggestionsHost`,
 * `HistoryHost`, `CollaborationHost`, `ExecutionHost`, `CanvasOutlinePanel`) are
 * unchanged.
 *
 * Comments are the one surface that did change owner: the canvas-only
 * `CommentPanel` over `stores/canvas/comment-store` was superseded by the
 * cross-resource `ContextCommentsPanel` over `lib/db/context-comments`. The
 * store itself stays — `lib/plugin/api/canvas-api.ts` and `lib/canvas/dexie-bridge.ts`
 * are still its consumers.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { motion } from "motion/react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
} from "@/components/ui/empty"
import {
  Lightbulb,
  History as HistoryIcon,
  MessageSquare,
  Wand2,
  Users,
  Play,
  ListTree,
  Eye,
  InfoIcon,
} from "lucide-react"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { flushPendingCanvasEdits } from "@/lib/canvas/pending-edits"
import {
  CANVAS_RIGHT_MODE_PERCENT,
  useCanvasLayoutStore,
} from "@/stores/canvas/canvas-layout-store"
import { workbenchModeForPercent } from "@/lib/ui/panel-snap"
import {
  usePanelInput,
  usePanelInputs,
  type PanelInputs,
} from "@/hooks/context-workbench/use-panel-inputs"
import type { CanvasDocument } from "@cognia/plugin-contract/types/artifact/artifact"
import { STAGGER_CHILD, STAGGER_CONTAINER } from "@/lib/ui/motion"
import { SuggestionsPanel } from "./suggestions-panel"
import { VersionHistoryPanel } from "./version-history-panel"
import {
  useSharedCanvasCollaborationOptional,
  CanvasCollaborationProvider,
} from "./canvas-actions-context"
import type { UseCollaborativeSessionReturn } from "@/hooks/canvas/use-collaborative-session"
import { CollaborationPanel } from "./collaboration-panel"
import { CodeExecutionPanel } from "./code-execution-panel"
import { CanvasOutlinePanel, countCanvasSymbols, parseCanvasSymbols } from "./canvas-outline-panel"
import { useCanvasCodeExecution } from "@/hooks/canvas"
import { useCanvasCollaborationEnabled } from "@/hooks/canvas/use-canvas-collaboration-enabled"
import { PluginExtensionSlot } from "@/components/plugins/plugin-extension-slot"
import { ContextWorkbench } from "@/components/context-workbench/context-workbench"
import { useContextWorkbenchStore } from "@/stores/context-workbench/context-workbench-store"
import type {
  ContextPanelDefinition,
  ContextPanelMode,
  ContextResource,
} from "@cognia/plugin-contract/types/context-workbench"
import { ResourceWorkbenchChatPanel } from "@/components/context-workbench/resource-workbench-chat-panel"
import { CanvasAiPanel } from "./canvas-ai-panel"
import { CanvasReviewView } from "./canvas-review-view"
import { CanvasPreviewPane } from "./canvas-preview-pane"
import { CANVAS_EXECUTE_EVENT, type CanvasExecuteDetail } from "./canvas-execute-event"
import { ContextMetadataPanel } from "@/components/context-workbench/context-metadata-panel"
import { ContextCommentsPanel } from "@/components/context-workbench/context-comments-panel"
import { CanvasExportMenu } from "./canvas-export-menu"
import { CanvasLanguageSelect } from "./canvas-language-select"
import {
  DocumentFormatToolbar,
  type FormatAction,
} from "@/components/document/document-format-toolbar"
import { useContextWorkbenchInstanceId } from "@/hooks/context-workbench/use-context-workbench-instance-id"
import { resolveContextCapabilities } from "@/lib/context-workbench/capabilities"
import { useContextCommentBadge } from "@/hooks/context-workbench/use-context-comment-badge"
import { useCanvasCommentAnchors } from "@/hooks/canvas/use-canvas-comment-anchors"

export interface CanvasSidePanelsProps {
  mobile?: boolean
  /** The shell has shrunk this column to the activity rail. */
  railOnly?: boolean
}

export function CanvasSidePanels({ mobile = false, railOnly = false }: CanvasSidePanelsProps) {
  const shared = useSharedCanvasCollaborationOptional()
  // When mounted standalone outside CanvasShell (stories, tests, embeds),
  // provide the collaboration session above ContextWorkbench so React Activity
  // panel switches never tear down the active session.
  if (!shared) {
    return (
      <CanvasCollaborationProvider>
        <CanvasContextWorkbench mobile={mobile} railOnly={railOnly} />
      </CanvasCollaborationProvider>
    )
  }
  return <CanvasContextWorkbench mobile={mobile} railOnly={railOnly} />
}

/**
 * The facts the panel bodies read, held in one store whose identity never
 * changes (`usePanelInputs`). The renderers are created once and read their
 * slice from here, so a selection change, a save or a version bump re-renders
 * a panel instead of remounting it — a remount threw away state like an
 * unsent comment draft. A panel that must start over for a different document
 * keys its body by the document id.
 */
interface CanvasPanelInputs {
  activeId: string | null
  document: CanvasDocument | undefined
  textSelection: { start: number; end: number } | undefined
  canvasAnchors: ReturnType<typeof useCanvasCommentAnchors>
}

type CanvasInputs = { inputs: PanelInputs<CanvasPanelInputs> }

function CanvasAiActionsRenderer({ inputs }: CanvasInputs) {
  const activeId = usePanelInput(inputs, (input) => input.activeId)
  return activeId ? <CanvasAiPanel key={activeId} documentId={activeId} /> : null
}

function CanvasResourceChatRenderer({ inputs }: CanvasInputs) {
  // Flush pending editor/collaborative buffers and read at call time so the
  // chat always quotes the newest text without re-rendering per keystroke (W04).
  const getResourceContext = useCallback(() => {
    const id = inputs.getState().activeId
    if (id) {
      flushPendingCanvasEdits(id)
      const latest = useArtifactStore.getState().canvasDocuments[id]
      if (latest) return latest.content
    }
    return inputs.getState().document?.content ?? ""
  }, [inputs])
  return <ResourceWorkbenchChatPanel getResourceContext={getResourceContext} />
}

function CanvasSuggestionsRenderer({ inputs }: CanvasInputs) {
  const activeId = usePanelInput(inputs, (input) => input.activeId)
  return activeId ? <SuggestionsHost key={activeId} documentId={activeId} /> : null
}

function CanvasCommentsRenderer({ inputs }: CanvasInputs) {
  const activeId = usePanelInput(inputs, (input) => input.activeId)
  const document = usePanelInput(inputs, (input) => input.document)
  const textSelection = usePanelInput(inputs, (input) => input.textSelection)
  const canvasAnchors = usePanelInput(inputs, (input) => input.canvasAnchors)
  if (!activeId || !document) return null
  const revision = document.currentVersionId ?? document.updatedAt.toISOString()
  return (
    <ContextCommentsPanel
      // A different document starts a fresh draft; a new selection or a save on
      // the same one must not.
      key={activeId}
      resource={{
        kind: "canvas-document",
        id: activeId,
        projectId: document.projectId,
      }}
      revision={revision}
      anchor={
        textSelection
          ? {
              kind: "text-range",
              start: textSelection.start,
              end: textSelection.end,
              revision,
              // Present only when a shared document is open. A comment written
              // with one follows the text it was about instead of being greyed
              // out by the next edit anywhere above it.
              crdt: canvasAnchors.encode(textSelection.start, textSelection.end),
            }
          : undefined
      }
      resolveAnchor={canvasAnchors.resolve}
    />
  )
}

function CanvasCollaborationRenderer({ inputs }: CanvasInputs) {
  const activeId = usePanelInput(inputs, (input) => input.activeId)
  const collaboration = useSharedCanvasCollaborationOptional()
  return activeId ? (
    <CollaborationHost
      key={activeId}
      documentId={activeId}
      collaboration={collaboration ?? undefined}
    />
  ) : null
}

function CanvasPropertiesRenderer({ inputs }: CanvasInputs) {
  const tWorkbench = useTranslations("contextWorkbench")
  const activeId = usePanelInput(inputs, (input) => input.activeId)
  const document = usePanelInput(inputs, (input) => input.document)
  if (!document) return null
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center border-b p-2">
        <CanvasLanguageSelect documentId={activeId} />
      </div>
      {document.type === "text" ? (
        <div className="border-b p-2">
          <DocumentFormatToolbar
            onAction={(action) =>
              window.dispatchEvent(
                new CustomEvent<{ action: FormatAction }>("canvas-format", {
                  detail: { action },
                })
              )
            }
            className="border-0 bg-transparent p-0 justify-start"
          />
        </div>
      ) : null}
      <ContextMetadataPanel
        title={tWorkbench("metadata.canvasTitle")}
        fields={[
          { label: tWorkbench("metadata.language"), value: document.language },
          { label: tWorkbench("metadata.documentType"), value: document.type },
          {
            label: tWorkbench("metadata.saveState"),
            value: document.editorContext?.saveState ?? tWorkbench("metadata.unknown"),
          },
          {
            label: tWorkbench("metadata.revision"),
            value: document.currentVersionId ?? tWorkbench("metadata.unknown"),
          },
          {
            label: tWorkbench("metadata.updatedAt"),
            value: document.updatedAt.toLocaleString(),
          },
        ]}
      />
    </div>
  )
}

function CanvasOutlineRenderer({ inputs }: CanvasInputs) {
  const activeId = usePanelInput(inputs, (input) => input.activeId)
  return activeId ? <CanvasOutlinePanel key={activeId} documentId={activeId} /> : null
}

function CanvasProposalReviewRenderer({ inputs }: CanvasInputs) {
  const activeId = usePanelInput(inputs, (input) => input.activeId)
  return activeId ? (
    <CanvasReviewView key={activeId} documentId={activeId} panelMode="desktop" />
  ) : null
}

function CanvasHistoryRenderer({ inputs }: CanvasInputs) {
  const activeId = usePanelInput(inputs, (input) => input.activeId)
  return activeId ? <HistoryHost key={activeId} documentId={activeId} /> : null
}

function CanvasPreviewRenderer({ inputs }: CanvasInputs) {
  const activeId = usePanelInput(inputs, (input) => input.activeId)
  return activeId ? (
    <div key={activeId} className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center justify-end border-b px-2">
        <CanvasExportMenu documentId={activeId} />
      </div>
      <CanvasPreviewPane documentId={activeId} className="min-h-0 flex-1" />
    </div>
  ) : null
}

function CanvasExecutionRenderer({ inputs }: CanvasInputs) {
  const activeId = usePanelInput(inputs, (input) => input.activeId)
  return activeId ? <ExecutionHost key={activeId} documentId={activeId} /> : null
}

/**
 * The workbench header's Narrow/Wide buttons, handed to the shell (which owns
 * the column's pixels), and the preset the column is actually at, for their
 * highlight. Same contract as the chat dock: a hint that names a panel is a
 * panel activation and moves nothing — only the buttons resize.
 */
function useCanvasWidthHint() {
  const requestRightMode = useCanvasLayoutStore((state) => state.requestRightMode)
  const onModeWidthHint = useCallback(
    (mode: ContextPanelMode, panelId?: string) => {
      if (mode === "focus" || panelId) return
      requestRightMode(mode)
    },
    [requestRightMode]
  )
  const resolvedMode = useCanvasLayoutStore((state) =>
    workbenchModeForPercent(state.rightSize, CANVAS_RIGHT_MODE_PERCENT)
  )
  return { onModeWidthHint, resolvedMode }
}

function CanvasContextWorkbench({ mobile, railOnly }: { mobile: boolean; railOnly: boolean }) {
  const tPanels = useTranslations("canvas.panels")
  const workbenchInstanceId = useContextWorkbenchInstanceId("canvas")
  const activeId = useArtifactStore((state) => state.activeCanvasId)
  const document = useArtifactStore((state) =>
    state.activeCanvasId ? state.canvasDocuments[state.activeCanvasId] : undefined
  )
  const getCanvasVersions = useArtifactStore((state) => state.getCanvasVersions)
  const pendingReview = useArtifactStore((state) =>
    activeId ? (state.pendingReviews[activeId] ?? null) : null
  )
  const hadPendingReview = useRef(false)
  const activeRightTab = useCanvasLayoutStore((state) => state.activeRightTab)
  const setRightCollapsed = useCanvasLayoutStore((state) => state.setRightCollapsed)
  const setMobileRightOpen = useCanvasLayoutStore((state) => state.setMobileRightOpen)
  // `resetLayout` had lived on the store with no caller since it was written,
  // so a canvas shell dragged to an unusable split had no way back. Same entry
  // point as the chat dock's, in the workbench header's layout menu.
  const resetCanvasLayout = useCanvasLayoutStore((state) => state.resetLayout)
  const navigatePanel = useContextWorkbenchStore((state) => state.navigatePanel)
  const smartReveal = useContextWorkbenchStore((state) => state.smartReveal)
  const unresolvedCommentCount = useContextCommentBadge("canvas-document", activeId)
  const canvasAnchors = useCanvasCommentAnchors(activeId)
  const scopeKey = activeId ? `${workbenchInstanceId}::canvas:${activeId}` : null
  const activeScopePanelId = useContextWorkbenchStore((state) =>
    scopeKey ? (state.layouts[scopeKey]?.activePanelId ?? null) : null
  )
  const [selectionState, setSelectionState] = useState<
    { documentId: string; start: number; end: number } | undefined
  >()
  const textSelection = useMemo(
    () =>
      selectionState?.documentId === activeId
        ? { start: selectionState.start, end: selectionState.end }
        : undefined,
    [activeId, selectionState]
  )

  useEffect(() => {
    const handleSelection = (event: Event) => {
      const detail = (event as CustomEvent<{ documentId: string; start: number; end: number }>)
        .detail
      if (!activeId || detail.documentId !== activeId) return
      setSelectionState(detail.start === detail.end ? undefined : detail)
    }
    window.addEventListener("canvas-context-selection", handleSelection)
    return () => window.removeEventListener("canvas-context-selection", handleSelection)
  }, [activeId])

  useEffect(() => {
    if (!scopeKey || activeScopePanelId) return
    navigatePanel(scopeKey, activeRightTab, "narrow")
  }, [activeRightTab, activeScopePanelId, navigatePanel, scopeKey])

  useEffect(() => {
    const appeared = !hadPendingReview.current && pendingReview !== null
    hadPendingReview.current = pendingReview !== null
    if (appeared && scopeKey) {
      smartReveal(scopeKey, "proposal-review", "wide")
    }
  }, [pendingReview, scopeKey, smartReveal])

  const inputs = usePanelInputs<CanvasPanelInputs>({
    activeId: activeId ?? null,
    document,
    textSelection,
    canvasAnchors,
  })
  // Created once: a renderer is a component type, so rebuilding these on every
  // selection or save remounted every panel (ADR-0083's retained panels lost
  // their state, the Comments draft among them).
  const renderers = useMemo(
    () => ({
      aiActions: () => <CanvasAiActionsRenderer inputs={inputs} />,
      resourceChat: () => <CanvasResourceChatRenderer inputs={inputs} />,
      suggestions: () => <CanvasSuggestionsRenderer inputs={inputs} />,
      comments: () => <CanvasCommentsRenderer inputs={inputs} />,
      collaboration: () => <CanvasCollaborationRenderer inputs={inputs} />,
      properties: () => <CanvasPropertiesRenderer inputs={inputs} />,
      outline: () => <CanvasOutlineRenderer inputs={inputs} />,
      proposalReview: () => <CanvasProposalReviewRenderer inputs={inputs} />,
      history: () => <CanvasHistoryRenderer inputs={inputs} />,
      preview: () => <CanvasPreviewRenderer inputs={inputs} />,
      execution: () => <CanvasExecutionRenderer inputs={inputs} />,
    }),
    [inputs]
  )
  const widthHint = useCanvasWidthHint()

  const panels = useMemo<ContextPanelDefinition[]>(
    () => [
      {
        id: "ai-actions",
        activity: "ai",
        labelKey: "contextWorkbench.aiActions",
        icon: Wand2,
        order: 1,
        appliesTo: (resource) => resource.kind === "canvas-document",
        retention: "stateful",
        renderer: renderers.aiActions,
      },
      {
        id: "resource-chat",
        activity: "ai",
        labelKey: "contextWorkbench.resourceChat",
        icon: Lightbulb,
        order: 5,
        appliesTo: (resource) => resource.kind === "canvas-document",
        retention: "stateful",
        requiresChatScope: true,
        renderer: renderers.resourceChat,
      },
      {
        id: "suggestions",
        activity: "ai",
        labelKey: "canvas.panels.suggestions",
        icon: Lightbulb,
        order: 10,
        appliesTo: (resource) => resource.kind === "canvas-document",
        retention: "stateful",
        getBadge: () =>
          (document?.aiSuggestions ?? []).filter((suggestion) => suggestion.status === "pending")
            .length,
        renderer: renderers.suggestions,
      },
      {
        id: "comments",
        activity: "comments",
        labelKey: "canvas.panels.comments",
        icon: MessageSquare,
        order: 20,
        appliesTo: (resource) => resource.kind === "canvas-document",
        retention: "stateful",
        getBadge: () => unresolvedCommentCount,
        renderer: renderers.comments,
      },
      {
        id: "collaboration",
        activity: "comments",
        labelKey: "canvas.panels.collaboration",
        icon: Users,
        order: 30,
        appliesTo: (resource) => resource.kind === "canvas-document",
        retention: "stateful",
        renderer: renderers.collaboration,
      },
      {
        id: "properties",
        activity: "inspect",
        labelKey: "contextWorkbench.metadata.canvasTitle",
        icon: InfoIcon,
        order: 35,
        appliesTo: (resource) => resource.kind === "canvas-document",
        retention: "stateful",
        renderer: renderers.properties,
      },
      {
        id: "outline",
        activity: "inspect",
        labelKey: "canvas.panels.outline",
        icon: ListTree,
        order: 40,
        appliesTo: (resource) => resource.kind === "canvas-document",
        retention: "stateful",
        getBadge: () => countCanvasSymbols(parseCanvasSymbols(document)),
        renderer: renderers.outline,
      },
      {
        id: "proposal-review",
        activity: "review",
        labelKey: "contextWorkbench.proposalReview",
        icon: HistoryIcon,
        order: 45,
        appliesTo: (resource) => resource.kind === "canvas-document",
        retention: "stateful",
        preferredMode: "wide",
        getBadge: () => (pendingReview ? 1 : 0),
        renderer: renderers.proposalReview,
      },
      {
        id: "history",
        activity: "review",
        labelKey: "canvas.panels.history",
        icon: HistoryIcon,
        order: 44,
        appliesTo: (resource) => resource.kind === "canvas-document",
        retention: "stateful",
        preferredMode: "wide",
        getBadge: () => (activeId ? getCanvasVersions(activeId).length : 0),
        renderer: renderers.history,
      },
      {
        id: "preview",
        activity: "preview-run",
        labelKey: "canvas.previewAction",
        icon: Eye,
        order: 50,
        appliesTo: (resource) => resource.kind === "canvas-document",
        retention: "stateful",
        preferredMode: "wide",
        renderer: renderers.preview,
      },
      {
        id: "execution",
        activity: "preview-run",
        labelKey: "canvas.panels.execution",
        icon: Play,
        order: 60,
        appliesTo: (resource) => resource.kind === "canvas-document",
        retention: "stateful",
        preferredMode: "wide",
        renderer: renderers.execution,
      },
    ],
    [activeId, document, getCanvasVersions, pendingReview, renderers, unresolvedCommentCount]
  )

  // No document to describe, so there is no resource to build a workbench
  const revision = document
    ? (document.currentVersionId ?? document.updatedAt.toISOString())
    : undefined
  const isRunnable = document?.type === "code"
  const resource = useMemo<ContextResource | null>(() => {
    if (!activeId || !revision) return null
    return {
      kind: "canvas-document",
      documentId: activeId,
      revision,
      selection: textSelection
        ? { kind: "canvas", blockIds: [], text: { kind: "text", ...textSelection } }
        : undefined,
      capabilities: resolveContextCapabilities({
        kind: "canvas-document",
        runnable: isRunnable,
      }),
    }
  }, [activeId, isRunnable, revision, textSelection])

  const handleCollapse = useCallback(() => {
    if (mobile) setMobileRightOpen(false)
    else setRightCollapsed(true)
  }, [mobile, setMobileRightOpen, setRightCollapsed])

  const handleEnsureVisible = useCallback(() => {
    if (mobile) setMobileRightOpen(true)
    else setRightCollapsed(false)
  }, [mobile, setMobileRightOpen, setRightCollapsed])

  // around. The rail would render a row of buttons that all lead nowhere, so
  // show the hint instead — the same one the pre-workbench rail showed here.
  if (!activeId || !document || !resource) {
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-col" data-testid="canvas-side-panels-empty">
        <Empty className="border-0 p-4 text-xs">
          <EmptyHeader>
            <EmptyDescription className="text-xs">{tPanels("emptyHint")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PluginExtensionSlot
        point="canvas.sidebar"
        className="flex flex-col gap-1 border-b bg-muted/20 px-2 py-1 empty:hidden"
      />
      <ContextWorkbench
        workbenchInstanceId={workbenchInstanceId}
        resource={resource}
        panels={panels}
        onCollapse={handleCollapse}
        onEnsureVisible={handleEnsureVisible}
        railOnly={mobile ? false : railOnly}
        onResetLayout={resetCanvasLayout}
        placement={mobile ? "mobile-sheet" : "adjacent-editor"}
        manageOwnWidth={false}
        // The column's width is the shell's, so the header's Narrow/Wide go to
        // it; the Sheet on a phone has no width to change.
        {...(mobile
          ? {}
          : { onModeWidthHint: widthHint.onModeWidthHint, resolvedMode: widthHint.resolvedMode })}
        className="w-full flex-1"
      />
    </div>
  )
}

/**
 * Wraps the Cognia SuggestionsPanel with the active document's
 * suggestions list pulled from the artifact store.
 */
function SuggestionsHost({ documentId }: { documentId: string }) {
  const t = useTranslations("canvas.panels")
  const doc = useArtifactStore((s) => s.canvasDocuments[documentId])
  const suggestions = doc?.aiSuggestions ?? []

  if (suggestions.length === 0) {
    return (
      <Empty className="h-full border-0">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Lightbulb />
          </EmptyMedia>
          <EmptyDescription className="text-xs">{t("suggestionsEmpty")}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }
  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <SuggestionsPanel documentId={documentId} suggestions={suggestions} proposalFirst />
    </div>
  )
}

/**
 * Renders the Cognia VersionHistoryPanel as a Sheet trigger button.
 * The panel itself opens its own Sheet with full diff support.
 */
function HistoryHost({ documentId }: { documentId: string }) {
  const t = useTranslations("canvas.panels")
  const getCanvasVersions = useArtifactStore((s) => s.getCanvasVersions)
  const versions = getCanvasVersions(documentId)

  if (versions.length === 0) {
    return (
      <Empty className="h-full border-0">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <HistoryIcon />
          </EmptyMedia>
          <EmptyDescription className="text-xs">{t("historyEmpty")}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  const recent = versions.slice(0, 3)

  return (
    <div className="flex h-full flex-col">
      <motion.div
        className="flex-1 min-h-0 overflow-y-auto p-3 space-y-1"
        variants={STAGGER_CONTAINER}
        initial="initial"
        animate="animate"
      >
        {recent.map((v) => (
          <motion.div
            key={v.id}
            variants={STAGGER_CHILD}
            className="flex items-center gap-2 text-xs text-muted-foreground py-1"
          >
            <span className="truncate flex-1">
              {v.description || new Date(v.createdAt).toLocaleString()}
            </span>
            {v.isAutoSave && (
              <Badge variant="outline" className="text-[9px] px-1 h-4 shrink-0">
                <AutoSaveTag />
              </Badge>
            )}
          </motion.div>
        ))}
        {versions.length > 3 && (
          <p className="text-[10px] text-muted-foreground/60 pt-1">
            {t("moreVersions", { count: versions.length - 3 })}
          </p>
        )}
      </motion.div>
      <div className="p-3 pt-0">
        <VersionHistoryPanel
          documentId={documentId}
          trigger={
            <Button size="sm" variant="outline" className="w-full text-xs">
              <HistoryIcon className="mr-2 size-3.5" />
              {t("openHistory", { default: "Open full history" })}
              <span className="ml-1 opacity-60">({versions.length})</span>
            </Button>
          }
        />
      </div>
    </div>
  )
}

function AutoSaveTag() {
  const tRoot = useTranslations("canvas")
  return <>{tRoot("autoTag")}</>
}

/**
 * Mounts the Cognia CollaborationPanel content inline so the user
 * can see participants + connection state directly in the right rail.
 */
function CollaborationHost({
  documentId,
  collaboration,
}: {
  documentId: string
  collaboration?: UseCollaborativeSessionReturn
}) {
  const t = useTranslations("canvas.panels")
  // Feature-flag gate: `canvas.collaboration.v1` (build, local opt-out only),
  // narrowed by the org's server decision. When disabled, the panel shows the
  // hint but no "open collaboration" entry.
  const collaborationEnabled = useCanvasCollaborationEnabled()
  const doc = useArtifactStore((s) => s.canvasDocuments[documentId])
  return (
    <Empty className="h-full border-0">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Users />
        </EmptyMedia>
        <EmptyDescription className="text-xs">{t("collabHint")}</EmptyDescription>
      </EmptyHeader>
      {collaborationEnabled && (
        <EmptyContent>
          <CollaborationPanel
            documentId={documentId}
            documentContent={doc?.content ?? ""}
            collaboration={collaboration}
            trigger={
              <Button size="sm" variant="outline" className="text-xs">
                <Users className="mr-2 size-3.5" />
                {t("openCollab", { default: "Open collaboration" })}
              </Button>
            }
          />
        </EmptyContent>
      )}
    </Empty>
  )
}

/**
 * Mounts the Cognia CodeExecutionPanel inline. The hook performs the
 * sandboxed run via `lib/native/code-execution-strategy.ts` which
 * routes JS to an iframe and Python through the Tauri sidecar.
 */
function ExecutionHost({ documentId }: { documentId: string }) {
  const doc = useArtifactStore((s) => s.canvasDocuments[documentId])
  const language = doc?.language ?? "javascript"
  const { execute, cancel, clear, result, isExecuting, showOutput, availabilityFor } =
    useCanvasCodeExecution()
  const availability = availabilityFor(language)
  const handleCancel = useCallback(() => cancel(), [cancel])
  const handleClear = useCallback(() => clear(), [clear])

  const run = useCallback(() => {
    flushPendingCanvasEdits(documentId)
    const current = useArtifactStore.getState().canvasDocuments[documentId]
    if (!current) return
    void execute(current.content, current.language)
  }, [documentId, execute])

  // The `run` AI action delegates here rather than asking a model to describe
  // what it thinks the code would do. Reading the document from the store at
  // call time keeps the run on the newest buffer even when the event arrives
  // from the editor pane a beat after a commit.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<CanvasExecuteDetail>).detail
      if (detail?.documentId !== documentId) return
      run()
    }
    window.addEventListener(CANVAS_EXECUTE_EVENT, handler as EventListener)
    return () => window.removeEventListener(CANVAS_EXECUTE_EVENT, handler as EventListener)
  }, [documentId, run])

  return (
    <CodeExecutionPanel
      code={doc?.content ?? ""}
      result={result}
      isExecuting={isExecuting}
      language={language}
      onExecute={run}
      onCancel={handleCancel}
      onClear={handleClear}
      unavailableReason={availability.reason}
      showOutput={showOutput}
      className="border-t-0"
    />
  )
}
