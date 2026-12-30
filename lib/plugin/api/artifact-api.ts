/**
 * Plugin Artifact API Implementation
 *
 * Provides artifact management capabilities to plugins.
 */

import { markPluginSynchronousCallback } from "@/lib/plugin/core/invocation-identity"
import {
  restoredArtifactMetadata,
  selectActiveArtifactId,
  useArtifactStore,
} from "@/stores/artifact/artifact-store"
import { sameValue } from "@/lib/utils/stable-json"
import { useChatStore } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import { useProjectStore } from "@/stores/project/project-store"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { resolveArtifactToolProjectId } from "@/lib/artifacts/agent-tools"
import {
  invocationExecutionRunId,
  invocationSessionId,
  resolveInvocationRoot,
} from "@/lib/plugin/core/invocation-root"
import { captureStartOrigin, conversationDirectory } from "@/lib/plugin/persistent-processes/place"
import {
  buildArtifactSourceMetadata,
  clearRegisteredArtifactRenderers,
  getRegisteredArtifactRenderers,
  registerArtifactRenderer,
  revealArtifactInWorkspace,
} from "@/lib/artifacts"
import type {
  PluginArtifactAPI,
  CreateArtifactOptions,
  ArtifactFilter,
  ArtifactRenderer,
} from "@cognia/plugin-contract/types/plugin/plugin"
import type { Artifact } from "@cognia/plugin-contract/types/artifact/index"
import { createPluginSystemLogger } from "../core/logger"
import { createApiGuardedAPI } from "./api-permission-gate"
import dynamic from "next/dynamic"

// API construction and artifact CRUD do not render a surface. Keep the public
// synchronous component getters, and load their implementation only on render.
const MermaidRenderer = dynamic(() =>
  import("@/components/artifacts/artifact-renderers").then((m) => m.MermaidRenderer)
)
const ChartRenderer = dynamic(() =>
  import("@/components/artifacts/artifact-renderers").then((m) => m.ChartRenderer)
)
const MathRenderer = dynamic(() =>
  import("@/components/artifacts/artifact-renderers").then((m) => m.MathRenderer)
)
const MarkdownRenderer = dynamic(() =>
  import("@/components/artifacts/artifact-renderers").then((m) => m.MarkdownRenderer)
)
const CodeRenderer = dynamic(() =>
  import("@/components/artifacts/artifact-renderers").then((m) => m.CodeRenderer)
)
const ArtifactRendererComponent = dynamic(() =>
  import("@/components/artifacts/artifact-renderers").then((m) => m.ArtifactRenderer)
)
const ArtifactPreview = dynamic(() =>
  import("@/components/artifacts/artifact-preview").then((m) => m.ArtifactPreview)
)

/**
 * Create the Artifact API for a plugin
 */
