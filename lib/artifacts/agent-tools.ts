/**
 * The agent-authored half of Artifacts and Canvas.
 *
 * `types/agent/tool.ts` has declared `artifact_create` / `artifact_update` /
 * `canvas_create` / … for a long time, and BOTH message-conversion paths
 * (`lib/chat/sdk-message-adapter.ts`, `lib/ai/agent/external/session/event-to-parts.ts`) already
 * knew how to turn such a call into an `ArtifactPart` — but nothing ever
 * defined, registered or executed one. Artifacts could only be born from the
 * heuristic fence detector (`lib/ai/generation/artifact-detector.ts`) at turn
 * end, so the model could not name one, choose its type, set a chart's shape,
 * or revise a specific one.
 *
 * ## Why this rides the plugin-tool relay
 *
 * `lib/plugin/bridge/agent-tool-dispatch.ts` + `opts.pluginTools` is a generic host-routed
 * tool channel that is already live on both dispatch paths and already carries
 * many tool families. The artifact store lives in the renderer and the sidecar
 * cannot import `lib/`, so this is exactly the shape that channel exists for.
 * The artifact module contributes the tools through its manifest (ADR-0250
 * §14 amendment): it declares each tool's consent and effect, and
 * {@link toolFamily} decides what a run is offered and runs a call. Building a second relay
 * beside it — the `sidecar/a2ui-tools/` MCP-server shape — would be duplicating
 * working machinery; A2UI needs its own only because an IM-projected surface
 * has a reader outside cognia, which an artifact never does.
 *
 * ## Why the create tools return the id
 *
 * `createArtifact` mints its own id. A `tool_use` block is seen *before* the row
 * exists, so a part built from the model's INPUT can only ever point at nothing
 * — which is precisely why an `ArtifactPart` from that path rendered the
 * "cleared" placeholder. The part is emitted from the `tool_result` instead
 * (`lib/artifacts/tool-part.ts`), and this is what puts the real id in it.
 */

import { loadPort } from "@/lib/modules/ports"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { useChatStore } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import { useProjectStore } from "@/stores/project/project-store"
import { sessionWorkspaceId } from "@/lib/workspace/session-workspace"
import type {
  ModuleToolEntry,
  ModuleToolFamily,
  ToolSurfaceContext,
} from "@/lib/modules/manifest-types"
import {
  type Artifact,
  type ArtifactLanguage,
  type ArtifactType,
  type CanvasDocument,
  ARTIFACT_TYPES,
} from "@cognia/plugin-contract/types/artifact/artifact"
import { revealCanvasDocument } from "./reveal"
import { buildArtifactSourceMetadata } from "./source-metadata"
import { CHART_TYPES } from "./chart-contract"
import type { ArtifactImage } from "./capture"
import type { CaptureOptions } from "./export/raster"

export const ARTIFACT_CREATE_TOOL_NAME = "artifact_create"
export const ARTIFACT_UPDATE_TOOL_NAME = "artifact_update"
export const ARTIFACT_READ_TOOL_NAME = "artifact_read"
export const ARTIFACT_DELETE_TOOL_NAME = "artifact_delete"
export const ARTIFACT_CAPTURE_TOOL_NAME = "artifact_capture"
export const CANVAS_CREATE_TOOL_NAME = "canvas_create"
export const CANVAS_UPDATE_TOOL_NAME = "canvas_update"
export const CANVAS_READ_TOOL_NAME = "canvas_read"
export const CANVAS_OPEN_TOOL_NAME = "canvas_open"

export const ARTIFACT_TOOL_NAMES = [
  ARTIFACT_CREATE_TOOL_NAME,
  ARTIFACT_UPDATE_TOOL_NAME,
  ARTIFACT_READ_TOOL_NAME,
  ARTIFACT_DELETE_TOOL_NAME,
  ARTIFACT_CAPTURE_TOOL_NAME,
] as const

export const CANVAS_TOOL_NAMES = [
  CANVAS_CREATE_TOOL_NAME,
  CANVAS_UPDATE_TOOL_NAME,
  CANVAS_READ_TOOL_NAME,
  CANVAS_OPEN_TOOL_NAME,
] as const

/**
 * Read results are capped. A 400 KB artifact pasted whole into the context
 * window is a worse answer than a truncated one plus its length, and the cap
 * also bounds what the caller's PII gate has to scan.
 */
export const READ_CONTENT_MAX_CHARS = 8000

