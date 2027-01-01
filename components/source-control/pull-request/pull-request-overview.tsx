"use client"

import { useTranslations } from "next-intl"
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDotIcon,
  GitMergeIcon,
  ListOrderedIcon,
  ScanSearchIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import {
  pullRequestTodos,
  type BranchPullRequest,
  type PullRequestTodo,
} from "@/lib/github/branch-pull-request"
import { cn } from "@/lib/utils"
import type { RunPullRequestWrite } from "./pull-request-threads"
import { PullRequestSection } from "./section"

/** Waiting for others or for a machine, not for the person reading. */
const WAITING = new Set<PullRequestTodo["kind"]>(["checks_running", "review_required"])

interface PullRequestOverviewProps {
  pullRequest: BranchPullRequest
  /** The commit checked out here. */
  localHead: string
  writing: string | null
  run: RunPullRequestWrite
  /** Opens the review of the whole change with its line comments. */
  onReviewChanges?: () => void
}

/** What the pull request is, what is left to do, and the steps towards merging it. */
export function PullRequestOverview({
  pullRequest,
  localHead,
  writing,
  run,
  onReviewChanges,
}: PullRequestOverviewProps) {
  const t = useTranslations("sourceControl.pullRequest")
  const { state, draft, headSha, queue } = pullRequest
  const open = state === "open"
  const todos = pullRequestTodos(pullRequest)
  const canQueue =
    open &&
    queue !== null &&
    queue.entry === null &&
    !draft &&
    pullRequest.mergeable !== "conflicting" &&
    pullRequest.decision !== "changes_requested" &&
    pullRequest.decision !== "review_required"
  const busy = (key: string) => (writing === key ? <Spinner className="size-3" /> : null)

  return (
    <div className="space-y-3">
      <div className="space-y-1 px-2">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
          <Badge
            variant={
              state === "merged"
                ? "secondary"
                : state === "closed"
                  ? "destructive"
                  : draft
                    ? "outline"
                    : "success"
            }
            data-testid="pull-request-state"
          >
            {t(`state.${open && draft ? "draft" : state}`)}
          </Badge>
          <span className="break-words">
            {t("summary", {
              author: pullRequest.author,
              head: pullRequest.headBranch,
              base: pullRequest.baseBranch,
            })}
          </span>
          <span className="tabular-nums">
            <span className="text-success-ink">+{pullRequest.additions}</span>{" "}
            <span className="text-destructive">−{pullRequest.deletions}</span>
          </span>
          <span>{t("files", { count: pullRequest.changedFiles })}</span>
          <span className="font-mono">{headSha.slice(0, 7)}</span>
        </p>
        {open && localHead !== headSha ? (
          <p className="text-[11px] text-warning-ink" data-testid="pull-request-local-differs">
            {t("localDiffers", { local: localHead.slice(0, 7), head: headSha.slice(0, 7) })}
          </p>
        ) : null}
        {pullRequest.truncated ? (
          <p className="text-[11px] text-muted-foreground">{t("truncated")}</p>
        ) : null}
      </div>

      {open ? (
        <PullRequestSection title={t("todo.title")} count={todos.length} testId="pull-request-todo">
          <ul>
            {queue?.entry ? (
              <TodoRow
                icon={<ListOrderedIcon />}
                tone={queue.entry.state === "unmergeable" ? "act" : "wait"}
                testId="pull-request-queue"
              >
                {t(`queue.state.${queue.entry.state}`, { position: queue.entry.position })}
                {queue.entry.estimatedSeconds
                  ? ` ${t("queue.estimate", {
                      minutes: Math.max(1, Math.round(queue.entry.estimatedSeconds / 60)),
                    })}`
                  : null}
              </TodoRow>
            ) : null}
            {todos.map((todo) => (
              <TodoRow
                key={todo.kind}
                icon={WAITING.has(todo.kind) ? <CircleDotIcon /> : <CircleAlertIcon />}
                tone={WAITING.has(todo.kind) ? "wait" : "act"}
                testId={`pull-request-todo-${todo.kind}`}
              >
                <TodoText todo={todo} base={pullRequest.baseBranch} />
              </TodoRow>
            ))}
            {todos.length === 0 && !queue?.entry ? (
              <TodoRow icon={<CircleCheckIcon />} tone="done" testId="pull-request-todo-none">
                {t(queue ? "todo.readyForQueue" : "todo.ready")}
              </TodoRow>
            ) : null}
          </ul>
        </PullRequestSection>
      ) : null}

      {open ? (
        <div className="flex flex-wrap items-center gap-1.5 px-2">
          {draft && pullRequest.viewerCanUpdate ? (
            <Button
              size="sm"
              className="h-7 px-2.5 text-xs pointer-coarse:h-11"
              disabled={writing !== null}
              onClick={() => void run("ready", { kind: "ready" })}
              data-testid="pull-request-ready"
            >
              {busy("ready")}
              {t("ready")}
            </Button>
          ) : null}
          {canQueue ? (
            <Button
              size="sm"
              className="h-7 gap-1.5 px-2.5 text-xs pointer-coarse:h-11"
              disabled={writing !== null}
              onClick={() => void run("enqueue", { kind: "enqueue" })}
              data-testid="pull-request-enqueue"
            >
              {busy("enqueue") ?? <GitMergeIcon className="size-3.5" />}
              {t("queue.add")}
            </Button>
          ) : null}
          {queue?.entry ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2.5 text-xs pointer-coarse:h-11"
              disabled={writing !== null}
              onClick={() => void run("dequeue", { kind: "dequeue" })}
              data-testid="pull-request-dequeue"
            >
              {busy("dequeue")}
              {t("queue.leave")}
            </Button>
          ) : null}
          {onReviewChanges ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 gap-1.5 px-2.5 text-xs pointer-coarse:h-11"
              onClick={onReviewChanges}
              data-testid="pull-request-review-changes"
            >
              <ScanSearchIcon className="size-3.5" />
              {t("reviewChanges")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

const TONE = {
  act: "text-destructive",
  wait: "text-warning-ink",
  done: "text-success-ink",
} as const

function TodoRow({
  icon,
  tone,
  children,
  testId,
}: {
  icon: React.ReactNode
  tone: keyof typeof TONE
  children: React.ReactNode
  testId: string
}) {
  return (
    <li className="flex min-h-7 items-start gap-2 px-2 py-1 text-[13px]" data-testid={testId}>
      <span aria-hidden className={cn("mt-0.5 flex shrink-0 [&_svg]:size-3.5", TONE[tone])}>
        {icon}
      </span>
      <span className="min-w-0 break-words">{children}</span>
    </li>
  )
}

function TodoText({ todo, base }: { todo: PullRequestTodo; base: string }) {
  const t = useTranslations("sourceControl.pullRequest.todo")
  switch (todo.kind) {
    case "threads":
      return t("threads", { count: todo.count })
    case "checks_running":
      return t("checks_running", { count: todo.count })
    case "checks_failed":
      return [
        t("checks_failed", { count: todo.count }),
        todo.required > 0 ? t("required", { count: todo.required }) : null,
      ]
        .filter(Boolean)
        .join(" ")
    case "changes_requested":
      return todo.by.length > 0
        ? t("changes_requested", { names: todo.by.join(", ") })
        : t("changes_requested_unknown")
    case "behind":
    case "conflicts":
      return t(todo.kind, { base })
    default:
      return t(todo.kind)
  }
}
