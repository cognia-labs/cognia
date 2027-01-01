"use client"

/**
 * The Source Control page's "Pull request" tab: the pull request of the branch
 * that is checked out, and everything needed to get it merged without leaving
 * the page. Without one, the form that opens it.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { GitPullRequestIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { ExternalLink } from "@/components/shared/external-link"
import { useDeferredLoading } from "@/hooks/ui/use-deferred-loading"
import {
  useBranchPullRequest,
  type BranchPullRequestState,
} from "@/hooks/scm/use-branch-pull-request"
import type { BranchPullRequest, PullRequestRemark } from "@/lib/github/branch-pull-request"
import type { BranchPullRequestView, PullRequestWrite } from "@/lib/scm/branch-pull-request"
import { cn } from "@/lib/utils"
import type { GitStatus } from "@cognia/plugin-contract/types/git/index"
import { ReadError } from "../read-error"
import { PullRequestChecks } from "./pull-request-checks"
import { PullRequestCommentBody, PullRequestMarkdown } from "./pull-request-comment"
import { PullRequestCreateForm } from "./pull-request-create-form"
import { PullRequestOverview } from "./pull-request-overview"
import { PullRequestReviewForm } from "./pull-request-review-form"
import { PullRequestReviewers, reviewerKey } from "./pull-request-reviewers"
import { PullRequestThreads } from "./pull-request-threads"
import { PullRequestSection } from "./section"

interface PullRequestViewProps {
  rootDir: string
  status: GitStatus | null
  onReviewChanges?: () => void
  /** Injected in tests. */
  usePullRequest?: typeof useBranchPullRequest
}

export function PullRequestView({
  rootDir,
  status,
  onReviewChanges,
  usePullRequest = useBranchPullRequest,
}: PullRequestViewProps) {
  const t = useTranslations("sourceControl.pullRequest")
  const state = usePullRequest({
    rootDir,
    branch: status?.branch ?? null,
    headOid: status?.headOid ?? null,
  })
  const { view, error, loading, refresh } = state
  const skeleton = useDeferredLoading(view === null && error === null, { key: rootDir })
  const pullRequest = view?.kind === "found" ? view.pullRequest : null

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="pull-request-view">
      <div className="flex min-h-10 mx-auto w-full max-w-3xl shrink-0 items-center gap-2 pr-2 pl-4">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">
          {pullRequest ? (
            <ExternalLink href={pullRequest.url} className="hover:underline">
              {pullRequest.title}{" "}
              <span className="font-normal text-muted-foreground">#{pullRequest.number}</span>
            </ExternalLink>
          ) : null}
        </h2>
        <Button
          size="icon"
          variant="ghost"
          className="size-7 text-muted-foreground hover:text-foreground pointer-coarse:size-11"
          disabled={loading}
          onClick={() => void refresh()}
          aria-label={t("refresh")}
          title={t("refresh")}
          data-testid="pull-request-refresh"
        >
          <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} aria-hidden />
        </Button>
      </div>
      {view === null ? (
        error ? (
          <ReadError variant="block" message={error} onRetry={() => void refresh()} />
        ) : (
          <div
            role="status"
            aria-label={t("loading")}
            className="mx-auto w-full max-w-3xl space-y-2 px-4 py-2"
          >
            {skeleton
              ? [88, 62, 74, 50].map((width) => (
                  <Skeleton key={width} className="h-5" style={{ width: `${width}%` }} />
                ))
              : null}
          </div>
        )
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="mx-auto w-full max-w-3xl px-2 pb-6">
            {error ? <ReadError message={error} onRetry={() => void refresh()} /> : null}
            {view.kind === "found" ? (
              <FoundPullRequest
                // Another pull request starts with its own folds and drafts.
                key={view.pullRequest.id}
                rootDir={rootDir}
                view={view}
                state={state}
                onReviewChanges={onReviewChanges}
              />
            ) : view.kind === "none" ? (
              <PullRequestCreateForm
                key={`${rootDir}\u0000${view.target.targetRef}`}
                rootDir={rootDir}
                proposal={view}
                onOpen={state.open}
              />
            ) : (
              <NothingToShow view={view} />
            )}
          </div>
        </ScrollArea>
      )}
    </div>
  )
}

