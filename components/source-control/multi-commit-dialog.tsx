"use client"

/**
 * Commit several repositories from one place: what each commit takes, a message
 * for all of them or one of its own, and the result of each.
 *
 * Every repository is committed (and pushed) on its own, so one that fails
 * leaves the others as they are. Running again covers the ones that are not
 * done, from the step that failed: a commit that exists is only pushed.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { CheckIcon, ChevronRightIcon, CircleAlertIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import type { RepositoryOverview, RepositoryRow } from "@/hooks/git/use-repository-overview"
import {
  commitScopes,
  planCommit,
  runRepositoryCommit,
  type CommitScope,
  type CommitScopeOption,
  type RepositoryCommitPlan,
  type RepositoryCommitProgress,
} from "@/lib/git/multi-commit"
import { NO_CHANGE_LISTS } from "@/lib/git/change-lists"
import { cn } from "@/lib/utils"
import { useGitStore } from "@/stores/git/git-store"
import { GitIdentityDialog } from "./git-identity-dialog"
import { splitPath, statusDecoration } from "./status-decoration"

interface MultiCommitDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  overview: RepositoryOverview
  /** Read the open repository again. */
  onActiveChanged: () => Promise<void>
  density?: "compact" | "touch"
}

export function MultiCommitDialog({ open, onOpenChange, ...rest }: MultiCommitDialogProps) {
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      {open ? (
        <MultiCommitForm
          busy={busy}
          setBusy={setBusy}
          onClose={() => onOpenChange(false)}
          {...rest}
        />
      ) : null}
    </Dialog>
  )
}

interface RepositoryChoice {
  included: boolean
  scope: CommitScope | null
  message: string
}

/** A started repository: what was committed is what was on screen then. */
interface RepositoryRun {
  plan: RepositoryCommitPlan
  progress: RepositoryCommitProgress
}

/** Something else is there now than what was chosen, so it is chosen again. */
function needsReview({ progress }: RepositoryRun): boolean {
  return !progress.sha && progress.error?.kind === "targetChanged"
}

