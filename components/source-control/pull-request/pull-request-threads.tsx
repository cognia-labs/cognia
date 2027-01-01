"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, RotateCcwIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ExternalLink } from "@/components/shared/external-link"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import type { BranchPullRequest, PullRequestThread } from "@/lib/github/branch-pull-request"
import type { PullRequestWrite } from "@/lib/scm/branch-pull-request"
import { cn } from "@/lib/utils"
import { PullRequestCommentBody } from "./pull-request-comment"
import { PullRequestSection } from "./section"
import { usePullRequestDraft } from "./use-pull-request-draft"

/** Runs a write under a key; resolves to whether it went through. */
export type RunPullRequestWrite = (key: string, write: PullRequestWrite) => Promise<boolean>

interface PullRequestThreadsProps {
  pullRequest: BranchPullRequest
  writing: string | null
  run: RunPullRequestWrite
}

/** The lines of a hunk next to what was said; the rest of it is in the diff. */
const HUNK_LINES = 4

/** Every discussion about the code: the open ones in full, the resolved ones folded. */
export function PullRequestThreads({ pullRequest, writing, run }: PullRequestThreadsProps) {
  const t = useTranslations("sourceControl.pullRequest.threads")
  const [showResolved, setShowResolved] = useState(false)
  const open = pullRequest.threads.filter((thread) => !thread.resolved)
  const resolved = pullRequest.threads.filter((thread) => thread.resolved)
  const Chevron = showResolved ? ChevronDownIcon : ChevronRightIcon
  const list = (threads: readonly PullRequestThread[]) => (
    <ul className="space-y-2 px-2 py-1">
      {threads.map((thread) => (
        <ThreadCard
          key={thread.id}
          pullRequest={pullRequest}
          thread={thread}
          writing={writing}
          run={run}
        />
      ))}
    </ul>
  )
  return (
    <PullRequestSection title={t("title")} count={open.length} testId="pull-request-threads">
      {open.length > 0 ? list(open) : null}
      {pullRequest.threads.length === 0 ? (
        <p className="px-2 text-xs text-muted-foreground">{t("none")}</p>
      ) : null}
      {resolved.length > 0 ? (
        <>
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={showResolved}
            className="h-7 gap-1.5 px-2 text-xs font-normal text-muted-foreground has-[>svg]:px-2 pointer-coarse:h-11"
            onClick={() => setShowResolved((now) => !now)}
            data-testid="pull-request-threads-resolved"
          >
            <Chevron className="size-3.5" aria-hidden />
            {t("resolved", { count: resolved.length })}
          </Button>
          {showResolved ? list(resolved) : null}
        </>
      ) : null}
    </PullRequestSection>
  )
}

function ThreadCard({
  pullRequest,
  thread,
  writing,
  run,
}: {
  pullRequest: BranchPullRequest
  thread: PullRequestThread
  writing: string | null
  run: RunPullRequestWrite
}) {
  const t = useTranslations("sourceControl.pullRequest.threads")
  const [draft, setDraft] = usePullRequestDraft(pullRequest.id, `thread:${thread.id}`)
  const replyKey = `reply:${thread.id}`
  const resolveKey = `resolve:${thread.id}`
  const first = thread.comments[0]
  const canToggle = thread.resolved ? thread.canUnresolve : thread.canResolve
  const reply = async () => {
    const body = draft.trim()
    if (!body || writing !== null) return
    if (await run(replyKey, { kind: "reply", threadId: thread.id, body })) setDraft("")
  }
  return (
    <li
      className="overflow-hidden rounded-lg border bg-card"
      data-testid={`pull-request-thread-${thread.id}`}
      data-resolved={thread.resolved || undefined}
    >
      <div className="flex min-h-8 items-center gap-2 pr-1 pl-2.5 text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate font-mono" title={thread.path}>
          {thread.path}
          {thread.line === null ? null : `:${thread.line}`}
        </span>
        {thread.outdated ? <span className="shrink-0">· {t("outdated")}</span> : null}
        {canToggle ? (
          <Button
            variant="ghost"
            size="xs"
            className="ml-auto shrink-0 gap-1 pointer-coarse:h-11"
            disabled={writing !== null}
            onClick={() =>
              void run(resolveKey, {
                kind: "resolve",
                threadId: thread.id,
                resolved: !thread.resolved,
              })
            }
            data-testid={`pull-request-resolve-${thread.id}`}
          >
            {writing === resolveKey ? (
              <Spinner className="size-3" />
            ) : thread.resolved ? (
              <RotateCcwIcon className="size-3" />
            ) : (
              <CheckIcon className="size-3" />
            )}
            {t(thread.resolved ? "unresolve" : "resolve")}
          </Button>
        ) : null}
      </div>
      <HunkTail hunk={thread.diffHunk} />
      <div className="space-y-2.5 px-2.5 py-2">
        {thread.omittedComments > 0 && first ? (
          <ExternalLink
            href={first.url}
            className="text-[11px] text-muted-foreground hover:underline"
          >
            {t("omitted", { count: thread.omittedComments })}
          </ExternalLink>
        ) : null}
        {thread.comments.map((comment) => (
          <PullRequestCommentBody key={comment.id} comment={comment} />
        ))}
        {thread.canReply ? (
          <form
            className="flex items-end gap-1.5"
            onSubmit={(event) => {
              event.preventDefault()
              void reply()
            }}
          >
            <Textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault()
                  void reply()
                }
              }}
              rows={1}
              placeholder={t("replyPlaceholder")}
              aria-label={t("replyTo", { path: thread.path })}
              className="min-h-8 flex-1 py-1.5 text-[13px] pointer-coarse:min-h-11"
            />
            {draft.trim() ? (
              <Button
                type="submit"
                size="sm"
                className="h-8 px-2.5 text-xs pointer-coarse:h-11"
                disabled={writing !== null}
              >
                {writing === replyKey ? <Spinner className="size-3" /> : null}
                {t("reply")}
              </Button>
            ) : null}
          </form>
        ) : null}
      </div>
    </li>
  )
}

function HunkTail({ hunk }: { hunk: string }) {
  const lines = hunk.split("\n").filter((line) => !line.startsWith("@@"))
  if (lines.length === 0 || hunk === "") return null
  return (
    <pre className="overflow-x-auto border-y bg-(--control-fill) py-1 font-mono text-[11px] leading-4">
      {lines.slice(-HUNK_LINES).map((line, index) => (
        <div
          key={index}
          className={cn(
            "px-2.5",
            line.startsWith("+") && "bg-success/10",
            line.startsWith("-") && "bg-destructive/10"
          )}
        >
          {line || " "}
        </div>
      ))}
    </pre>
  )
}
