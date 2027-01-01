/**
 * Artifact Store - manages artifacts, canvas documents, and analysis results.
 *
 * Ported from Cognia. Drops realtime-collaboration plumbing (no remote
 * Participants in this build) and the AI-workbench review/history retention
 * helpers (no AI workbench UI in cognia-next yet). The persisted shape stays
 * compatible with Cognia's `cognia-artifacts` localStorage namespace at
 * schema version 3 — fields the upstream app writes are silently kept on the
 * canvas document, just not exposed through the cognia-next surface.
 */

"use client"

import { registerAccountStorageLifecycle } from "@/lib/accounts/account-storage-registry"
import { onActiveDatabaseChange } from "@/lib/db/schema"

import { create } from "zustand"
import { persist } from "zustand/middleware"
import {
  createAccountScopedPersistLifecycle,
  keepSavedState,
  oneOf,
  persistCoalescedLocalStorage,
  readPersistedStorageState,
  restoreFields,
  withoutPersistWrites,
} from "@/stores/persist-storage"
import { nanoid } from "nanoid"
import { sameValue } from "@/lib/utils/stable-json"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import { getPluginRateLimiter, RateLimitError } from "@/lib/plugin/security/rate-limiter"
import { loggers } from "@cognia/logging"
import { isArtifactProtected, protectedAmong } from "@/lib/artifacts/installed-guard"
import { useCanvasSettingsStore } from "@/stores/canvas/canvas-settings-store"
import { useCanvasLayoutStore } from "@/stores/canvas/canvas-layout-store"
import { disposeCanvasDocument } from "@/lib/canvas/document-disposal"
import { flushPendingCanvasEdits, syncCanvasExternalContent } from "@/lib/canvas/pending-edits"
import { applyCanvasSuggestionToContent } from "@/lib/canvas/utils"
import { useProjectStore } from "@/stores/project/project-store"
import { useChatStore } from "@/stores/chat"
import { useDockTabsStore } from "@/stores/artifact/dock-tabs-store"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import {
  registerArtifactSources,
  registerArtifactTransfer,
  workspaceOwnsArtifact,
  workspaceOwnsCanvas,
  registerProjectBucketPurger,
  type WorkspaceArtifactSelection,
} from "@/lib/project/project-bucket-purge"
import { sessionWorkspaceId } from "@/lib/workspace/session-workspace"
// Pure diff → hunk → apply engine (no `ai`/provider imports — safe for this
// persisted, widely-imported store). See lib/ai/generation/canvas-review.ts.
import {
  buildCanvasReview,
  applyAcceptedCanvasReviewItems,
  rebaseCanvasProposal,
  isCanvasReviewStale,
} from "@/lib/ai/generation/canvas-review"

/**
 * Active workspace id for stamping new work products (Workspace isolation,
 * Dexie v86). Read lazily from the project store so this localStorage-backed
 * store never has to subscribe; `null` before the project store hydrates.
 */
function activeProjectId(): string | null {
  return useProjectStore.getState().activeProjectId
}

/**
 * The conversation the user is currently looking at. Read lazily for the same
 * reason as {@link activeProjectId} — this store is persisted and imported
 * nearly everywhere, so it must not subscribe to the chat store.
 *
 * `chatStore` does not import this module, so the dependency is one-way.
 */
function focusedSessionId(): string | null {
  return useChatStore.getState().activeSessionId
}
import type { PluginCanvasDocument } from "@cognia/plugin-contract/types/plugin/plugin"
import {
  buildArtifactSourceMetadata,
  buildDerivedArtifactMetadata,
  isDuplicateArtifactSource,
} from "@/lib/artifacts/source-metadata"
import type {
  Artifact,
  ArtifactType,
  ArtifactLanguage,
  ArtifactRuntimeHealth,
  SettledArtifactRuntimeHealth,
  ArtifactMetadata,
  ArtifactAuthoringOrigin,
  CanvasDocumentCreator,
  ArtifactWorkspaceScope,
  ArtifactWorkspaceState,
  ArtifactWorkspaceReturnContext,
  ArtifactVersion,
  CanvasActionHistoryEntry,
  CanvasAIWorkbenchState,
  CanvasEditorContext,
  CanvasDocument,
  CanvasDocumentVersion,
  CanvasSuggestion,
  CanvasPendingReview,
  CanvasReviewItemStatus,
  CanvasWorkbenchActionType,
  ArtifactDetectionConfig,
  ArtifactReviewReceipt,
  DetectedArtifact,
} from "@cognia/plugin-contract/types/artifact/artifact"
import { ARTIFACT_TYPES } from "@cognia/plugin-contract/types/artifact/artifact"

/**
 * Cap on staged review receipts. A session spent churning through proposals
 * must not grow the next prompt without bound; the oldest go first.
 */
const MAX_REVIEW_RECEIPTS = 10

/**
 * Stage a review outcome, keeping at most one receipt per artifact.
 *
 * Re-diffing and rejecting twice before sending is one thing to tell the
 * assistant, not two — and the latest verdict is the true one, so the newer
 * receipt replaces the older rather than queueing behind it.
 */
function appendReviewReceipt(
  receipts: ArtifactReviewReceipt[],
  next: ArtifactReviewReceipt
): ArtifactReviewReceipt[] {
  return [...receipts.filter((r) => r.artifactId !== next.artifactId), next].slice(
    -MAX_REVIEW_RECEIPTS
  )
}

/**
 * Value identity for a receipt. There is no id — `appendReviewReceipt` keys on
 * `artifactId` — so consuming one after a committed send compares the verdict
 * itself, letting a newer verdict for the same artifact survive.
 */
function reviewReceiptIdentity(r: ArtifactReviewReceipt): string {
  return `${r.sessionId}\0${r.artifactId}\0${r.outcome}\0${r.accepted}\0${r.total}`
}

/** Maximum number of auto-save canvas versions retained per document */
const MAX_CANVAS_AUTOSAVE_VERSIONS = 30

/**
 * How many past AI actions a document remembers. The history rides on the
 * document row, which is mirrored to Dexie on every change, so an unbounded
 * list would grow the write with the session.
 */
export const MAX_CANVAS_ACTION_HISTORY = 25

/** The empty workbench, so a document written before the field existed reads. */
export const DEFAULT_CANVAS_WORKBENCH: CanvasAIWorkbenchState = {
  promptDraft: "",
  selectedPresetAction: null,
  attachments: [],
  actionHistory: [],
  isInlineCommandOpen: false,
}
/** The default persist bucket; signed-in accounts use `<key>:<localAccountId>`. */
export const ARTIFACT_STORAGE_KEY = "cognia-artifacts"

// Also invalidate async work when an account is cleared and then reactivated.
let artifactStorageGeneration = 0

function artifactAccountStorageKey(accountId: string): string {
  return `${ARTIFACT_STORAGE_KEY}:${accountId}`
}

/**
 * Synthetic plugin id used by host-side rate limiting for high-frequency
 * canvas dispatches. The token bucket per (pluginId, operation) lets us
 * debounce dispatches without dropping legitimate traffic.
 */
const HOST_RATE_LIMIT_OWNER = "__host:canvas__"
const CANVAS_CONTENT_CHANGE_OP = "canvas:contentChange"
const CANVAS_SELECTION_OP = "canvas:selection"

function ensureCanvasRateLimits(limiter: ReturnType<typeof getPluginRateLimiter>): void {
  // Register lazily on every call: the flag-on-module pattern desyncs if the
  // limiter singleton is reset (tests do this) while the flag stays true.
  // High-frequency editor events: cap at 30/sec each (≈one frame at 30fps).
  if (!limiter.getLimit(CANVAS_CONTENT_CHANGE_OP)) {
    limiter.setLimit(CANVAS_CONTENT_CHANGE_OP, { capacity: 30, refillPerSecond: 30 })
  }
  if (!limiter.getLimit(CANVAS_SELECTION_OP)) {
    limiter.setLimit(CANVAS_SELECTION_OP, { capacity: 30, refillPerSecond: 30 })
  }
}

function shouldDispatchHighFrequency(operation: string): boolean {
  const limiter = getPluginRateLimiter()
  ensureCanvasRateLimits(limiter)
  try {
    limiter.check(HOST_RATE_LIMIT_OWNER, operation)
    return true
  } catch (error) {
    if (error instanceof RateLimitError) return false
    // Unexpected limiter error — surface in debug logs but don't break the host.
    loggers.store.debug("canvas.rate-limit.unexpected-error", { operation })
    return false
  }
}

/** Single-pass scan from 1-based (line, column) to UTF-16 offset without splitting the string. */
function lineColumnPairToOffsets(
  content: string,
  startPos: { lineNumber: number; column: number },
  endPos: { lineNumber: number; column: number }
): { start: number; end: number } {
  let line = 1
  let lineStart = 0
  let startOffset: number | null = null
  let endOffset: number | null = null
  const maxLine = Math.max(startPos.lineNumber, endPos.lineNumber)

  if (startPos.lineNumber === 1) {
    startOffset = Math.min(content.length, Math.max(0, startPos.column - 1))
  }
  if (endPos.lineNumber === 1) {
    endOffset = Math.min(content.length, Math.max(0, endPos.column - 1))
  }

  for (let i = 0; i < content.length && (startOffset === null || endOffset === null); i += 1) {
    if (content.charCodeAt(i) === 10) {
      line += 1
      lineStart = i + 1
      if (startOffset === null && line === startPos.lineNumber) {
        startOffset = Math.min(content.length, lineStart + Math.max(0, startPos.column - 1))
      }
      if (endOffset === null && line === endPos.lineNumber) {
        endOffset = Math.min(content.length, lineStart + Math.max(0, endPos.column - 1))
      }
      if (line > maxLine) break
    }
  }

  return {
    start: startOffset ?? content.length,
    end: endOffset ?? content.length,
  }
}

function selectionToOffsets(
  content: string,
  selection: CanvasEditorContext["selection"]
): { start: number; end: number; text: string } | null {
  if (!selection) return null
  const startLineNumber = (selection as { startLineNumber?: number }).startLineNumber
  const startColumn = (selection as { startColumn?: number }).startColumn
  const endLineNumber = (selection as { endLineNumber?: number }).endLineNumber
  const endColumn = (selection as { endColumn?: number }).endColumn
  if (
    typeof startLineNumber !== "number" ||
    typeof startColumn !== "number" ||
    typeof endLineNumber !== "number" ||
    typeof endColumn !== "number"
  ) {
    return null
  }
  const { start, end } = lineColumnPairToOffsets(
    content,
    { lineNumber: startLineNumber, column: startColumn },
    { lineNumber: endLineNumber, column: endColumn }
  )
  const lo = Math.min(start, end)
  const hi = Math.max(start, end)
  return { start: lo, end: hi, text: content.slice(lo, hi) }
}

function toPluginCanvasDocument(doc: CanvasDocument): PluginCanvasDocument {
  return {
    id: doc.id,
    sessionId: doc.sessionId,
    title: doc.title,
    content: doc.content,
    language: (doc.language ?? "markdown") as PluginCanvasDocument["language"],
    type: doc.type,
    createdAt: ensureDate(doc.createdAt),
    updatedAt: ensureDate(doc.updatedAt),
    suggestions: doc.aiSuggestions,
    versions: doc.versions,
  }
}

/**
 * Helper to ensure Date objects are properly parsed from storage
 */
function ensureDate(date: Date | string): Date {
  return date instanceof Date ? date : new Date(date)
}

/**
 * Rehydrate artifact dates from storage. Returns the input reference unchanged
 * when dates are already `Date` instances so read-only queries avoid cloning.
 */
function rehydrateArtifact(artifact: Artifact): Artifact {
  const metadataNeedsFix =
    artifact.metadata?.lastAccessedAt !== undefined &&
    !(artifact.metadata.lastAccessedAt instanceof Date)
  if (
    artifact.createdAt instanceof Date &&
    artifact.updatedAt instanceof Date &&
    !metadataNeedsFix
  ) {
    return artifact
  }
  return {
    ...artifact,
    createdAt: ensureDate(artifact.createdAt),
    updatedAt: ensureDate(artifact.updatedAt),
    metadata: rehydrateArtifactMetadata(artifact.metadata),
  }
}

function rehydrateArtifactMetadata(metadata?: ArtifactMetadata): ArtifactMetadata | undefined {
  if (!metadata) return undefined

  return {
    ...metadata,
    lastAccessedAt: metadata.lastAccessedAt ? ensureDate(metadata.lastAccessedAt) : undefined,
  }
}

/**
 * Rehydrate canvas document dates from storage.
 *
 * Exported because the Dexie bridge reads the same shape back out of
 * IndexedDB, and coercing there too would be a second definition of which
 * fields are dates.
 */
export function rehydrateCanvasDocument(doc: CanvasDocument): CanvasDocument {
  return {
    ...doc,
    createdAt: ensureDate(doc.createdAt),
    updatedAt: ensureDate(doc.updatedAt),
    editorContext: rehydrateCanvasEditorContext(doc.editorContext),
    versions: doc.versions?.map((v) => ({
      ...v,
      createdAt: ensureDate(v.createdAt),
    })),
  }
}

function rehydrateCanvasEditorContext(
  context?: CanvasEditorContext
): CanvasEditorContext | undefined {
  if (!context) return undefined

  return {
    ...context,
    lastSavedAt: context.lastSavedAt ? ensureDate(context.lastSavedAt) : undefined,
    lastRestoredAt: context.lastRestoredAt ? ensureDate(context.lastRestoredAt) : undefined,
  }
}

function mergeCanvasEditorContext(
  current?: CanvasEditorContext,
  updates?: Partial<CanvasEditorContext>
): CanvasEditorContext | undefined {
  if (!current && !updates) return undefined

  const merged: CanvasEditorContext = {
    ...(current || {}),
    ...(updates || {}),
    selection:
      updates && "selection" in updates
        ? updates.selection
          ? { ...(current?.selection || {}), ...updates.selection }
          : updates.selection
        : current?.selection,
    visibleRange:
      updates && "visibleRange" in updates
        ? updates.visibleRange
          ? { ...(current?.visibleRange || {}), ...updates.visibleRange }
          : updates.visibleRange
        : current?.visibleRange,
    location:
      updates && "location" in updates
        ? updates.location
          ? {
              ...(current?.location || {}),
              ...updates.location,
              path: updates.location.path ?? current?.location?.path ?? [],
            }
          : updates.location
        : current?.location,
  }

  return rehydrateCanvasEditorContext(merged)
}

