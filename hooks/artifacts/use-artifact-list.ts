/**
 * useArtifactList - State management hook for artifact list component
 * Extracted from artifact-list.tsx to separate state logic from UI.
 *
 * cognia-next adapts the upstream hook by reading the active session id
 * from `useChatStore` (cognia-next has no `useSessionStore`).
 */

"use client"

import { useState, useCallback, useEffect, useMemo } from "react"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { useActiveArtifactId } from "@/hooks/artifacts/use-session-artifacts"
import { useChatStore } from "@/stores/chat"
import { revealArtifactInWorkspace } from "@/lib/artifacts"
import type {
  Artifact,
  ArtifactType,
  ArtifactRuntimeHealth,
  ArtifactWorkspaceScope,
} from "@cognia/plugin-contract/types/artifact/artifact"

interface UseArtifactListOptions {
  sessionId?: string
  lockSessionScope?: boolean
  onArtifactClick?: (artifact: Artifact) => void
}

export function useArtifactList({
  sessionId,
  onArtifactClick,
  lockSessionScope = false,
}: UseArtifactListOptions) {
  const getSessionArtifacts = useArtifactStore((state) => state.getSessionArtifacts)
  const activeArtifactId = useActiveArtifactId()
  const artifacts = useArtifactStore((state) => state.artifacts)
  const deleteArtifact = useArtifactStore((state) => state.deleteArtifact)
  const deleteArtifacts = useArtifactStore((state) => state.deleteArtifacts)
  const artifactWorkspace = useArtifactStore((state) => state.artifactWorkspace)
  const setArtifactWorkspaceFilters = useArtifactStore((state) => state.setArtifactWorkspaceFilters)
  const setArtifactWorkspaceScope = useArtifactStore((state) => state.setArtifactWorkspaceScope)
  const getArtifactsForWorkspace = useArtifactStore((state) => state.getArtifactsForWorkspace)
  const activeChatSessionId = useChatStore((state) => state.activeSessionId)

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [batchMode, setBatchMode] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<string | string[] | null>(null)

  const currentSessionId = sessionId || activeChatSessionId || undefined

  useEffect(() => {
    if (!lockSessionScope && currentSessionId && artifactWorkspace.scope === "session") {
      setArtifactWorkspaceScope("session", currentSessionId)
    }
  }, [artifactWorkspace.scope, currentSessionId, setArtifactWorkspaceScope, lockSessionScope])

  // `artifacts` and `artifactWorkspace` are subscribed store slices, so this
  // recomputes only when the backing collection or any workspace filter changes.
  const sessionArtifacts = useMemo(() => {
    if (lockSessionScope) {
      return currentSessionId ? getSessionArtifacts(currentSessionId) : []
    }
    if (!currentSessionId && artifactWorkspace.scope === "session") {
      return []
    }
    return getArtifactsForWorkspace({ sessionId: currentSessionId })
    // `artifacts` and `artifactWorkspace` are read inside the store getters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    artifacts,
    artifactWorkspace,
    currentSessionId,
    getArtifactsForWorkspace,
    getSessionArtifacts,
    lockSessionScope,
  ])

  const setSearchQuery = useCallback(
    (searchQuery: string) => {
      setArtifactWorkspaceFilters({ searchQuery })
    },
    [setArtifactWorkspaceFilters]
  )

  const setTypeFilter = useCallback(
    (typeFilter: string) => {
      setArtifactWorkspaceFilters({ typeFilter: typeFilter as ArtifactType | "all" })
    },
    [setArtifactWorkspaceFilters]
  )

  const setScope = useCallback(
    (scope: string) => {
      // The session id only matters for the session scope; `recent` reads the
      // cross-session MRU list the store already maintains.
      setArtifactWorkspaceScope(
        scope as ArtifactWorkspaceScope,
        scope === "session" ? (currentSessionId ?? null) : null
      )
    },
    [currentSessionId, setArtifactWorkspaceScope]
  )

  const setRuntimeFilter = useCallback(
    (runtimeFilter: string) => {
      setArtifactWorkspaceFilters({
        runtimeFilter: runtimeFilter as ArtifactRuntimeHealth | "all",
      })
    },
    [setArtifactWorkspaceFilters]
  )

  const handleArtifactClick = useCallback(
    (artifact: Artifact) => {
      if (batchMode) {
        setSelectedIds((prev) => {
          const next = new Set(prev)
          if (next.has(artifact.id)) {
            next.delete(artifact.id)
          } else {
            next.add(artifact.id)
          }
          return next
        })
        return
      }
      revealArtifactInWorkspace(artifact.id)
      onArtifactClick?.(artifact)
    },
    [batchMode, onArtifactClick]
  )

  const handleDelete = useCallback((artifactId: string, e: React.MouseEvent) => {
    e.stopPropagation()
    setPendingDelete(artifactId)
  }, [])

  const handleBatchDelete = useCallback(() => {
    if (selectedIds.size > 0) {
      setPendingDelete(Array.from(selectedIds))
    }
  }, [selectedIds])

  /**
   * Delete what is pending. `beforeDelete` runs first with the ids, and the
   * delete waits for it: the confirm uninstalls the Artifact Apps the delete
   * would remove (ADR-0261 §7), or the store would keep their sources.
   */
  const confirmDelete = useCallback(
    (beforeDelete?: (artifactIds: string[]) => Promise<void>) => {
      if (!pendingDelete) return
      const target = pendingDelete
      const run = () => {
        if (Array.isArray(target)) deleteArtifacts(target)
        else deleteArtifact(target)
      }
      if (Array.isArray(target)) {
        setSelectedIds(new Set())
        setBatchMode(false)
      }
      setPendingDelete(null)
      if (beforeDelete) {
        void beforeDelete(Array.isArray(target) ? target : [target]).then(run, run)
      } else {
        run()
      }
    },
    [pendingDelete, deleteArtifact, deleteArtifacts]
  )

  const toggleBatchMode = useCallback(() => {
    setBatchMode((prev) => !prev)
    setSelectedIds(new Set())
  }, [])

  return {
    // State
    activeArtifactId,
    searchQuery: artifactWorkspace.searchQuery,
    scope: lockSessionScope ? "session" : artifactWorkspace.scope,
    typeFilter: artifactWorkspace.typeFilter,
    runtimeFilter: artifactWorkspace.runtimeFilter,
    selectedIds,
    batchMode,
    pendingDelete,
    sessionArtifacts,
    /** Whether the store holds any artifact at all, in any session. */
    hasAnyArtifacts: lockSessionScope
      ? sessionArtifacts.length > 0
      : Object.keys(artifacts).length > 0,
    // Actions
    setSearchQuery,
    setScope,
    setTypeFilter,
    setPendingDelete,
    toggleBatchMode,
    handleArtifactClick,
    handleDelete,
    handleBatchDelete,
    confirmDelete,
    setRuntimeFilter,
  }
}
