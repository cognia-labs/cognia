/**
 * Collaboration-plane issue source — ADR-0149 §6.
 *
 * Projects `collabIssues` rows onto the same board as local ones. The
 * collaboration server owns them, so a row is writable only when it carries a
 * server `revision`, which a server with the write path supplies. Even then it
 * is writable only for the gestures the server honours: edit, move, assign and
 * comment. The server still decides authorization. Those go through the durable
 * outbound queue (`enqueueCollabMutation`) with a `baseRevision`, and a stale
 * base surfaces as a conflict rather than an overwrite. Run, delete, labels and
 * project moves stay greyed out, because the board must not accept a gesture
 * the server would fail to honour.
 *
 * Reads from Dexie only, like every other adapter. Refreshing the mirror is
 * `pullCollabIssues`'s job, so opening the board never blocks on the network
 * and an expired grant degrades to stale-but-visible rather than empty.
 *
 * # Why the identifier is not `KEY-n`
 *
 * Local issues print `MERC-7`. A collaboration row printing the same shape
 * would make two numbering schemes indistinguishable in conversation, which is
 * the mistake `github-source.ts` already refused to make. These print a short
 * form of the server id instead.
 */

import { getCollabIssue, listCollabIssues } from "@/lib/db/collab-issue-mirror"
import { enqueueCollabMutation } from "@/lib/db/mobile-outbound-queue"
import type { CollabIssueMirrorRow } from "@/lib/db/collab-issue-mirror-types"
import { statusCategoryOf } from "@cognia/plugin-contract/types/issues/index"
import type { IssueSourceAdapter, IssueSourceQuery, UnifiedIssueItem } from "@/types/issues/unified"
import { makeUnifiedIssueId, READ_ONLY_ISSUE_CAPABILITIES } from "@/types/issues/unified"

import { readCurrentCollabOrgId } from "@/lib/collab/current-org"
import { subscribeCollabScopeChanged } from "@/lib/collab/scope-events"
import { narrowCollabActor, readCollabSelf, type CollabSelf } from "@/lib/issues/collab-actor"
import { createReadRetry, observeIssueList } from "./live"
import { getIssueSourceRegistry, type IssueSourceRegistry } from "./registry"

/**
 * Printed identifier. The server mints `iss_<uuid>`; showing all 32 hex
 * characters on a card is unreadable, and showing none makes two rows
 * indistinguishable, so it is trimmed to a prefix that stays copy-pasteable.
 */
export function collabIssueIdentifier(id: string): string {
  const body = id.startsWith("iss_") ? id.slice(4) : id
  return `#${body.slice(0, 8)}`
}