export function createArtifactAPI(pluginId: string): PluginArtifactAPI {
  const logger = createPluginSystemLogger(pluginId)
  function stageRevision(artifact: Artifact, patch: Partial<Artifact>, changeDescription?: string) {
    if (useSettingsStore.getState().settings?.artifacts?.reviewBeforeApply === false) return
    const store = useArtifactStore.getState()
    if (store.pendingReviews?.[artifact.id])
      throw new Error("Resolve the pending artifact review before proposing another revision")
    if (patch.content === undefined || patch.content === artifact.content) {
      if (
        (patch.title !== undefined && patch.title !== artifact.title) ||
        (patch.metadata &&
          !sameValue(
            restoredArtifactMetadata(patch.metadata, artifact.metadata),
            artifact.metadata
          ))
      ) {
        throw new Error("Title and metadata changes need a content revision for review")
      }
      return artifact
    }
    const proposal = store.proposeArtifactUpdate(artifact.id, patch.content, {
      proposedTitle: patch.title,
      proposedMetadata: patch.metadata,
      changeDescription,
    })
    if (!proposal) throw new Error("The proposed revision could not be staged for review")
    return { ...artifact, staged: "review" as const }
  }

  const api: PluginArtifactAPI = {
    getActiveArtifact: (): Artifact | null => {
      const store = useArtifactStore.getState()
      const activeId = selectActiveArtifactId(store, useChatStore.getState().activeSessionId)
      if (!activeId) return null
      return store.artifacts[activeId] || null
    },

    getArtifact: (id: string): Artifact | null => {
      const store = useArtifactStore.getState()
      return store.artifacts[id] || null
    },

    createArtifact: async (options: CreateArtifactOptions): Promise<string> => {
      const messageId = options.messageId || ""
      const resolvedType = options.type === "text" ? "document" : options.type || "code"
      const requestedKind = options.kind ?? `${pluginId}/artifact`
      const kind = requestedKind.includes("/") ? requestedKind : `${pluginId}/${requestedKind}`
      if (!kind.startsWith(`${pluginId}/`)) {
        throw new Error(`artifact kind must be owned by plugin ${pluginId}`)
      }
      const schemaVersion = options.schemaVersion ?? 1
      if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
        throw new Error("artifact schemaVersion must be a positive integer")
      }
      const scope = captureDatabaseScope()
      const { signal } = options
      const place = await artifactPlace(pluginId, options)
      const { sessionId, workspaceRoot } = place
      const projectId = await resolveArtifactToolProjectId(sessionId, place.projectId, {
        requireSession: true,
      })
      scope.assertActive()
      signal?.throwIfAborted()
      const artifact = useArtifactStore.getState().createArtifact({
        projectId,
        sessionId,
        messageId,
        type: resolvedType,
        title: options.title,
        content: options.content,
        language: options.language,
        metadata: {
          ...buildArtifactSourceMetadata({
            sessionId,
            messageId,
            type: resolvedType,
            content: options.content,
            language: options.language,
            sourceOrigin: options.metadata?.sourceOrigin || "tool",
            userInitiated: options.metadata?.userInitiated ?? true,
            metadata: options.metadata,
          }),
          ...options.metadata,
          plugin: {
            kind,
            schemaVersion,
            ownerPluginId: pluginId,
            ...(workspaceRoot ? { workspaceRoot } : {}),
          },
        },
      })
      const id = typeof artifact === "string" ? artifact : artifact?.id || ""
      logger.info(`Created artifact: ${id}`)
      return id
    },

    updateArtifact: (id, updates) => {
      const store = useArtifactStore.getState()
      const artifact = store.artifacts[id]
      assertOwnedArtifact(pluginId, artifact, id)
      if (artifact.version !== updates.expectedVersion) {
        throw new Error(
          `artifact version conflict for ${id}: expected ${updates.expectedVersion}, current ${artifact.version}`
        )
      }
      if (
        updates.title === undefined &&
        updates.content === undefined &&
        updates.metadata === undefined
      ) {
        throw new Error("artifact update requires title, content, or metadata")
      }
      const patch: Partial<Artifact> = {}
      if (updates.title !== undefined) patch.title = updates.title
      if (updates.content !== undefined) patch.content = updates.content
      if (updates.metadata !== undefined) {
        patch.metadata = {
          ...artifact.metadata,
          ...updates.metadata,
          plugin: artifact.metadata?.plugin,
        }
      }
      if (updates.agentAuthored) {
        const staged = stageRevision(artifact, patch, updates.changeDescription)
        if (staged) return staged
      }
      store.saveArtifactVersion(id, updates.changeDescription)
      store.updateArtifact(id, patch)
      logger.info(`Updated artifact: ${id}`)
      return (
        useArtifactStore.getState().artifacts[id] ?? {
          ...artifact,
          ...patch,
          version: artifact.version + 1,
        }
      )
    },

    deleteArtifact: (id: string) => {
      const store = useArtifactStore.getState()
      assertOwnedArtifact(pluginId, store.artifacts[id], id)
      store.deleteArtifact(id)
      // The store keeps an Artifact installed as an Artifact App (ADR-0261
      // §7); only the person can uninstall it. Say so rather than pretend.
      if (useArtifactStore.getState().artifacts[id]) {
        throw new Error(`Artifact ${id} is installed as an Artifact App and was not deleted`)
      }
      logger.info(`Deleted artifact: ${id}`)
    },

    listVersions: (id) => {
      const store = useArtifactStore.getState()
      assertOwnedArtifact(pluginId, store.artifacts[id], id)
      return store.getArtifactVersions(id)
    },

    loadVersions: async (id) => {
      const scope = captureDatabaseScope()
      assertOwnedArtifact(pluginId, useArtifactStore.getState().artifacts[id], id)
      const { loadArtifactVersions } = await import("@/lib/artifacts/dexie-bridge")
      scope.assertActive()
      await loadArtifactVersions(id)
      scope.assertActive()
      const store = useArtifactStore.getState()
      assertOwnedArtifact(pluginId, store.artifacts[id], id)
      return store.getArtifactVersions(id)
    },

    restoreVersion: (id, versionId, expectedVersion, options) => {
      const store = useArtifactStore.getState()
      const artifact = store.artifacts[id]
      assertOwnedArtifact(pluginId, artifact, id)
      if (artifact.version !== expectedVersion) {
        throw new Error(
          `artifact version conflict for ${id}: expected ${expectedVersion}, current ${artifact.version}`
        )
      }
      const version = store.getArtifactVersions(id).find((item) => item.id === versionId)
      if (!version) throw new Error(`Unknown version ${versionId} of artifact ${id}`)
      if (options?.agentAuthored) {
        const staged = stageRevision(artifact, {
          title: version.title,
          content: version.content,
          metadata: { ...version.metadata, plugin: artifact.metadata?.plugin },
        })
        if (staged) return staged
      }
      store.restoreArtifactVersion(id, versionId)
      return useArtifactStore.getState().artifacts[id]!
    },

    listArtifacts: (filter?: ArtifactFilter): Artifact[] => {
      const store = useArtifactStore.getState()
      let artifacts = Object.values(store.artifacts)

      if (filter) {
        if (filter.sessionId) {
          artifacts = artifacts.filter((a) => a.sessionId === filter.sessionId)
        }
        if (filter.type) {
          artifacts = artifacts.filter((a) => a.type === filter.type)
        }
        if (filter.language) {
          artifacts = artifacts.filter((a) => a.language === filter.language)
        }
      }

      // Sort by updatedAt descending before applying pagination
      artifacts.sort((a, b) => {
        const dateA = a.updatedAt instanceof Date ? a.updatedAt : new Date(a.updatedAt)
        const dateB = b.updatedAt instanceof Date ? b.updatedAt : new Date(b.updatedAt)
        return dateB.getTime() - dateA.getTime()
      })

      if (filter) {
        if (filter.offset) {
          artifacts = artifacts.slice(filter.offset)
        }
        if (filter.limit) {
          artifacts = artifacts.slice(0, filter.limit)
        }
      }

      return artifacts
    },

    openArtifact: (id: string) => {
      const target = useArtifactStore.getState().artifacts[id]
      const project = useProjectStore.getState().activeProjectId
      const session = useChatStore.getState().activeSessionId
      if (target?.projectId && project && target.projectId !== project) return
      if (target?.sessionId && session && target.sessionId !== session) return
      const artifact = revealArtifactInWorkspace(id)
      if (artifact) {
        logger.info(`Opened artifact: ${id}`)
      }
    },

    closeArtifact: () => {
      const store = useArtifactStore.getState()
      store.closePanel()
      logger.info("Closed artifact panel")
    },

    onArtifactChange: (handler: (artifact: Artifact | null) => void) => {
      let lastArtifactId: string | null = null

      const unsubscribe = useArtifactStore.subscribe((state) => {
        // The active artifact is per-conversation now, so "the" active one is
        // whichever the on-screen conversation is parked on.
        const currentId = selectActiveArtifactId(state, useChatStore.getState().activeSessionId)
        if (currentId !== lastArtifactId) {
          lastArtifactId = currentId
          const artifact = currentId ? state.artifacts[currentId] : null
          handler(artifact || null)
        }
      })

      return unsubscribe
    },

    registerRenderer: (type: string, renderer: ArtifactRenderer) => {
      const kind = type.includes("/") ? type : `${pluginId}/${type}`
      if (!kind.startsWith(`${pluginId}/`)) {
        throw new Error(`artifact renderer kind must be owned by plugin ${pluginId}`)
      }
      const rendererId = kind
      const unregister = registerArtifactRenderer(rendererId, {
        id: rendererId,
        kind,
        name: renderer.name,
        mount: markPluginSynchronousCallback(renderer.mount, { dispose() {} }, [
          "update",
          "dispose",
        ]),
      })
      logger.info(`Registered artifact renderer: ${type}`)

      return () => {
        unregister()
        logger.info(`Unregistered artifact renderer: ${type}`)
      }
    },
  }

  return createApiGuardedAPI(
    pluginId,
    api,
    {
      getActiveArtifact: "artifact:read",
      getArtifact: "artifact:read",
      createArtifact: "artifact:write",
      updateArtifact: "artifact:write",
      deleteArtifact: "artifact:write",
      listVersions: "artifact:read",
      loadVersions: "artifact:read",
      restoreVersion: "artifact:write",
      listArtifacts: "artifact:read",
      openArtifact: "artifact:write",
      closeArtifact: "artifact:write",
      onArtifactChange: "artifact:read",
    },
    {
      // Contribution registration: exposes the plugin's own renderer, reads no
      // user artifact data.
      unguarded: ["registerRenderer"],
      callKinds: {
        getActiveArtifact: "read",
        getArtifact: "read",
        updateArtifact: "effect",
        deleteArtifact: "effect",
        listVersions: "read",
        restoreVersion: "effect",
        listArtifacts: "read",
        openArtifact: "read",
        closeArtifact: "read",
        onArtifactChange: "read",
      },
    }
  )
}