/** Artifacts / canvas documents of a deleted session that the Files page keeps. */
export interface ArtifactSessionKeep {
  artifactIds?: ReadonlySet<string>
  canvasIds?: ReadonlySet<string>
}

/** Retention policy — Settings → Canvas → Versions. */
export interface CanvasVersionRetention {
  /** Ceiling on the total number of versions kept for one document. */
  maxVersions: number
  /** Never prune a version the user named (gave a description). */
  keepNamedVersions: boolean
}

/**
 * The retention policy in force. `Settings → Canvas → Versions` writes
 * `maxVersions` + `keepNamedVersions`, and until this read existed neither
 * reached the store — the cap was the hard-coded
 * `MAX_CANVAS_AUTOSAVE_VERSIONS`, so raising or lowering the setting changed
 * nothing. Falls back to the constant when the settings store has not
 * hydrated (SSR, a fresh install, or a caller outside React).
 */
function currentVersionRetention(): CanvasVersionRetention {
  const version = useCanvasSettingsStore.getState?.().settings?.version
  const max = version?.maxVersions
  return {
    maxVersions:
      typeof max === "number" && Number.isFinite(max) && max > 0
        ? Math.floor(max)
        : MAX_CANVAS_AUTOSAVE_VERSIONS,
    keepNamedVersions: version?.keepNamedVersions !== false,
  }
}

/**
 * Prune a document's version list down to the retention ceiling, oldest first.
 *
 * `keepNamedVersions` (default on) makes a named version un-prunable, which is
 * the generalisation of the previous behaviour — that pruned only `isAutoSave`
 * entries and kept every manual one unconditionally. Turning it off lets the
 * ceiling apply to every version, which is the whole point of the switch.
 *
 * A list made ENTIRELY of protected versions is returned untouched: the ceiling
 * is a retention policy, not a mandate to delete work the user explicitly named.
 */
export function applyCanvasVersionRetention(
  versions: CanvasDocumentVersion[],
  retention: CanvasVersionRetention = currentVersionRetention()
): CanvasDocumentVersion[] {
  const { maxVersions, keepNamedVersions } = retention
  if (versions.length <= maxVersions) return versions

  const isProtected = (v: CanvasDocumentVersion) =>
    keepNamedVersions && !v.isAutoSave && Boolean(v.description?.trim())

  const prunable = versions
    .filter((v) => !isProtected(v))
    .sort((a, b) => ensureDate(a.createdAt).getTime() - ensureDate(b.createdAt).getTime())

  const overBy = versions.length - maxVersions
  if (overBy <= 0 || prunable.length === 0) return versions

  const removeIds = new Set(prunable.slice(0, Math.min(overBy, prunable.length)).map((v) => v.id))
  return versions.filter((v) => !removeIds.has(v.id))
}

const INITIAL_ARTIFACT_WORKSPACE: ArtifactWorkspaceState = {
  scope: "session",
  sessionId: null,
  searchQuery: "",
  typeFilter: "all",
  runtimeFilter: "all",
  recentArtifactIds: [],
  returnContext: null,
}

const SCOPES: ArtifactWorkspaceScope[] = ["session", "recent"]
const TYPE_FILTERS: ArtifactWorkspaceState["typeFilter"][] = ["all", ...ARTIFACT_TYPES]
const RUNTIME_FILTERS: ArtifactWorkspaceState["runtimeFilter"][] = [
  "all",
  "ready",
  "loading",
  "error",
  "unsupported",
]

/**
 * The fields `partialize` writes. Artifacts, their versions and canvas
 * documents live in Dexie, so nothing else in a persisted blob is read.
 */
const restoreArtifactPreferences = restoreFields<ArtifactPersistCache["result"]>(
  {
    artifactWorkspace: INITIAL_ARTIFACT_WORKSPACE,
    openArtifactIdsBySession: {},
    activeArtifactIdBySession: {},
  },
  {
    artifactWorkspace: (saved) => ({
      ...saved,
      scope: oneOf(SCOPES, INITIAL_ARTIFACT_WORKSPACE.scope)(saved.scope),
      sessionId: typeof saved.sessionId === "string" ? saved.sessionId : null,
      typeFilter: oneOf(TYPE_FILTERS, INITIAL_ARTIFACT_WORKSPACE.typeFilter)(saved.typeFilter),
      runtimeFilter: oneOf(
        RUNTIME_FILTERS,
        INITIAL_ARTIFACT_WORKSPACE.runtimeFilter
      )(saved.runtimeFilter),
      returnContext: typeof saved.returnContext === "object" ? saved.returnContext : null,
    }),
    openArtifactIdsBySession: (saved) =>
      Object.fromEntries(Object.entries(saved).filter(([, ids]) => Array.isArray(ids))),
  }
)

/** Project-owned rows stay in their project; legacy rows remain visible everywhere. */
/**
 * What re-diffing a stale proposal did.
 *
 * - `already-applied` — the content already says what the proposal said; it is
 *   resolved.
 * - `rebased` — the proposal now reads against the current content;
 *   `conflicts` of its hunks were left out because the user changed the same
 *   lines.
 * - `conflicted` — every hunk collided with an edit; the stale proposal stays
 *   for the user to discard.
 */
export type ReviewRediffOutcome =
  | { kind: "missing" }
  | { kind: "already-applied" }
  | { kind: "rebased"; conflicts: number }
  | { kind: "conflicted"; conflicts: number }

/**
 * Re-diff a proposal against `current`. Returns the outcome and, when the
 * proposal survives, the review that replaces it.
 */
function rediffReview(
  review: CanvasPendingReview,
  current: string
): { outcome: ReviewRediffOutcome; next: CanvasPendingReview | null } {
  if (current === review.proposedContent) {
    return { outcome: { kind: "already-applied" }, next: null }
  }
  const rebased = rebaseCanvasProposal(review.originalContent, current, review.proposedContent)
  if (rebased.content === current) {
    return rebased.conflicts > 0
      ? { outcome: { kind: "conflicted", conflicts: rebased.conflicts }, next: null }
      : { outcome: { kind: "already-applied" }, next: null }
  }
  return {
    outcome: { kind: "rebased", conflicts: rebased.conflicts },
    next: {
      ...buildCanvasReview({
        requestId: review.requestId,
        actionType: review.actionType,
        originalContent: current,
        proposedContent: rebased.content,
      }),
      proposedTitle: rebased.conflicts === 0 ? review.proposedTitle : undefined,
      proposedMetadata: rebased.conflicts === 0 ? review.proposedMetadata : undefined,
      changeDescription: review.changeDescription,
    },
  }
}

/** An artifact's saved versions, newest first, with `createdAt` as a `Date`. */
export function sortArtifactVersions(versions: readonly ArtifactVersion[]): ArtifactVersion[] {
  return versions
    .map((v) => ({ ...v, createdAt: ensureDate(v.createdAt) }))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}

/**
 * Metadata that describes the artifact's relationships rather than one
 * revision of its content: the Canvas document it was sent to, the lineage it
 * belongs to, where it came from, when it was last opened.
 *
 * A version snapshot is a revision of the content; restoring it must not undo
 * relationships formed after it was taken. Copying the snapshot's metadata
 * wholesale dropped `derivedFromCanvasDocumentId`, so the next "Edit in
 * Canvas" minted a second document beside the one holding the user's edits.
 */
const ARTIFACT_RELATIONSHIP_METADATA_KEYS = [
  "derivedFromCanvasDocumentId",
  "derivedFromArtifactId",
  "derivedFromVersionId",
  "lineageId",
  "sourceOrigin",
  "sourceFingerprint",
  "sourceRange",
  "userInitiated",
  "lastAccessedAt",
] as const satisfies readonly (keyof ArtifactMetadata)[]

/** A restored version's metadata, with the artifact's current relationships kept. */
export function restoredArtifactMetadata(
  snapshot: ArtifactMetadata | undefined,
  current: ArtifactMetadata | undefined
): ArtifactMetadata | undefined {
  if (!current) return snapshot
  const kept: ArtifactMetadata = {}
  for (const key of ARTIFACT_RELATIONSHIP_METADATA_KEYS) {
    if (current[key] !== undefined) Object.assign(kept, { [key]: current[key] })
  }
  if (Object.keys(kept).length === 0) return snapshot
  return { ...snapshot, ...kept }
}

function reviewsAfterEdit(
  reviews: ArtifactState["pendingReviews"],
  before: Pick<Artifact, "id" | "content" | "title" | "metadata">,
  after: Pick<Artifact, "content" | "title" | "metadata">
) {
  const review = reviews[before.id]
  if (!review) return reviews
  const stale = review.isStale || after.content !== review.originalContent
  const renamed = review.proposedTitle !== undefined && before.title !== after.title
  const propertiesChanged =
    review.proposedMetadata &&
    before.metadata !== after.metadata &&
    (Object.keys({ ...before.metadata, ...after.metadata }) as (keyof ArtifactMetadata)[]).some(
      (key) =>
        !ARTIFACT_RELATIONSHIP_METADATA_KEYS.some((relationship) => relationship === key) &&
        !sameValue(before.metadata?.[key], after.metadata?.[key])
    )
  if (!renamed && !propertiesChanged && !!review.isStale === stale) return reviews
  return {
    ...reviews,
    [before.id]: {
      ...review,
      isStale: stale,
      proposedTitle: renamed ? undefined : review.proposedTitle,
      proposedMetadata: propertiesChanged ? undefined : review.proposedMetadata,
    },
  }
}

function workspaceForResult(workspace: ArtifactWorkspaceState, sessionId: string, id: string) {
  const foreground = focusedSessionId()
  return {
    ...workspace,
    sessionId: foreground && foreground !== sessionId ? workspace.sessionId : sessionId,
    recentArtifactIds: updateRecentArtifactIds(workspace.recentArtifactIds, id),
  }
}

export function isVisibleToProject(
  item: { projectId?: string },
  projectId: string | null
): boolean {
  return !projectId || !item.projectId || item.projectId === projectId
}

/**
 * Workspace isolation for Canvas documents — the same rule
 * {@link applyArtifactWorkspaceFilters} applies to artifacts, lifted into its
 * own helper because a Canvas document has no `artifactWorkspace` blob to carry
 * a search term or a type filter: workspace ownership is the only axis.
 *
 * Legacy documents (no `projectId`) are grandfathered — visible everywhere —
 * for parity with artifacts, and because `lib/db/project-scope-backfill.ts`
 * stamps them on the next boot anyway.
 */
export function filterCanvasDocumentsByWorkspace(
  documents: CanvasDocument[],
  projectId: string | null
): CanvasDocument[] {
  if (!projectId) return documents
  return documents.filter((doc) => isVisibleToProject(doc, projectId))
}

function applyArtifactWorkspaceFilters(
  artifacts: Artifact[],
  workspace: ArtifactWorkspaceState,
  sessionId?: string | null,
  projectId: string | null = activeProjectId()
): Artifact[] {
  const activeSessionId =
    workspace.scope === "session" ? (sessionId ?? workspace.sessionId ?? null) : null
  const lowerQuery = workspace.searchQuery.trim().toLowerCase()
  // Workspace isolation (Dexie v86): hide artifacts owned by *another* project.
  // Legacy artifacts (no projectId) are grandfathered — visible everywhere.
  return artifacts.filter((artifact) => {
    if (!isVisibleToProject(artifact, projectId)) {
      return false
    }

    if (activeSessionId && artifact.sessionId !== activeSessionId) {
      return false
    }

    if (workspace.typeFilter !== "all" && artifact.type !== workspace.typeFilter) {
      return false
    }

    if (
      workspace.runtimeFilter !== "all" &&
      (artifact.metadata?.runtimeHealth ?? "ready") !== workspace.runtimeFilter
    ) {
      return false
    }

    if (!lowerQuery) {
      return true
    }

    return (
      artifact.title.toLowerCase().includes(lowerQuery) ||
      artifact.type.toLowerCase().includes(lowerQuery) ||
      (artifact.language && artifact.language.toLowerCase().includes(lowerQuery))
    )
  })
}

/** Tabs the dock will show at once *per session* before the oldest is dropped. */
export const MAX_OPEN_ARTIFACTS = 12

/**
 * Bucket key for artifacts that belong to no conversation — the plugin API
 * creates them with `sessionId: ""`, and the artifact workspace route browses
 * with no chat mounted at all. Matches the `?? "none"` the workbench already
 * uses to build a scope key so the two never disagree about which bucket a
 * session-less surface is looking at.
 */
export const NO_SESSION_KEY = "none"

export function artifactSessionKey(sessionId: string | null | undefined): string {
  return sessionId ? sessionId : NO_SESSION_KEY
}

/**
 * Append to the open-tab list, preserving open order (unlike the MRU recents
 * list, tabs must not reshuffle under the pointer when you switch between them).
 */
function withOpenArtifact(openArtifactIds: string[], artifactId: string): string[] {
  if (openArtifactIds.includes(artifactId)) return openArtifactIds
  return [...openArtifactIds, artifactId].slice(-MAX_OPEN_ARTIFACTS)
}

/** Replace one session's tab list, dropping the bucket once it empties. */
function withSessionTabs(
  bySession: Record<string, string[]>,
  sessionKey: string,
  tabs: string[]
): Record<string, string[]> {
  if (tabs.length === 0) {
    if (!(sessionKey in bySession)) return bySession
    const { [sessionKey]: _dropped, ...rest } = bySession
    return rest
  }
  return { ...bySession, [sessionKey]: tabs }
}

/**
 * Drop artifacts that no longer exist from every session's bucket at once.
 * Used by the delete/purge paths, which cannot know which sessions were hit.
 */
function pruneSessionTabs(
  bySession: Record<string, string[]>,
  survives: (artifactId: string) => boolean
): Record<string, string[]> {
  const next: Record<string, string[]> = {}
  for (const [sessionKey, tabs] of Object.entries(bySession)) {
    const kept = tabs.filter(survives)
    if (kept.length > 0) next[sessionKey] = kept
  }
  return next
}

function pruneSessionActive(
  bySession: Record<string, string | null>,
  resolve: (sessionKey: string, current: string | null) => string | null
): Record<string, string | null> {
  const next: Record<string, string | null> = {}
  for (const [sessionKey, current] of Object.entries(bySession)) {
    const resolved = resolve(sessionKey, current)
    if (resolved) next[sessionKey] = resolved
  }
  return next
}

/** The tabs one session has open. Stable empty array so selectors stay shallow-safe. */
export function selectOpenArtifactIds(
  state: Pick<ArtifactState, "openArtifactIdsBySession">,
  sessionId: string | null | undefined
): string[] {
  return state.openArtifactIdsBySession[artifactSessionKey(sessionId)] ?? EMPTY_ARTIFACT_IDS
}