function NothingToShow({
  view,
}: {
  view: Exclude<BranchPullRequestView, { kind: "found" } | { kind: "none" }>
}) {
  const t = useTranslations("sourceControl.pullRequest.empty")
  const values = {
    remote: "remote" in view ? view.remote : "",
    repository: "repository" in view ? view.repository : "",
    branch: "branch" in view ? view.branch : "",
  }
  return (
    <Empty className="border-0 py-16" data-testid={`pull-request-${view.kind}`}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <GitPullRequestIcon aria-hidden />
        </EmptyMedia>
        <EmptyTitle>{t(`${view.kind}.title`, values)}</EmptyTitle>
        <EmptyDescription>{t(`${view.kind}.description`, values)}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

function FoundPullRequest({
  rootDir,
  view,
  state,
  onReviewChanges,
}: {
  rootDir: string
  view: Extract<BranchPullRequestView, { kind: "found" }>
  state: BranchPullRequestState
  onReviewChanges?: () => void
}) {
  const t = useTranslations("sourceControl.pullRequest")
  const { pullRequest, target } = view
  const { writing } = state
  // The head that was on screen before the one that is now.
  const [seen, setSeen] = useState({ head: pullRequest.headSha, from: null as string | null })
  if (seen.head !== pullRequest.headSha) setSeen({ head: pullRequest.headSha, from: seen.head })
  const [again, setAgain] = useState(false)

  const run = async (key: string, write: PullRequestWrite): Promise<boolean> => {
    const failure = await state.write(key, write)
    if (failure !== null) toast.error(t(`failed.${write.kind}`, { error: failure }))
    return failure === null
  }

  return (
    <div className="space-y-4">
      {seen.from ? (
        <p role="status" className="px-2 text-xs text-info-ink" data-testid="pull-request-moved">
          {t("moved", { from: seen.from.slice(0, 7), to: seen.head.slice(0, 7) })}
        </p>
      ) : null}
      <PullRequestOverview
        pullRequest={pullRequest}
        localHead={target.sourceOid}
        writing={writing}
        run={run}
        onReviewChanges={onReviewChanges}
      />
      {pullRequest.state === "open" ? null : again ? (
        <PullRequestCreateForm
          rootDir={rootDir}
          proposal={{ ...view, kind: "none" }}
          onOpen={state.open}
        />
      ) : target.sourceOid !== pullRequest.headSha ? (
        <div className="px-2">
          <Button
            size="sm"
            className="h-7 px-2.5 text-xs pointer-coarse:h-11"
            onClick={() => setAgain(true)}
            data-testid="pull-request-open-another"
          >
            {t("openAnother")}
          </Button>
        </div>
      ) : null}
      {pullRequest.body.trim() ? (
        <PullRequestSection title={t("description")} testId="pull-request-description">
          <div className="px-2">
            <PullRequestMarkdown content={pullRequest.body} />
          </div>
        </PullRequestSection>
      ) : null}
      <PullRequestChecks checks={pullRequest.checks} />
      <PullRequestReviewers
        pullRequest={pullRequest}
        writing={writing}
        onRequest={(reviewer) =>
          void run(reviewerKey(reviewer.name), { kind: "request_review", reviewer })
        }
        search={state.searchReviewers}
      />
      <PullRequestThreads pullRequest={pullRequest} writing={writing} run={run} />
      <PullRequestRemarks remarks={pullRequest.remarks} />
      {pullRequest.state === "open" ? (
        <PullRequestReviewForm pullRequest={pullRequest} writing={writing} run={run} />
      ) : null}
    </div>
  )
}

const VERDICT_TONE: Record<NonNullable<PullRequestRemark["review"]>, string> = {
  approved: "text-success-ink",
  changes_requested: "text-destructive",
  commented: "",
  dismissed: "",
}

function PullRequestRemarks({ remarks }: { remarks: BranchPullRequest["remarks"] }) {
  const t = useTranslations("sourceControl.pullRequest")
  if (remarks.length === 0) return null
  return (
    <PullRequestSection title={t("remarks")} count={remarks.length} testId="pull-request-remarks">
      <div className="space-y-3 px-2">
        {remarks.map((remark) => (
          <PullRequestCommentBody
            key={remark.id}
            comment={remark}
            verdict={
              remark.review && remark.review !== "commented" ? (
                <Badge
                  variant="outline"
                  className={cn("text-[10px] font-normal", VERDICT_TONE[remark.review])}
                >
                  {t(`reviewers.state.${remark.review}`)}
                </Badge>
              ) : null
            }
          />
        ))}
      </div>
    </PullRequestSection>
  )
}
