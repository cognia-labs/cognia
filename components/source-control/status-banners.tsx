"use client"

/**
 * The strips that sit between the Source Control header and its body.
 *
 *  - `SequencerBanner`: a merge, rebase, cherry-pick or revert stopped
 *    half-way. Continue and Abort are the only ways out, so they live on the
 *    strip itself rather than in a menu.
 *  - `NetworkOperationBanner`: a fetch, pull, push or sync that is taking a
 *    while. Says how far Git has got and offers to stop it.
 *  - `StaleStatusBanner`: a refresh failed while an earlier snapshot is still
 *    on screen. The list below is honest about being old, with a retry.
 *  - `WriteUnavailableBanner`: this device can read the repository but not
 *    change it (a paired phone without the grant, or the host's approval
 *    lease). Every write control is disabled then; this says why once.
 *
 * Shared by the desktop panel and the phone body. The phone had neither, so a
 * rebase stopped on a conflict left it with no way to continue or abort and a
 * failed refresh looked identical to a clean one.
 *
 * Both slide open and closed (height + opacity) instead of shoving the body
 * down by a full row in one frame; under reduced motion they snap.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { AnimatePresence, motion } from "motion/react"
import { AlertTriangleIcon, LockIcon, RefreshCwIcon } from "lucide-react"
import { Alert, AlertDescription } from "@/components/ui/alert"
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

/** Height-and-opacity reveal shared by both strips. */
function Reveal({ show, id, children }: { show: boolean; id: string; children: React.ReactNode }) {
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

interface SequencerBannerProps {
  operation: GitOperationKind | null
  actions: Pick<UseGitActionsResult, "sequencerContinue" | "sequencerAbort"> &
    Partial<Pick<UseGitActionsResult, "can">>
  density?: Density
}

export function SequencerBanner({ operation, actions, density = "compact" }: SequencerBannerProps) {
  const t = useTranslations("sourceControl")
  const busy = useGitStore((s) => s.ops.sequence)
  const can = actions.can ?? (() => true)
  const touch = density === "touch"

  return (
    <Reveal show={operation !== null} id="sequencer">
      <Alert
        className={cn("rounded-none border-x-0 border-t-0 px-3", touch ? "py-2" : "py-1.5")}
        data-testid="sequencer-banner"
      >
        <AlertDescription
          className={cn("flex min-w-0 items-center gap-2 text-xs", touch && "flex-wrap")}
        >
          <span className={cn("min-w-0 flex-1", touch ? "basis-full" : "truncate")}>
            {operation ? t(`sequencer.inProgress.${operation}` as never) : null}
          </span>
          <Button
            size="sm"
            variant="outline"
            className={cn("text-xs", touch ? "h-9 flex-1" : "h-6")}
            onClick={() => void actions.sequencerContinue()}
            disabled={busy || !can("git_sequencer_continue")}
            data-testid="sequencer-continue"
          >
            {busy ? <Spinner className="size-3" /> : null}
            {t("sequencer.continue")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className={cn("text-xs text-destructive", touch ? "h-9 flex-1" : "h-6")}
            onClick={() => void actions.sequencerAbort()}
            disabled={busy || !can("git_sequencer_abort")}
            data-testid="sequencer-abort"
          >
            {t("sequencer.abort")}
          </Button>
        </AlertDescription>
      </Alert>
    </Reveal>
  )
}

const NETWORK_OPS = ["sync", "pull", "push", "fetch"] as const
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
      <Alert
        role="status"
        className={cn("rounded-none border-x-0 border-t-0 px-3", touch ? "py-2" : "py-1.5")}
        data-testid="sc-network-banner"
      >
        <Spinner className="size-3.5" />
        <AlertDescription className="flex min-w-0 items-center gap-2 text-xs">
          <span className="min-w-0 flex-1 truncate">
            {entry ? t(`sync.running.${entry.op as NetworkOp}`) : null}
            {activity && status?.percent != null ? (
              <span
                className="ml-2 tabular-nums text-muted-foreground"
                data-testid="sc-network-progress"
              >
                {t("sync.progress", {
                  activity: t(`sync.activity.${activity}` as never),
                  percent: status.percent,
                })}
              </span>
            ) : null}
          </span>
          <Button
            size="sm"
            variant="ghost"
            className={cn("shrink-0 px-2 text-xs", touch ? "h-9" : "h-6")}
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
        </AlertDescription>
      </Alert>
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
      <Alert
        variant="destructive"
        className={cn("rounded-none border-x-0 border-t-0 px-3", touch ? "py-2" : "py-1.5")}
        data-testid="sc-load-error-banner"
      >
        <AlertTriangleIcon className="size-3.5 shrink-0 text-destructive" />
        <AlertDescription className="flex min-w-0 items-center gap-2 text-xs">
          <span className="min-w-0 flex-1 truncate text-muted-foreground" title={message ?? ""}>
            {t("repository.stale", { message: message ?? "" })}
          </span>
          <Button
            size="sm"
            variant="ghost"
            className={cn("shrink-0 px-2 text-xs", touch ? "h-9" : "h-6")}
            onClick={onRetry}
            data-testid="sc-load-error-retry"
          >
            <RefreshCwIcon className="size-3" />
            {t("repository.retry")}
          </Button>
        </AlertDescription>
      </Alert>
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
export function WriteUnavailableBanner({ density = "compact" }: { density?: Density }) {
  const gate = useWorkspaceCommandGate()
  const verdict = gate("git_commit")
  const touch = density === "touch"

  return (
    <Reveal show={!verdict.available} id="write-unavailable">
      <Alert
        role="status"
        className={cn(
          "rounded-none border-x-0 border-t-0 bg-muted/40 px-3",
          touch ? "py-2" : "py-1.5"
        )}
        data-testid="sc-write-unavailable-banner"
      >
        <LockIcon className="size-3.5 shrink-0" />
        <AlertDescription className="text-xs text-muted-foreground">
          {verdict.reason}
        </AlertDescription>
      </Alert>
    </Reveal>
  )
}