/** Ceiling on a `artifact_read` listing, so a long session cannot flood a turn. */
export const READ_LIST_MAX_ITEMS = 25

const ARTIFACT_LANGUAGES: readonly ArtifactLanguage[] = [
  "javascript",
  "typescript",
  "python",
  "plaintext",
  "html",
  "css",
  "json",
  "markdown",
  "jsx",
  "tsx",
  "sql",
  "bash",
  "yaml",
  "xml",
  "svg",
  "mermaid",
  "latex",
]

/**
 * What an `html` or `react` artifact may use to keep data (ADR-0261 §4). The
 * frame has no network and no browser storage of its own; the shell installs
 * `cognia.storage` and a `localStorage` over the same data. Limits are the
 * protocol's (`lib/artifacts/runtime/storage-protocol.ts`).
 */
export const ARTIFACT_STORAGE_GUIDANCE =
  "An `html` or `react` artifact runs sandboxed with no network. To keep data between runs, use `await cognia.storage.get(key)`, `set(key, jsonValue)`, `delete(key)` and `keys()`; `localStorage` also works and reads the same data. Limits: 1 MiB in total, 64 KiB per value, keys up to 128 bytes. `indexedDB`, cookies and `fetch` are unavailable."

export function buildArtifactManifestEntries(): ModuleToolEntry[] {
  return [
    {
      name: ARTIFACT_CREATE_TOOL_NAME,
      description:
        "Create an artifact and open it in the user's artifact dock. Prefer this over a fenced code block whenever the content is a deliverable the user will keep, re-read or export — a chart, a diagram, a page, a document. Load the `chart-design` skill before emitting a chart. " +
        ARTIFACT_STORAGE_GUIDANCE,
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["type", "title", "content"],
        properties: {
          type: { type: "string", enum: [...ARTIFACT_TYPES] },
          title: { type: "string", minLength: 1, maxLength: 200 },
          content: { type: "string", minLength: 1 },
          language: { type: "string", enum: [...ARTIFACT_LANGUAGES] },
          chartType: {
            type: "string",
            enum: ["bar", "line", "area", "pie", "doughnut", "scatter", "radar"],
            description: "Only for `type: chart`. Picks the shape the renderer draws.",
          },
        },
      },
    },
    {
      name: ARTIFACT_UPDATE_TOOL_NAME,
      description:
        "Revise an existing artifact. When the user has review-before-apply on (the default), the revision is staged as a diff for them to accept per hunk rather than overwriting. If the artifact saves data, keep reading the keys and value shapes it already writes: an artifact installed as an Artifact App keeps its saved data across revisions.",
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["artifactId", "content"],
        properties: {
          artifactId: { type: "string", minLength: 1 },
          content: { type: "string", minLength: 1 },
          title: { type: "string", minLength: 1, maxLength: 200 },
          changeDescription: { type: "string", maxLength: 200 },
        },
      },
    },
    {
      name: ARTIFACT_READ_TOOL_NAME,
      description:
        "Read one artifact by id, or list this conversation's artifacts. Pass `artifactId` for one; pass nothing (optionally with `query`) to list titles and types.",
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          artifactId: { type: "string", minLength: 1 },
          query: { type: "string", maxLength: 200 },
          offset: { type: "integer", minimum: 0, description: "Continue listing from nextOffset." },
        },
      },
    },
    {
      name: ARTIFACT_DELETE_TOOL_NAME,
      description:
        "Delete an artifact. Destroys user-visible work, so the user is asked before it runs. An artifact installed as an Artifact App is deleted only if the user also agrees to uninstall the app; otherwise this answers `kept_installed`.",
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["artifactId"],
        properties: { artifactId: { type: "string", minLength: 1 } },
      },
    },
    {
      name: ARTIFACT_CAPTURE_TOOL_NAME,
      description:
        "See an artifact the way the user does: renders it and returns a PNG. Call it after creating or changing a chart, page, diagram, workbook, document or deck, and fix clipped, overflowing, blank or wrong-looking output before telling the user it is done. Charts and React pages are brought on screen to be captured.",
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["artifactId"],
        properties: {
          artifactId: { type: "string", minLength: 1 },
          width: {
            type: "integer",
            minimum: 320,
            maximum: 2560,
            description:
              "Viewport width in CSS pixels for plugin-rendered artifacts (default 1280).",
          },
          height: {
            type: "integer",
            minimum: 200,
            maximum: 16000,
            description:
              "Viewport height in CSS pixels for plugin-rendered artifacts (default 800).",
          },
        },
      },
    },
  ]
}