/** The artifact one session is parked on. */
export function selectActiveArtifactId(
  state: Pick<ArtifactState, "activeArtifactIdBySession">,
  sessionId: string | null | undefined
): string | null {
  return state.activeArtifactIdBySession[artifactSessionKey(sessionId)] ?? null
}

const EMPTY_ARTIFACT_IDS: string[] = []

function updateRecentArtifactIds(
  recentArtifactIds: string[],
  artifactId: string,
  limit = 20
): string[] {
  return [artifactId, ...recentArtifactIds.filter((id) => id !== artifactId)].slice(0, limit)
}

/**
 * Pick the tab a session should fall back to after its active one disappeared.
 *
 * Constrained to `sessionKey`: every candidate — the return context, the MRU
 * recents, the newest artifact — is filtered to that session, because the dock
 * shows one conversation's tabs at a time and handing it an artifact from
 * another conversation is exactly the cross-session bleed this shape exists to
 * prevent.
 */
function resolveNextActiveArtifactId(
  artifacts: Record<string, Artifact>,
  workspace: ArtifactWorkspaceState,
  sessionKey: string
): string | null {
  const inSession = (artifactId: string): boolean => {
    const artifact = artifacts[artifactId]
    return Boolean(artifact) && artifactSessionKey(artifact.sessionId) === sessionKey
  }

  const returnContextArtifactId = workspace.returnContext?.activeArtifactId
  if (returnContextArtifactId && inSession(returnContextArtifactId)) {
    return returnContextArtifactId
  }

  const recentArtifactId = workspace.recentArtifactIds.find(inSession)
  if (recentArtifactId) {
    return recentArtifactId
  }

  const scopedArtifacts = Object.values(artifacts)
    .filter((artifact) => artifactSessionKey(artifact.sessionId) === sessionKey)
    .sort((a, b) => ensureDate(b.updatedAt).getTime() - ensureDate(a.updatedAt).getTime())

  return scopedArtifacts[0]?.id || null
}

interface ArtifactState {
  // Artifacts
  artifacts: Record<string, Artifact>
  /**
   * The artifact each chat session is parked on, keyed by session id (see
   * `artifactSessionKey`). Read it through `selectActiveArtifactId` /
   * `useActiveArtifactId` rather than indexing directly.
   *
   * Was a single global id. Switching conversations left it pointing at the
   * previous conversation's artifact, so the dock showed one session's tab
   * strip and preview next to another session's artifact list and browser.
   */
  activeArtifactIdBySession: Record<string, string | null>
  artifactVersions: Record<string, ArtifactVersion[]>
  artifactWorkspace: ArtifactWorkspaceState
  /**
   * Open AI-revision proposals awaiting per-hunk review, keyed by artifactId
   * (at most one per artifact). Transient — deliberately excluded from
   * `partialize` so a stale-baseline proposal can never survive a reload.
   */
  pendingReviews: Record<string, CanvasPendingReview>
  /**
   * What the user did with proposals the assistant made, waiting to be told to
   * the assistant on the next send.
   *
   * The revision round trip used to run one way only: a selection chip aimed a
   * turn at an artifact, the reply became a per-hunk proposal — and then
   * rejecting it (or accepting 2 of 5 hunks) just deleted the proposal. The
   * model was never told, so the next turn could confidently re-propose exactly
   * what the user had turned down.
   *
   * Same lifetime as a staged selection: in-memory, drained on send, never
   * persisted. Drained by session because a receipt only makes sense in the
   * conversation that produced the proposal.
   */
  reviewReceipts: ArtifactReviewReceipt[]

  // Canvas
  canvasDocuments: Record<string, CanvasDocument>
  activeCanvasId: string | null

  /**
   * Artifacts the user currently has open, in the order they were opened —
   * the dock's tab strip — bucketed by chat session. Deliberately NOT
   * `artifactWorkspace.recentArtifactIds`: that is an MRU history the workspace
   * page's "recent" scope browses, so closing a tab would silently erase
   * browsing history. Read it through `selectOpenArtifactIds` /
   * `useOpenArtifactIds`.
   *
   * `MAX_OPEN_ARTIFACTS` applies **per session**, so a busy conversation can
   * never evict another one's tabs.
   */
  openArtifactIdsBySession: Record<string, string[]>
}

interface ArtifactActions {
  // Artifact actions
  createArtifact: (params: {
    projectId?: string | null
    sessionId: string
    messageId: string
    type: ArtifactType
    title: string
    content: string
    language?: ArtifactLanguage
    metadata?: ArtifactMetadata
  }) => Artifact
  updateArtifact: (id: string, updates: Partial<Artifact>) => void
  /**
   * Record how the artifact's preview last settled.
   *
   * Deliberately not `updateArtifact`: that bumps `version` and `updatedAt`,
   * and a preview finishing its render is not an edit — routing this through it
   * would spin the version counter every time the user opens the panel. Follows
   * the same shape as the `lastAccessedAt` write in `setActiveArtifact`.
   *
   * A no-op for an unknown id, which is what synthetic previews (the Canvas
   * document projection) hand in.
   */
  setArtifactRuntimeHealth: (
    id: string,
    health: SettledArtifactRuntimeHealth,
    error?: string
  ) => void
  deleteArtifact: (id: string) => void
  /**
   * Drop an artifact's tab from one conversation's dock. When it was the active
   * one, activate its neighbour so the dock never lands on an empty surface
   * with tabs still showing.
   *
   * `sessionId` is the conversation whose strip holds the tab, resolved like
   * `setActiveArtifact`'s: the argument, else the conversation on screen, else
   * the artifact's own. An artifact can be open in several conversations, so
   * its origin is not where every tab of it lives.
   */
  closeArtifact: (id: string, sessionId?: string | null) => void
  /**
   * Move an open tab to a new position (drag-reorder in the tab strip).
   * Only touches `openArtifactIds` — NOT `artifactWorkspace.recentArtifactIds`,
   * which is MRU history, not tab order. `sessionId` resolves as for
   * `closeArtifact`.
   */
  reorderOpenArtifact: (id: string, toIndex: number, sessionId?: string | null) => void
  /**
   * Drop every artifact + canvas document owned by a workspace. Called by
   * `deleteProjectCascade` when a project is deleted (Workspace isolation).
   */
  purgeProject: (projectId: string, selection?: WorkspaceArtifactSelection) => void
  getArtifact: (id: string) => Artifact | undefined
  getArtifactForProject: (id: string, projectId: string | null) => Artifact | undefined
  getSessionArtifacts: (sessionId: string, projectId?: string | null) => Artifact[]
  /**
   * Park a session on an artifact. The session is derived from the artifact
   * itself, so callers never have to thread one through.
   *
   * Clearing (`id === null`) needs a session to clear, since there is one
   * active id per conversation — pass the session whose tab should be dropped.
   */
  setActiveArtifact: (id: string | null, sessionId?: string | null) => void
  setArtifactWorkspaceFilters: (filters: {
    searchQuery?: string
    typeFilter?: ArtifactType | "all"
    runtimeFilter?: ArtifactRuntimeHealth | "all"
  }) => void
  setArtifactWorkspaceScope: (scope: ArtifactWorkspaceScope, sessionId?: string | null) => void
  /**
   * Re-point the artifact list at a newly focused conversation.
   *
   * `artifactWorkspace` is one global blob, so a search term or type filter
   * typed in one conversation kept narrowing every conversation the user
   * switched to afterwards — usually down to nothing, with no visible cause.
   * The *preferences* (`scope`, `recentArtifactIds`) deliberately survive; only
   * the ad-hoc narrowing resets.
   *
   * Called from the single session-focus seam
   * (`components/providers/initializers/session-focus-initializer.tsx`).
   */
  resetSessionScopedWorkspaceFilters: (sessionId: string | null) => void
  setArtifactWorkspaceReturnContext: (context: ArtifactWorkspaceReturnContext | null) => void
  getArtifactsForWorkspace: (options?: {
    sessionId?: string | null
    projectId?: string | null
    limit?: number
  }) => Artifact[]

  // Auto-detection and creation
  autoCreateFromContent: (params: {
    sessionId: string
    messageId: string
    content: string
    config?: Partial<ArtifactDetectionConfig>
  }) => Promise<Artifact[]>

  // AI-revision review (Codex-style per-hunk diff review)
  /**
   * Stage an AI revision of an existing artifact as a pending proposal instead
   * of overwriting it. Builds per-hunk review items via `buildCanvasReview`.
   * Returns `null` (no-op) when the artifact is missing or the proposed content
   * is identical to current (no hunks to review).
   */
  proposeArtifactUpdate: (
    id: string,
    proposedContent: string,
    meta?: {
      requestId?: string
      actionType?: CanvasWorkbenchActionType
      proposedTitle?: string
      proposedMetadata?: ArtifactMetadata
      changeDescription?: string
    }
  ) => CanvasPendingReview | null
  setReviewItemStatus: (id: string, itemId: string, status: CanvasReviewItemStatus) => void
  /**
   * Apply only the accepted hunks: snapshots the current content as a version,
   * merges accepted items via `applyAcceptedCanvasReviewItems`, writes the
   * result through `updateArtifact`, then clears the proposal. Items left
   * `pending` are treated as rejected.
   */
  applyArtifactReview: (id: string, changeDescription?: string) => void
  rejectArtifactReview: (id: string) => void
  /**
   * Bring a stale proposal up to date with the artifact as it is now: its own
   * hunks are carried over onto the current content (`rebaseCanvasProposal`),
   * so edits the user made meanwhile are kept rather than offered for undoing.
   * A proposal the content already matches is resolved as applied.
   */
  rediffArtifactReview: (id: string) => ReviewRediffOutcome
  getPendingReview: (id: string) => CanvasPendingReview | null
  /**
   * This session's pending review outcomes, without consuming them. The
   * composer reads them while building the prompt, then calls
   * `consumeReviewReceipts` once the send has actually committed.
   */
  peekReviewReceipts: (sessionId: string) => ArtifactReviewReceipt[]
  /**
   * Forget exactly the receipts that rode out on a committed message.
   *
   * Split from the read on purpose. Draining at build time lost the receipt for
   * good whenever the send then bailed — an empty payload, a declined oversize
   * confirm, or a throw inside `onSend` — and the assistant would go on
   * re-proposing what the user had already turned down. Matching on value
   * rather than clearing the whole session also protects a *newer* verdict for
   * the same artifact that landed while the message was in flight: it has not
   * been told to the assistant yet, so it must survive.
   */
  consumeReviewReceipts: (receipts: readonly ArtifactReviewReceipt[]) => void

  /**
   * Stage an AI revision of a Canvas document as a pending per-hunk proposal.
   * Reuses the same `pendingReviews` map + `buildCanvasReview` engine as
   * artifacts, keyed by the document id (canvas + artifact ids never collide).
   * Returns `null` when the document is missing or the content is unchanged.
   */
  proposeCanvasReview: (
    documentId: string,
    proposedContent: string,
    meta?: {
      requestId?: string
      actionType?: CanvasWorkbenchActionType
      proposedTitle?: string
      changeDescription?: string
      /** Exact document content sent to the model so concurrent edits during flight mark the proposal stale (W02). */
      baselineContent?: string
      /** Originating suggestion id when staged from SuggestionsPanel. */
      sourceSuggestionId?: string
    }
  ) => CanvasPendingReview | null
  /**
   * Apply only the accepted hunks of a Canvas proposal: snapshots a version,
   * merges via `applyAcceptedCanvasReviewItems`, writes the result through
   * `updateCanvasDocument`, then clears the proposal. No-op when stale.
   * Reuses the shared `setReviewItemStatus` / `getPendingReview` for per-hunk
   * status and lookup.
   */
  applyCanvasReview: (documentId: string, changeDescription?: string) => void
  rejectCanvasReview: (documentId: string) => void
  /** The Canvas twin of `rediffArtifactReview`. */
  rediffCanvasReview: (documentId: string) => ReviewRediffOutcome

  // Artifact version history
  saveArtifactVersion: (id: string, description?: string) => ArtifactVersion | null
  /**
   * Restore an artifact to an earlier version. The current state is auto-saved
   * to a new version first; pass `autoSaveDescription` to localize that entry's
   * `changeDescription` (defaults to the English fallback).
   */
  restoreArtifactVersion: (id: string, versionId: string, autoSaveDescription?: string) => void
  getArtifactVersions: (id: string) => ArtifactVersion[]

  // Canvas actions
  createCanvasDocument: (params: {
    projectId?: string | null
    sessionId?: string
    title: string
    content: string
    language: ArtifactLanguage
    type: "code" | "text"
    sourceArtifactId?: string
    returnContext?: ArtifactWorkspaceReturnContext | null
    authoringOrigin?: ArtifactAuthoringOrigin
    /** Who is making the document (ADR-0223); every caller says. */
    createdBy: CanvasDocumentCreator
  }) => string
  /**
   * Insert or update a Canvas document fetched from the collaboration plane,
   * preserving its server document id and workspace ownership (W01).
   */
  upsertRemoteCanvasDocument: (params: {
    id: string
    projectId: string
    title: string
    content: string
    language: ArtifactLanguage
    type?: "code" | "text"
    updatedAt?: Date
  }) => CanvasDocument
  updateCanvasDocument: (id: string, updates: Partial<CanvasDocument>) => void
  deleteCanvasDocument: (id: string) => void
  setActiveCanvas: (id: string | null) => void

  // Canvas suggestions
  addSuggestion: (documentId: string, suggestion: Omit<CanvasSuggestion, "id">) => void
  updateSuggestionStatus: (
    documentId: string,
    suggestionId: string,
    status: CanvasSuggestion["status"]
  ) => void
  applySuggestion: (documentId: string, suggestionId: string) => void
  clearSuggestions: (documentId: string) => void

