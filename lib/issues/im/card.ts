/**
 * A2UI surfaces for the issue tracker's IM side (ADR-0132 slice ③).
 *
 * Two PURE builders, mirroring `lib/ai/agent/execution/hitl/workflow-approval-surface.ts`:
 *
 *   1. `buildIssueCardSurface` — one issue as an interactive card: status,
 *      assignee, priority, and a Row of Buttons for every LEGAL human move
 *      (`lib/issues/state-machine.ts`), a Run button when the issue can be
 *      dispatched, and an "Open" link to the desktop board.
 *   2. `buildCreateIssueConfirmSurface` — the "file this as an issue?" card:
 *      the draft, then one Button per candidate project (the conversation's
 *      remembered project first) and Cancel. Nothing is written until a
 *      project button is pressed.
 *
 * Every Button carries `bindingKind: "issue_action"` + `bindingPayload`, the
 * platform-agnostic hint the mappers turn into an `issue_action` binding row
 * (`bindingHintFields` in `adapters/_shared/a2ui-mapper.ts`) so a click
 * reaches `lib/issues/im/callback-handler.ts` instead of a model digest turn.
 * The `widget.fallbackText` mirror lists numbered options for adapters with
 * no button support (the `numeric_action` path).
 *
 * Strings default to English and are overridable via `labels` — this runs in
 * the headless connector runtime where `next-intl` is unavailable, exactly
 * like the workflow and help surfaces.
 */

import type { A2UISegmentContent } from "@cognia/plugin-contract/types/connectors/segment"
import type {
  Issue,
  IssueActor,
  IssueProject,
  IssueStatus,
} from "@cognia/plugin-contract/types/issues/index"
import { isAcceptancePending, type IssueCompletionHoldRef } from "@/lib/issues/state-machine"

/** What one issue-card button does. Persisted as the binding payload. */
export type IssueActionPayload =
  | {
      action: "move"
      issueId: string
      to: IssueStatus
      /**
       * On a "done" button that says it skips the acceptance: the requirement
       * it was drawn for. A plain button never completes past one, so a card
       * from before the requirement cannot either.
       */
      overrideHold?: IssueCompletionHoldRef
    }
  /**
   * `adapterId` is present only on a CHOICE card's buttons. Its absence means
   * "run this issue" and is answered by the handler; its presence means "run it
   * on this engine" and was answered by the person. Keeping one action rather
   * than two is what lets the plain Run button stay one tap when there is only
   * one possible answer.
   */
  | { action: "run"; issueId: string; adapterId?: string }
  | {
      action: "create"
      draft: IssueDraft
      issueProjectId: string
    }
  | { action: "cancel_create"; draftId: string }

/** The proposed issue on the confirmation card. */
export interface IssueDraft {
  /** Random id shared by every button of one confirmation card. */
  draftId: string
  title: string
  description?: string
  /** Platform message id the draft was quoted from, when any. */
  sourceMessageId?: string
}

export interface IssueCardLabels {
  status: string
  assignee: string
  priority: string
  unassigned: string
  moveTo: string
  run: string
  open: string
  runtimeOwned: string
  acceptancePending: string
  completeUnaccepted: string
  statuses: Record<IssueStatus, string>
  actors: Record<IssueActor["kind"], string>
}

export const DEFAULT_ISSUE_CARD_LABELS: IssueCardLabels = {
  status: "Status",
  assignee: "Assignee",
  priority: "Priority",
  unassigned: "Unassigned",
  moveTo: "Move to",
  run: "▶ Run",
  open: "Open on the board",
  runtimeOwned: "A run is in progress — the runtime owns this issue until it finishes.",
  acceptancePending: "This issue waits for an accepted delivery.",
  completeUnaccepted: "Mark done without acceptance",
  statuses: {
    backlog: "Backlog",
    todo: "Todo",
    in_progress: "In progress",
    in_review: "In review",
    done: "Done",
    canceled: "Canceled",
  },
  actors: { human: "You", agent: "Agent", team: "Squad" },
}

export function actorDisplay(actor: IssueActor | undefined, labels: IssueCardLabels): string {
  if (!actor) return labels.unassigned
  return actor.label ?? labels.actors[actor.kind]
}

