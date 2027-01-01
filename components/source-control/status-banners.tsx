"use client"

/**
 * What Source Control has to say about the repository as a whole: small
 * blocks at the top of the change list they are about (or of the page, where
 * there is no list), each with its way out on it.
 *
 *  - `SequencerBanner`: a merge, rebase, cherry-pick or revert stopped
 *    half-way. Continue and Abort are the only ways out, so they live on the
 *    notice itself rather than in a menu.
 *  - `NetworkOperationBanner`: a fetch, pull, push, sync or download that is
 *    taking a while. Says how far Git has got and offers to stop it.
 *  - `StaleStatusBanner`: a refresh failed while an earlier snapshot is still
 *    on screen. The list below is honest about being old, with a retry.
 *  - `WriteUnavailableBanner`: this device can read the repository but not
 *    change it (a paired phone without the grant, or the host's approval
 *    lease). Every write control is disabled then; this says why once.
 *  - `ExpectedBranchBanner`: the page was opened from a link made on another
 *    branch, as a paired device hands one on, and the checkout has moved since.
 *
 * Shared by the desktop panel and the phone body. The phone had neither, so a
 * rebase stopped on a conflict left it with no way to continue or abort and a
 * failed refresh looked identical to a clean one.
 *
 * They slide open and closed (height + opacity) instead of shoving the list
 * down by a full row in one frame; under reduced motion they snap.
 */