export function buildCanvasManifestEntries(): ModuleToolEntry[] {
  return [
    {
      name: CANVAS_CREATE_TOOL_NAME,
      description:
        "Create a Canvas document — an editable buffer the user will keep working in with you. Use this over an artifact when the point is continued editing rather than a finished result.",
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["title", "content", "language"],
        properties: {
          title: { type: "string", minLength: 1, maxLength: 200 },
          content: { type: "string" },
          language: { type: "string", enum: [...ARTIFACT_LANGUAGES] },
          type: { type: "string", enum: ["code", "text"] },
        },
      },
    },
    {
      name: CANVAS_UPDATE_TOOL_NAME,
      description:
        "Rewrite a Canvas document's buffer. With review-before-apply on (the default) this is staged as a diff for the user to accept rather than replacing what they are editing.",
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["documentId", "content"],
        properties: {
          documentId: { type: "string", minLength: 1 },
          content: { type: "string" },
          title: { type: "string", minLength: 1, maxLength: 200 },
          changeDescription: { type: "string", maxLength: 200 },
        },
      },
    },
    {
      name: CANVAS_READ_TOOL_NAME,
      description:
        "Read one Canvas document by id, or list the open documents. Includes the user's current selection when there is one.",
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        properties: { documentId: { type: "string", minLength: 1 } },
      },
    },
    {
      name: CANVAS_OPEN_TOOL_NAME,
      description: "Bring a Canvas document on screen for the user.",
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["documentId"],
        properties: { documentId: { type: "string", minLength: 1 } },
      },
    },
  ]
}

export interface ArtifactToolContext {
  /** An empty id explicitly leaves workflow output without a conversation owner. */
  sessionId: string
  /** The assistant message this call belongs to, used as the review request id. */
  messageId?: string
  /** The workflow run's admitted project, used only when there is no conversation. */
  projectId?: string
}

type Failure = { ok: false; code: string; error: string }

function invalidArguments(error: string): Failure {
  return { ok: false, code: "invalid_arguments", error }
}

function notFound(kind: string, id: string): Failure {
  return { ok: false, code: "not_found", error: `no ${kind} with id ${id}` }
}

function keptInstalled(artifactId: string): Failure {
  return {
    ok: false,
    code: "kept_installed",
    error: `artifact ${artifactId} is installed as an Artifact App and the user kept it; it was not deleted`,
  }
}

function str(args: Record<string, unknown>, key: string): string | null {
  const value = args[key]
  return typeof value === "string" && value.trim() ? value : null
}

function truncate(content: string): { content: string; truncated: boolean; length: number } {
  if (content.length <= READ_CONTENT_MAX_CHARS) {
    return { content, truncated: false, length: content.length }
  }
  return {
    content: content.slice(0, READ_CONTENT_MAX_CHARS),
    truncated: true,
    length: content.length,
  }
}

/** Does the user want AI revisions staged for review rather than applied? */
function reviewBeforeApply(): boolean {
  return useSettingsStore.getState().settings?.artifacts?.reviewBeforeApply !== false
}

function artifactSummary(artifact: Artifact) {
  return {
    artifactId: artifact.id,
    title: artifact.title,
    type: artifact.type,
    ...(artifact.language ? { language: artifact.language } : {}),
    version: artifact.version,
  }
}

function canvasSummary(doc: CanvasDocument) {
  return {
    documentId: doc.id,
    title: doc.title,
    language: doc.language,
    type: doc.type,
  }
}

export interface ArtifactToolDeps {
  store: ReturnType<typeof useArtifactStore.getState>
  activeSessionId: string | null
  /** Renders an artifact to an image (`lib/artifacts/capture.ts`); injected for tests. */
  capture: (artifact: Artifact, options: CaptureOptions) => Promise<ArtifactImage>
}

/** Resolve the renderer-side singletons the runner writes through. */
export function resolveArtifactToolDeps(): ArtifactToolDeps {
  return {
    store: useArtifactStore.getState(),
    activeSessionId: useChatStore.getState().activeSessionId,
    // Loaded on first capture: html2canvas is not free, and most turns never look.
    capture: async (artifact, options) =>
      (await import("./capture")).captureArtifactImage(artifact, options),
  }
}