/** Project a mirrored row into the board's normalized shape. */
export function toUnifiedCollabIssue(row: CollabIssueMirrorRow): UnifiedIssueItem {
  const writable = Number.isSafeInteger(row.revision)
  return {
    unifiedId: makeUnifiedIssueId("collab", row.id),
    kind: "collab",
    sourceId: row.id,
    identifier: collabIssueIdentifier(row.id),
    title: row.title,
    ...(row.body ? { description: row.body } : {}),
    status: row.status,
    statusCategory: statusCategoryOf(row.status),
    priority: row.priority,
    // Both actors carry a required id — ADR-0149 §10 — so unlike the GitHub
    // adapter there is nothing to conditionally omit.
    ...(row.assignee ? { assignee: row.assignee } : {}),
    createdBy: row.createdBy,
    // Labels are not in the first cut of the plane; an empty list is honest,
    // and inventing namespaced ids for labels the server has never sent would
    // put filters on the board that can never match.
    labelIds: [],
    issueProjectId: row.issueProjectId,
    order: row.boardOrder,
    ...(writable ? { revision: row.revision } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    origin: {
      tableName: "collabIssues",
      // No route renders a collaboration issue on its own yet, so the deep link
      // goes to the board it is already on rather than to a 404.
      deepLinkHref: "/issues",
      // "Shared" rather than "Team": `agent-team` already owns "Agent Team" in
      // the source filter, and two chips reading Team would be unreadable.
      sourceLabel: "Shared",
    },
    capabilities: writable
      ? {
          canEdit: true,
          canMove: true,
          canAssign: true,
          canRun: false,
          canComment: true,
          canDelete: false,
          canManageLabels: false,
          // The server's issue patch body carries no `issueProjectId`, so a
          // move would be accepted and silently discarded. Claiming the
          // capability is worse than withholding it.
          canMoveProject: false,
        }
      : READ_ONLY_ISSUE_CAPABILITIES,
  }
}

/**
 * The shared rows of one workspace in one org. Dexie reads only, so it can run
 * as a live query.
 */
async function listOrgMirrorIssues(
  query: IssueSourceQuery,
  orgId: string | null
): Promise<UnifiedIssueItem[]> {
  // `projectId` is the workspace, and the mirror stores the server's
  // `workspaceId` — the same id space (ADR-0149 §1 kept `projectId` as the
  // workspace key rather than renaming it). The server keys a workspace by
  // `(org_id, id)`, so the board shows the current collaboration org's rows
  // for it, never another org's workspace that happens to share the id.
  // Without a collaboration org there is no shared row to show.
  if (!orgId) return []
  const rows = await listCollabIssues({
    orgId,
    workspaceId: query.projectId,
    ...(query.issueProjectId ? { issueProjectId: query.issueProjectId } : {}),
  })
  return rows.map(toUnifiedCollabIssue)
}

export interface CollabIssueSourceDeps {
  /** Who "Me" is, read only when an assignee needs it. */
  readSelf: () => Promise<CollabSelf | null>
  /** The current collaboration org, or `null` when there is none. */
  readOrgId?: () => Promise<string | null>
  /** Calls `listener` when the collaboration org may have changed; returns its disposer. */
  subscribeScope?: (listener: () => void) => () => void
}

/**
 * The source, with its outside reads injectable. `collabIssueSource` below
 * is the instance the tracker registers.
 */
export function createCollabIssueSource(
  deps: CollabIssueSourceDeps = { readSelf: () => readCollabSelf() }
): IssueSourceAdapter {
  const readOrgId = deps.readOrgId ?? (() => readCurrentCollabOrgId())
  const subscribeScope = deps.subscribeScope ?? subscribeCollabScopeChanged
  return {
    kind: "collab",
    label: "Shared",
    list: async (query) => listOrgMirrorIssues(query, await readOrgId()),
    // A pull writes the mirror, so a shared issue another member filed or moved
    // appears without anyone touching a local row. The org is read outside the
    // live query (it is not a Dexie read, so a live query could not follow it)
    // and an org switch starts a fresh live read for the new org.
    subscribe: (query, observer) => {
      let closed = false
      let generation = 0
      let stopLive: (() => void) | null = null
      const follow = () => {
        const mine = ++generation
        retry.cancel()
        stopLive?.()
        stopLive = null
        readOrgId().then(
          (orgId) => {
            if (closed || mine !== generation) return
            retry.succeeded()
            stopLive = observeIssueList(() => listOrgMirrorIssues(query, orgId), observer)
          },
          (error: unknown) => {
            if (closed || mine !== generation) return
            retry.failed()
            observer.error(error)
          }
        )
      }
      const retry = createReadRetry(follow)
      follow()
      const stopScope = subscribeScope(follow)
      return () => {
        if (closed) return
        closed = true
        retry.cancel()
        stopLive?.()
        stopLive = null
        stopScope()
      }
    },
    async mutate(sourceId, action, _by, options) {
      const row = await getCollabIssue(sourceId)
      if (!row || !Number.isSafeInteger(row.revision)) {
        throw new Error("collaboration server does not support writable issue revisions")
      }
      if (action.kind === "comment") {
        await enqueueCollabMutation({
          command: "collab_issue_append_event",
          orgId: row.orgId,
          entityType: "issue",
          entityId: row.id,
          payload: {
            issueId: row.id,
            kind: "commented",
            // Mentions are declared ids, never parsed out of `body`: the server
            // validates each against workspace membership (ADR-0207 §2).
            payload:
              action.mentions && action.mentions.length > 0
                ? { body: action.body, mentions: [...new Set(action.mentions)] }
                : { body: action.body },
          },
        })
        return
      }
      // `project` is refused rather than sent: the server's `PatchIssueBody`
      // has no `issueProjectId` field and ignores unknown keys, so the move
      // would return 200, bump the revision, and change nothing.
      if (
        action.kind === "delete" ||
        action.kind === "addLabel" ||
        action.kind === "removeLabel" ||
        action.kind === "project"
      ) {
        throw new Error(`collaboration issue does not support ${action.kind}`)
      }
      // An assignee crosses onto the plane only once it names someone the plane
      // can name (ADR-0149 §10): a refusal throws here, before anything is
      // queued, instead of being rejected by the server after the click.
      const patch =
        action.kind === "status"
          ? { status: action.to }
          : action.kind === "title"
            ? { title: action.to }
            : action.kind === "description"
              ? { body: action.to }
              : action.kind === "priority"
                ? { priority: action.to }
                : {
                    assignee:
                      action.to === null
                        ? null
                        : narrowCollabActor(
                            action.to,
                            action.to.kind === "human" && !action.to.id?.trim()
                              ? await deps.readSelf()
                              : null
                          ),
                  }
      await enqueueCollabMutation({
        command: "collab_issue_patch",
        orgId: row.orgId,
        entityType: "issue",
        entityId: row.id,
        payload: {
          issueId: row.id,
          baseRevision: options?.baseRevision ?? row.revision,
          ...patch,
        },
      })
    },
  }
}

export const collabIssueSource: IssueSourceAdapter = createCollabIssueSource()

/**
 * Register the source. Named and shaped like its four siblings so
 * `bootIssueTracker` reads as one list rather than four spellings.
 */
export function registerCollabIssueSource(
  registry: IssueSourceRegistry = getIssueSourceRegistry()
) {
  registry.register(collabIssueSource)
}