export interface IssueCardSurfaceInput {
  surfaceId: string
  issue: Pick<
    Issue,
    "id" | "identifier" | "title" | "description" | "status" | "priority" | "assignee"
  > &
    Partial<Pick<Issue, "triage" | "githubRef" | "externalRefs" | "completionHold">>
  project?: Pick<IssueProject, "name" | "key">
  /** Human-legal move targets, already filtered by the state machine. */
  moveTargets: readonly IssueStatus[]
  /** Whether the Run button should render (an engine can run it right now). */
  canRun: boolean
  /** True while a run is active — explains why no move buttons render. */
  runActive?: boolean
  /** Absolute or app-relative link to `/issues?id=…`. */
  openHref: string
  labels?: Partial<IssueCardLabels>
}

function extractLinkedPr(externalRefs: Issue["externalRefs"]):
  | {
      externalId: string
      url?: string
      label?: string
      prState?: string
      ciState?: string
    }
  | undefined {
  if (!Array.isArray(externalRefs)) return undefined
  const ref = externalRefs.find(
    (item) => item.provider === "github-pr" && item.departedAt === undefined
  )
  if (!ref) return undefined
  const prState = typeof ref.meta?.prState === "string" ? ref.meta.prState : undefined
  const ciState = typeof ref.meta?.ciState === "string" ? ref.meta.ciState : undefined
  return {
    externalId: ref.externalId,
    ...(ref.url ? { url: ref.url } : {}),
    ...(ref.label ? { label: ref.label } : {}),
    ...(prState ? { prState } : {}),
    ...(ciState ? { ciState } : {}),
  }
}

function issuePayloadHint(payload: IssueActionPayload) {
  return { bindingKind: "issue_action", bindingPayload: payload }
}

/** Build the interactive issue card. Pure. */
export function buildIssueCardSurface(input: IssueCardSurfaceInput): A2UISegmentContent {
  const labels: IssueCardLabels = { ...DEFAULT_ISSUE_CARD_LABELS, ...(input.labels ?? {}) }
  const { issue } = input
  const title = `${issue.identifier} ${issue.title}`
  const metaText = [
    `${labels.status}: ${labels.statuses[issue.status]}`,
    `${labels.assignee}: ${actorDisplay(issue.assignee, labels)}`,
    `${labels.priority}: ${issue.priority}`,
    ...(input.project ? [`${input.project.key} · ${input.project.name}`] : []),
  ].join(" · ")
  const components: Record<string, unknown> = {
    root: { component: "Card", title, children: [] as string[] },
    meta: { component: "Text", text: metaText },
  }
  const children: string[] = ["meta"]
  if (issue.description) {
    components.description = { component: "Text", text: issue.description.slice(0, 500) }
    children.push("description")
  }

  const mirror: string[] = [`# ${title}`, metaText]
  if (issue.description) mirror.push(issue.description.slice(0, 500))

  const actionIds: string[] = []
  let numeric = 1
  if (input.runActive) {
    components.runtimeOwned = { component: "Text", text: labels.runtimeOwned }
    children.push("runtimeOwned")
    mirror.push(labels.runtimeOwned)
  }
  const hold = isAcceptancePending(issue.completionHold) ? issue.completionHold : undefined
  if (hold) {
    components.acceptancePending = { component: "Text", text: labels.acceptancePending }
    children.push("acceptancePending")
    mirror.push(labels.acceptancePending)
  }
  for (const to of input.moveTargets) {
    const id = `move_${to}`
    const override = to === "done" ? hold : undefined
    const text = override ? labels.completeUnaccepted : `${labels.moveTo} ${labels.statuses[to]}`
    components[id] = {
      component: "Button",
      text,
      action: `move:${to}`,
      ...issuePayloadHint({
        action: "move",
        issueId: issue.id,
        to,
        ...(override
          ? { overrideHold: { rootRunId: override.rootRunId, since: override.since } }
          : {}),
      }),
    }
    actionIds.push(id)
    mirror.push(`${numeric++}. ${text}`)
  }
  if (input.canRun) {
    components.run = {
      component: "Button",
      text: labels.run,
      action: "run",
      variant: "primary",
      ...issuePayloadHint({ action: "run", issueId: issue.id }),
    }
    actionIds.push("run")
    mirror.push(`${numeric++}. ${labels.run}`)
  }
  if (actionIds.length > 0) {
    components.actions = { component: "Row", children: actionIds }
    children.push("actions")
  }
  components.open = { component: "Link", text: labels.open, href: input.openHref, external: true }
  children.push("open")
  mirror.push(`${labels.open}: ${input.openHref}`)
  ;(components.root as { children: string[] }).children = children

  const linkedPr = extractLinkedPr(issue.externalRefs)
  if (issue.githubRef) {
    mirror.push(`GitHub: ${issue.githubRef.repoFullName}#${issue.githubRef.number}`)
  }
  if (linkedPr) {
    mirror.push(
      `PR: ${linkedPr.label ?? linkedPr.externalId}${linkedPr.url ? ` ${linkedPr.url}` : ""}`
    )
  }

  return {
    components,
    dataModel: {
      kind: "issue_detail",
      issue: {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        ...(issue.description ? { description: issue.description.slice(0, 500) } : {}),
        status: issue.status,
        priority: issue.priority,
        ...(issue.triage ? { triage: issue.triage } : {}),
        ...(issue.assignee
          ? {
              assignee: {
                kind: issue.assignee.kind,
                label: actorDisplay(issue.assignee, labels),
              },
            }
          : {}),
        ...(issue.githubRef
          ? {
              githubRef: {
                repoFullName: issue.githubRef.repoFullName,
                number: issue.githubRef.number,
                htmlUrl: issue.githubRef.htmlUrl,
              },
            }
          : {}),
        ...(linkedPr ? { prRef: linkedPr } : {}),
      },
      ...(input.project ? { project: { key: input.project.key, name: input.project.name } } : {}),
      moveTargets: [...input.moveTargets],
      canRun: input.canRun,
      runActive: input.runActive === true,
      acceptancePending: hold !== undefined,
      openHref: input.openHref,
    },
    rootId: "root",
    surfaceType: "inline",
    title,
    widget: { fallbackText: mirror.filter(Boolean).join("\n") },
  }
}