  // Canvas version history
  saveCanvasVersion: (
    documentId: string,
    description?: string,
    isAutoSave?: boolean
  ) => CanvasDocumentVersion | null
  /**
   * Restore a canvas document to an earlier version. The current state is
   * auto-saved first; pass `autoSaveDescription` to localize that entry.
   */
  restoreCanvasVersion: (
    documentId: string,
    versionId: string,
    autoSaveDescription?: string
  ) => void
  deleteCanvasVersion: (documentId: string, versionId: string) => void
  getCanvasVersions: (documentId: string) => CanvasDocumentVersion[]
  /**
   * Every Canvas document owned by the ACTIVE workspace, newest first.
   *
   * The rail, the summaries hook, the plugin API and the `canvas_read` tool all
   * used to read the raw `canvasDocuments` map, so switching workspace left the
   * previous workspace's documents on screen — and let a model in workspace A
   * read a document belonging to workspace B. This is the single scoped read
   * they now share; `canvasDocuments` stays the unscoped source of truth for
   * by-id lookups the caller has already authorised.
   */
  getCanvasDocumentsForWorkspace: (options?: {
    sessionId?: string | null
    projectId?: string | null
    limit?: number
  }) => CanvasDocument[]
  /**
   * One Canvas document by id, scoped to the explicit project or the active UI workspace.
   * `null` is the same answer a caller gets for an id that does not exist —
   * deliberately, so a plugin or a model tool cannot distinguish "not yours"
   * from "not there" and use the difference to enumerate another workspace.
   */
  getCanvasDocumentForWorkspace: (id: string, projectId?: string | null) => CanvasDocument | null
  /**
   * Patch a document's AI workbench state (draft prompt, chosen preset, staged
   * attachments, action history, inline-command visibility).
   *
   * `CanvasAIWorkbenchState` has been on the document type since it was
   * written, and the Dexie mirror has carried it since v206, but nothing ever
   * wrote to it: the workbench held its draft in component state and lost it
   * on every document switch. This is that state's only writer.
   */
  updateCanvasWorkbench: (documentId: string, patch: Partial<CanvasAIWorkbenchState>) => void
  /**
   * Record what the user asked for, so the panel can show the run again and
   * offer a re-run. Newest first, capped so a long session does not grow the
   * document row without bound.
   */
  appendCanvasActionHistory: (documentId: string, entry: CanvasActionHistoryEntry) => void
  /** Update one history entry in place, e.g. when its review is resolved. */
  updateCanvasActionHistoryEntry: (
    documentId: string,
    entryId: string,
    patch: Partial<CanvasActionHistoryEntry>
  ) => void
  compareVersions: (
    documentId: string,
    versionId1: string,
    versionId2: string
  ) => { v1: string; v2: string } | null

  // Panel actions
  /**
   * Put the artifact surface on screen (the desktop dock and the narrow Sheet
   * alike), first restoring the artifact the workspace route was launched
   * from when its conversation has none active.
   */
  openPanel: () => void
  /** Take the artifact surface off screen, recorded as the user's dismissal. */
  closePanel: () => void

  // Utility
  /**
   * Drop a deleted conversation's artifacts and canvas documents. Ids in
   * `keep` (items the Files page keeps, ADR-0200) stay in the store and in
   * Dexie with their `sessionId` intact; only their tabs and active state go.
   */
  clearSessionData: (sessionId: string, keep?: ArtifactSessionKeep) => void

  // Batch operations
  deleteArtifacts: (ids: string[]) => void
  duplicateArtifact: (id: string) => Artifact | null

  // Search and filter
  searchArtifacts: (query: string, sessionId?: string) => Artifact[]
  filterArtifactsByType: (type: ArtifactType, sessionId?: string) => Artifact[]
  getRecentArtifacts: (limit?: number) => Artifact[]
}

const initialState: ArtifactState = {
  artifacts: {},
  activeArtifactIdBySession: {},
  artifactVersions: {},
  artifactWorkspace: INITIAL_ARTIFACT_WORKSPACE,
  openArtifactIdsBySession: {},
  pendingReviews: {},
  reviewReceipts: [],
  canvasDocuments: {},
  activeCanvasId: null,
}

/** Minimum interval between `lastAccessedAt` writes on tab selection to avoid full Dexie rewrites on rapid tab flips. */
export const ARTIFACT_LAST_ACCESSED_THROTTLE_MS = 60_000

/** Retention cap for per-artifact version snapshots in memory and Dexie. */
export const MAX_ARTIFACT_VERSIONS = 50

/**
 * Apply the terminal/invalidated status update for a Canvas review's associated
 * suggestion and workbench action-history entry. Shared across propose, apply,
 * reject, and rediff review transitions so all four stay in lock-step.
 */
function patchCanvasReviewDoc(
  doc: CanvasDocument,
  review: CanvasPendingReview,
  historyStatus: CanvasActionHistoryEntry["status"],
  suggestionStatus?: CanvasSuggestion["status"]
): CanvasDocument {
  const aiSuggestions =
    suggestionStatus && review.sourceSuggestionId
      ? doc.aiSuggestions?.map((sg) =>
          sg.id === review.sourceSuggestionId ? { ...sg, status: suggestionStatus } : sg
        )
      : doc.aiSuggestions
  const aiWorkbench = doc.aiWorkbench
    ? {
        ...doc.aiWorkbench,
        actionHistory: doc.aiWorkbench.actionHistory.map((entry) =>
          (entry.reviewId === review.id || entry.requestId === review.requestId) &&
          entry.status === "pending-review"
            ? { ...entry, status: historyStatus }
            : entry
        ),
      }
    : doc.aiWorkbench
  return { ...doc, aiSuggestions, aiWorkbench }
}

const artifactPersistStorage = persistCoalescedLocalStorage<Partial<ArtifactState>>({
  skipShallowEqual: true,
})

interface ArtifactPersistCache {
  artifactWorkspace: ArtifactWorkspaceState
  openArtifactIdsBySession: Record<string, string[]>
  activeArtifactIdBySession: Record<string, string | null>
  artifactKeysSignature: string
  result: Pick<
    ArtifactState,
    "artifactWorkspace" | "openArtifactIdsBySession" | "activeArtifactIdBySession"
  >
}

let cachedArtifactPersist: ArtifactPersistCache | null = null

function memoizedArtifactPersistSlice(
  state: ArtifactState
): Pick<
  ArtifactState,
  "artifactWorkspace" | "openArtifactIdsBySession" | "activeArtifactIdBySession"
> {
  // Only keys actually referenced by open/active tabs can affect pruning; if
  // none of the persisted preference references changed and every referenced
  // artifact still exists with the same presence mask, reuse the cached slice
  // so Canvas keystrokes/cursor moves and artifact content edits never trigger
  // localStorage writes.
  let openExistsMask = ""
  for (const [sessionKey, tabs] of Object.entries(state.openArtifactIdsBySession)) {
    openExistsMask += `${sessionKey}:`
    for (const id of tabs) openExistsMask += id in state.artifacts ? "1" : "0"
    openExistsMask += ";"
  }
  for (const [sessionKey, activeId] of Object.entries(state.activeArtifactIdBySession)) {
    openExistsMask += `${sessionKey}=${activeId && activeId in state.artifacts ? "1" : "0"};`
  }

  if (
    cachedArtifactPersist &&
    cachedArtifactPersist.artifactWorkspace === state.artifactWorkspace &&
    cachedArtifactPersist.openArtifactIdsBySession === state.openArtifactIdsBySession &&
    cachedArtifactPersist.activeArtifactIdBySession === state.activeArtifactIdBySession &&
    cachedArtifactPersist.artifactKeysSignature === openExistsMask
  ) {
    return cachedArtifactPersist.result
  }

  const result = {
    artifactWorkspace: {
      ...state.artifactWorkspace,
      searchQuery: "",
      sessionId: null,
    },
    openArtifactIdsBySession: pruneSessionTabs(state.openArtifactIdsBySession, (id) =>
      Boolean(state.artifacts[id])
    ),
    activeArtifactIdBySession: pruneSessionActive(
      state.activeArtifactIdBySession,
      (_sessionKey, current) => (current && state.artifacts[current] ? current : null)
    ),
  }
  cachedArtifactPersist = {
    artifactWorkspace: state.artifactWorkspace,
    openArtifactIdsBySession: state.openArtifactIdsBySession,
    activeArtifactIdBySession: state.activeArtifactIdBySession,
    artifactKeysSignature: openExistsMask,
    result,
  }
  return result
}

export function withoutArtifacts(state: ArtifactState, removed: ReadonlySet<string>) {
  const artifacts = { ...state.artifacts }
  const artifactVersions = { ...state.artifactVersions }
  const pendingReviews = { ...state.pendingReviews }

  for (const id of removed) {
    delete artifacts[id]
    delete artifactVersions[id]
    delete pendingReviews[id]
  }

  const recentArtifactIds = state.artifactWorkspace.recentArtifactIds.filter(
    (artifactId) => !removed.has(artifactId)
  )
  const nextWorkspace = {
    ...state.artifactWorkspace,
    recentArtifactIds,
    returnContext:
      state.artifactWorkspace.returnContext?.activeArtifactId &&
      removed.has(state.artifactWorkspace.returnContext.activeArtifactId)
        ? null
        : state.artifactWorkspace.returnContext,
  }

  return {
    artifacts,
    artifactVersions,
    pendingReviews,
    artifactWorkspace: nextWorkspace,
    openArtifactIdsBySession: pruneSessionTabs(state.openArtifactIdsBySession, (openId) =>
      Boolean(artifacts[openId])
    ),
    activeArtifactIdBySession: pruneSessionActive(
      state.activeArtifactIdBySession,
      (sessionKey, current) =>
        current && removed.has(current)
          ? resolveNextActiveArtifactId(artifacts, nextWorkspace, sessionKey)
          : current
    ),
  }
}