/**
 * The project a by-id tool call is scoped to (Q3: explicit ids are
 * project-isolated). A background conversation keeps its own binding whatever
 * project is focused. A conversation with no binding falls back to the active
 * project, the same project `autoCreateFromContent` stamps onto what it makes;
 * an execution-context session without a project stays unscoped there too.
 */
export async function resolveArtifactToolProjectId(
  sessionId: string,
  workflowProjectId?: string,
  options?: { requireSession: boolean }
): Promise<string | null> {
  const activeProject = useProjectStore.getState().activeProjectId
  if (!sessionId) return workflowProjectId ?? activeProject
  const { getSession } = await import("@/lib/db/sessions")
  const session = await getSession(sessionId)
  if (!session && options?.requireSession) throw new Error("The artifact session no longer exists")
  return sessionWorkspaceId(session) ?? (session?.executionContext ? null : activeProject)
}

/** The raster module's typed failures, as codes the model can act on. */
const CAPTURE_ERROR_CODES: Record<string, string> = {
  ArtifactPreviewNotMountedError: "not_rendered",
  ArtifactTooLargeToRasteriseError: "too_large",
  ArtifactNotRasterisableError: "not_rasterisable",
  ArtifactRenderTimeoutError: "render_timeout",
  ArtifactFrameCaptureTimeoutError: "render_timeout",
  // The preview moved on to another revision before it could be captured.
  ArtifactPreviewOutdatedError: "preview_outdated",
}

function optionalInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  return typeof value === "number" && Number.isInteger(value) ? value : undefined
}

/**
 * Execute one artifact/canvas tool call.
 *
 * Never throws: the relay turns a rejection into an opaque transport error,
 * whereas a structured `{ok:false, code}` reaches the model as something it can
 * act on. Same contract as `runWorkingSetTool`.
 */
