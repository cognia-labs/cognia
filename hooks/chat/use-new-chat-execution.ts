"use client"

import { useCallback, useEffect, useMemo, useState } from "react"

import { DEFAULT_EXECUTION_LOCATION, loadDeclaredWorkspace } from "@/lib/workspace/repo-declared"
import { primaryRootOf } from "@/lib/workspace/roots"
import type {
  SessionExecutionLocation,
  SessionWorkspaceBaseSpec,
} from "@cognia/plugin-contract/types/execution-context"
import {
  newChatExecutionPickFor,
  useNewChatExecutionStore,
} from "@/stores/chat/new-chat-execution-store"
import { useProjectStore } from "@/stores/project/project-store"
import type { NewChatExecutionSelection } from "@/components/chat/new-chat-execution-picker"

export interface NewChatExecution {
  value: NewChatExecutionSelection
  setValue: (value: NewChatExecutionSelection) => void
  /**
   * The active workspace's primary root, or undefined when it has none.
   *
   * A rootless workspace (Default, before anything is opened or created) has
   * nothing for "Local" to mean: the session falls back to a managed workspace
   * regardless, so offering the choice would be offering a lie. Callers use
   * this to decide whether to render the picker at all.
   */
  rootDir: string | undefined
}

/**
 * Where a NEW conversation will run: the local checkout, or an isolated
 * worktree off a chosen base.
 *
 * Extracted from `desktop-chat-workspace.tsx`, which held the only copy, so the
 * mobile shell can offer the same choice without a second set of defaulting
 * rules. Mobile created every session with a bare `create({ kind: "direct" })`
 * and therefore always took the workspace default, with no way to say
 * otherwise from a phone.
 *
 * The override is keyed by workspace id rather than stored globally: switching
 * workspaces must not carry a choice made about a different repository into it,
 * and the per-workspace `defaultExecutionLocation` is the right answer again
 * the moment the override no longer applies.
 *
 * Without an override the picker starts where the conversation would run if
 * the user said nothing, in `startNewSession`'s order: the workspace's
 * remembered choice, then the location the repository's approved
 * `.cognia/workspace.json` declares, then the checkout itself; the base is the
 * declared one, else the working state.
 */
export function useNewChatExecution(): NewChatExecution {
  const activeProject = useProjectStore((s) =>
    s.projects.find((project) => project.id === s.activeProjectId)
  )
  const projectId = activeProject?.id
  const roots = activeProject?.roots
  const rootDir = activeProject ? primaryRootOf(activeProject)?.path : undefined
  const remembered = activeProject?.defaultExecutionLocation
  // A rootless workspace has no repository to declare anything.
  const [declared, setDeclared] = useState<{
    projectId: string
    location: SessionExecutionLocation | undefined
    base: SessionWorkspaceBaseSpec | undefined
  } | null>(null)
  useEffect(() => {
    if (!projectId || !roots || !rootDir) return
    let alive = true
    void loadDeclaredWorkspace({ roots }, { configRoot: rootDir }).then(
      (declaration) => {
        if (alive)
          setDeclared({
            projectId,
            location: declaration?.executionLocation,
            base: declaration?.base,
          })
      },
      () => undefined
    )
    return () => {
      alive = false
    }
  }, [projectId, roots, rootDir])
  const declaration = declared?.projectId === projectId ? declared : null
  const pick = useNewChatExecutionStore((s) => s.pick)
  const setPick = useNewChatExecutionStore((s) => s.setPick)
  // It lasts as long as the shell that shows it.
  useEffect(() => () => setPick(null), [setPick])

  const value = useMemo<NewChatExecutionSelection>(
    () =>
      newChatExecutionPickFor(activeProject, pick) ?? {
        location: remembered ?? declaration?.location ?? DEFAULT_EXECUTION_LOCATION,
        base: declaration?.base ?? { kind: "workingState" },
      },
    [activeProject, pick, remembered, declaration]
  )

  const setValue = useCallback(
    (next: NewChatExecutionSelection) => {
      if (projectId) setPick({ projectId, value: next })
    },
    [projectId, setPick]
  )

  return {
    value,
    setValue,
    rootDir,
  }
}
