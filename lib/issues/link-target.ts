/**
 * Which workspace a tracker deep link lands in.
 *
 * Links reach `/issues` and `/projects` from places that know nothing of the
 * open workspace: a notification, the global search, a chat message, an IM
 * card. Every board shows one workspace, so the row a link names is looked up
 * first, wherever it is, and the page then opens the workspace that holds it.
 */

import { readCurrentCollabOrgId } from "@/lib/collab/current-org"
import { getCollabIssue } from "@/lib/db/collab-issue-mirror"
import { getIssueCycle } from "@/lib/db/issue-cycles"
import { getIssueProject } from "@/lib/db/issue-projects"
import { getIssue, getIssueByIdentifier } from "@/lib/db/issues"
import type { IssueSourceKind } from "@/types/issues/unified"
import { isCanonicalIssueIdentifier } from "./identifier"

export type TrackerLink =
  | { kind: "issue"; id: string; source?: IssueSourceKind }
  | { kind: "identifier"; identifier: string }
  | { kind: "project"; id: string }
  | { kind: "cycle"; id: string }

export type TrackerLinkTarget =
  /**
   * `workspaceId` is absent for a row whose source keeps no workspace of its
   * own; it is shown on whichever board is open.
   */
  | { status: "found"; id: string; workspaceId?: string; shared?: boolean }
  /** Deleted, or not on this device. */
  | { status: "missing" }
  /** It is in an organization or a workspace that is not open to the person here. */
  | { status: "no-access" }

export async function resolveTrackerLink(link: TrackerLink): Promise<TrackerLinkTarget> {
  switch (link.kind) {
    case "identifier": {
      const identifier = link.identifier.trim().toUpperCase()
      return held(
        isCanonicalIssueIdentifier(identifier) ? await getIssueByIdentifier(identifier) : undefined
      )
    }
    case "project":
      return held(await getIssueProject(link.id))
    case "cycle":
      return held(await getIssueCycle(link.id))
    case "issue":
      if (link.source === "collab") return resolveSharedIssue(link.id)
      if (link.source && link.source !== "local") return { status: "found", id: link.id }
      return held(await getIssue(link.id))
  }
}

function held(row: { id: string; projectId: string } | undefined): TrackerLinkTarget {
  return row ? { status: "found", id: row.id, workspaceId: row.projectId } : { status: "missing" }
}

async function resolveSharedIssue(id: string): Promise<TrackerLinkTarget> {
  const [row, orgId] = await Promise.all([getCollabIssue(id), readCurrentCollabOrgId()])
  if (!orgId || (row && row.orgId !== orgId)) return { status: "no-access" }
  return row
    ? { status: "found", id, workspaceId: row.workspaceId, shared: true }
    : { status: "missing" }
}