export async function runArtifactBuiltinTool(
  name: string,
  args: Record<string, unknown>,
  deps: ArtifactToolDeps,
  context: ArtifactToolContext
): Promise<unknown> {
  const { store } = deps
  const sessionId = context.sessionId ?? deps.activeSessionId ?? ""

  try {
    const projectId = await resolveArtifactToolProjectId(sessionId, context.projectId)
    switch (name) {
      case ARTIFACT_CREATE_TOOL_NAME: {
        const title = str(args, "title")
        const content = typeof args.content === "string" ? args.content : null
        const type = str(args, "type") as ArtifactType | null
        if (!title || !content || !type) {
          return invalidArguments("type, title and content are required")
        }
        if (!ARTIFACT_TYPES.includes(type)) {
          return invalidArguments(`type must be one of ${ARTIFACT_TYPES.join(", ")}`)
        }
        const language = str(args, "language") as ArtifactLanguage | undefined
        const requestedChartType = str(args, "chartType")
        const chartType = CHART_TYPES.find((candidate) => candidate === requestedChartType)
        if (requestedChartType && !chartType) {
          return invalidArguments(`chartType must be one of ${CHART_TYPES.join(", ")}`)
        }
        const messageId = context.messageId ?? `tool:${name}`
        const artifact = store.createArtifact({
          sessionId,
          messageId,
          projectId,
          type,
          title,
          content,
          ...(language ? { language } : {}),
          metadata: {
            ...buildArtifactSourceMetadata({
              sessionId,
              messageId,
              type,
              content,
              ...(language ? { language } : {}),
              // The model asked for this by name; it is not a heuristic lift out
              // of a fenced block, and it is not the user's own click either.
              sourceOrigin: "tool",
              userInitiated: false,
            }),
            ...(chartType ? { chartType } : {}),
          },
        })
        return { ok: true as const, ...artifactSummary(artifact) }
      }

      case ARTIFACT_UPDATE_TOOL_NAME: {
        const artifactId = str(args, "artifactId")
        const content = typeof args.content === "string" ? args.content : null
        if (!artifactId || !content) return invalidArguments("artifactId and content are required")
        const existing = store.getArtifactForProject(artifactId, projectId)
        if (!existing) return notFound("artifact", artifactId)

        // The same review gate a heuristic revision passes through
        // (`hooks/chat/agent-chat-events.ts`). An agent-authored edit must not
        // be the one way to bypass the user's own setting.
        if (reviewBeforeApply()) {
          const proposal = store.proposeArtifactUpdate(artifactId, content, {
            proposedTitle: str(args, "title") ?? undefined,
            changeDescription: str(args, "changeDescription") ?? undefined,
            requestId: context.messageId ?? `tool:${artifactId}`,
          })
          if (proposal) {
            return {
              ok: true as const,
              ...artifactSummary(existing),
              staged: "review" as const,
              note: "Staged as a diff for the user to accept; the artifact is unchanged until they do.",
            }
          }
          // A null proposal means the content is identical or the row vanished
          // mid-flight; fall through to the direct write rather than reporting
          // a review the user will never see.
        }
        const changeDescription = str(args, "changeDescription") ?? undefined
        store.saveArtifactVersion(artifactId, changeDescription)
        const title = str(args, "title")
        store.updateArtifact(artifactId, { content, ...(title ? { title } : {}) })
        const updated = store.getArtifactForProject(artifactId, projectId) ?? existing
        return { ok: true as const, ...artifactSummary(updated), staged: "applied" as const }
      }

      case ARTIFACT_READ_TOOL_NAME: {
        const artifactId = str(args, "artifactId")
        if (artifactId) {
          const artifact = store.getArtifactForProject(artifactId, projectId)
          if (!artifact) return notFound("artifact", artifactId)
          const body = truncate(artifact.content)
          return {
            ok: true as const,
            ...artifactSummary(artifact),
            content: body.content,
            contentLength: body.length,
            truncated: body.truncated,
          }
        }
        const query = str(args, "query")?.toLowerCase()
        const offset = args.offset ?? 0
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
          return invalidArguments("offset must be a nonnegative integer")
        const rows = store
          .getSessionArtifacts(sessionId, projectId)
          .filter((a) => !query || a.title.toLowerCase().includes(query))
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
        const end = offset + READ_LIST_MAX_ITEMS
        return {
          ok: true as const,
          artifacts: rows.slice(offset, end).map(artifactSummary),
          nextOffset: end < rows.length ? end : null,
        }
      }

      case ARTIFACT_DELETE_TOOL_NAME: {
        const artifactId = str(args, "artifactId")
        if (!artifactId) return invalidArguments("artifactId is required")
        if (!store.getArtifactForProject(artifactId, projectId))
          return notFound("artifact", artifactId)
        // An installed Artifact App runs this source (ADR-0261 §7): deleting
        // it uninstalls the app, which only the person may agree to — the
        // tool's own approval did not say an app would go with it.
        const installs = await loadPort("artifact-installs").catch(() => null)
        if (installs && (await installs.confirmAgentDeletion(artifactId)) === "kept") {
          return keptInstalled(artifactId)
        }
        store.deleteArtifact(artifactId)
        // The store keeps a source it still sees as installed.
        if (useArtifactStore.getState().artifacts[artifactId]) return keptInstalled(artifactId)
        return { ok: true as const, artifactId, deleted: true as const }
      }

      case ARTIFACT_CAPTURE_TOOL_NAME: {
        const artifactId = str(args, "artifactId")
        if (!artifactId) return invalidArguments("artifactId is required")
        const artifact = store.getArtifactForProject(artifactId, projectId)
        if (!artifact) return notFound("artifact", artifactId)
        const width = optionalInteger(args, "width")
        const height = optionalInteger(args, "height")
        try {
          const image = await deps.capture(artifact, {
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
          })
          // An MCP CallToolResult: the relay passes it through untouched, so the
          // model receives an image block rather than base64 text.
          return {
            content: [
              { type: "text", text: JSON.stringify({ ok: true, ...artifactSummary(artifact) }) },
              { type: "image", data: image.data, mimeType: image.mimeType },
            ],
          }
        } catch (err) {
          const code = err instanceof Error ? CAPTURE_ERROR_CODES[err.name] : undefined
          if (!code) throw err
          return { ok: false as const, code, error: err instanceof Error ? err.message : "" }
        }
      }

      case CANVAS_CREATE_TOOL_NAME: {
        const title = str(args, "title")
        const language = str(args, "language") as ArtifactLanguage | null
        if (!title || !language) return invalidArguments("title and language are required")
        const documentId = store.createCanvasDocument({
          projectId,
          sessionId,
          title,
          content: typeof args.content === "string" ? args.content : "",
          language,
          type: args.type === "text" ? "text" : "code",
          createdBy: "agent",
        })
        const doc = store.getCanvasDocumentForWorkspace(documentId, projectId)
        return {
          ok: true as const,
          ...(doc ? canvasSummary(doc) : { documentId, title, language }),
        }
      }

      case CANVAS_UPDATE_TOOL_NAME: {
        const documentId = str(args, "documentId")
        const content = typeof args.content === "string" ? args.content : null
        if (!documentId || content === null) {
          return invalidArguments("documentId and content are required")
        }
        const doc = store.getCanvasDocumentForWorkspace(documentId, projectId)
        if (!doc) return notFound("canvas document", documentId)

        if (reviewBeforeApply()) {
          const proposal = store.proposeCanvasReview(documentId, content, {
            proposedTitle: str(args, "title") ?? undefined,
            changeDescription: str(args, "changeDescription") ?? undefined,
            requestId: context.messageId ?? `tool:${documentId}`,
          })
          if (proposal) {
            return {
              ok: true as const,
              ...canvasSummary(doc),
              staged: "review" as const,
              note: "Staged as a diff for the user to accept; the buffer is unchanged until they do.",
            }
          }
        }
        const title = str(args, "title")
        store.saveCanvasVersion(documentId, str(args, "changeDescription") ?? undefined)
        store.updateCanvasDocument(documentId, {
          content,
          updatedAt: new Date(),
          ...(title ? { title } : {}),
        })
        const updated = store.getCanvasDocumentForWorkspace(documentId, projectId) ?? doc
        return { ok: true as const, ...canvasSummary(updated), staged: "applied" as const }
      }

      case CANVAS_READ_TOOL_NAME: {
        const documentId = str(args, "documentId")
        if (documentId) {
          // Workspace-scoped: a turn running in one workspace cannot read a
          // document owned by another, and gets the same "not found" it would
          // get for a made-up id rather than a distinguishable refusal.
          const doc = store.getCanvasDocumentForWorkspace(documentId, projectId)
          if (!doc) return notFound("canvas document", documentId)
          const body = truncate(doc.content)
          return {
            ok: true as const,
            ...canvasSummary(doc),
            content: body.content,
            contentLength: body.length,
            truncated: body.truncated,
            ...(doc.editorContext?.selection ? { selection: doc.editorContext.selection } : {}),
          }
        }
        const docs = store.getCanvasDocumentsForWorkspace({
          sessionId: sessionId || null,
          projectId,
          limit: READ_LIST_MAX_ITEMS,
        })
        return { ok: true as const, documents: docs.map(canvasSummary) }
      }

      case CANVAS_OPEN_TOOL_NAME: {
        const documentId = str(args, "documentId")
        if (!documentId) return invalidArguments("documentId is required")
        const doc = store.getCanvasDocumentForWorkspace(documentId, projectId)
        if (!doc) return notFound("canvas document", documentId)
        // Ownership is checked against the caller above. The reveal itself
        // still refuses a document the focused workspace's rail cannot list,
        // so a background turn in another project does not switch the shell.
        const revealed = revealCanvasDocument(documentId)
        if (!revealed) {
          return {
            ok: true as const,
            ...canvasSummary(doc),
            opened: false as const,
            note: "The document belongs to this conversation's project, which is not the one on screen; it was not opened.",
          }
        }
        return { ok: true as const, ...canvasSummary(revealed), opened: true as const }
      }

      default:
        return invalidArguments(`unknown artifact tool ${name}`)
    }
  } catch (err) {
    return {
      ok: false as const,
      code: "tool_failed",
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * The artifact module's tool family (ADR-0250 §14 amendment). Offered where
 * the send has an artifact dock on the other end (not an IM-bound session,
 * not the CLI) and the user left agent authoring on. `resolveSendOptions`
 * asks the same two questions for the routing prompt (ADR-0139), and reads
 * whether `artifact_create` was offered before it advertises the tools.
 * Canvas is a desktop/web surface: the mobile shell has no editor guild to
 * open a document in, so the canvas tools are not offered there.
 */
export const toolFamily: ModuleToolFamily = {
  surface(ctx: ToolSurfaceContext) {
    if (ctx.session?.platformBinding?.adapterId || ctx.host === "cli") return null
    if (ctx.settings?.artifacts?.agentAuthoring === false) return null
    return {
      tools: [
        ...buildArtifactManifestEntries(),
        ...(ctx.host === "mobile" ? [] : buildCanvasManifestEntries()),
      ],
    }
  },
  async run(name, args, call) {
    return runArtifactBuiltinTool(name, args, resolveArtifactToolDeps(), {
      sessionId: call.sessionId,
    })
  },
}