export const useArtifactStore = create<ArtifactState & ArtifactActions>()(
  persist(
    (set, get) => ({
      ...initialState,

      // Artifact actions
      createArtifact: ({
        sessionId,
        projectId = activeProjectId(),
        messageId,
        type,
        title,
        content,
        language,
        metadata,
      }) => {
        const artifact: Artifact = {
          id: nanoid(),
          sessionId,
          projectId: projectId ?? undefined,
          messageId,
          type,
          title,
          content,
          language,
          metadata,
          version: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
        }

        const sessionKey = artifactSessionKey(sessionId)
        set((state) => ({
          artifacts: { ...state.artifacts, [artifact.id]: artifact },
          activeArtifactIdBySession: {
            ...state.activeArtifactIdBySession,
            [sessionKey]: artifact.id,
          },
          openArtifactIdsBySession: withSessionTabs(
            state.openArtifactIdsBySession,
            sessionKey,
            withOpenArtifact(state.openArtifactIdsBySession[sessionKey] ?? [], artifact.id)
          ),
          artifactWorkspace: workspaceForResult(state.artifactWorkspace, sessionId, artifact.id),
        }))

        getPluginEventHooks().dispatchArtifactCreate(artifact)

        loggers.store.debug("artifacts.create", {
          id: artifact.id,
          type,
          sessionId,
          contentLength: content.length,
        })

        return artifact
      },

      purgeProject: (projectId, selection) => {
        let purgedCanvasIds: string[] = []
        set((state) => {
          // An installed Artifact App's source survives (ADR-0261 §7): the
          // workspace dialog uninstalls the apps first when the person agrees.
          const removed = new Set(selection?.artifactIds)
          const artifacts = Object.fromEntries(
            Object.entries(state.artifacts).filter(([id, artifact]) => {
              if (!workspaceOwnsArtifact(artifact, projectId, selection)) return true
              if (isArtifactProtected(id)) {
                removed.delete(id)
                return true
              }
              removed.add(id)
              return false
            })
          )
          const keep = (id: string) => !removed.has(id)
          const artifactVersions = Object.fromEntries(
            Object.entries(state.artifactVersions).filter(([id]) => keep(id))
          )
          purgedCanvasIds = Object.entries(state.canvasDocuments)
            .filter(([, document]) => workspaceOwnsCanvas(document, projectId, selection))
            .map(([id]) => id)
          const purged = new Set(purgedCanvasIds)
          const canvasDocuments = Object.fromEntries(
            Object.entries(state.canvasDocuments).filter(([id]) => !purged.has(id))
          )
          // Keep reviews whose target (artifact OR canvas document) survives the
          // purge — canvas reviews share this map, keyed by document id.
          const removedCanvas = new Set(selection?.canvasIds)
          for (const id of purgedCanvasIds) removedCanvas.add(id)
          const pendingReviews = Object.fromEntries(
            Object.entries(state.pendingReviews).filter(
              ([reviewId]) => keep(reviewId) && !removedCanvas.has(reviewId)
            )
          )
          const recentArtifactIds = state.artifactWorkspace.recentArtifactIds.filter(keep)
          const removedActiveCanvas =
            state.activeCanvasId != null && removedCanvas.has(state.activeCanvasId)
          return {
            artifacts,
            artifactVersions,
            canvasDocuments,
            pendingReviews,
            artifactWorkspace: {
              ...state.artifactWorkspace,
              recentArtifactIds,
              returnContext:
                state.artifactWorkspace.returnContext?.activeArtifactId &&
                removed.has(state.artifactWorkspace.returnContext.activeArtifactId)
                  ? null
                  : state.artifactWorkspace.returnContext,
            },
            openArtifactIdsBySession: pruneSessionTabs(state.openArtifactIdsBySession, keep),
            activeArtifactIdBySession: pruneSessionActive(
              state.activeArtifactIdBySession,
              (_sessionKey, current) => (current && keep(current) ? current : null)
            ),
            activeCanvasId: removedActiveCanvas ? null : state.activeCanvasId,
          }
        })
        // Dispose outside `set()` so listeners observe the post-purge state.
        if (purgedCanvasIds.length > 0) {
          useCanvasLayoutStore.getState().closeDocuments(purgedCanvasIds)
          for (const id of purgedCanvasIds) disposeCanvasDocument(id)
        }
      },

      updateArtifact: (id, updates) => {
        let dispatchedArtifact: Artifact | null = null
        set((state) => {
          const artifact = state.artifacts[id]
          if (!artifact) return state

          const updated = {
            ...artifact,
            ...updates,
            version: artifact.version + 1,
            updatedAt: new Date(),
          }
          dispatchedArtifact = updated

          return {
            artifacts: { ...state.artifacts, [id]: updated },
            pendingReviews: reviewsAfterEdit(state.pendingReviews, artifact, updated),
          }
        })
        if (dispatchedArtifact) {
          getPluginEventHooks().dispatchArtifactUpdate(dispatchedArtifact, updates)
          loggers.store.debug("artifacts.update", {
            id,
            fieldsChanged: Object.keys(updates),
          })
        }
      },

      setArtifactRuntimeHealth: (id, health, error) => {
        set((state) => {
          const artifact = state.artifacts[id]
          if (!artifact) return state

          const runtimeError = health === "error" ? error : undefined
          // Bail on an unchanged value: the preview re-reports on every remount,
          // and a fresh object here would re-render every subscriber for nothing.
          if (
            artifact.metadata?.runtimeHealth === health &&
            artifact.metadata?.runtimeError === runtimeError
          ) {
            return state
          }

          return {
            artifacts: {
              ...state.artifacts,
              [id]: {
                ...artifact,
                metadata: { ...artifact.metadata, runtimeHealth: health, runtimeError },
              },
            },
          }
        })
      },

      deleteArtifact: (id) => {
        if (isArtifactProtected(id)) {
          // ADR-0261 §7: uninstall the Artifact App first (every deletion a
          // person starts asks, and does that, before calling this).
          loggers.store.warn("artifacts.delete-kept-installed", { artifactId: id })
          return
        }
        let deletedSessionId: string | undefined
        set((state) => {
          deletedSessionId = state.artifacts[id]?.sessionId
          const { [id]: _removed, ...rest } = state.artifacts
          const { [id]: _removedVersions, ...artifactVersions } = state.artifactVersions
          const { [id]: _removedReview, ...pendingReviews } = state.pendingReviews
          const recentArtifactIds = state.artifactWorkspace.recentArtifactIds.filter(
            (artifactId) => artifactId !== id
          )
          const nextWorkspace = {
            ...state.artifactWorkspace,
            recentArtifactIds,
            returnContext:
              state.artifactWorkspace.returnContext?.activeArtifactId === id
                ? null
                : state.artifactWorkspace.returnContext,
          }
          return {
            artifacts: rest,
            artifactVersions,
            pendingReviews,
            artifactWorkspace: nextWorkspace,
            activeArtifactIdBySession: pruneSessionActive(
              state.activeArtifactIdBySession,
              (sessionKey, current) =>
                current === id
                  ? resolveNextActiveArtifactId(rest, nextWorkspace, sessionKey)
                  : current
            ),
            openArtifactIdsBySession: pruneSessionTabs(
              state.openArtifactIdsBySession,
              (openId) => openId !== id
            ),
          }
        })
        getPluginEventHooks().dispatchArtifactDelete(id)
        loggers.store.info("artifacts.delete", {
          id,
          sessionId: deletedSessionId,
        })
      },

      closeArtifact: (id, sessionId) => {
        set((state) => {
          const sessionKey = artifactSessionKey(
            sessionId ?? focusedSessionId() ?? state.artifacts[id]?.sessionId
          )
          const current = state.openArtifactIdsBySession[sessionKey] ?? []
          const openArtifactIds = current.filter((openId) => openId !== id)
          if (openArtifactIds.length === current.length) return state

          const openArtifactIdsBySession = withSessionTabs(
            state.openArtifactIdsBySession,
            sessionKey,
            openArtifactIds
          )
          if (state.activeArtifactIdBySession[sessionKey] !== id) {
            return { openArtifactIdsBySession }
          }

          // Prefer the tab that took this one's slot, else the one before it —
          // the same neighbour a closed editor tab hands focus to.
          const closedIndex = current.indexOf(id)
          const neighbour = openArtifactIds[closedIndex] ?? openArtifactIds[closedIndex - 1] ?? null
          return {
            openArtifactIdsBySession,
            activeArtifactIdBySession: {
              ...state.activeArtifactIdBySession,
              [sessionKey]: neighbour,
            },
          }
        })
      },

      reorderOpenArtifact: (id, toIndex, sessionId) => {
        set((state) => {
          const sessionKey = artifactSessionKey(
            sessionId ?? focusedSessionId() ?? state.artifacts[id]?.sessionId
          )
          const current = state.openArtifactIdsBySession[sessionKey] ?? []
          const fromIndex = current.indexOf(id)
          if (fromIndex === -1) return state
          const clamped = Math.max(0, Math.min(current.length - 1, toIndex))
          if (clamped === fromIndex) return state
          const openArtifactIds = [...current]
          openArtifactIds.splice(fromIndex, 1)
          openArtifactIds.splice(clamped, 0, id)
          return {
            openArtifactIdsBySession: withSessionTabs(
              state.openArtifactIdsBySession,
              sessionKey,
              openArtifactIds
            ),
          }
        })
      },

      getArtifact: (id) => {
        const artifact = get().artifacts[id]
        return artifact ? rehydrateArtifact(artifact) : undefined
      },

      getArtifactForProject: (id, projectId) => {
        const artifact = get().artifacts[id]
        return artifact && isVisibleToProject(artifact, projectId)
          ? rehydrateArtifact(artifact)
          : undefined
      },

      getSessionArtifacts: (sessionId, projectId = null) =>
        Object.values(get().artifacts)
          .filter((a) => a.sessionId === sessionId && isVisibleToProject(a, projectId))
          .map(rehydrateArtifact)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),

      setActiveArtifact: (id, sessionId) => {
        // Which conversation's dock this activation lands in, most specific
        // first: the caller's explicit argument, then the conversation the user
        // is actually looking at, then the artifact's own session.
        //
        // The artifact's own session used to win outright, which broke every
        // cross-session open: revealing an artifact from the "recent" scope (or
        // the artifacts workspace route) while focused on another conversation
        // wrote the active id into a bucket nothing was reading — the dock
        // expanded and showed the old content — *and* silently overwrote the
        // owning conversation's parked artifact.
        const targetSessionId = sessionId ?? focusedSessionId()
        const clearKey = artifactSessionKey(targetSessionId)
        const previousId = id ? null : (get().activeArtifactIdBySession[clearKey] ?? null)
        let didChange = false
        set((state) => {
          if (!id) {
            if ((state.activeArtifactIdBySession[clearKey] ?? null) === null) return state
            didChange = true
            return {
              activeArtifactIdBySession: {
                ...state.activeArtifactIdBySession,
                [clearKey]: null,
              },
            }
          }

          const artifact = state.artifacts[id]
          const sessionKey = artifactSessionKey(targetSessionId ?? artifact?.sessionId)
          if (!artifact) {
            if (state.activeArtifactIdBySession[sessionKey] === id) return state
            didChange = true
            return {
              activeArtifactIdBySession: {
                ...state.activeArtifactIdBySession,
                [sessionKey]: id,
              },
            }
          }

          const nextWorkspaceSessionId = targetSessionId ?? artifact.sessionId
          const currentOpen = state.openArtifactIdsBySession[sessionKey] ?? []
          const alreadyActive = state.activeArtifactIdBySession[sessionKey] === id
          const alreadyOpen = currentOpen.includes(id)
          const alreadyTopRecent = state.artifactWorkspace.recentArtifactIds[0] === id
          const workspaceSessionMatches =
            state.artifactWorkspace.sessionId === nextWorkspaceSessionId

          const now = Date.now()
          const lastAccessedMs = artifact.metadata?.lastAccessedAt
            ? ensureDate(artifact.metadata.lastAccessedAt).getTime()
            : 0
          const shouldTouchLastAccessed =
            !artifact.metadata?.lastAccessedAt ||
            now - lastAccessedMs >= ARTIFACT_LAST_ACCESSED_THROTTLE_MS

          // Clicking the already-active tab within the throttle window is a true
          // no-op: avoid cloning `state.artifacts`, broadcasting to subscribers,
          // or rewriting the full artifact row to Dexie.
          if (
            alreadyActive &&
            alreadyOpen &&
            alreadyTopRecent &&
            workspaceSessionMatches &&
            !shouldTouchLastAccessed
          ) {
            return state
          }

          didChange = !alreadyActive

          return {
            activeArtifactIdBySession: alreadyActive
              ? state.activeArtifactIdBySession
              : {
                  ...state.activeArtifactIdBySession,
                  [sessionKey]: id,
                },
            openArtifactIdsBySession: alreadyOpen
              ? state.openArtifactIdsBySession
              : withSessionTabs(
                  state.openArtifactIdsBySession,
                  sessionKey,
                  withOpenArtifact(currentOpen, id)
                ),
            artifacts: shouldTouchLastAccessed
              ? {
                  ...state.artifacts,
                  [id]: {
                    ...artifact,
                    metadata: {
                      ...artifact.metadata,
                      lastAccessedAt: new Date(now),
                    },
                  },
                }
              : state.artifacts,
            artifactWorkspace:
              alreadyTopRecent && workspaceSessionMatches
                ? state.artifactWorkspace
                : {
                    ...state.artifactWorkspace,
                    // The bucket this activation landed in, not the artifact's origin
                    // session — otherwise the list's "session" scope would filter the
                    // focused conversation's dock by another conversation's id.
                    sessionId: nextWorkspaceSessionId,
                    recentArtifactIds: updateRecentArtifactIds(
                      state.artifactWorkspace.recentArtifactIds,
                      id
                    ),
                  },
          }
        })
        if (id && didChange) {
          getPluginEventHooks().dispatchArtifactOpen(id)
        } else if (!id && previousId) {
          getPluginEventHooks().dispatchArtifactClose()
        }
      },

      setArtifactWorkspaceFilters: (filters) => {
        set((state) => ({
          artifactWorkspace: {
            ...state.artifactWorkspace,
            ...filters,
          },
        }))
      },

      setArtifactWorkspaceScope: (scope, sessionId = null) => {
        set((state) => ({
          artifactWorkspace: {
            ...state.artifactWorkspace,
            scope,
            sessionId,
          },
        }))
      },

      resetSessionScopedWorkspaceFilters: (sessionId) => {
        set((state) => ({
          artifactWorkspace: {
            ...state.artifactWorkspace,
            sessionId,
            searchQuery: "",
            typeFilter: "all",
            runtimeFilter: "all",
          },
        }))
      },

      setArtifactWorkspaceReturnContext: (context) => {
        set((state) => ({
          artifactWorkspace: {
            ...state.artifactWorkspace,
            returnContext: context,
          },
        }))
      },

      getArtifactsForWorkspace: ({
        sessionId = null,
        projectId = activeProjectId(),
        limit,
      }: NonNullable<Parameters<ArtifactActions["getArtifactsForWorkspace"]>[0]> = {}) => {
        const state = get()
        const allArtifacts = Object.values(state.artifacts)
        const recentSet =
          state.artifactWorkspace.scope === "recent"
            ? new Set(state.artifactWorkspace.recentArtifactIds)
            : null
        const preFiltered = recentSet
          ? allArtifacts.filter((artifact) => recentSet.has(artifact.id))
          : allArtifacts

        // Filter BEFORE sorting and date-rehydration so queries over 500+
        // artifacts only sort the matching subset.
        const scoped = applyArtifactWorkspaceFilters(
          preFiltered,
          state.artifactWorkspace,
          sessionId,
          projectId
        )
          .map(rehydrateArtifact)
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())

        return typeof limit === "number" ? scoped.slice(0, limit) : scoped
      },

      // Auto-detection and creation
      autoCreateFromContent: async ({ sessionId, messageId, content, config }) => {
        const storageScope = useArtifactStore.persist.getOptions().name
        const storageGeneration = artifactStorageGeneration
        const fallbackProjectId = activeProjectId() ?? undefined
        const isCurrentScope = () =>
          storageGeneration === artifactStorageGeneration &&
          storageScope === useArtifactStore.persist.getOptions().name
        // Import detection logic dynamically to avoid circular deps
        const { detectArtifacts } = await import("@/lib/ai/generation/artifact-detector")
        if (!isCurrentScope()) return []
        const detected: DetectedArtifact[] = detectArtifacts(content, config)
        if (detected.length === 0) return []

        const { getSession } = await import("@/lib/db/sessions")
        if (!isCurrentScope()) return []
        const session = await getSession(sessionId)
        if (!isCurrentScope()) return []
        const projectId =
          sessionWorkspaceId(session) ?? (session?.executionContext ? undefined : fallbackProjectId)

        loggers.store.debug("artifacts.auto-create.start", {
          sessionId,
          messageId,
          detected: detected.length,
        })

        const createdArtifacts: Artifact[] = []
        const candidateMap: Record<string, Artifact> = { ...get().artifacts }

        for (const item of detected) {
          if (!isCurrentScope()) return []
          const metadata = {
            ...buildArtifactSourceMetadata({
              sessionId,
              messageId,
              type: item.type,
              content: item.content,
              language: item.language,
              sourceOrigin: "auto",
              userInitiated: false,
              sourceRange: {
                startIndex: item.startIndex,
                endIndex: item.endIndex,
              },
            }),
            ...(item.rendererProfile ? { rendererProfile: item.rendererProfile } : {}),
            // Only set when the payload actually said (or clearly implied) its
            // shape. Without this the fenced route could not express a pie or a
            // scatter at all, because the renderer falls back to a line chart.
            ...(item.chartType ? { chartType: item.chartType } : {}),
          }

          if (
            isDuplicateArtifactSource({
              artifacts: candidateMap,
              sessionId,
              messageId,
              type: item.type,
              sourceFingerprint: metadata.sourceFingerprint || "",
            })
          ) {
            continue
          }

          const artifact: Artifact = {
            id: nanoid(),
            projectId,
            sessionId,
            messageId,
            type: item.type,
            title: item.title,
            content: item.content,
            language: item.language,
            metadata,
            version: 1,
            createdAt: new Date(),
            updatedAt: new Date(),
          }

          candidateMap[artifact.id] = artifact
          createdArtifacts.push(artifact)
        }

        // Batch all detected artifacts + activation into ONE set() transaction.
        if (createdArtifacts.length > 0 && isCurrentScope()) {
          const sessionKey = artifactSessionKey(sessionId)
          const createdEntries: Record<string, Artifact> = {}
          for (const artifact of createdArtifacts) createdEntries[artifact.id] = artifact
          set((state) => ({
            artifacts: { ...state.artifacts, ...createdEntries },
            activeArtifactIdBySession: {
              ...state.activeArtifactIdBySession,
              [sessionKey]: createdArtifacts[0].id,
            },
            openArtifactIdsBySession: withSessionTabs(
              state.openArtifactIdsBySession,
              sessionKey,
              withOpenArtifact(
                state.openArtifactIdsBySession[sessionKey] ?? [],
                createdArtifacts[0].id
              )
            ),
            artifactWorkspace: {
              ...state.artifactWorkspace,
              // Background completions must not change the foreground workspace scope.
              ...(focusedSessionId() === sessionId ? { sessionId } : {}),
              recentArtifactIds: updateRecentArtifactIds(
                state.artifactWorkspace.recentArtifactIds,
                createdArtifacts[0].id
              ),
            },
          }))
          for (const artifact of createdArtifacts) {
            getPluginEventHooks().dispatchArtifactCreate(artifact)
          }
        }

        loggers.store.debug("artifacts.auto-create.done", {
          sessionId,
          messageId,
          detected: detected.length,
          created: createdArtifacts.length,
        })

        return createdArtifacts
      },

      // AI-revision review (Codex-style per-hunk diff review)
      proposeArtifactUpdate: (id, proposedContent, meta) => {
        const artifact = get().artifacts[id]
        if (!artifact) return null
        if (proposedContent === artifact.content) return null

        const review: CanvasPendingReview = {
          ...buildCanvasReview({
            requestId: meta?.requestId ?? nanoid(),
            actionType: meta?.actionType ?? "custom",
            originalContent: artifact.content,
            proposedContent,
          }),
          proposedTitle: meta?.proposedTitle === artifact.title ? undefined : meta?.proposedTitle,
          proposedMetadata:
            meta?.proposedMetadata &&
            !sameValue(
              restoredArtifactMetadata(meta.proposedMetadata, artifact.metadata),
              artifact.metadata
            )
              ? meta.proposedMetadata
              : undefined,
          changeDescription: meta?.changeDescription,
        }
        if (review.items.length === 0) return null

        useDockTabsStore.getState().setReviewAttention(artifact.sessionId, true)

        const sessionKey = artifactSessionKey(artifact.sessionId)
        set((state) => ({
          pendingReviews: { ...state.pendingReviews, [id]: review },
          activeArtifactIdBySession: {
            ...state.activeArtifactIdBySession,
            [sessionKey]: id,
          },
          // The review is shown as this artifact's surface, so it needs this
          // artifact's tab: a proposal on a closed artifact used to take over
          // the dock with no tab selected, leaving nothing to switch back to.
          openArtifactIdsBySession: withSessionTabs(
            state.openArtifactIdsBySession,
            sessionKey,
            withOpenArtifact(state.openArtifactIdsBySession[sessionKey] ?? [], id)
          ),
          // See `autoCreateFromContent`: raising the surface is the dock's call,
          // not this store's. `useDockAttentionSignal` watches the pending-review
          // count and raises it through `notifyNewArtifact`, which is also why a
          // proposal now reaches a collapsed *desktop* dock — it never did.
          artifactWorkspace: workspaceForResult(state.artifactWorkspace, artifact.sessionId, id),
        }))

        getPluginEventHooks().dispatchArtifactOpen(id)
        loggers.store.info("artifacts.review.propose", {
          artifactId: id,
          hunks: review.items.length,
        })

        return review
      },

      setReviewItemStatus: (id, itemId, status) => {
        set((state) => {
          const review = state.pendingReviews[id]
          if (!review) return state
          return {
            pendingReviews: {
              ...state.pendingReviews,
              [id]: {
                ...review,
                items: review.items.map((item) =>
                  item.id === itemId ? { ...item, status } : item
                ),
              },
            },
          }
        })
      },

      applyArtifactReview: (id, changeDescription) => {
        const state = get()
        const review = state.pendingReviews[id]
        const artifact = state.artifacts[id]
        if (!review || !artifact) return

        // Refuse to apply a stale proposal: its diff baseline no longer matches
        // the live content, so merging would clobber the intervening change.
        // The review surface forces re-diff / discard before reaching here.
        if (isCanvasReviewStale(review, artifact.content)) {
          if (!review.isStale) {
            set({ pendingReviews: reviewsAfterEdit(state.pendingReviews, artifact, artifact) })
          }
          loggers.store.warn("artifacts.review.apply-skipped-stale", { artifactId: id })
          return
        }

        const accepted = review.items.filter((item) => item.status === "accepted").length
        if (accepted === 0) {
          if (review.items.every((item) => item.status === "rejected"))
            get().rejectArtifactReview(id)
          return
        }
        const full = accepted === review.items.length
        get().saveArtifactVersion(id, review.changeDescription ?? changeDescription)
        get().updateArtifact(id, {
          content: applyAcceptedCanvasReviewItems(review.originalContent, review.items),
          ...(full && review.proposedMetadata
            ? { metadata: restoredArtifactMetadata(review.proposedMetadata, artifact.metadata) }
            : {}),
          ...(full && review.proposedTitle ? { title: review.proposedTitle } : {}),
        })

        set((s) => {
          const { [id]: _applied, ...pendingReviews } = s.pendingReviews
          return {
            pendingReviews,
            reviewReceipts: appendReviewReceipt(s.reviewReceipts, {
              sessionId: artifact.sessionId,
              artifactId: id,
              title: artifact.title,
              outcome: "applied",
              accepted,
              total: review.items.length,
            }),
          }
        })

        loggers.store.info("artifacts.review.apply", {
          artifactId: id,
          accepted,
          total: review.items.length,
        })
      },

      rejectArtifactReview: (id) => {
        set((state) => {
          const review = state.pendingReviews[id]
          if (!review) return state
          const { [id]: _rejected, ...pendingReviews } = state.pendingReviews
          const artifact = state.artifacts[id]
          // No artifact means it was deleted out from under the proposal —
          // there is nothing coherent to tell the assistant about, so drop the
          // proposal quietly rather than staging a receipt naming a ghost.
          if (!artifact) return { pendingReviews }
          return {
            pendingReviews,
            reviewReceipts: appendReviewReceipt(state.reviewReceipts, {
              sessionId: artifact.sessionId,
              artifactId: id,
              title: artifact.title,
              outcome: "rejected",
              accepted: 0,
              total: review.items.length,
            }),
          }
        })
      },

      rediffArtifactReview: (id) => {
        const state = get()
        const review = state.pendingReviews[id]
        const artifact = state.artifacts[id]
        if (!review || !artifact) return { kind: "missing" }
        const { outcome, next } = rediffReview(review, artifact.content)
        if (outcome.kind === "conflicted") return outcome
        set((s) => {
          if (next) return { pendingReviews: { ...s.pendingReviews, [id]: next } }
          const { [id]: _resolved, ...pendingReviews } = s.pendingReviews
          return {
            pendingReviews,
            reviewReceipts: appendReviewReceipt(s.reviewReceipts, {
              sessionId: artifact.sessionId,
              artifactId: id,
              title: artifact.title,
              outcome: "applied",
              accepted: review.items.length,
              total: review.items.length,
            }),
          }
        })
        loggers.store.info("artifacts.review.rediff", { artifactId: id, outcome: outcome.kind })
        return outcome
      },

      getPendingReview: (id) => get().pendingReviews[id] ?? null,

      peekReviewReceipts: (sessionId) =>
        get().reviewReceipts.filter((r) => r.sessionId === sessionId),

      consumeReviewReceipts: (receipts) => {
        if (receipts.length === 0) return
        const sent = new Set(receipts.map(reviewReceiptIdentity))
        set((s) => ({
          reviewReceipts: s.reviewReceipts.filter((r) => !sent.has(reviewReceiptIdentity(r))),
        }))
      },

      // Canvas AI-revision review (shares the pendingReviews map + engine)
      proposeCanvasReview: (documentId, proposedContent, meta) => {
        flushPendingCanvasEdits(documentId)
        const doc = get().canvasDocuments[documentId]
        if (!doc) return null
        const baseline = meta?.baselineContent ?? doc.content
        if (proposedContent === baseline) return null

        const baseReview = buildCanvasReview({
          requestId: meta?.requestId ?? nanoid(),
          actionType: meta?.actionType ?? "custom",
          originalContent: baseline,
          proposedContent,
        })
        if (baseReview.items.length === 0) return null

        const review: CanvasPendingReview = {
          ...baseReview,
          proposedTitle: meta?.proposedTitle === doc.title ? undefined : meta?.proposedTitle,
          changeDescription: meta?.changeDescription,
          ...(meta?.sourceSuggestionId ? { sourceSuggestionId: meta.sourceSuggestionId } : {}),
          ...(doc.content !== baseline ? { isStale: true } : {}),
        }

        if (doc.sessionId) useDockTabsStore.getState().setReviewAttention(doc.sessionId, true)

        set((state) => {
          const previous = state.pendingReviews[documentId]
          const currentDoc = state.canvasDocuments[documentId]
          let canvasDocuments = state.canvasDocuments
          // If replacing an earlier unapplied review, mark its pending history
          // entry invalidated so stale runs never remain stuck in pending-review.
          if (previous && currentDoc?.aiWorkbench) {
            canvasDocuments = {
              ...state.canvasDocuments,
              [documentId]: patchCanvasReviewDoc(currentDoc, previous, "invalidated"),
            }
          }
          return {
            canvasDocuments,
            pendingReviews: { ...state.pendingReviews, [documentId]: review },
          }
        })

        loggers.store.info("canvas.review.propose", {
          documentId,
          hunks: review.items.length,
          stale: Boolean(review.isStale),
        })

        return review
      },

      applyCanvasReview: (documentId, changeDescription) => {
        // Flush pending local/collaborative edits BEFORE evaluating staleness
        // so concurrent Yjs edits inside the 400ms projection window are never
        // overwritten by a stale proposal.
        flushPendingCanvasEdits(documentId)
        const state = get()
        const review = state.pendingReviews[documentId]
        const doc = state.canvasDocuments[documentId]
        if (!review || !doc) return

        // A stale proposal's baseline no longer matches the live buffer, and
        // accepted hunks are applied BY LINE NUMBER, so applying one would
        // corrupt the document silently. Derived from the baseline hash rather
        // than read off `isStale`, because that flag is only set by
        // `updateCanvasDocument` and a proposal can outlive the write that
        // would have set it.
        if (isCanvasReviewStale(review, doc.content)) {
          loggers.store.warn("canvas.review.apply-skipped-stale", { documentId })
          set((s) => {
            const open = s.pendingReviews[documentId]
            if (!open || open.isStale) return s
            // Surface it, so the review panel offers rerun or discard instead
            // of a button that silently does nothing.
            return {
              pendingReviews: { ...s.pendingReviews, [documentId]: { ...open, isStale: true } },
            }
          })
          return
        }

        const accepted = review.items.filter((item) => item.status === "accepted").length
        if (accepted === 0) {
          if (review.items.every((item) => item.status === "rejected"))
            get().rejectCanvasReview(documentId)
          return
        }

        // Snapshot current content, drop the proposal, then merge accepted hunks
        // against the diff's own baseline and write through updateCanvasDocument.
        // Clearing the review first keeps the content write from tripping the
        // staleness guard in updateCanvasDocument.
        get().saveCanvasVersion(documentId, review.changeDescription ?? changeDescription)
        const merged = applyAcceptedCanvasReviewItems(review.originalContent, review.items)
        set((s) => {
          const { [documentId]: _applied, ...pendingReviews } = s.pendingReviews
          const currentDoc = s.canvasDocuments[documentId]
          if (!currentDoc) return { pendingReviews }
          return {
            pendingReviews,
            canvasDocuments: {
              ...s.canvasDocuments,
              [documentId]: patchCanvasReviewDoc(currentDoc, review, "completed", "accepted"),
            },
          }
        })
        get().updateCanvasDocument(documentId, {
          content: merged,
          ...(review.proposedTitle && accepted === review.items.length
            ? { title: review.proposedTitle }
            : {}),
        })
        syncCanvasExternalContent(documentId, merged)

        loggers.store.info("canvas.review.apply", {
          documentId,
          accepted,
          total: review.items.length,
        })
      },

      rejectCanvasReview: (documentId) => {
        set((state) => {
          const review = state.pendingReviews[documentId]
          if (!review) return state
          const { [documentId]: _rejected, ...pendingReviews } = state.pendingReviews
          const currentDoc = state.canvasDocuments[documentId]
          if (!currentDoc) return { pendingReviews }
          return {
            pendingReviews,
            canvasDocuments: {
              ...state.canvasDocuments,
              [documentId]: patchCanvasReviewDoc(currentDoc, review, "rejected", "pending"),
            },
          }
        })
      },

      rediffCanvasReview: (documentId) => {
        flushPendingCanvasEdits(documentId)
        const state = get()
        const review = state.pendingReviews[documentId]
        const doc = state.canvasDocuments[documentId]
        if (!review || !doc) return { kind: "missing" }
        const { outcome, next } = rediffReview(review, doc.content)
        if (outcome.kind === "conflicted") return outcome
        set((s) => {
          if (next) {
            const rebased: CanvasPendingReview = review.sourceSuggestionId
              ? { ...next, sourceSuggestionId: review.sourceSuggestionId }
              : next
            return { pendingReviews: { ...s.pendingReviews, [documentId]: rebased } }
          }
          const { [documentId]: _resolved, ...pendingReviews } = s.pendingReviews
          const currentDoc = s.canvasDocuments[documentId]
          if (!currentDoc) return { pendingReviews }
          return {
            pendingReviews,
            canvasDocuments: {
              ...s.canvasDocuments,
              [documentId]: patchCanvasReviewDoc(currentDoc, review, "completed", "accepted"),
            },
          }
        })
        loggers.store.info("canvas.review.rediff", { documentId, outcome: outcome.kind })
        return outcome
      },

      // Artifact version history
      saveArtifactVersion: (id, description) => {
        const state = get()
        const artifact = state.artifacts[id]
        if (!artifact) return null

        const version: ArtifactVersion = {
          id: nanoid(),
          artifactId: id,
          title: artifact.title,
          content: artifact.content,
          metadata: artifact.metadata,
          version: artifact.version,
          createdAt: new Date(),
          changeDescription: description,
        }

        set((s) => ({
          artifactVersions: {
            ...s.artifactVersions,
            [id]: [...(s.artifactVersions[id] || []), version].slice(-MAX_ARTIFACT_VERSIONS),
          },
        }))

        loggers.store.debug("artifacts.version.save", {
          artifactId: id,
          versionId: version.id,
        })

        return version
      },

      restoreArtifactVersion: (id, versionId, autoSaveDescription) => {
        const state = get()
        const versions = state.artifactVersions[id]
        if (!versions) return

        const version = versions.find((v) => v.id === versionId)
        if (!version) return

        const artifact = state.artifacts[id]
        if (!artifact) return

        // Save current state as a new version before restoring
        const currentVersion: ArtifactVersion = {
          id: nanoid(),
          artifactId: id,
          title: artifact.title,
          content: artifact.content,
          metadata: artifact.metadata,
          version: artifact.version,
          createdAt: new Date(),
          changeDescription: autoSaveDescription ?? "Auto-saved before restore",
        }

        set((s) => {
          const restored = {
            ...artifact,
            title: version.title ?? artifact.title,
            content: version.content,
            metadata: restoredArtifactMetadata(version.metadata, artifact.metadata),
            version: artifact.version + 1,
            updatedAt: new Date(),
          }
          return {
            artifacts: { ...s.artifacts, [id]: restored },
            artifactVersions: {
              ...s.artifactVersions,
              [id]: [...(s.artifactVersions[id] || []), currentVersion].slice(
                -MAX_ARTIFACT_VERSIONS
              ),
            },
            pendingReviews: reviewsAfterEdit(s.pendingReviews, artifact, restored),
          }
        })

        loggers.store.info("artifacts.version.restore", {
          artifactId: id,
          versionId,
        })
      },

      getArtifactVersions: (id) => sortArtifactVersions(get().artifactVersions[id] ?? []),

      // Canvas actions
      createCanvasDocument: ({
        projectId = activeProjectId(),
        sessionId,
        title,
        content,
        language,
        type,
        sourceArtifactId,
        returnContext,
        authoringOrigin,
        createdBy,
      }) => {
        const createdAt = new Date()
        const documentId = nanoid()
        const doc: CanvasDocument = {
          id: documentId,
          sessionId: sessionId || "standalone",
          projectId: projectId ?? undefined,
          title,
          content,
          language,
          type,
          createdAt,
          updatedAt: createdAt,
          sourceArtifactId,
          returnContext: returnContext || null,
          authoringOrigin,
          createdBy,
          editorContext: {
            saveState: "saved",
          },
          aiSuggestions: [],
        }

        set((state) => {
          // Close the lineage loop. The canvas doc has always carried the
          // forward link; without the back-link every "Edit in Canvas" on the
          // same artifact minted another document, because nothing could tell
          // that one already existed. Written here rather than by the caller so
          // the two halves cannot drift, and directly rather than through
          // `updateArtifact` — opening an editor is not an edit, and bumping
          // `version` for it would pollute the artifact's history.
          const source = sourceArtifactId ? state.artifacts[sourceArtifactId] : undefined
          const artifacts = source
            ? {
                ...state.artifacts,
                [source.id]: {
                  ...source,
                  metadata: { ...source.metadata, derivedFromCanvasDocumentId: doc.id },
                },
              }
            : state.artifacts

          return {
            artifacts,
            canvasDocuments: { ...state.canvasDocuments, [doc.id]: doc },
            activeCanvasId: doc.id,
          }
        })

        getPluginEventHooks().dispatchCanvasCreate(toPluginCanvasDocument(doc))
        getPluginEventHooks().dispatchCanvasSwitch(doc.id)

        return doc.id
      },

      upsertRemoteCanvasDocument: ({
        id,
        projectId,
        title,
        content,
        language,
        type,
        updatedAt,
      }) => {
        const now = updatedAt ?? new Date()
        const existing = get().canvasDocuments[id]
        const resolvedType =
          type ?? (language === "markdown" || language === "plaintext" ? "text" : "code")
        const doc: CanvasDocument = existing
          ? {
              ...existing,
              projectId,
              title,
              content,
              language,
              type: resolvedType,
              updatedAt: now,
              editorContext: mergeCanvasEditorContext(existing.editorContext, {
                saveState: "saved",
              }),
            }
          : {
              id,
              sessionId: "standalone",
              projectId,
              title,
              content,
              language,
              type: resolvedType,
              createdAt: now,
              updatedAt: now,
              returnContext: null,
              createdBy: "user",
              editorContext: { saveState: "saved" },
              aiSuggestions: [],
            }

        set((state) => ({
          canvasDocuments: { ...state.canvasDocuments, [id]: doc },
        }))

        if (!existing) {
          getPluginEventHooks().dispatchCanvasCreate(toPluginCanvasDocument(doc))
        }
        return doc
      },

      updateCanvasDocument: (id, updates) => {
        let dispatchPayload: {
          updated: CanvasDocument
          previousContent: string
          contentChanged: boolean
        } | null = null

        set((state) => {
          const doc = state.canvasDocuments[id]
          if (!doc) return state

          const contentChanged =
            "content" in updates && updates.content !== undefined && updates.content !== doc.content
          const nonContextUpdateKeys = Object.keys(updates).filter((key) => key !== "editorContext")
          const mergedEditorContext =
            "editorContext" in updates
              ? mergeCanvasEditorContext(doc.editorContext, updates.editorContext)
              : doc.editorContext

          const updated: CanvasDocument = {
            ...doc,
            ...updates,
            editorContext: contentChanged
              ? mergeCanvasEditorContext(mergedEditorContext, { saveState: "dirty" })
              : mergedEditorContext,
            updatedAt: nonContextUpdateKeys.length === 0 ? doc.updatedAt : new Date(),
          }

          dispatchPayload = {
            updated,
            previousContent: doc.content,
            contentChanged,
          }

          return {
            canvasDocuments: {
              ...state.canvasDocuments,
              [id]: updated,
            },
            pendingReviews: reviewsAfterEdit(state.pendingReviews, doc, updated),
          }
        })

        if (dispatchPayload) {
          const { updated, previousContent, contentChanged } = dispatchPayload as {
            updated: CanvasDocument
            previousContent: string
            contentChanged: boolean
          }
          const pluginDoc = toPluginCanvasDocument(updated)
          // Convert host-shaped updates into the plugin-facing document partial.
          const pluginChanges: Partial<PluginCanvasDocument> = {}
          if ("title" in updates) pluginChanges.title = updates.title as string
          if ("content" in updates) pluginChanges.content = updates.content as string
          if ("language" in updates && updates.language !== undefined) {
            pluginChanges.language = updates.language as PluginCanvasDocument["language"]
          }
          if ("type" in updates && updates.type !== undefined) {
            pluginChanges.type = updates.type as PluginCanvasDocument["type"]
          }
          getPluginEventHooks().dispatchCanvasUpdate(pluginDoc, pluginChanges)

          if (contentChanged && shouldDispatchHighFrequency(CANVAS_CONTENT_CHANGE_OP)) {
            getPluginEventHooks().dispatchCanvasContentChange(id, updated.content, previousContent)
          }

          // Selection updates ride on editorContext.selection; translate
          // line/column coordinates to absolute offsets for plugin consumers.
          const selectionUpdate =
            updates.editorContext && "selection" in updates.editorContext
              ? updates.editorContext.selection
              : undefined
          if (selectionUpdate && shouldDispatchHighFrequency(CANVAS_SELECTION_OP)) {
            const offsets = selectionToOffsets(updated.content, selectionUpdate)
            if (offsets) {
              getPluginEventHooks().dispatchCanvasSelection(id, offsets)
            }
          }
        }
      },

      /**
       * Destroy a document and everything that points at it. This is the
       * irreversible half of the close/delete split: closing a tab only calls
       * `useCanvasLayoutStore.closeDocument`, and the confirm dialog in front of
       * this action is what tells the two apart for the user.
       *
       * The cascade is deliberately wider than the map entry. Versions ride on
       * the document row, so they go with it; the layout store holds a pin and
       * a tab that would otherwise outlive the document and render as a ghost
       * row; everything owned by another store (comments today, the
       * collaboration session next) lets go through
       * `lib/canvas/document-disposal.ts`. The Dexie side of the same cascade
       * (`canvasVersions` / `contextComments` / `canvasSessions`) is driven by
       * `lib/canvas/dexie-bridge.ts`, which derives deletes from "in the mirror,
       * absent from memory".
       */
      deleteCanvasDocument: (id) => {
        let didDelete = false
        let activeCleared = false
        let nextActiveId: string | null = null
        set((state) => {
          if (!state.canvasDocuments[id]) return state
          didDelete = true
          activeCleared = state.activeCanvasId === id
          const { [id]: _removed, ...rest } = state.canvasDocuments
          const { [id]: _removedReview, ...pendingReviews } = state.pendingReviews
          return {
            canvasDocuments: rest,
            pendingReviews,
            activeCanvasId: activeCleared ? null : state.activeCanvasId,
          }
        })
        if (didDelete) {
          const layout = useCanvasLayoutStore.getState()
          nextActiveId = layout.closeDocument(id)
          layout.unpinDocument(id)
          disposeCanvasDocument(id)
          if (activeCleared && nextActiveId && get().canvasDocuments[nextActiveId]) {
            // Deleting the focused document lands on its neighbour rather than
            // on the empty state, the same way closing it does.
            set({ activeCanvasId: nextActiveId })
          }
          getPluginEventHooks().dispatchCanvasDelete(id)
          // Only when focus actually moved: a delete of a background document
          // must not tell plugins the active document changed.
          if (activeCleared) {
            getPluginEventHooks().dispatchCanvasSwitch(get().activeCanvasId)
          }
        }
      },

      setActiveCanvas: (id) => {
        const previousId = get().activeCanvasId
        set({ activeCanvasId: id })
        if (previousId !== id) {
          getPluginEventHooks().dispatchCanvasSwitch(id)
        }
      },

      // Canvas suggestions
      addSuggestion: (documentId, suggestion) => {
        set((state) => {
          const doc = state.canvasDocuments[documentId]
          if (!doc) return state

          const newSuggestion: CanvasSuggestion = {
            ...suggestion,
            id: nanoid(),
          }

          return {
            canvasDocuments: {
              ...state.canvasDocuments,
              [documentId]: {
                ...doc,
                aiSuggestions: [...(doc.aiSuggestions || []), newSuggestion],
              },
            },
          }
        })
      },

      updateSuggestionStatus: (documentId, suggestionId, status) => {
        set((state) => {
          const doc = state.canvasDocuments[documentId]
          if (!doc) return state

          return {
            canvasDocuments: {
              ...state.canvasDocuments,
              [documentId]: {
                ...doc,
                aiSuggestions: doc.aiSuggestions?.map((s) =>
                  s.id === suggestionId ? { ...s, status } : s
                ),
              },
            },
          }
        })
      },

      applySuggestion: (documentId, suggestionId) => {
        flushPendingCanvasEdits(documentId)
        const state = get()
        const doc = state.canvasDocuments[documentId]
        if (!doc) return

        const suggestion = doc.aiSuggestions?.find((s) => s.id === suggestionId)
        if (!suggestion) return

        const nextContent = applyCanvasSuggestionToContent(doc.content, suggestion)
        if (nextContent === null) return

        set((s) => ({
          canvasDocuments: {
            ...s.canvasDocuments,
            [documentId]: {
              ...doc,
              content: nextContent,
              aiSuggestions: doc.aiSuggestions?.map((sg) =>
                sg.id === suggestionId ? { ...sg, status: "accepted" as const } : sg
              ),
              updatedAt: new Date(),
            },
          },
        }))
        syncCanvasExternalContent(documentId, nextContent)
      },

      clearSuggestions: (documentId) => {
        set((state) => {
          const doc = state.canvasDocuments[documentId]
          if (!doc) return state

          return {
            canvasDocuments: {
              ...state.canvasDocuments,
              [documentId]: { ...doc, aiSuggestions: [] },
            },
          }
        })
      },

      // Canvas version history
      saveCanvasVersion: (documentId, description, isAutoSave = false) => {
        flushPendingCanvasEdits(documentId)
        const state = get()
        const doc = state.canvasDocuments[documentId]
        if (!doc) return null

        // Skip redundant auto-save snapshots when content and title have not
        // changed since the latest saved version (W05). Ties on identical
        // millisecond timestamps favor the later-appended version.
        if (isAutoSave && doc.versions && doc.versions.length > 0) {
          let latest = doc.versions[0]
          let latestMs = ensureDate(latest.createdAt).getTime()
          for (let i = 1; i < doc.versions.length; i += 1) {
            const candidate = doc.versions[i]
            const candidateMs = ensureDate(candidate.createdAt).getTime()
            if (candidateMs >= latestMs) {
              latest = candidate
              latestMs = candidateMs
            }
          }
          if (latest && latest.content === doc.content && latest.title === doc.title) {
            return null
          }
        }

        const version: CanvasDocumentVersion = {
          id: nanoid(),
          content: doc.content,
          title: doc.title,
          createdAt: new Date(),
          description,
          isAutoSave,
        }

        set((s) => ({
          canvasDocuments: {
            ...s.canvasDocuments,
            [documentId]: {
              ...doc,
              editorContext: mergeCanvasEditorContext(doc.editorContext, {
                lastSavedAt: version.createdAt,
                saveState: isAutoSave ? "autosaved" : "saved",
              }),
              versions: applyCanvasVersionRetention([...(doc.versions || []), version]),
              currentVersionId: version.id,
            },
          },
        }))

        getPluginEventHooks().dispatchCanvasVersionSave(documentId, version.id)

        return version
      },

      restoreCanvasVersion: (documentId, versionId, autoSaveDescription) => {
        flushPendingCanvasEdits(documentId)
        let didRestore = false
        let restoredContent: string | null = null
        set((state) => {
          const doc = state.canvasDocuments[documentId]
          if (!doc || !doc.versions) return state

          const version = doc.versions.find((v) => v.id === versionId)
          if (!version) return state

          // Save current state as a new version before restoring
          const currentVersion: CanvasDocumentVersion = {
            id: nanoid(),
            content: doc.content,
            title: doc.title,
            createdAt: new Date(),
            description: autoSaveDescription ?? "Auto-saved before restore",
            isAutoSave: true,
          }

          loggers.store.info("artifacts.canvas.version.restore", {
            documentId,
            versionId,
          })

          didRestore = true
          restoredContent = version.content

          // A restore moves the buffer off any open proposal's baseline.
          const openReview = state.pendingReviews[documentId]
          const pendingReviews =
            openReview && !openReview.isStale && version.content !== openReview.originalContent
              ? { ...state.pendingReviews, [documentId]: { ...openReview, isStale: true } }
              : state.pendingReviews

          return {
            canvasDocuments: {
              ...state.canvasDocuments,
              [documentId]: {
                ...doc,
                content: version.content,
                title: version.title,
                updatedAt: new Date(),
                editorContext: mergeCanvasEditorContext(doc.editorContext, {
                  lastRestoredAt: new Date(),
                  saveState: "saved",
                }),
                versions: applyCanvasVersionRetention([...doc.versions, currentVersion]),
                currentVersionId: versionId,
              },
            },
            pendingReviews,
          }
        })

        if (didRestore) {
          if (restoredContent !== null) {
            syncCanvasExternalContent(documentId, restoredContent)
          }
          getPluginEventHooks().dispatchCanvasVersionRestore(documentId, versionId)
        }
      },

      deleteCanvasVersion: (documentId, versionId) => {
        set((state) => {
          const doc = state.canvasDocuments[documentId]
          if (!doc || !doc.versions) return state

          return {
            canvasDocuments: {
              ...state.canvasDocuments,
              [documentId]: {
                ...doc,
                versions: doc.versions.filter((v) => v.id !== versionId),
              },
            },
          }
        })
      },

      updateCanvasWorkbench: (documentId, patch) => {
        set((state) => {
          const doc = state.canvasDocuments[documentId]
          if (!doc) return state
          const workbench: CanvasAIWorkbenchState = {
            ...DEFAULT_CANVAS_WORKBENCH,
            ...doc.aiWorkbench,
            ...patch,
          }
          return {
            canvasDocuments: {
              ...state.canvasDocuments,
              // Deliberately not through `updateCanvasDocument`: typing in the
              // prompt box is not an edit to the document, and bumping
              // `updatedAt` for it would reorder the rail on every keystroke.
              [documentId]: { ...doc, aiWorkbench: workbench },
            },
          }
        })
      },

      appendCanvasActionHistory: (documentId, entry) => {
        set((state) => {
          const doc = state.canvasDocuments[documentId]
          if (!doc) return state
          const previous = doc.aiWorkbench ?? DEFAULT_CANVAS_WORKBENCH
          const actionHistory = [entry, ...previous.actionHistory].slice(
            0,
            MAX_CANVAS_ACTION_HISTORY
          )
          return {
            canvasDocuments: {
              ...state.canvasDocuments,
              [documentId]: {
                ...doc,
                aiWorkbench: { ...DEFAULT_CANVAS_WORKBENCH, ...previous, actionHistory },
              },
            },
          }
        })
      },

      updateCanvasActionHistoryEntry: (documentId, entryId, patch) => {
        set((state) => {
          const doc = state.canvasDocuments[documentId]
          if (!doc?.aiWorkbench) return state
          const actionHistory = doc.aiWorkbench.actionHistory.map((item) =>
            item.id === entryId ? { ...item, ...patch } : item
          )
          return {
            canvasDocuments: {
              ...state.canvasDocuments,
              [documentId]: {
                ...doc,
                aiWorkbench: { ...doc.aiWorkbench, actionHistory },
              },
            },
          }
        })
      },

      getCanvasDocumentForWorkspace: (id, projectId = activeProjectId()) => {
        const doc = get().canvasDocuments[id]
        return doc && isVisibleToProject(doc, projectId) ? doc : null
      },

      getCanvasDocumentsForWorkspace: ({
        sessionId = null,
        projectId = activeProjectId(),
        limit,
      }: NonNullable<Parameters<ArtifactActions["getCanvasDocumentsForWorkspace"]>[0]> = {}) => {
        const state = get()
        const scoped = filterCanvasDocumentsByWorkspace(
          Object.values(state.canvasDocuments) as CanvasDocument[],
          projectId
        )
          .filter((doc) => !sessionId || !doc.sessionId || doc.sessionId === sessionId)
          .sort((a, b) => ensureDate(b.updatedAt).getTime() - ensureDate(a.updatedAt).getTime())
        return typeof limit === "number" ? scoped.slice(0, limit) : scoped
      },

      getCanvasVersions: (documentId) => {
        const doc = get().canvasDocuments[documentId]
        if (!doc || !doc.versions) return []
        const rehydrated = rehydrateCanvasDocument(doc)
        return [...(rehydrated.versions || [])].sort(
          (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
        )
      },

      compareVersions: (documentId, versionId1, versionId2) => {
        const doc = get().canvasDocuments[documentId]
        if (!doc || !doc.versions) return null

        const v1 = doc.versions.find((v) => v.id === versionId1)
        const v2 = doc.versions.find((v) => v.id === versionId2)

        if (!v1 || !v2) return null

        return {
          v1: v1.content,
          v2: v2.content,
        }
      },

      // Panel actions
      openPanel: () => {
        set((state) => {
          // Restore the artifact the workspace route was launched from, into
          // *its own* session's slot — the return context records an id, and
          // the artifact it names is what says which conversation owns it.
          const restoredId = state.artifactWorkspace.returnContext?.activeArtifactId
          const restored = restoredId ? state.artifacts[restoredId] : undefined
          if (!restored) return state
          const sessionKey = artifactSessionKey(restored.sessionId)
          if (state.activeArtifactIdBySession[sessionKey]) return state
          return {
            activeArtifactIdBySession: {
              ...state.activeArtifactIdBySession,
              [sessionKey]: restoredId ?? null,
            },
          }
        })
        // What is on screen belongs to the dock layout: the desktop dock and
        // the narrow Sheet both follow it. This used to raise a `panelOpen`
        // flag neither host read, so callers that relied on it alone (the
        // Files page's "open in conversation") left a collapsed dock shut.
        useArtifactDockLayoutStore.getState().setDockCollapsed(false)
        getPluginEventHooks().dispatchArtifactOpen("artifact")
        // Generic UI panel hook — fires for every right-rail panel open.
        getPluginEventHooks().dispatchPanelOpen("artifact:artifact")
      },
      closePanel: () => {
        // A dismissal, recorded the way the hosts' own close controls record it.
        // Lowering only the old `panelOpen` flag made the artifact toolbar's
        // Close and the plugin API's `closeArtifact()` do nothing visible.
        useArtifactDockLayoutStore.getState().setDockCollapsed(true)
        getPluginEventHooks().dispatchArtifactClose()
        getPluginEventHooks().dispatchPanelClose("artifact:artifact")
      },

      // Batch operations
      deleteArtifacts: (requested) => {
        const kept = protectedAmong(requested)
        if (kept.size) {
          loggers.store.warn("artifacts.delete-kept-installed", { artifactIds: [...kept] })
        }
        const ids = requested.filter((id) => !kept.has(id))
        if (ids.length === 0) return
        const removed = new Set(ids)
        set((state) => withoutArtifacts(state, removed))
        for (const id of ids) {
          getPluginEventHooks().dispatchArtifactDelete(id)
        }
        loggers.store.info("artifacts.delete-bulk", { count: ids.length })
      },

      duplicateArtifact: (id) => {
        const state = get()
        const original = state.artifacts[id]
        if (!original) return null
        const sourceArtifact = rehydrateArtifact(original)
        const duplicatedId = nanoid()

        const duplicated: Artifact = {
          ...sourceArtifact,
          id: duplicatedId,
          title: `${original.title} (Copy)`,
          version: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: buildDerivedArtifactMetadata({
            artifactId: duplicatedId,
            sourceArtifact,
          }),
        }

        const sessionKey = artifactSessionKey(duplicated.sessionId)
        set((s) => ({
          artifacts: { ...s.artifacts, [duplicated.id]: duplicated },
          activeArtifactIdBySession: {
            ...s.activeArtifactIdBySession,
            [sessionKey]: duplicated.id,
          },
          openArtifactIdsBySession: withSessionTabs(
            s.openArtifactIdsBySession,
            sessionKey,
            withOpenArtifact(s.openArtifactIdsBySession[sessionKey] ?? [], duplicated.id)
          ),
          artifactWorkspace: {
            ...s.artifactWorkspace,
            sessionId: duplicated.sessionId,
            recentArtifactIds: updateRecentArtifactIds(
              s.artifactWorkspace.recentArtifactIds,
              duplicated.id
            ),
          },
        }))

        getPluginEventHooks().dispatchArtifactCreate(duplicated)

        return duplicated
      },

      // Search and filter
      searchArtifacts: (query, sessionId) => {
        const lowerQuery = query.toLowerCase()
        return Object.values(get().artifacts)
          .filter((a) => {
            if (sessionId && a.sessionId !== sessionId) return false
            return (
              a.title.toLowerCase().includes(lowerQuery) ||
              a.type.toLowerCase().includes(lowerQuery) ||
              (a.language && a.language.toLowerCase().includes(lowerQuery))
            )
          })
          .map(rehydrateArtifact)
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      },

      filterArtifactsByType: (type, sessionId) =>
        Object.values(get().artifacts)
          .filter((a) => {
            if (sessionId && a.sessionId !== sessionId) return false
            return a.type === type
          })
          .map(rehydrateArtifact)
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()),

      getRecentArtifacts: (limit = 10) =>
        Object.values(get().artifacts)
          .map(rehydrateArtifact)
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
          .slice(0, limit),

      // Utility
      clearSessionData: (sessionId, keep) => {
        const keepArtifactIds = keep?.artifactIds
        const keepCanvasIds = keep?.canvasIds
        let clearedCanvasIds: string[] = []
        set((state) => {
          const artifacts = Object.fromEntries(
            Object.entries(state.artifacts).filter(
              ([id, a]) =>
                a.sessionId !== sessionId ||
                keepArtifactIds?.has(id) === true ||
                // An installed Artifact App's source outlives its conversation
                // the way a Files-kept one does (ADR-0261 §7).
                isArtifactProtected(id)
            )
          )
          const artifactVersions = Object.fromEntries(
            Object.entries(state.artifactVersions).filter(([id]) => artifacts[id])
          )
          clearedCanvasIds = Object.entries(state.canvasDocuments)
            .filter(([id, d]) => d.sessionId === sessionId && keepCanvasIds?.has(id) !== true)
            .map(([id]) => id)
          const cleared = new Set(clearedCanvasIds)
          const canvasDocuments = Object.fromEntries(
            Object.entries(state.canvasDocuments).filter(([id]) => !cleared.has(id))
          )
          // Keep pending reviews whose target (artifact OR surviving canvas
          // document) still exists — matching `purgeProject` so deleting one
          // session never wipes active Canvas reviews in other sessions.
          const pendingReviews = Object.fromEntries(
            Object.entries(state.pendingReviews).filter(([reviewId]) =>
              Boolean(artifacts[reviewId] || canvasDocuments[reviewId])
            )
          )
          return {
            artifacts,
            artifactVersions,
            pendingReviews,
            // A receipt is something to tell *this* conversation; with the
            // conversation gone there is nobody left to tell.
            reviewReceipts: state.reviewReceipts.filter((r) => r.sessionId !== sessionId),
            artifactWorkspace: {
              ...state.artifactWorkspace,
              recentArtifactIds: state.artifactWorkspace.recentArtifactIds.filter(
                (artifactId) => artifacts[artifactId]
              ),
              sessionId:
                state.artifactWorkspace.sessionId === sessionId
                  ? null
                  : state.artifactWorkspace.sessionId,
            },
            canvasDocuments,
            // The cleared session's whole bucket goes with it; other sessions
            // only lose tabs whose artifact was collateral.
            openArtifactIdsBySession: pruneSessionTabs(
              withSessionTabs(state.openArtifactIdsBySession, artifactSessionKey(sessionId), []),
              (id) => Boolean(artifacts[id])
            ),
            activeArtifactIdBySession: pruneSessionActive(
              state.activeArtifactIdBySession,
              (sessionKey, current) =>
                sessionKey === artifactSessionKey(sessionId) || !current || !artifacts[current]
                  ? null
                  : current
            ),
            activeCanvasId:
              state.activeCanvasId && canvasDocuments[state.activeCanvasId]
                ? state.activeCanvasId
                : null,
          }
        })
        if (clearedCanvasIds.length > 0) {
          useCanvasLayoutStore.getState().closeDocuments(clearedCanvasIds)
          for (const id of clearedCanvasIds) disposeCanvasDocument(id)
        }
      },
    }),
    {
      name: ARTIFACT_STORAGE_KEY,
      storage: artifactPersistStorage,
      // v6 — artifacts + their versions left this blob for Dexie.
      // v7 — canvas documents followed them.
      version: 7,
      // Tabs saved before 6 name artifacts that were in this blob and are gone.
      migrate: keepSavedState({ startOverBefore: 6 }),
      merge: restoreArtifactPreferences,
      partialize: (state) => memoizedArtifactPersistSlice(state),
    }
  )
)