export interface IssueRunChoiceLabels {
  title: string
  prompt: string
  hint: string
}

export const DEFAULT_ISSUE_RUN_CHOICE_LABELS: IssueRunChoiceLabels = {
  title: "Which engine should run this?",
  prompt: "More than one engine can take this issue.",
  hint: "Reply with a number to choose",
}

/**
 * Display names for the built-in run kinds.
 *
 * Lives here rather than on `IssueRunAdapter` on purpose: the adapter contract
 * is engine-facing, and a plugin-registered adapter that is not in this map
 * simply shows its own id, which is a worse label but never a wrong one.
 */
const RUN_KIND_LABEL: Record<string, string> = {
  "agent-task": "Single agent",
  "agent-team": "Agent team",
  "github-loop": "GitHub loop",
}

export function issueRunOptionLabel(option: { id: string; kind?: string }): string {
  return RUN_KIND_LABEL[option.kind ?? option.id] ?? option.id
}

export interface IssueRunChoiceSurfaceInput {
  surfaceId: string
  issue: Pick<Issue, "id" | "identifier" | "title">
  /** Only the adapters that can actually run it — a refused one is not a choice. */
  options: ReadonlyArray<{ id: string; label: string }>
  labels?: Partial<IssueRunChoiceLabels>
}

/**
 * Build the "which engine?" card. Pure.
 *
 * Exists because ▶ Run used to take the FIRST adapter that said yes. With one
 * engine registered that is the only answer; with several it silently picks one
 * on registration order — an ordering nobody chose and nothing displays. Asking
 * is the only honest option, and it costs a tap only when the ambiguity is real.
 */
export function buildIssueRunChoiceSurface(input: IssueRunChoiceSurfaceInput): A2UISegmentContent {
  const labels: IssueRunChoiceLabels = {
    ...DEFAULT_ISSUE_RUN_CHOICE_LABELS,
    ...(input.labels ?? {}),
  }
  const title = `${input.issue.identifier} — ${labels.title}`
  const components: Record<string, unknown> = {
    root: { component: "Card", title, children: ["prompt", "actions"] },
    prompt: { component: "Text", text: `${input.issue.title}\n${labels.prompt}` },
  }
  const actionIds: string[] = []
  const mirror: string[] = [`# ${title}`, input.issue.title, labels.prompt]
  let numeric = 1
  for (const option of input.options) {
    const id = `run_${option.id}`
    components[id] = {
      component: "Button",
      text: option.label,
      action: `run:${option.id}`,
      ...issuePayloadHint({ action: "run", issueId: input.issue.id, adapterId: option.id }),
    }
    actionIds.push(id)
    mirror.push(`${numeric++}. ${option.label}`)
  }
  components.actions = { component: "Row", children: actionIds }
  mirror.push(labels.hint)

  return {
    components,
    dataModel: {
      kind: "issue_run_choice",
      issue: {
        id: input.issue.id,
        identifier: input.issue.identifier,
        title: input.issue.title,
      },
      options: input.options.map((opt) => ({ id: opt.id, label: opt.label })),
    },
    rootId: "root",
    surfaceType: "inline",
    title,
    widget: { fallbackText: mirror.join("\n") },
  }
}