import { useEffect, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { AnimatePresence, motion } from "motion/react"
import {
  AlertTriangleIcon,
  GitBranchIcon,
  GitMergeIcon,
  LockIcon,
  RefreshCwIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { mobileTransition, useReducedMotionTransition } from "@/lib/ui/motion"
import { cn } from "@/lib/utils"
import { gitOperationStatus } from "@/lib/git/commands"
import { useDeferredLoading } from "@/hooks/ui/use-deferred-loading"
import { useGitStore } from "@/stores/git/git-store"
import type { GitOperationKind, GitOperationStatus } from "@cognia/plugin-contract/types/git/index"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { useWorkspaceCommandGate } from "@/hooks/workspace/use-workspace-command-gate"

type Density = "compact" | "touch"

/** Height-and-opacity reveal shared by every notice. */
function Reveal({ show, id, children }: { show: boolean; id: string; children: ReactNode }) {
  const transition = useReducedMotionTransition(mobileTransition("fast"))
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div
          key={id}
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={transition}
          className="shrink-0 overflow-hidden"
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  )
}

type NoticeTone = "neutral" | "warning" | "danger"

const NOTICE_TONE: Record<NoticeTone, { surface: string; icon: string }> = {
  neutral: { surface: "bg-(--control-fill)", icon: "text-muted-foreground" },
  warning: { surface: "bg-warning/12", icon: "text-warning-ink" },
  danger: { surface: "bg-destructive/8", icon: "text-destructive" },
}

/**
 * One notice: a small tinted block that sits with what it is about, instead of
 * a band across the page. What happened, one line of detail, what to do.
 */
function Notice({
  tone = "neutral",
  icon,
  title,
  detail,
  detailTitle,
  actions,
  role,
  density,
  testId,
}: {
  tone?: NoticeTone
  icon: ReactNode
  title: ReactNode
  detail?: ReactNode
  /** The detail in full, for a line that had to be cut. */
  detailTitle?: string
  actions?: ReactNode
  role: "status" | "alert"
  density: Density
  testId: string
}) {
  const touch = density === "touch"
  return (
    <div className={cn("px-2 pt-2", touch && "px-3")}>
      <div
        role={role}
        data-tone={tone}
        className={cn(
          "flex items-center gap-2.5 rounded-lg py-1.5 pr-1.5 pl-2.5 text-xs",
          touch && "flex-wrap",
          NOTICE_TONE[tone].surface
        )}
        data-testid={testId}
      >
        <span aria-hidden className={cn("flex shrink-0 [&_svg]:size-3.5", NOTICE_TONE[tone].icon)}>
          {icon}
        </span>
        <div className={cn("min-w-0 flex-1", touch && "basis-32")}>
          <p className="truncate leading-4 font-medium">{title}</p>
          {detail ? (
            <p className="truncate text-[11px] leading-4 text-muted-foreground" title={detailTitle}>
              {detail}
            </p>
          ) : null}
        </div>
        {actions ? <div className="ml-auto flex shrink-0 items-center gap-1">{actions}</div> : null}
      </div>
    </div>
  )
}

interface SequencerBannerProps {
  operation: GitOperationKind | null
  /**
   * Files still in conflict. Git refuses to continue until there are none, so
   * Continue waits for it too.
   */
  openConflicts: number
  actions: Pick<UseGitActionsResult, "sequencerContinue" | "sequencerAbort"> &
    Partial<Pick<UseGitActionsResult, "can">>
  density?: Density
}

export function SequencerBanner({
  operation,
  openConflicts,
  actions,
  density = "compact",
}: SequencerBannerProps) {
  const t = useTranslations("sourceControl")
  const busy = useGitStore((s) => s.ops.sequence)
  const can = actions.can ?? (() => true)
  const touch = density === "touch"
  const button = touch ? "h-11 px-3.5" : "h-7 px-2.5"

  return (
    <Reveal show={operation !== null} id="sequencer">
      <Notice
        tone="warning"
        role="status"
        density={density}
        testId="sequencer-banner"
        icon={<GitMergeIcon />}
        title={operation ? t(`sequencer.inProgress.${operation}` as never) : null}
        detail={
          openConflicts > 0
            ? t("sequencer.openConflicts", { count: openConflicts })
            : t("sequencer.ready")
        }
        actions={
          <>
            <Button
              size="sm"
              variant="ghost"
              className={cn("text-xs text-muted-foreground hover:text-destructive", button)}
              onClick={() => void actions.sequencerAbort()}
              disabled={busy || !can("git_sequencer_abort")}
              data-testid="sequencer-abort"
            >
              {t("sequencer.abort")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className={cn("text-xs", button)}
              onClick={() => void actions.sequencerContinue()}
              disabled={busy || openConflicts > 0 || !can("git_sequencer_continue")}
              data-testid="sequencer-continue"
            >
              {busy ? <Spinner className="size-3" /> : null}
              {t("sequencer.continue")}
            </Button>
          </>
        }
      />
    </Reveal>
  )
}

const NETWORK_OPS = ["sync", "pull", "push", "fetch", "submodule", "lfs"] as const
type NetworkOp = (typeof NETWORK_OPS)[number]

/** What Git says it is counting, as the key of our own word for it. */
const ACTIVITY_KEYS: Readonly<Record<string, string>> = {
  "Enumerating objects": "enumerating",
  "Counting objects": "counting",
  "Compressing objects": "compressing",
  "Writing objects": "writing",
  "Receiving objects": "receiving",
  "Resolving deltas": "resolving",
  "Updating files": "updating",
}

/** Shorter than this, an operation is over before anybody could read about it. */
const NETWORK_BANNER_DELAY_MS = 800
const PROGRESS_POLL_MS = 1_000

export function NetworkOperationBanner({
  actions,
  density = "compact",
}: {
  actions: Pick<UseGitActionsResult, "stopOperation"> & Partial<Pick<UseGitActionsResult, "can">>
  density?: Density
}) {
  const t = useTranslations("sourceControl")
  const entry = useGitStore((s) =>
    s.running.find(
      (running) =>
        running.rootDir === s.rootDir && (NETWORK_OPS as readonly string[]).includes(running.op)
    )
  )
  const id = entry?.id ?? null
  const rootDir = entry?.rootDir ?? null
  const visible = useDeferredLoading(entry !== undefined, {
    key: id,
    delayMs: NETWORK_BANNER_DELAY_MS,
    minDisplayMs: 0,
  })
  const [seen, setSeen] = useState<{ id: string; status: GitOperationStatus } | null>(null)
  const [stopped, setStopped] = useState<string | null>(null)

  useEffect(() => {
    if (!visible || !id || !rootDir) return
    let active = true
    const read = async () => {
      // Progress is a courtesy: a read of it that fails says nothing about the
      // operation, which reports its own end.
      const status = await gitOperationStatus(rootDir, id).catch(() => null)
      if (active && status) setSeen({ id, status })
    }
    void read()
    const timer = window.setInterval(() => void read(), PROGRESS_POLL_MS)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [id, rootDir, visible])

  const touch = density === "touch"
  const status = seen?.id === id ? seen.status : null
  const stopping = id !== null && (stopped === id || status?.stopping === true)
  const activity = status?.activity ? ACTIVITY_KEYS[status.activity] : undefined
  const can = actions.can ?? (() => true)

  return (
    <Reveal show={visible && entry !== undefined} id="network">
      <Notice
        role="status"
        density={density}
        testId="sc-network-banner"
        icon={<Spinner />}
        title={entry ? t(`sync.running.${entry.op as NetworkOp}`) : null}
        detail={
          activity && status?.percent != null ? (
            <span className="tabular-nums" data-testid="sc-network-progress">
              {t("sync.progress", {
                activity: t(`sync.activity.${activity}` as never),
                percent: status.percent,
              })}
            </span>
          ) : null
        }
        actions={
          <Button
            size="sm"
            variant="ghost"
            className={cn("shrink-0 px-2.5 text-xs", touch ? "h-11" : "h-7")}
            disabled={stopping || !can("git_operation_cancel")}
            onClick={() => {
              if (!id) return
              setStopped(id)
              void actions.stopOperation(id)
            }}
            data-testid="sc-network-stop"
          >
            {t(stopping ? "sync.stopping" : "sync.stop")}
          </Button>
        }
      />
    </Reveal>
  )
}

interface StaleStatusBannerProps {
  /** The refresh failure, or null while the snapshot is current. */
  message: string | null
  onRetry: () => void
  density?: Density
}

export function StaleStatusBanner({
  message,
  onRetry,
  density = "compact",
}: StaleStatusBannerProps) {
  const t = useTranslations("sourceControl")
  const touch = density === "touch"

  return (
    <Reveal show={message !== null} id="stale">
      <Notice
        tone="danger"
        role="alert"
        density={density}
        testId="sc-load-error-banner"
        icon={<AlertTriangleIcon />}
        title={t("repository.stale")}
        detail={message}
        detailTitle={message ?? undefined}
        actions={
          <Button
            size="sm"
            variant="ghost"
            className={cn("shrink-0 px-2.5 text-xs", touch ? "h-11" : "h-7")}
            onClick={onRetry}
            data-testid="sc-load-error-retry"
          >
            <RefreshCwIcon className="size-3.5" />
            {t("repository.retry")}
          </Button>
        }
      />
    </Reveal>
  )
}

/**
 * Why Pull, Push, Commit, Stash and the rest are greyed out.
 *
 * Those controls gate on `can(command)` and went grey with no word of
 * explanation, so a phone missing the write grant looked broken rather than
 * one switch away. `git_commit` stands for the set: every git write needs the
 * same `git.write` grant and the same approval lease, so one sentence covers
 * them all instead of a tooltip per button that a touch screen cannot show.
 */
export function WriteUnavailableBanner({
  density = "compact",
  onDetails,
}: {
  density?: Density
  /** Show what does work from this device. */
  onDetails?: () => void
}) {
  const t = useTranslations("sourceControl")
  const gate = useWorkspaceCommandGate()
  const verdict = gate("git_commit")
  const touch = density === "touch"

  return (
    <Reveal show={!verdict.available} id="write-unavailable">
      <div className={cn("px-2 pt-2", touch && "px-3")}>
        {/* A sentence, not a title: it is the whole notice, so it may wrap. */}
        <p
          role="status"
          className="flex gap-2.5 rounded-lg bg-(--control-fill) px-2.5 py-2 text-xs text-muted-foreground"
          data-testid="sc-write-unavailable-banner"
        >
          <LockIcon aria-hidden className="mt-px size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">{verdict.reason}</span>
          {onDetails ? (
            <Button
              variant="link"
              className={cn("h-auto shrink-0 p-0 text-xs", touch && "min-h-8")}
              onClick={onDetails}
              data-testid="sc-write-unavailable-details"
            >
              {t("capabilities.title")}
            </Button>
          ) : null}
        </p>
      </div>
    </Reveal>
  )
}

export function ExpectedBranchBanner({
  expected,
  branch,
  actions,
  density = "compact",
}: {
  expected: string | null
  branch: string | null
  actions: Pick<UseGitActionsResult, "checkout"> & Partial<Pick<UseGitActionsResult, "can">>
  density?: Density
}) {
  const t = useTranslations("sourceControl.handoff")
  const busy = useGitStore((s) => s.ops.checkout)
  // Once the checkout was on it, another branch is the person's own choice.
  const [settled, setSettled] = useState(false)
  if (!settled && expected !== null && branch === expected) setSettled(true)
  const button = density === "touch" ? "h-11 px-3.5" : "h-7 px-2.5"

  return (
    <Reveal
      show={!settled && expected !== null && branch !== null && branch !== expected}
      id="expected-branch"
    >
      <Notice
        tone="neutral"
        role="status"
        density={density}
        testId="sc-expected-branch"
        icon={<GitBranchIcon />}
        title={t("otherBranch", { branch: branch ?? "" })}
        detail={t("otherBranchDetail", { branch: expected ?? "" })}
        detailTitle={expected ?? undefined}
        actions={
          <>
            <Button
              size="sm"
              variant="ghost"
              className={cn("text-xs text-muted-foreground", button)}
              onClick={() => setSettled(true)}
            >
              {t("stay")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className={cn("text-xs", button)}
              disabled={busy || !(actions.can?.("git_checkout_branch") ?? true)}
              onClick={() => void actions.checkout(expected!)}
              data-testid="sc-expected-branch-switch"
            >
              {busy ? <Spinner className="size-3" /> : null}
              {t("switch")}
            </Button>
          </>
        }
      />
    </Reveal>
  )
}
