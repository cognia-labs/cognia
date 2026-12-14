"use client"

/**
 * The live card of a `!` line running as a supervised job.
 *
 * It renders the run's snapshot (`lib/shell-intelligence/shell-job-run.ts`),
 * never message fields: output is streamed into memory, and the transcript
 * only receives the settled result, which replaces this card. While the job
 * runs the card offers "Move to background" (the job carries on in the Job
 * Center and its result is posted later) and "Stop".
 *
 * A card with no run behind it — after a reload, or in a second client
 * viewing the same conversation — re-attaches once. A job this client cannot
 * see is shown as detached; nothing is written for it.
 *
 * A line run on a lightweight SSH workspace's host (`block.remote`,
 * `lib/shell-intelligence/ssh-shell-run.ts`) has no stream and no Stop: the
 * card says where it runs and that its output arrives when it exits. Only the
 * window that sent it receives its result, so anywhere else it is detached.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { SquareIcon, SquareTerminalIcon, UnplugIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { shellJobTranscript } from "@/lib/chat/shell-job-transcript"
import {
  getShellJobRun,
  reattachShellJobRun,
  type ShellRunView,
} from "@/lib/shell-intelligence/shell-job-run"
import {
  detachedSshShellRun,
  getSshShellRun,
  REMOTE_SHELL_TIMEOUT_SECS,
} from "@/lib/shell-intelligence/ssh-shell-run"
import type { ShellJobBlock, ShellJobRemote } from "@/lib/slash-commands/system-blocks"
import { loggers } from "@cognia/logging"
import { useShellJobCopy } from "./use-shell-job-copy"

export function ShellJobView({ block }: { block: ShellJobBlock }) {
  const copy = useShellJobCopy()
  // Lazily, and exactly once per card: the run registry makes a second call
  // for the same job return the run already following it, so a re-render, a
  // Strict Mode double mount or a split view cannot start two.
  const [run] = useState<ShellRunView>(() => {
    const remote = block.remote
    if (remote) {
      return getSshShellRun(block.jobId) ?? detachedSshShellRun({ ...block, remote })
    }
    return (
      getShellJobRun(block.jobId) ??
      reattachShellJobRun(block, { transcript: shellJobTranscript, copy })
    )
  })
  return <ShellJobCard run={run} remote={block.remote} />
}

export function ShellJobCard({ run, remote }: { run: ShellRunView; remote?: ShellJobRemote }) {
  const t = useTranslations("chat.composer.shell.job")
  const snapshot = useSyncExternalStore(run.subscribe, run.getSnapshot, run.getSnapshot)
  const outputRef = useRef<HTMLPreElement>(null)
  const { command, cwd, phase, output, stopping } = snapshot
  const live = phase === "running"
  const where = remote ? remote.label : cwd

  // Follow the tail the way a terminal does.
  useEffect(() => {
    const el = outputRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [output.text])

  const onStop = async () => {
    try {
      await run.stop()
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      loggers.chat.warn("stopping a shell job failed", { jobId: snapshot.jobId, error: detail })
      toast.error(t("stopFailed", { cmd: command, error: detail }))
    }
  }

  return (
    <div
      data-testid="shell-job-card"
      data-phase={phase}
      className="my-1 space-y-2 rounded-md border border-transparent bg-muted/50 p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5 font-mono font-medium">
          <SquareTerminalIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate" title={command}>
            $ {command}
          </span>
        </span>
        {live && (
          <Badge variant="outline" className="shrink-0 gap-1 text-2xs">
            <Spinner className="size-3" />
            {stopping ? t("stopping") : t("running")}
          </Badge>
        )}
      </div>
      <p className="truncate font-mono text-2xs text-muted-foreground" title={where}>
        {where}
      </p>

      {phase === "detached" ? (
        <p
          className="flex items-center gap-1.5 text-muted-foreground"
          data-testid="shell-job-detached"
        >
          <UnplugIcon className="size-3 shrink-0" aria-hidden />
          {remote ? t("remoteDetached", { host: remote.label }) : t("detached")}
        </p>
      ) : (
        <>
          {output.truncated && (
            <p className="text-2xs text-muted-foreground">{t("liveTruncated")}</p>
          )}
          <pre
            ref={outputRef}
            role="log"
            aria-live="polite"
            aria-label={t("outputLabel", { cmd: command })}
            className="max-h-64 overflow-auto rounded bg-background/60 p-2 font-mono text-[11px] leading-snug whitespace-pre-wrap break-words"
          >
            {output.text || <span className="text-muted-foreground">{t("waiting")}</span>}
          </pre>
          {live && remote && (
            <p className="text-2xs text-muted-foreground" data-testid="shell-job-remote-hint">
              {t("remoteHint", {
                host: remote.label,
                minutes: Math.round(REMOTE_SHELL_TIMEOUT_SECS / 60),
              })}
            </p>
          )}
        </>
      )}

      {live && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => void run.moveToBackground()}
          >
            {t("moveToBackground")}
          </Button>
          {run.canStop && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={stopping}
              onClick={() => void onStop()}
            >
              <SquareIcon className="size-3" aria-hidden />
              {t("stop")}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