/**
 * The conversation an artifact belongs to and the directory it was made in. The
 * directory is the running call's, never one that the plugin names or the one
 * on screen. Without a call it is the conversation's.
 */
async function artifactPlace(
  pluginId: string,
  options: Pick<CreateArtifactOptions, "sessionId" | "invocationId">
): Promise<{ sessionId: string; projectId?: string; workspaceRoot?: string }> {
  // Taken before the first await: the call may settle, or another may start.
  const { invocationId } = captureStartOrigin(pluginId, { invocationId: options.invocationId })
  const callSession = invocationSessionId(invocationId)
  const callRunId = invocationExecutionRunId(invocationId)
  const callRoot = resolveInvocationRoot(invocationId)
  const sessionId =
    options.sessionId ??
    // A delegated child has no conversation of its own that could keep it.
    (callSession && (await sessionExists(callSession)) ? callSession : "")
  // Without a conversation the run it was made in says whose it is.
  const projectId = sessionId ? undefined : await projectOfRun(callRunId)
  try {
    const place = callSession ?? (invocationId ? undefined : sessionId)
    const here = place ? await conversationDirectory(place) : undefined
    // A call keeps the directory it began in, also when its conversation moves.
    const workspaceRoot = place && !here ? undefined : ((await callRoot) ?? here)
    return { sessionId, projectId, workspaceRoot }
  } catch (error) {
    // The artifact is worth more than where it came from.
    console.warn(`plugin ${pluginId}: the directory of an artifact is unknown`, error)
    return { sessionId, projectId }
  }
}

