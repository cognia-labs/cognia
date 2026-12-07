/**
 * Global search (⌘K) provider for project actions (ADR-0268 P2): the active
 * workspace's declared actions, each a row that runs it against the active
 * conversation's working copy (its worktree or checkout) when that
 * conversation belongs to the workspace, else against the workspace's primary
 * checkout. A secret-carrying action's captured result is reported as a toast.
 */

import { PlayIcon } from "lucide-react"

import { matchTitles, toProviderResult } from "@/lib/global-search/providers/helpers"
import type {
  GlobalSearchContext,
  GlobalSearchItem,
  GlobalSearchProvider,
} from "@/lib/global-search/types"

import {
  conversationActionTarget,
  listProjectActions,
  runProjectActionAndReport,
  workspaceActionTarget,
  type ProjectAction,
  type ProjectActionReportDeps,
  type ProjectActionTarget,
} from "./project-actions"

export const PROJECT_ACTIONS_PROVIDER_ID = "builtin.project-actions"

export interface ProjectActionsProviderDeps extends Partial<ProjectActionReportDeps> {
  list: (projectId: string) => Promise<ProjectAction[]>
}

const DEFAULT_DEPS: ProjectActionsProviderDeps = {
  list: (projectId) => listProjectActions(projectId),
}

/** Where the palette runs actions: the active conversation's copy, else the workspace's checkout. */
export function paletteActionTarget(ctx: GlobalSearchContext): ProjectActionTarget | null {
  const project = ctx.workspaces.find((workspace) => workspace.id === ctx.activeProjectId)
  if (!project) return null
  const session = ctx.activeSessionId
    ? ctx.sessions.find((candidate) => candidate.id === ctx.activeSessionId)
    : undefined
  const fromConversation =
    session && session.projectId === project.id ? conversationActionTarget(session) : null
  return fromConversation ?? workspaceActionTarget(project)
}

export function createProjectActionsProvider(
  deps: ProjectActionsProviderDeps = DEFAULT_DEPS
): GlobalSearchProvider {
  const item = (
    entry: ProjectAction,
    target: ProjectActionTarget,
    ctx: GlobalSearchContext,
    score: number,
    titlePositions?: number[]
  ): GlobalSearchItem => ({
    id: `project-action:${entry.environment.id}:${entry.action.id}`,
    kind: "action",
    title: entry.action.name,
    ...(titlePositions?.length ? { titlePositions } : {}),
    subtitle: entry.environment.name,
    meta: ctx.t("terminal.projectActions.meta"),
    icon: { lucide: PlayIcon },
    score,
    action: {
      type: "callback",
      run: () => runProjectActionAndReport(entry, target, ctx.t, deps),
    },
  })
  return {
    id: PROJECT_ACTIONS_PROVIDER_ID,
    kind: "action",
    async search({ query, ctx, limit }) {
      const target = paletteActionTarget(ctx)
      if (!target) return toProviderResult([], 0, false)
      const actions = await deps.list(target.projectId)
      const { hits, total, truncated } = matchTitles(actions, query.needle, {
        getTitle: (entry) => entry.action.name,
        getSecondary: (entry) => entry.environment.name,
        getKeywords: () => [ctx.t("terminal.projectActions.keyword")],
        now: ctx.now,
        limit,
      })
      return toProviderResult(
        hits.map(({ row, match }) =>
          item(row, target, ctx, match.score, match.field === "title" ? match.positions : undefined)
        ),
        total,
        truncated
      )
    },
  }
}

export const projectActionsProvider = createProjectActionsProvider()

/** What `lib/terminal/module.ts` contributes to global search. */
export const searchProviders = [projectActionsProvider]