export interface CreateIssueConfirmLabels {
  title: string
  summary: string
  createIn: string
  cancel: string
  hint: string
}

export const DEFAULT_CREATE_ISSUE_CONFIRM_LABELS: CreateIssueConfirmLabels = {
  title: "File as an issue?",
  summary: "Nothing is saved until you pick a project.",
  createIn: "Create in",
  cancel: "Cancel",
  hint: "Reply with a number to choose",
}

export interface CreateIssueConfirmSurfaceInput {
  surfaceId: string
  draft: IssueDraft
  /** Candidate containers, most recently used first; capped at five by the caller. */
  projects: ReadonlyArray<Pick<IssueProject, "id" | "name" | "key"> & { description?: string }>
  /** The conversation's remembered project — rendered first and highlighted. */
  defaultProjectId?: string
  labels?: Partial<CreateIssueConfirmLabels>
}

/** Build the create-issue confirmation card. Pure. */
export function buildCreateIssueConfirmSurface(
  input: CreateIssueConfirmSurfaceInput
): A2UISegmentContent {
  const labels = { ...DEFAULT_CREATE_ISSUE_CONFIRM_LABELS, ...(input.labels ?? {}) }
  const ordered = [...input.projects].sort((a, b) => {
    if (a.id === input.defaultProjectId) return -1
    if (b.id === input.defaultProjectId) return 1
    return 0
  })
  const components: Record<string, unknown> = {
    root: { component: "Card", title: labels.title, children: [] as string[] },
    draftTitle: { component: "Text", text: input.draft.title, variant: "heading3" },
    summary: { component: "Text", text: labels.summary },
  }
  const children = ["draftTitle"]
  const mirror = [`# ${labels.title}`, input.draft.title]
  if (input.draft.description) {
    components.draftBody = { component: "Text", text: input.draft.description.slice(0, 500) }
    children.push("draftBody")
    mirror.push(input.draft.description.slice(0, 500))
  }
  children.push("summary")
  mirror.push(labels.summary)

  const buttonIds: string[] = []
  ordered.forEach((project, index) => {
    const id = `project_${project.id}`
    components[id] = {
      component: "Button",
      text: `${labels.createIn} ${project.key}`,
      action: `create:${project.id}`,
      ...(project.id === input.defaultProjectId ? { variant: "primary" } : {}),
      ...issuePayloadHint({ action: "create", draft: input.draft, issueProjectId: project.id }),
    }
    buttonIds.push(id)
    mirror.push(
      `${index + 1}. ${labels.createIn} ${project.key} · ${project.name}${project.description ? ` — ${project.description.slice(0, 120)}` : ""}`
    )
  })
  components.cancel = {
    component: "Button",
    text: labels.cancel,
    action: "cancel",
    ...issuePayloadHint({ action: "cancel_create", draftId: input.draft.draftId }),
  }
  buttonIds.push("cancel")
  mirror.push(`${ordered.length + 1}. ${labels.cancel}`, labels.hint)
  components.actions = { component: "Row", children: buttonIds }
  children.push("actions")
  ;(components.root as { children: string[] }).children = children

  return {
    components,
    dataModel: {
      kind: "issue_create_confirm",
      draft: {
        draftId: input.draft.draftId,
        title: input.draft.title,
        ...(input.draft.description ? { description: input.draft.description.slice(0, 500) } : {}),
      },
      projects: ordered.map((project) => ({
        id: project.id,
        key: project.key,
        name: project.name,
        ...(project.description ? { description: project.description } : {}),
      })),
      ...(input.defaultProjectId ? { defaultProjectId: input.defaultProjectId } : {}),
    },
    rootId: "root",
    surfaceType: "inline",
    title: labels.title,
    widget: { fallbackText: mirror.join("\n") },
  }
}