/** The project that a run, or else the run that started it, works for. */
async function projectOfRun(runId: string | undefined): Promise<string | undefined> {
  const seen = new Set<string>()
  for (let id = runId; id && !seen.has(id);) {
    seen.add(id)
    const run = await getDb().executionRuns.get(id)
    if (run?.projectId) return run.projectId
    id = run?.parentRunId
  }
  return undefined
}

async function sessionExists(sessionId: string): Promise<boolean> {
  const { getSession } = await import("@/lib/db/sessions")
  return (await getSession(sessionId)) !== undefined
}

function assertOwnedArtifact(
  pluginId: string,
  artifact: Artifact | undefined,
  id: string
): asserts artifact is Artifact {
  if (!artifact) throw new Error(`artifact "${id}" was not found`)
  if (artifact.metadata?.plugin?.ownerPluginId !== pluginId) {
    throw new Error(`plugin ${pluginId} does not own artifact ${id}`)
  }
}

/**
 * Get all registered artifact renderers. Returns the registry's
 * `PluginArtifactRenderer` shape — every entry carries `id` plus the
 * plugin-API-style `type` / `name` tags filled in by `registerRenderer`.
 */
export function getArtifactRenderers() {
  return getRegisteredArtifactRenderers()
}

/**
 * Clear all artifact renderers (for testing purposes)
 */
export function clearArtifactRenderers(): void {
  clearRegisteredArtifactRenderers()
}

/**
 * Get the built-in artifact renderers provided by the platform.
 * Plugins can use these to render standard artifact types without
 * implementing their own rendering logic.
 */
export function getBuiltinRenderers() {
  return {
    MermaidRenderer,
    ChartRenderer,
    MathRenderer,
    MarkdownRenderer,
    CodeRenderer,
  }
}

/**
 * Get the default ArtifactRenderer component that routes to the
 * appropriate renderer based on artifact type.
 */
export function getDefaultArtifactRenderer() {
  return ArtifactRendererComponent
}

/**
 * Get the ArtifactPreview component for full artifact preview
 * including iframe-based rendering for HTML, SVG, and React types.
 */
export function getArtifactPreviewComponent() {
  return ArtifactPreview
}