function MultiCommitForm({
  overview: { rows, refresh },
  onActiveChanged,
  density = "compact",
  busy,
  setBusy,
  onClose,
}: Omit<MultiCommitDialogProps, "open" | "onOpenChange"> & {
  busy: boolean
  setBusy: (busy: boolean) => void
  onClose: () => void
}) {
  const t = useTranslations("sourceControl")
  const changeLists = useGitStore((s) => s.changeLists)
  const drafts = useGitStore((s) => s.commitDraft)
  const setCommitDraft = useGitStore((s) => s.setCommitDraft)
  const [message, setMessage] = useState("")
  const [push, setPush] = useState(false)
  const [signoff, setSignoff] = useState(false)
  const [choices, setChoices] = useState<Record<string, Partial<RepositoryChoice>>>({})
  const [runs, setRuns] = useState<Record<string, RepositoryRun>>({})
  const [identityFor, setIdentityFor] = useState<string | null>(null)
  const touch = density === "touch"

  const entries = rows
    .filter((row) => row.status !== null)
    .map((row) => {
      const scopes = commitScopes(row.status!, (changeLists[row.root] ?? NO_CHANGE_LISTS).lists)
      const choice = choices[row.root]
      const picked = scopes.find((option) => option.scope === choice?.scope) ?? scopes[0] ?? null
      const own = choice?.message ?? drafts[row.root] ?? ""
      return {
        row,
        scopes,
        picked,
        own,
        text: own.trim() ? own : message,
        included: picked !== null && (choice?.included ?? true),
        run: runs[row.root],
      }
    })
    .filter(({ row, scopes, run }) => run || scopes.length > 0 || row.status!.merge.length > 0)
  const done = (run: RepositoryRun | undefined) => run?.progress.state === "done"
  const open = entries.filter(({ included, run }) =>
    run ? run.progress.state === "failed" && !needsReview(run) : included
  )
  const started = entries.some(({ run }) => run)
  const ready = open.length > 0 && open.every(({ text, run }) => run?.progress.sha || text.trim())

  const choose = (root: string, patch: Partial<RepositoryChoice>) =>
    setChoices((now) => ({ ...now, [root]: { ...now[root], ...patch } }))

  const start = async (roots: readonly string[]) => {
    setBusy(true)
    try {
      for (const { row, picked, text, run } of entries) {
        if (!roots.includes(row.root)) continue
        const from = run?.progress.sha ? run.progress : undefined
        // Nothing was committed: go by what the row shows now, not by then.
        const plan = from
          ? { ...run!.plan, push: true }
          : picked && planCommit(row.root, row.status!, picked, { message: text, signoff, push })
        if (!plan) continue
        const result = await runRepositoryCommit(
          plan,
          (progress) => setRuns((now) => ({ ...now, [row.root]: { plan, progress } })),
          from
        )
        if (result.sha && drafts[row.root] === plan.message) setCommitDraft(row.root, "")
        // How it looks afterwards is no part of whether it worked.
        await (row.active ? onActiveChanged() : refresh(row.root)).catch(() => undefined)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogContent
      className="flex max-h-[85dvh] flex-col sm:max-w-2xl"
      data-testid="multi-commit-dialog"
    >
      <DialogHeader>
        <DialogTitle>{t("multiCommit.title")}</DialogTitle>
        <DialogDescription>{t("multiCommit.description")}</DialogDescription>
      </DialogHeader>
      <Textarea
        value={message}
        onChange={(event) => setMessage(event.target.value)}
        disabled={busy}
        rows={2}
        placeholder={t("multiCommit.messagePlaceholder")}
        aria-label={t("multiCommit.messageLabel")}
        className={cn("max-h-40 shrink-0", touch ? "text-base" : "text-[13px] md:text-[13px]")}
        data-testid="multi-commit-message"
      />
      <ul className="-mx-2 min-h-0 flex-1 divide-y overflow-y-auto" data-testid="multi-commit-list">
        {entries.map(({ row, scopes, picked, own, included, run }) => (
          <li key={row.root} className="px-2 py-2.5">
            <div className={cn("flex items-center gap-2", touch && "min-h-11 flex-wrap")}>
              <Checkbox
                id={`multi-commit-${row.root}`}
                checked={run ? true : included}
                disabled={busy || run !== undefined || picked === null}
                onCheckedChange={(on) => choose(row.root, { included: on === true })}
                data-testid={`multi-commit-pick-${row.root}`}
              />
              <Label
                htmlFor={`multi-commit-${row.root}`}
                className="min-w-0 flex-1 gap-1.5 font-normal"
                title={row.title}
              >
                <span className="truncate text-[13px] font-medium">{row.label}</span>
                <span className="truncate text-xs text-muted-foreground">
                  {row.status!.branch ?? t("branches.detached")}
                </span>
              </Label>
              {run ? (
                <RunState run={run} />
              ) : picked ? (
                <Select
                  value={picked.scope}
                  onValueChange={(scope) => choose(row.root, { scope: scope as CommitScope })}
                  disabled={busy || !included}
                >
                  <SelectTrigger
                    size="sm"
                    className={cn("h-7 max-w-56 text-xs", touch && "h-11")}
                    aria-label={t("multiCommit.scopeLabel", { name: row.label })}
                    data-testid={`multi-commit-scope-${row.root}`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="end">
                    {scopes.map((option) => (
                      <SelectItem key={option.scope} value={option.scope} className="text-xs">
                        <ScopeLabel option={option} />
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <span className="text-xs text-destructive">{t("multiCommit.conflicts")}</span>
              )}
            </div>
            {run ? (
              <RunDetail
                run={run}
                busy={busy}
                onRetry={() => void start([row.root])}
                onReview={() => setRuns(({ [row.root]: _stale, ...others }) => others)}
                onIdentity={() => setIdentityFor(row.root)}
              />
            ) : picked && included ? (
              <div className="mt-1.5 space-y-1.5 pl-6">
                <Textarea
                  value={own}
                  onChange={(event) => choose(row.root, { message: event.target.value })}
                  disabled={busy}
                  rows={1}
                  placeholder={t("multiCommit.sameMessage")}
                  aria-label={t("multiCommit.ownMessageLabel", { name: row.label })}
                  className={cn(
                    "max-h-32 min-h-8 py-1.5",
                    touch ? "text-base" : "text-xs md:text-xs"
                  )}
                  data-testid={`multi-commit-own-${row.root}`}
                />
                <ScopeFiles option={picked} row={row} />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 text-xs">
        <Label className="gap-2 text-xs font-normal">
          <Checkbox
            checked={push}
            disabled={busy || started}
            onCheckedChange={(on) => setPush(on === true)}
            data-testid="multi-commit-push"
          />
          {t("multiCommit.push")}
        </Label>
        <Label className="gap-2 text-xs font-normal">
          <Checkbox
            checked={signoff}
            disabled={busy || started}
            onCheckedChange={(on) => setSignoff(on === true)}
            data-testid="multi-commit-signoff"
          />
          {t("commit.signoff")}
        </Label>
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onClose}>
          {t(started ? "multiCommit.close" : "actions.cancel")}
        </Button>
        {open.length > 0 ? (
          <Button
            disabled={busy || !ready}
            onClick={() => void start(open.map(({ row }) => row.root))}
            data-testid="multi-commit-start"
          >
            {busy ? <Spinner className="size-4" /> : null}
            {started && open.every(({ run }) => run)
              ? t("multiCommit.retry", { count: open.length })
              : t(push ? "multiCommit.commitAndPush" : "multiCommit.commit", {
                  count: open.length,
                })}
          </Button>
        ) : null}
      </DialogFooter>
      <p className="sr-only" role="status">
        {started && !busy
          ? t("multiCommit.summary", {
              done: entries.filter(({ run }) => done(run)).length,
              failed: entries.filter(({ run }) => run?.progress.state === "failed").length,
            })
          : ""}
      </p>
      <GitIdentityDialog
        open={identityFor !== null}
        repoPath={identityFor ?? ""}
        onOpenChange={(next) => !next && setIdentityFor(null)}
        onSaved={() => {
          if (identityFor) void start([identityFor])
        }}
      />
    </DialogContent>
  )
}

function ScopeLabel({ option }: { option: CommitScopeOption }) {
  const t = useTranslations("sourceControl.multiCommit.scope")
  const count = option.changes.length
  return option.name !== undefined ? (
    <span className="truncate">{t("list", { name: option.name, count })}</span>
  ) : (
    t(option.scope as "staged" | "all" | "unlisted", { count })
  )
}

/** What the commit takes, by name. Its diffs are in the repository's own list. */
function ScopeFiles({ option, row }: { option: CommitScopeOption; row: RepositoryRow }) {
  const t = useTranslations("sourceControl")
  return (
    <Collapsible>
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="group/files -ml-1.5 h-6 gap-1 px-1.5 text-[11px] text-muted-foreground"
          data-testid={`multi-commit-files-${row.root}`}
        >
          <ChevronRightIcon className="size-3 transition-transform group-data-[state=open]/files:rotate-90" />
          {t("multiCommit.files", { count: option.changes.length })}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="max-h-40 overflow-y-auto pl-4 text-xs">
          {option.changes.map((change) => {
            const { name, dir } = splitPath(change.path)
            const deco = statusDecoration(change.status)
            return (
              <li
                key={change.path}
                className="flex items-center gap-1.5 py-0.5"
                title={change.path}
              >
                <span
                  className={cn("w-3 shrink-0 text-center font-mono text-[11px]", deco.colorClass)}
                  aria-label={t(`status.${deco.labelKey}`)}
                >
                  {deco.letter}
                </span>
                <span className="truncate">{name}</span>
                {dir ? (
                  <span className="min-w-0 shrink-[100] truncate text-[11px] text-muted-foreground">
                    {dir}
                  </span>
                ) : null}
              </li>
            )
          })}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}

function RunState({ run: { progress } }: { run: RepositoryRun }) {
  const t = useTranslations("sourceControl.multiCommit")
  const { state, step, sha, pushed } = progress
  const short = sha?.slice(0, 7) ?? ""
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground",
        state === "failed" && "text-destructive"
      )}
      data-testid="multi-commit-state"
      data-state={state}
    >
      {state === "running" ? (
        <Spinner className="size-3.5" />
      ) : state === "failed" ? (
        <CircleAlertIcon className="size-3.5" />
      ) : (
        <CheckIcon className="size-3.5 text-success-ink" />
      )}
      {state === "running"
        ? t(`running.${step}`)
        : state === "failed"
          ? sha
            ? t("failed.push", { sha: short })
            : t("failed.commit")
          : pushed
            ? t("pushed", {
                sha: short,
                remote: pushed.remote,
                branch: pushed.targetRef.replace(/^refs\/heads\//, ""),
              })
            : t("committed", { sha: short })}
    </span>
  )
}

function RunDetail({
  run,
  busy,
  onRetry,
  onReview,
  onIdentity,
}: {
  run: RepositoryRun
  busy: boolean
  onRetry: () => void
  onReview: () => void
  onIdentity: () => void
}) {
  const t = useTranslations("sourceControl")
  const { error, state } = run.progress
  if (state !== "failed" || !error) return null
  const [label, act] = needsReview(run)
    ? ([t("multiCommit.reviewAgain"), onReview] as const)
    : error.kind === "identityRequired"
      ? ([t("multiCommit.setIdentity"), onIdentity] as const)
      : ([t("repository.retry"), onRetry] as const)
  return (
    <div className="mt-1.5 flex items-start gap-2 pl-6">
      <p className="max-h-32 min-w-0 flex-1 overflow-y-auto text-xs break-words whitespace-pre-wrap text-muted-foreground">
        {error.kind === "targetChanged"
          ? t("errors.targetChanged")
          : error.kind === "identityRequired"
            ? t("identity.description")
            : error.kind === "lockHeld" && !error.detail
              ? t("multiCommit.busy")
              : (error.detail ?? error.kind)}
      </p>
      <Button
        size="xs"
        variant="outline"
        disabled={busy}
        onClick={act}
        data-testid="multi-commit-retry"
      >
        {label}
      </Button>
    </div>
  )
}
