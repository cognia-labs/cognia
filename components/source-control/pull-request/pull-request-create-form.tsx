"use client"

import { useEffect, useId, useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { gitLog } from "@/lib/git/commands"
import { gitErrorDetail } from "@/lib/git/load"
import type { BranchPullRequestView } from "@/lib/scm/branch-pull-request"
import {
  branchOfRef,
  pullRequestTextOf,
  type OpenBranchPullRequestResult,
} from "@/lib/scm/pull-request"
import { usePullRequestDraft } from "./use-pull-request-draft"

type Proposal = Extract<BranchPullRequestView, { kind: "none" }>

interface PullRequestCreateFormProps {
  rootDir: string
  proposal: Proposal
  onOpen: (input: {
    target: Proposal["target"]
    title: string
    body: string
    draft: boolean
  }) => Promise<OpenBranchPullRequestResult>
}

/** Propose the branch: pushes the commit named here, then opens the pull request. */
export function PullRequestCreateForm({ rootDir, proposal, onOpen }: PullRequestCreateFormProps) {
  const t = useTranslations("sourceControl")
  const id = useId()
  const { target, repository, baseBranch } = proposal
  const branch = branchOfRef(target.targetRef)
  // What the person typed; until then the last commit speaks for the branch.
  const subject = `new\u0000${rootDir}\u0000${branch}`
  const [keptTitle, keepTitle] = usePullRequestDraft(subject, "title")
  const [keptBody, keepBody] = usePullRequestDraft(subject, "body")
  const [title, setTitle] = useState(keptTitle || null)
  const [body, setBody] = useState(keptBody || null)
  const [draft, setDraft] = useState(false)
  const [last, setLast] = useState<{ title: string; body: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(() => {
    let stale = false
    gitLog(rootDir, 1, 0, target.sourceOid).then(
      ([commit]) => {
        if (!stale && commit) setLast(pullRequestTextOf(`${commit.summary}\n\n${commit.body}`))
      },
      // Only a suggestion; the field is there to type in.
      () => undefined
    )
    return () => {
      stale = true
    }
  }, [rootDir, target.sourceOid])

  const shownTitle = title ?? last?.title ?? ""
  const shownBody = body ?? last?.body ?? ""
  const submit = async () => {
    setBusy(true)
    setProblem(null)
    try {
      const result = await onOpen({ target, title: shownTitle, body: shownBody, draft })
      if (result.outcome === "refused") {
        setProblem(
          t(`commit.pullRequest.refused.${result.reason}`, {
            branch,
            number: result.opened?.number ?? 0,
          })
        )
      } else {
        keepTitle("")
        keepBody("")
      }
    } catch (error) {
      setProblem(t("commit.pullRequest.failed", { error: gitErrorDetail(error) }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="space-y-3 px-2 py-2"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
      data-testid="pull-request-create"
    >
      <div>
        <h3 className="text-sm font-medium">{t("pullRequest.create.title")}</h3>
        <p className="text-xs text-muted-foreground">
          {t("pullRequest.create.description", { repository, head: branch, base: baseBranch })}
        </p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-title`} className="text-xs">
          {t("pullRequest.create.titleLabel")}
        </Label>
        <Input
          id={`${id}-title`}
          value={shownTitle}
          onChange={(event) => {
            setTitle(event.target.value)
            keepTitle(event.target.value)
          }}
          disabled={busy}
          className="h-8 text-[13px] pointer-coarse:h-11"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-body`} className="text-xs">
          {t("pullRequest.create.bodyLabel")}
        </Label>
        <Textarea
          id={`${id}-body`}
          value={shownBody}
          onChange={(event) => {
            setBody(event.target.value)
            keepBody(event.target.value)
          }}
          disabled={busy}
          rows={6}
          className="text-[13px]"
        />
      </div>
      {problem ? (
        <p role="alert" className="text-xs text-destructive">
          {problem}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Label className="flex items-center gap-2 text-xs font-normal">
          <Checkbox
            checked={draft}
            onCheckedChange={(checked) => setDraft(checked === true)}
            disabled={busy}
          />
          {t("pullRequest.create.draft")}
        </Label>
        <span className="ml-auto text-[11px] text-muted-foreground">
          {t(
            target.remoteOid === target.sourceOid
              ? "pullRequest.create.pushed"
              : "pullRequest.create.willPush",
            { commit: target.sourceOid.slice(0, 7), remote: target.remote }
          )}
        </span>
        <Button
          type="submit"
          size="sm"
          className="h-7 px-2.5 text-xs pointer-coarse:h-11"
          disabled={busy || !shownTitle.trim()}
          data-testid="pull-request-create-submit"
        >
          {busy ? <Spinner className="size-3" /> : null}
          {t("pullRequest.create.submit")}
        </Button>
      </div>
    </form>
  )
}