registerProjectBucketPurger("artifacts", (...args) => {
  useArtifactStore.getState().purgeProject(...args)
})

registerArtifactSources(
  () => useArtifactStore.getState().artifacts,
  () => useArtifactStore.getState().canvasDocuments
)

registerArtifactTransfer("artifacts", (selection, projectId, detached) => {
  useArtifactStore.setState((state) => {
    let artifacts = state.artifacts
    for (const artifact of Object.values(state.artifacts)) {
      if (artifact.projectId === projectId) continue
      if (!workspaceOwnsArtifact(artifact, detached, selection)) continue
      if (artifacts === state.artifacts) artifacts = { ...state.artifacts }
      artifacts[artifact.id] = { ...artifact, projectId }
    }
    let canvasDocuments = state.canvasDocuments
    for (const doc of Object.values(state.canvasDocuments)) {
      if (doc.projectId === projectId || !workspaceOwnsCanvas(doc, detached, selection)) continue
      if (canvasDocuments === state.canvasDocuments) canvasDocuments = { ...state.canvasDocuments }
      canvasDocuments[doc.id] = { ...doc, projectId }
    }
    return artifacts === state.artifacts && canvasDocuments === state.canvasDocuments
      ? state
      : { artifacts, canvasDocuments }
  })
})

function releaseArtifactOwner(): void {
  cachedArtifactPersist = null
  artifactStorageGeneration += 1
  useDockTabsStore.getState().clearReviewState()
}

