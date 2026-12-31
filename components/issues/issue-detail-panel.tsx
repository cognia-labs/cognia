"use client"

/**
 * Right-hand properties inspector for the selected issue.
 *
 * Renders whatever the board hands it, including federated rows — which is why
 * every mutating affordance is gated on `item.capabilities`. A GitHub mirror
 * row shows its properties read-only rather than offering controls that would
 * fail on write.
 *
 * The activity trail is a live Dexie query on `issueEvents`, so a change made
 * anywhere (board drag, IM card button, agent run) shows up here without a
 * refresh. Comments are activity entries — see `lib/db/issue-events.ts`.
 */

import { Fragment, useEffect, useMemo, useState } from "react"
import {
  CircleSlashIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  MessageSquareTextIcon,
  MessageSquarePlusIcon,
  PlayIcon,
  SendIcon,
  Share2Icon,
  SquareIcon,
  TagIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { LabelChip } from "@/components/labels/label-chip"
import { Badge } from "@/components/ui/badge"
import Link from "next/link"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { buildSessionHref } from "@/lib/chat/message-permalink"
import { collectFileReferences } from "@/lib/issues/editor-links"
import { publishRunToCollab } from "@/lib/collab/publish"
import { Separator } from "@/components/ui/separator"
import { useClientLiveQuery } from "@/hooks/data"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { activeDatabaseEpoch } from "@/lib/db/schema"
import { parseGithubMirrorId } from "@/lib/db/github-issue-mirror"
import { activityValues } from "@/lib/issues/activity-values"
import { collapseActivity } from "@/lib/issues/activity-feed"
import { useSharedIssueComments } from "@/hooks/collab/use-shared-issue-comments"
import { listIssueEvents } from "@/lib/db/issue-events"
import { isUnboundIssueRun, listIssueRuns } from "@/lib/db/issue-runs"
import { getCollabWorkspace } from "@/lib/db/collab-workspace-mirror"
import { getCollabIssue } from "@/lib/db/collab-issue-mirror"
import { useCollabMentionCandidates } from "@/hooks/collab/use-collab-mention-candidates"
import { useCurrentCollabOrgId } from "@/hooks/collab/use-current-collab-org"
import { getIssue } from "@/lib/db/issues"
import { listPublishTargets } from "@/lib/issues/publish"
import { actorKey } from "@/lib/issues/board-model"
import { githubRefOf } from "@/lib/issues/github-ref"
import type { IssueBulkAction, IssueBulkReport } from "@/lib/issues/bulk-actions"
import {
  assigneeOptionsForItems,
  buildIssueMenuSections,
  canDeleteIssue,
} from "@/lib/issues/menu-model"
import {
  cancelIssueRun,
  issueRunStopKey,
  takeOverUnconfirmedIssueRun,
} from "@/lib/issues/run/registry"
import {
  type IssueCycle,
  isActiveIssueRunStatus,
  type IssueActor,
  type IssueProject,
  type IssueRun,
} from "@cognia/plugin-contract/types/issues/index"
import { parseUnifiedIssueId } from "@/types/issues/unified"
import type { IssueSourceMutateOptions, UnifiedIssueItem } from "@/types/issues/unified"
import type { LabelRow } from "@/types/labels"
import type { AssigneeOption } from "./assignee-picker"
import { AssigneePicker, memberAssigneeOptions } from "./assignee-picker"
import { IssueCommentComposer } from "./issue-comment-composer"
import { useMenuEntryPresentation } from "./editors/menu-entry-presentation"
import { IssuePropertyMenu } from "./editors/issue-property-menu"
import { IssueTextEditor } from "./editors/issue-text-editor"
import { InlineLinkedText } from "@/components/chat/inline-linked-text"
import { GithubWritebackDialog, type GithubWritebackKind } from "./github-writeback-dialog"
import { LinkGithubIssueDialog } from "./link-github-issue-dialog"
import { PublishIssueDialog } from "./publish-issue-dialog"
import { GithubCommentsSection } from "./github-comments-section"
import { IssuePriorityIcon, IssueStatusIcon } from "./issue-glyphs"
import { RunIssueDialog } from "./run-issue-dialog"
import { IssuePlanningSection } from "./planning/issue-planning-section"
import { IssueTriageRow } from "./triage/issue-triage-row"
import { IssueDeliverablesSection } from "./deliverables/issue-deliverables-section"
import { PluginExtensionSlot } from "@/components/plugins/plugin-extension-slot"
import { issueSlotContext } from "./issue-slot-context"
import { VerdictLine } from "@/components/agent/result-panel"
import { runHref } from "@/components/agent-runs/run-evidence"
import { IssueRunArtifactLink } from "./deliverables/issue-run-artifact-link"
import { IssueRunResult } from "./runs/issue-run-result"
import { IssueRunStrip } from "./runs/issue-run-strip"
import { IssueRunSteer } from "./runs/issue-run-steer"
import { IssueWakeupsSection } from "./wakeups/issue-wakeups-section"
import { MentionBacklinksPanel } from "@/components/chat/mention-backlinks-chip"
import { entityBacklinkTarget } from "@/lib/chat/mentions/backlinks"

export interface IssueDetailPanelProps {
  item: UnifiedIssueItem
  labelsById?: ReadonlyMap<string, LabelRow>
  projectNamesById?: ReadonlyMap<string, string>
  /** Local labels only — a GitHub projection is not applicable to a local row. */
  labels?: readonly LabelRow[]
  projects?: readonly IssueProject[]
  assigneeOptions?: readonly AssigneeOption[]
  /** Cycles of the workspace, for the planning section's cycle menu. */
  cycles?: readonly IssueCycle[]
  /** Who "Me" is on a shared board (`null`: nobody signed in). See `IssueMenuInput`. */
  collabSelfUserId?: string | null
  /** Every item on the board, for parent, blocker and sub-issue lookups. */
  items?: readonly UnifiedIssueItem[]
  /** Select another issue (a parent, a blocker, a child) in the console. */
  onOpenIssue?: (unifiedId: string) => void
  /** Open the create dialog with this issue as the parent. */
  onCreateSubIssue?: () => void
  /** A run is in flight, which locks the status menu. */
  running?: boolean
  /**
   * GitHub repos bound to this issue's container. Offering the link control
   * only when one exists keeps it from producing a ref the run adapter would
   * immediately refuse.
   */
  githubRepos?: readonly string[]
  /**
   * Applies one edit. Routed through the caller so the outcome is reported
   * once, in one place, rather than by every control that can write. A caller
   * that resolves with the outcome lets the comment box keep text whose write
   * did not land.
   */
  onAction?: (
    action: IssueBulkAction,
    options?: IssueSourceMutateOptions
  ) => void | Promise<IssueBulkReport | undefined | void>
  onRequestDelete?: () => void
  onClose?: () => void
  /** Fired after a GitHub write lands, with its repository, so the caller can read it back. */
  onWritebackCompleted?: (repoFullName: string) => void
}

export function IssueDetailPanel({
  item,
  labelsById,
  projectNamesById,
  labels: writableLabels = [],
  projects = [],
  assigneeOptions = [],
  cycles = [],
  collabSelfUserId,
  items = [],
  onOpenIssue,
  onCreateSubIssue,
  running = false,
  githubRepos = [],
  onAction,
  onRequestDelete,
  onClose,
  onWritebackCompleted,
}: IssueDetailPanelProps) {
  const t = useTranslations("issues")
  const [writeback, setWriteback] = useState<GithubWritebackKind | null>(null)
  const [runOpen, setRunOpen] = useState(false)
  const [linkOpen, setLinkOpen] = useState(false)
  const [publishOpen, setPublishOpen] = useState(false)

  // Only local rows have an activity trail in our own table.
  const parsed = parseUnifiedIssueId(item.unifiedId)
  const localId = parsed?.kind === "local" ? parsed.sourceId : null
  const writesCollabComments = parsed?.kind === "collab" && Boolean(onAction)
  const collabIssueId = parsed?.kind === "collab" ? parsed.sourceId : null
  // The mirrored row names the org and workspace the comment's mentions are
  // validated against (ADR-0207 §2); the unified item does not carry them.
  const collabIssue = useClientLiveQuery(
    () => (collabIssueId ? getCollabIssue(collabIssueId) : Promise.resolve(undefined)),
    [collabIssueId],
    undefined
  )
  const mentionScope = useMemo(
    () => (collabIssue ? { orgId: collabIssue.orgId, workspaceId: collabIssue.workspaceId } : null),
    [collabIssue]
  )
  // Empty when collaboration is unconfigured, offline or refused: the
  // composer then offers no picker, and commenting still works.
  const mentionCandidates = useCollabMentionCandidates(mentionScope)
  // The same roster is who a shared issue can be assigned to: the server
  // accepts only a current member of the workspace (ADR-0149 §10).
  const memberOptions = useMemo(() => memberAssigneeOptions(mentionCandidates), [mentionCandidates])
  const itemAssigneeOptions = useMemo(
    () => assigneeOptionsForItems([item], assigneeOptions, memberOptions),
    [item, assigneeOptions, memberOptions]
  )
  const localEvents = useClientLiveQuery(
    () =>
      localId
        ? listIssueEvents({ issueId: localId, descending: true, limit: 50 })
        : Promise.resolve([]),
    [localId],
    []
  )
  const orgId = collabIssue?.orgId
  const shared = useSharedIssueComments(collabIssueId, orgId)
  const events = collabIssueId ? shared.comments : localEvents
  // Runs are issue-side rows (`issueRuns`), so the same live query covers a
  // dispatch from the IM card or a settlement from the engine watcher.
  const epoch = useActiveDatabaseEpoch()
  const snapshot = useClientLiveQuery(
    async () => ({
      epoch,
      issueId: localId,
      rows: localId ? await listIssueRuns({ issueId: localId }) : [],
    }),
    [epoch, localId],
    undefined
  )
  const runs = snapshot?.epoch === epoch && snapshot.issueId === localId ? snapshot.rows : undefined
  const activeRun = runs?.find((run) => isActiveIssueRunStatus(run.status))
  const stopKey = activeRun && issueRunStopKey(activeRun)
  // The stored row: its external refs decide where it can still be published
  // and which GitHub conversation belongs to it.
  const localIssue = useClientLiveQuery(
    () => (localId ? getIssue(localId) : Promise.resolve(undefined)),
    [localId],
    undefined
  )
  const localWorkspaceId = projects.find((project) => project.id === item.issueProjectId)?.projectId
  // Shared in the current collaboration org; another org may hold the same
  // workspace id.
  const collabOrgId = useCurrentCollabOrgId()
  const collabWorkspace = useClientLiveQuery(
    () =>
      localWorkspaceId && collabOrgId
        ? getCollabWorkspace(collabOrgId, localWorkspaceId)
        : Promise.resolve(undefined),
    [localWorkspaceId, collabOrgId],
    undefined
  )

  /**
   * Through the caller's `onAction` like every other edit here, so the board's
   * gate decides and the outcome is reported once (`runBulk`).
   */
  function handleAssign(actor: IssueActor | null) {
    if (!localId) return
    onAction?.({ kind: "assignee", to: actor })
  }

  /** A text edit, against the revision it started from when the row has one. */
  function commitText(action: IssueBulkAction, baseRevision: number | undefined) {
    if (baseRevision === undefined) void onAction?.(action)
    else void onAction?.(action, { baseRevision })
  }

  async function handleCancelRun(runId: string) {
    if (epoch !== activeDatabaseEpoch()) return
    try {
      const result = await cancelIssueRun(runId)
      if (epoch !== activeDatabaseEpoch()) return
      if (result?.status === "cancelled") toast.success(t("run.cancelled"))
      else if (result && isActiveIssueRunStatus(result.status)) {
        toast.success(t("run.cancelRequested"))
      } else toast.error(t("run.actionChanged"))
    } catch (cause) {
      if (epoch === activeDatabaseEpoch())
        toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const labels = item.labelIds
    .map((id) => labelsById?.get(id))
    .filter((label): label is LabelRow => Boolean(label))

  /**
   * The same sections the right-click menu renders, from the same model — so
   * an action offered here and refused there (or vice versa) is impossible.
   */
  const sections = useMemo(
    () =>
      buildIssueMenuSections({
        item,
        running,
        labels: writableLabels,
        projects,
        assigneeOptions: itemAssigneeOptions,
        cycles,
        ...(collabSelfUserId !== undefined ? { collabSelfUserId } : {}),
      }),
    [item, running, writableLabels, projects, itemAssigneeOptions, cycles, collabSelfUserId]
  )
  const presentation = useMenuEntryPresentation({
    labels: writableLabels,
    projects,
    assigneeOptions: itemAssigneeOptions,
    cycles,
  })
  const sectionsById = useMemo(
    () => new Map(sections.map((section) => [section.id, section])),
    [sections]
  )
  /** Every entry refused means the property is read-only for this row. */
  const allRefused = (id: Parameters<typeof sectionsById.get>[0]) => {
    const section = sectionsById.get(id)
    return !section || section.entries.every((entry) => entry.disabled)
  }

  /** Every file path mentioned in the title or body, not just the first. */
  const fileReferences = useMemo(
    () => collectFileReferences(item.title, item.description ?? ""),
    [item.title, item.description]
  )

  /**
   * Resolves once the write settled, and throws when it did not land, so the
   * composer clears the text only for a comment that was actually written.
   * The caller already told the person why it failed.
   */
  async function handleComment(body: string, mentions: string[] = []) {
    const action: IssueBulkAction | undefined = localId
      ? // A local issue has no membership to resolve a mention against.
        { kind: "comment", body }
      : writesCollabComments
        ? mentions.length > 0
          ? { kind: "comment", body, mentions }
          : { kind: "comment", body }
        : undefined
    if (!action || !onAction) return
    const outcome = await onAction(action)
    if (outcome && outcome.applied + outcome.queued === 0)
      throw new Error("The comment was not written")
    if (writesCollabComments) shared.reload()
  }

  // Derived, never stored: a GitHub row's mirror id IS `owner/repo#n`, so the
  // write-back target cannot drift from the row it is shown next to.
  const githubTarget = parsed?.kind === "github" ? parseGithubMirrorId(parsed.sourceId) : null
  // A local issue linked to GitHub has the same conversation to show.
  const linkedRef = localIssue ? githubRefOf(localIssue) : undefined
  const commentsTarget =
    githubTarget ??
    (linkedRef ? { repoFullName: linkedRef.repoFullName, number: linkedRef.number } : null)
  const container = projects.find((project) => project.id === item.issueProjectId)
  const publishTargets = useMemo(
    () => (localIssue ? listPublishTargets(localIssue, container) : []),
    [localIssue, container]
  )

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="issue-detail-panel">
      <header className="flex items-center gap-2 border-b px-4 py-3">
        <IssueStatusIcon status={item.status} />
        <span className="font-mono text-xs text-muted-foreground">{item.identifier}</span>
        <span className="flex-1" />
        {onClose ? (
          <Button
            size="icon"
            variant="ghost"
            className="size-7"
            aria-label={t("detail.close")}
            onClick={onClose}
            data-testid="issue-detail-close"
          >
            <XIcon className="size-4" />
          </Button>
        ) : null}
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        <IssueTextEditor
          key={`title:${item.unifiedId}`}
          value={item.title}
          revision={item.revision}
          onCommit={(title, baseRevision) => commitText({ kind: "title", to: title }, baseRevision)}
          disabled={!onAction || !item.capabilities.canEdit}
          required
          ariaLabel={t("detail.title")}
          testId="issue-detail-title"
          className="-mx-2 text-base font-semibold leading-snug"
        />

        {!item.capabilities.canEdit ? (
          <p
            className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground"
            data-testid="issue-detail-read-only"
          >
            {t("source.readOnly", { source: t(`source.${item.kind}`) })}
          </p>
        ) : null}

        <IssueTriageRow item={item} onAction={onAction} />

        <PluginExtensionSlot
          point="issue.detail.panel"
          context={issueSlotContext(item)}
          className="flex flex-col gap-2 empty:hidden"
        />

        <section className="flex flex-col gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t("detail.properties")}
          </h3>
          <PropertyRow label={t("detail.status")}>
            {sectionsById.get("status") && onAction ? (
              <IssuePropertyMenu
                section={sectionsById.get("status")!}
                presentation={presentation}
                onAction={onAction}
                disabled={allRefused("status")}
                testId="issue-detail-status"
              >
                <IssueStatusIcon status={item.status} />
                {t(`status.${item.status}`)}
              </IssuePropertyMenu>
            ) : (
              <span className="inline-flex items-center gap-1.5">
                <IssueStatusIcon status={item.status} />
                {t(`status.${item.status}`)}
              </span>
            )}
          </PropertyRow>
          <PropertyRow label={t("detail.priority")}>
            {sectionsById.get("priority") && onAction ? (
              <IssuePropertyMenu
                section={sectionsById.get("priority")!}
                presentation={presentation}
                onAction={onAction}
                disabled={allRefused("priority")}
                testId="issue-detail-priority"
              >
                <IssuePriorityIcon priority={item.priority} />
                {t(`priority.${item.priority}`)}
              </IssuePropertyMenu>
            ) : (
              <span className="inline-flex items-center gap-1.5">
                <IssuePriorityIcon priority={item.priority} />
                {t(`priority.${item.priority}`)}
              </span>
            )}
          </PropertyRow>
          <PropertyRow label={t("detail.assignee")}>
            {localId && onAction && item.capabilities.canAssign ? (
              <AssigneePicker
                value={item.assignee ?? null}
                onChange={handleAssign}
                data-testid="issue-detail-assignee-picker"
              />
            ) : parsed?.kind === "collab" && sectionsById.get("assignee") && onAction ? (
              // A shared issue goes through the same model as its context
              // menu, so "Me", members and refusals read the same here.
              <IssuePropertyMenu
                section={sectionsById.get("assignee")!}
                presentation={presentation}
                onAction={onAction}
                disabled={allRefused("assignee")}
                testId="issue-detail-assignee-menu"
              >
                <span className={!item.assignee ? "italic opacity-70" : undefined}>
                  {item.assignee
                    ? (item.assignee.label ?? t(`actor.${item.assignee.kind}`))
                    : t("actor.unassigned")}
                </span>
              </IssuePropertyMenu>
            ) : (
              <span
                className={!item.assignee ? "italic opacity-70" : undefined}
                data-testid={`issue-detail-assignee-${actorKey(item.assignee) ?? "none"}`}
              >
                {item.assignee
                  ? (item.assignee.label ?? t(`actor.${item.assignee.kind}`))
                  : t("actor.unassigned")}
              </span>
            )}
          </PropertyRow>
          {sectionsById.get("project") && onAction ? (
            <PropertyRow label={t("detail.project")}>
              <IssuePropertyMenu
                section={sectionsById.get("project")!}
                presentation={presentation}
                onAction={onAction}
                disabled={allRefused("project")}
                testId="issue-detail-project"
              >
                <span className="truncate">
                  {item.issueProjectId
                    ? (projectNamesById?.get(item.issueProjectId) ?? item.issueProjectId)
                    : t("detail.empty")}
                </span>
              </IssuePropertyMenu>
            </PropertyRow>
          ) : item.issueProjectId ? (
            <PropertyRow label={t("detail.project")}>
              {projectNamesById?.get(item.issueProjectId) ?? item.issueProjectId}
            </PropertyRow>
          ) : null}
          <PropertyRow label={t("detail.labels")}>
            <span className="flex min-w-0 flex-wrap items-center gap-1">
              {labels.length === 0 ? (
                <span className="italic opacity-70">{t("labels.none")}</span>
              ) : (
                labels.map((label) => (
                  <LabelChip key={label.id} label={label} className="h-5 text-[10px]" />
                ))
              )}
              {sectionsById.get("labels") && onAction ? (
                <IssuePropertyMenu
                  section={sectionsById.get("labels")!}
                  presentation={presentation}
                  onAction={onAction}
                  disabled={allRefused("labels")}
                  testId="issue-detail-labels"
                >
                  <TagIcon className="size-3.5" />
                  {t("detail.editLabels")}
                </IssuePropertyMenu>
              ) : null}
            </span>
          </PropertyRow>
        </section>

        <IssuePlanningSection
          item={item}
          items={items}
          cycles={cycles}
          cycleSection={sectionsById.get("cycle")}
          presentation={presentation}
          onAction={onAction}
          onOpenIssue={onOpenIssue}
          onCreateSubIssue={onCreateSubIssue}
        />

        {item.description || onAction ? (
          <>
            <Separator />
            <section className="flex flex-col gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t("detail.description")}
              </h3>
              <IssueTextEditor
                key={`description:${item.unifiedId}`}
                value={item.description ?? ""}
                revision={item.revision}
                multiline
                linkify
                onCommit={(description, baseRevision) =>
                  commitText({ kind: "description", to: description }, baseRevision)
                }
                disabled={!onAction || !item.capabilities.canEdit}
                placeholder={t("detail.descriptionPlaceholder")}
                ariaLabel={t("detail.description")}
                testId="issue-detail-description"
                className="-mx-2 leading-relaxed"
              />
            </section>
          </>
        ) : null}

        {/* Which conversations have cited this issue with `@issue:`. Self-hides
            when none have. */}
        {localId ? <MentionBacklinksPanel target={entityBacklinkTarget("issue", localId)} /> : null}

        {/*
          A local issue with no GitHub link cannot be run by the GitHub loop —
          the adapter refuses with `no-github-ref` — and nothing else in the app
          could ever set one.
        */}
        {localId && !item.origin.sourceLabel && githubRepos.length > 0 ? (
          <Button
            variant="outline"
            size="sm"
            className="h-7 w-fit gap-1.5 text-xs"
            onClick={() => setLinkOpen(true)}
            data-testid="issue-detail-link-github"
          >
            <ExternalLinkIcon className="size-3.5" />
            {t("writeback.linkTrigger")}
          </Button>
        ) : null}

        {/* Create the issue on a bound tracker (GitHub, a Lark tasklist or
            table) and link it, for an issue that only exists here. */}
        {localId && localIssue && publishTargets.length > 0 ? (
          <Button
            variant="outline"
            size="sm"
            className="h-7 w-fit gap-1.5 text-xs"
            onClick={() => setPublishOpen(true)}
            data-testid="issue-detail-publish"
          >
            <SendIcon className="size-3.5" />
            {t("publish.trigger")}
          </Button>
        ) : null}
        {publishOpen && localIssue ? (
          <PublishIssueDialog
            open
            onOpenChange={(next) => {
              if (!next) setPublishOpen(false)
            }}
            issue={{
              id: localIssue.id,
              title: localIssue.title,
              ...(localIssue.description ? { description: localIssue.description } : {}),
            }}
            targets={publishTargets}
            onPublished={(target) => {
              if (target.kind === "github") onWritebackCompleted?.(target.repoFullName)
            }}
          />
        ) : null}

        <OpenInProIde item={item} references={fileReferences} />

        {/* Filed from a chat: the conversation is the issue's provenance, so the
            board can jump back to it (spec 2026-09-06 D9). */}
        {item.filedFrom?.kind === "chat" ? (
          <Button asChild size="sm" variant="ghost" className="w-fit">
            <Link
              href={`/${buildSessionHref(item.filedFrom.sessionId, item.filedFrom.messageId)}`}
              data-testid="issue-detail-open-conversation"
            >
              <MessageSquareTextIcon className="size-3.5" />
              {t("detail.openConversation")}
            </Link>
          </Button>
        ) : null}

        {item.kind !== "local" ? (
          <a
            href={item.origin.deepLinkHref}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1.5 text-xs text-primary underline-offset-4 hover:underline"
            data-testid="issue-detail-external-link"
          >
            <ExternalLinkIcon className="size-3.5" />
            {t("detail.openInGithub")}
          </a>
        ) : null}

        {githubTarget ? (
          <>
            <Separator />
            <section className="flex flex-col gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t("writeback.section")}
              </h3>
              {/*
                Labelled as GitHub writes, NOT as board controls. Dragging this
                card is still refused — the board position is derived from
                GitHub state, so the only honest way to change it is to change
                it upstream and let the next sync bring it back.
              */}
              <p className="text-xs text-muted-foreground">{t("writeback.sectionHint")}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!item.capabilities.canComment}
                  onClick={() => setWriteback("comment")}
                  data-testid="issue-writeback-comment"
                >
                  <MessageSquarePlusIcon className="size-3.5" />
                  {t("writeback.title.comment")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setWriteback("label")}
                  data-testid="issue-writeback-label"
                >
                  <TagIcon className="size-3.5" />
                  {t("writeback.title.label")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={item.statusCategory === "completed"}
                  onClick={() => setWriteback("close")}
                  data-testid="issue-writeback-close"
                >
                  <CircleSlashIcon className="size-3.5" />
                  {t("writeback.title.close")}
                </Button>
              </div>
            </section>

            {writeback ? (
              <GithubWritebackDialog
                open
                onOpenChange={(next) => {
                  if (!next) setWriteback(null)
                }}
                kind={writeback}
                target={githubTarget}
                onCompleted={onWritebackCompleted}
              />
            ) : null}
          </>
        ) : null}

        {commentsTarget ? (
          <>
            <Separator />
            <GithubCommentsSection
              key={`${commentsTarget.repoFullName}#${commentsTarget.number}`}
              target={commentsTarget}
            />
          </>
        ) : null}

        {localId && item.capabilities.canRun ? (
          <>
            <Separator />
            <section className="flex flex-col gap-2" data-testid="issue-detail-runs">
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t("run.section")}
                </h3>
                <span className="flex-1" />
                {activeRun ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => handleCancelRun(activeRun.id)}
                    data-testid="issue-run-cancel"
                  >
                    <SquareIcon className="size-3.5" />
                    {t("run.cancel")}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      !runs ||
                      item.statusCategory === "completed" ||
                      item.statusCategory === "canceled"
                    }
                    onClick={() => setRunOpen(true)}
                    data-testid="issue-run-trigger"
                  >
                    <PlayIcon className="size-3.5" />
                    {t("run.trigger")}
                  </Button>
                )}
              </div>
              {/*
                The runtime owns `in_progress` while a run is active; the human
                gets the issue back at `in_review`. Saying so here is what makes
                the greyed-out drag on the board explicable.
              */}
              <p className="text-xs text-muted-foreground">
                {activeRun ? t("run.activeHint") : t("run.sectionHint")}
              </p>
              {activeRun ? (
                <Fragment key={JSON.stringify([epoch, activeRun.id, activeRun.targetId])}>
                  {stopKey ? (
                    <IssueRunTakeover
                      key={stopKey}
                      run={activeRun}
                      epoch={epoch}
                      stopKey={stopKey}
                    />
                  ) : null}
                  <IssueRunSteer run={activeRun} />
                </Fragment>
              ) : null}
              {localIssue && runs ? <IssueRunResult issue={localIssue} runs={runs} /> : null}
              <IssueRunStrip runs={runs ?? []} />
              {(runs ?? []).length > 0 ? (
                <ol className="flex flex-col gap-2" data-testid="issue-run-list">
                  {(runs ?? []).map((run) => (
                    <li
                      key={run.id}
                      className="flex flex-col gap-1 rounded-md border px-2 py-1.5 text-xs"
                      data-testid={`issue-run-${run.status}`}
                    >
                      <span className="flex items-center gap-2">
                        <Badge
                          variant={run.status === "failed" ? "destructive" : "secondary"}
                          className="h-4 px-1 text-[10px]"
                        >
                          {t(`run.status.${run.status}`)}
                        </Badge>
                        <span className="text-muted-foreground">
                          {t(`run.adapter.${run.adapterId}.name`)}
                        </span>
                        {collabWorkspace ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="ml-auto h-6 px-1.5 text-[10px]"
                            data-testid={`issue-run-share-${run.id}`}
                            onClick={() => {
                              void publishRunToCollab(run, `${item.identifier}: ${item.title}`, {
                                orgId: collabWorkspace.orgId,
                                workspaceId: collabWorkspace.id,
                              })
                                .then(() => toast.success(t("run.shared")))
                                .catch((cause) =>
                                  toast.error(
                                    cause instanceof Error ? cause.message : String(cause)
                                  )
                                )
                            }}
                          >
                            <Share2Icon className="size-3" />
                            {t("run.share")}
                          </Button>
                        ) : null}
                      </span>
                      {run.executionRunId ? (
                        <Link
                          href={runHref(run.executionRunId)}
                          className="w-fit underline underline-offset-2"
                          data-testid={`issue-run-open-${run.id}`}
                        >
                          {t("run.open")}
                        </Link>
                      ) : null}
                      {run.summary ? <p className="line-clamp-3">{run.summary}</p> : null}
                      {run.error ? <p className="text-destructive">{run.error}</p> : null}
                      {run.verdict ? <VerdictLine verdict={run.verdict} /> : null}
                      {run.artifacts.length > 0 ? (
                        <span className="flex flex-wrap gap-2">
                          {run.artifacts.map((artifact) => (
                            <IssueRunArtifactLink key={artifact.href} artifact={artifact} />
                          ))}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ol>
              ) : null}
            </section>
            <IssueDeliverablesSection runs={runs ?? []} />
            {runOpen ? (
              <RunIssueDialog
                open
                onOpenChange={(next) => {
                  if (!next) setRunOpen(false)
                }}
                issueId={localId}
                identifier={item.identifier}
              />
            ) : null}
            {linkOpen ? (
              <LinkGithubIssueDialog
                open
                onOpenChange={(next) => {
                  if (!next) setLinkOpen(false)
                }}
                issueId={localId}
                repos={githubRepos}
                onLinked={onWritebackCompleted}
              />
            ) : null}
          </>
        ) : null}

        {/* Wakeups are local scheduler rows that deliver runs or notifications
            on this issue, so they follow the same local-and-editable rule. */}
        {localId && onAction ? (
          <>
            <Separator />
            <IssueWakeupsSection
              issueId={localId}
              identifier={item.identifier}
              items={items}
              finished={item.statusCategory === "completed" || item.statusCategory === "canceled"}
            />
          </>
        ) : null}

        {localId || collabIssueId ? (
          <>
            <Separator />
            <section className="flex flex-col gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t("detail.activity")}
              </h3>
              <ol className="flex flex-col gap-2" data-testid="issue-detail-activity">
                {collapseActivity(events ?? []).map(({ event, repeats }) => (
                  <li key={event.id} className="flex flex-col gap-0.5 text-xs">
                    <span className="text-muted-foreground">
                      {event.kind === "commented" ? (
                        <Badge variant="secondary" className="mr-1 h-4 px-1 text-[10px]">
                          {t("detail.comment")}
                        </Badge>
                      ) : null}
                      {t(`activity.${event.kind}`, activityValues(event.payload, t))}
                      {repeats > 1 ? (
                        <Badge
                          variant="outline"
                          className="ml-1 h-4 px-1 text-[10px]"
                          data-testid={`activity-repeats-${event.id}`}
                        >
                          {t("detail.repeats", { count: repeats })}
                        </Badge>
                      ) : null}
                    </span>
                    {event.payload.kind === "commented" ? (
                      <p className="whitespace-pre-wrap rounded-md bg-muted/40 px-2 py-1.5 text-sm">
                        <InlineLinkedText text={event.payload.body} />
                      </p>
                    ) : null}
                    {event.payload.kind === "run_checked_in" ? (
                      <p className="whitespace-pre-wrap rounded-md bg-muted/40 px-2 py-1.5 text-sm">
                        {event.payload.note}
                      </p>
                    ) : null}
                    {event.payload.kind === "run_cancelled" &&
                    event.payload.takeover &&
                    event.payload.reason ? (
                      <p
                        className="whitespace-pre-wrap rounded-md bg-muted/40 px-2 py-1.5 text-sm"
                        data-testid={`activity-takeover-${event.id}`}
                      >
                        {event.payload.reason}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ol>

              {/*
                The trail has always rendered comments; until now there was no
                way to write one, because `addIssueComment` had no caller.
              */}
              {onAction && item.capabilities.canComment ? (
                <IssueCommentComposer
                  // One composer per issue: a draft written for one issue is
                  // never sent to the next one opened in the same pane.
                  key={item.unifiedId}
                  draftKey={item.unifiedId}
                  onSubmit={handleComment}
                  {...(writesCollabComments ? { mentionCandidates } : {})}
                />
              ) : null}
            </section>
          </>
        ) : null}

        {onRequestDelete && canDeleteIssue(item, running) ? (
          <>
            <Separator />
            <Button
              variant="ghost"
              size="sm"
              className="w-fit gap-1.5 text-destructive hover:text-destructive"
              onClick={onRequestDelete}
              data-testid="issue-detail-delete"
            >
              <Trash2Icon className="size-3.5" />
              {t("context.delete")}
            </Button>
          </>
        ) : null}
      </div>
    </div>
  )
}

function IssueRunTakeover({
  run,
  epoch,
  stopKey,
}: {
  run: IssueRun
  epoch: number
  stopKey: string
}) {
  const t = useTranslations("issues")
  const unbound = isUnboundIssueRun(run)
  const [takeoverReason, setTakeoverReason] = useState("")
  const [takingOver, setTakingOver] = useState(false)

  async function handleTakeOverRun() {
    const reason = takeoverReason.trim()
    if (!reason || epoch !== activeDatabaseEpoch()) return
    setTakingOver(true)
    try {
      const settled = await takeOverUnconfirmedIssueRun(run.id, {
        by: { kind: "human" },
        reason,
        expectedStopKey: stopKey,
      })
      if (epoch !== activeDatabaseEpoch()) return
      if (!settled) {
        toast.error(t("run.actionChanged"))
        return
      }
      setTakeoverReason("")
      toast.success(t("run.takenOver"))
    } catch (cause) {
      if (epoch === activeDatabaseEpoch())
        toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setTakingOver(false)
    }
  }

  return (
    <form
      className="flex flex-col gap-1.5 rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs"
      data-testid="issue-run-stop-unconfirmed"
      onSubmit={(event) => {
        event.preventDefault()
        void handleTakeOverRun()
      }}
    >
      <p className="font-medium text-destructive">
        {unbound ? t("run.cancelAwaitingEngineTitle") : t("run.stopUnconfirmedTitle")}
      </p>
      <p className="text-muted-foreground">
        {unbound ? t("run.cancelAwaitingEngineHint") : t("run.stopUnconfirmedHint")}
      </p>
      <div className="flex items-center gap-1.5">
        <Input
          value={takeoverReason}
          onChange={(event) => setTakeoverReason(event.target.value)}
          placeholder={t("run.takeoverReasonPlaceholder")}
          aria-label={t("run.takeoverReasonLabel")}
          disabled={takingOver}
          className="h-7 text-xs"
          data-testid="issue-run-takeover-reason"
        />
        <Button
          type="submit"
          size="sm"
          variant="destructive"
          className="h-7 shrink-0 text-xs"
          disabled={takingOver || !takeoverReason.trim()}
          data-testid="issue-run-takeover-confirm"
        >
          {t("run.forceRelease")}
        </Button>
      </div>
    </form>
  )
}

function PropertyRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 text-sm">
      <span className="w-20 shrink-0 text-xs text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1">{children}</span>
    </div>
  )
}

/**
 * "Open in Pro IDE" — the shortest path from an issue to the code it is about.
 *
 * Rendered only when the issue actually names a linkable file (see
 * `lib/issues/editor-links`) AND a Pro IDE is bound, because an affordance that
 * is usually disabled teaches people to ignore it. Both checks are cheap and
 * synchronous, so this stays a plain render-time decision rather than an
 * effect.
 *
 * Deliberately NOT an `IssueRunAdapter`: a run owns `in_progress` and advances
 * the issue to `in_review` when it ends, and opening a file must not move an
 * issue's state at all.
 */
/**
 * Every file path mentioned in the issue, each openable in the Pro IDE.
 *
 * This used to open only `primaryFileReference` — the FIRST path found — so an
 * issue that named three files silently dropped two of them, and
 * `collectFileReferences` (written, tested, and the reason the scanner exists)
 * had no caller at all.
 */
function OpenInProIde({
  item,
  references,
}: {
  item: UnifiedIssueItem
  references: readonly { path: string; line?: number; column?: number }[]
}) {
  const t = useTranslations("issues")
  const [root, setRoot] = useState<string | null>(null)

  useEffect(() => {
    // Read after mount: the binding lives in a renderer module the server pass
    // never runs, and reading it during render would desync hydration.
    let cancelled = false
    void import("@/lib/codeserver/pane-manager").then(({ getActiveProIdeRoot }) => {
      if (!cancelled) setRoot(getActiveProIdeRoot())
    })
    return () => {
      cancelled = true
    }
  }, [item.unifiedId])

  if (references.length === 0 || !root) return null

  const open = async (reference: { path: string; line?: number; column?: number }) => {
    const { codeServerClient } = await import("@/lib/codeserver/client")
    const absolute =
      reference.path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(reference.path)
        ? reference.path
        : `${root.replace(/[/\\]+$/, "")}/${reference.path.replace(/^[./\\]+/, "")}`
    try {
      await codeServerClient.driveOpen(root, absolute, reference.line, reference.column)
    } catch {
      // The companion extension is not connected yet; the CLI opener still
      // gets the user to the file, just without the reveal fidelity.
      await codeServerClient.openFile(root, absolute, reference.line, reference.column)
    }
  }

  return (
    <div className="flex flex-wrap gap-1.5" data-testid="issue-detail-file-references">
      {references.map((reference) => (
        <Button
          key={`${reference.path}:${reference.line ?? ""}:${reference.column ?? ""}`}
          variant="outline"
          size="sm"
          className="h-7 w-fit gap-1.5 text-xs"
          onClick={() => void open(reference)}
          data-testid={`issue-detail-open-in-pro-ide-${reference.path}`}
        >
          <FileCodeIcon className="size-3.5" />
          {t("detail.openInProIde", { path: reference.path })}
        </Button>
      ))}
    </div>
  )
}
