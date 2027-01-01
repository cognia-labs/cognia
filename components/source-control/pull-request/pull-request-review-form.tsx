"use client"

import { useTranslations } from "next-intl"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import type { BranchPullRequest, PullRequestVerdict } from "@/lib/github/branch-pull-request"
import type { RunPullRequestWrite } from "./pull-request-threads"
import { PullRequestSection } from "./section"
import { usePullRequestDraft } from "./use-pull-request-draft"

const KEY = "review"

/**
 * An opinion on the commit that was on screen when it was written. When the
 * pull request moves on meanwhile, the words stay, and it is the person who
 * says they still hold for the new commit.
 */
export function PullRequestReviewForm({
  pullRequest,
  writing,
  run,
}: {
  pullRequest: BranchPullRequest
  writing: string | null
  run: RunPullRequestWrite
}) {
  const t = useTranslations("sourceControl.pullRequest.review")
  const [body, setBody] = usePullRequestDraft(pullRequest.id, "review")
  const [writtenFor, setWrittenFor] = usePullRequestDraft(pullRequest.id, "review-head")
  const [chosen, setChosen] = useState<PullRequestVerdict>("comment")
  const { viewerIsAuthor, draft, headSha } = pullRequest
  // GitHub takes no verdict from the author, nor on a draft.
  const verdicts: PullRequestVerdict[] =
    viewerIsAuthor || draft ? ["comment"] : ["comment", "approve", "request_changes"]
  const verdict = verdicts.includes(chosen) ? chosen : "comment"
  const moved = body.trim() !== "" && writtenFor !== "" && writtenFor !== headSha

  const write = (text: string) => {
    setBody(text)
    if (!text.trim()) setWrittenFor("")
    else if (!writtenFor) setWrittenFor(headSha)
  }
  const submit = async () => {
    if (!body.trim() || moved || writing !== null) return
    if (await run(KEY, { kind: "review", verdict, body: body.trim() })) {
      write("")
      setChosen("comment")
    }
  }

  return (
    <PullRequestSection title={t("title")} testId="pull-request-review">
      <form
        className="space-y-2 px-2"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <Textarea
          value={body}
          onChange={(event) => write(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void submit()
            }
          }}
          rows={3}
          placeholder={t("placeholder")}
          aria-label={t("title")}
          className="text-[13px]"
          data-testid="pull-request-review-body"
        />
        {moved ? (
          <p
            role="status"
            className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-warning-ink"
            data-testid="pull-request-review-moved"
          >
            {t("moved", { from: writtenFor.slice(0, 7), to: headSha.slice(0, 7) })}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="pointer-coarse:h-11"
              onClick={() => setWrittenFor(headSha)}
            >
              {t("keep")}
            </Button>
          </p>
        ) : null}
        <div className="flex items-center gap-2">
          {verdicts.length > 1 ? (
            <Select
              value={verdict}
              onValueChange={(value) => setChosen(value as PullRequestVerdict)}
            >
              <SelectTrigger
                size="sm"
                className="h-7 w-auto gap-1.5 text-xs pointer-coarse:h-11"
                aria-label={t("verdictLabel")}
                data-testid="pull-request-verdict"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {verdicts.map((value) => (
                  <SelectItem key={value} value={value}>
                    {t(`verdict.${value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <span className="text-[11px] text-muted-foreground">
              {t(viewerIsAuthor ? "own" : "draft")}
            </span>
          )}
          <span className="ml-auto font-mono text-[11px] text-muted-foreground">
            {headSha.slice(0, 7)}
          </span>
          <Button
            type="submit"
            size="sm"
            className="h-7 px-2.5 text-xs pointer-coarse:h-11"
            disabled={!body.trim() || moved || writing !== null}
            data-testid="pull-request-review-submit"
          >
            {writing === KEY ? <Spinner className="size-3" /> : null}
            {t("submit")}
          </Button>
        </div>
      </form>
    </PullRequestSection>
  )
}