export function resetArtifactTargetContent(): void {
  releaseArtifactOwner()
  const key = useArtifactStore.persist.getOptions().name ?? ARTIFACT_STORAGE_KEY
  withoutPersistWrites(key, () => {
    useArtifactStore.setState(({ artifactWorkspace }) => ({
      ...initialState,
      artifactWorkspace: { ...artifactWorkspace, sessionId: null, searchQuery: "" },
    }))
  })
}

// The account gate can unmount the writers before a same-account Host switch.
onActiveDatabaseChange((next, previous) => {
  if (next !== previous) resetArtifactTargetContent()
})

const artifactAccountLifecycle = createAccountScopedPersistLifecycle<ArtifactState>({
  baseKey: ARTIFACT_STORAGE_KEY,
  keyForAccount: artifactAccountStorageKey,
  store: useArtifactStore,
  storage: artifactPersistStorage,
  onBeforeSwitch: releaseArtifactOwner,
  readState: (storageKey) =>
    restoreArtifactPreferences(readPersistedStorageState(storageKey), initialState),
  resetState: () => initialState,
})

export const activateArtifactAccountStorage = artifactAccountLifecycle.activate
export const clearArtifactAccountStorage = artifactAccountLifecycle.clear
export const purgeArtifactAccountStorage = artifactAccountLifecycle.purge

export default useArtifactStore

registerAccountStorageLifecycle({
  id: "artifact-store",
  activate: activateArtifactAccountStorage,
  clear: clearArtifactAccountStorage,
  purge: purgeArtifactAccountStorage,
})
