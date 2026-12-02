/**
 * Global search (⌘K) provider for Team Files (F10a): queries the collaboration
 * server's ACL-filtered org-wide search (`GET /v1/orgs/{org}/team-files/search`)
 * so files and folders across all accessible team workspaces appear directly in
 * the command palette. Selecting a result deep-links to `/files` at that folder
 * (and opens the file's preview when it is a file).
 *
 * Silently yields zero results when the person has no active collaboration
 * session or the query is shorter than 2 characters so typing in ⌘K stays fast
 * and never errors offline.
 */

import { CloudIcon, FolderIcon } from "lucide-react"

import { filesLocationHref } from "@/lib/files-library/deep-link"
import { teamEntryKey, teamParentPath } from "@/lib/files-library/team-section"
import type {
  GlobalSearchItem,
  GlobalSearchProvider,
  GlobalSearchProviderInput,
  GlobalSearchProviderResult,
} from "@/lib/global-search/types"
import type { TeamFileSearchHit, TeamFileSearchPage } from "@/types/team-files"

import { resolveTeamFilesSession, type TeamFilesSession } from "./session"

export const TEAM_FILES_PROVIDER_ID = "builtin.team-files"

/** Minimum query length before calling the server search endpoint. */
const MIN_QUERY_LENGTH = 2

export interface TeamFilesSearchProviderDeps {
  resolveSession?: () => Promise<Pick<TeamFilesSession, "client"> | null>
}

async function defaultResolveSession(): Promise<Pick<TeamFilesSession, "client"> | null> {
  const resolved = await resolveTeamFilesSession()
  return resolved ? resolved.session : null
}

function hitToGlobalSearchItem(hit: TeamFileSearchHit, index: number): GlobalSearchItem | null {
  const space = hit.workspaceName || hit.workspaceId
  // Name matches outrank path-only matches, with mild position decay.
  const baseScore = hit.matchField === "name" ? 0.88 : 0.72
  const score = Math.max(0.1, baseScore - index * 0.01)

  if (hit.kind === "entry" && hit.entry) {
    const parent = teamParentPath(hit.entry.path)
    return {
      id: `team-file:${hit.workspaceId}:${hit.entry.id}`,
      kind: "team-file",
      title: hit.entry.name,
      subtitle: parent ? `${space} / ${parent}` : space,
      meta: space,
      icon: { lucide: CloudIcon },
      score,
      timestamp: hit.entry.updatedAt,
      action: {
        type: "navigate",
        href: filesLocationHref({
          section: { kind: "team", workspaceId: hit.workspaceId, path: parent },
          item: teamEntryKey(hit.workspaceId, hit.entry.id),
        }),
      },
    }
  }

  if (hit.kind === "folder" && hit.folder) {
    return {
      id: `team-file:folder:${hit.workspaceId}:${hit.folder.id}`,
      kind: "team-file",
      title: hit.folder.name,
      subtitle: `${space} / ${hit.folder.path}`,
      meta: space,
      icon: { lucide: FolderIcon },
      score,
      timestamp: hit.folder.updatedAt,
      action: {
        type: "navigate",
        href: filesLocationHref({
          section: { kind: "team", workspaceId: hit.workspaceId, path: hit.folder.path },
        }),
      },
    }
  }

  return null
}

export function createTeamFilesSearchProvider(
  deps: TeamFilesSearchProviderDeps = {}
): GlobalSearchProvider {
  const resolveSession = deps.resolveSession ?? defaultResolveSession
  return {
    id: TEAM_FILES_PROVIDER_ID,
    kind: "team-file",
    async search(input: GlobalSearchProviderInput): Promise<GlobalSearchProviderResult> {
      const q = input.query.text.trim()
      if (q.length < MIN_QUERY_LENGTH || input.signal.aborted) {
        return { items: [], total: 0, truncated: false, coverage: "complete" }
      }
      const session = await resolveSession().catch(() => null)
      if (!session || input.signal.aborted) {
        return { items: [], total: 0, truncated: false, coverage: "complete" }
      }
      let page: TeamFileSearchPage
      try {
        page = await session.client.searchOrg({
          q,
          limit: Math.max(1, Math.min(input.limit, 50)),
          signal: input.signal,
        })
      } catch {
        return { items: [], total: 0, truncated: false, coverage: "partial" }
      }
      const items: GlobalSearchItem[] = []
      for (const hit of page.items) {
        const mapped = hitToGlobalSearchItem(hit, items.length)
        if (mapped) items.push(mapped)
      }
      return {
        items,
        total: items.length,
        truncated: Boolean(page.nextCursor),
        coverage: "complete",
      }
    },
  }
}

export const teamFilesSearchProvider = createTeamFilesSearchProvider()

/** What `lib/team-files/module.ts` contributes to global search (⌘K). */
export const searchProviders = [teamFilesSearchProvider]
