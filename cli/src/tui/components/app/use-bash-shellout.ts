import { useCallback, useEffect, useMemo, useRef } from "react"
import type { Dispatch } from "react"
import type { TuiAction } from "../../state/types"
import { formatBashContextNote, formatBashResult } from "../../commands/bash-shellout"
import type { ShellResult, RunShellOpts } from "../../../agent/run-shell"
import { detectInteractiveCommand } from "@/lib/ai/agent/execution/permissions/interactive-command"
import { createCliTranslator, type CliLocale } from "../../i18n"

type RunShell = (command: string, opts: RunShellOpts) => Promise<ShellResult>
type RunInteractiveShell = (
  command: string,
  opts: Pick<RunShellOpts, "cwd" | "signal">
) => Promise<ShellResult>

/** A captured foreground `!command` failure, fed to `/analyze`. */
export interface BashFailure {
  command: string
  output: string
  exitCode?: number
}

/** Completed `!command` output taken for one prompt. */
export interface TakenBashContext {
  notes: string[]
  /** Put the notes back because the turn never ran. They stay owned by the
   * conversation they were taken from, so they cannot reach another one. */
  restore: () => void
}

/** A live `!command` run, as surfaced by `/bashes`. */
export interface BashRunInfo {
  id: string
  command: string
  startedAt: number
  background: boolean
}

export interface BashShellout {
  /** Run a `!command` shell-out (`silent: true` for `!!cmd` skips model context injection, P42). */
  runBash: (command: string, opts?: { silent?: boolean }) => void
  /** Drain the completed non-silent `!command` outputs of the conversation on
   * screen, for injection into its next model turn. */
  takePendingBashContext: () => TakenBashContext
  /** Move the foreground `!command` to the background — it keeps running but is
   * no longer the Ctrl+C target. Returns false when nothing is in the foreground. */
  backgroundForegroundBash: () => boolean
  /** Kill the foreground `!command` and its whole process tree (Ctrl+C on a
   * blocking command). Returns false when nothing is in the foreground. */
  killForegroundBash: () => boolean
  /** Kill ANY live run — foreground or backgrounded — by cell id (`/bashes kill`).
   * Returns false when the id doesn't match a live run. */
  killBash: (id: string) => boolean
  /** Bring a backgrounded run back to the foreground (`/bashes fg`): it becomes
   * the Ctrl+C / Ctrl+B target again and any current foreground run is
   * backgrounded. Returns false when the id doesn't match a live run. */
  foregroundBash: (id: string) => boolean
  /** Snapshot every live run (foreground + background), oldest first. */
  listBashRuns: () => BashRunInfo[]
  /** Whether a foreground `!command` is currently running. */
  hasForegroundRun: () => boolean
  /** Feed a line into the foreground `!command`'s stdin (append newline) — for
   * line-based prompts like `y/n` or a passphrase. Returns false when there is
   * no foreground run, or it hasn't exposed a stdin writer yet. */
  sendInputToForeground: (line: string) => boolean
  /** Take (and clear) the most recent foreground command that exited non-zero
   * in the conversation on screen, so `/analyze` sends it exactly once. */
  takeLastFailedBash: () => BashFailure | null
}

interface LiveRun {
  command: string
  controller: AbortController
  startedAt: number
  background: boolean
  /** The conversation and workspace (`sessionId\ncwd`) the run belongs to. */
  owner: string
  /** Writer into the child's stdin, set once the process has spawned. */
  writeInput?: (data: string) => void
}

/**
 * The `!command` shell-out cluster: live bash cells, foreground/background
 * lifecycle, Ctrl+C kill, and the last-failure capture that powers `/analyze`.
 * Only one command runs in the foreground at a time (a new one backgrounds any
 * prior one) so Ctrl+C / Ctrl+B always target the latest. EVERY live run —
 * including backgrounded ones — keeps its AbortController in the registry, so
 * `/bashes` can list, kill, or re-foreground it at any time (nothing leaks
 * until process exit any more).
 */
export function useBashShellout(
  runShell: RunShell,
  cwd: string,
  dispatch: Dispatch<TuiAction>,
  runInteractiveShell?: RunInteractiveShell,
  sessionId = "",
  locale?: CliLocale
): BashShellout {
  const t = useMemo(() => createCliTranslator(locale, "cliUiCommon"), [locale])
  // A command's output and failure belong to the conversation and workspace it
  // ran in. After `/cd`, `/clear` or `/resume` they must not ride along into
  // the next conversation's prompt, including a result that arrives late.
  const owner = `${sessionId}\n${cwd}`
  const ownerRef = useRef(owner)
  // Registry of every live run keyed by cell id. Entries are added by `runBash`
  // and removed when the process settles (result or spawn error) — so the map
  // always mirrors "what is actually running" and `/bashes` reads it directly.
  const runsRef = useRef(new Map<string, LiveRun>())
  // The cell id of the run Ctrl+C / Ctrl+B target, or null when none.
  const foregroundIdRef = useRef<string | null>(null)
  // The foreground run, only while it belongs to the conversation on screen.
  // A run started before /clear, /resume or /cd replaced its conversation keeps
  // running in the background (`/bashes` lists it) but no longer takes the
  // composer's lines as stdin or the Ctrl+C / Ctrl+B of the new one (A03).
  const currentForeground = useCallback((): { id: string; run: LiveRun } | null => {
    const id = foregroundIdRef.current
    const run = id ? runsRef.current.get(id) : undefined
    if (!id || !run) return null
    if (run.owner !== ownerRef.current) {
      run.background = true
      foregroundIdRef.current = null
      return null
    }
    return { id, run }
  }, [])
  useEffect(() => {
    ownerRef.current = owner
    currentForeground()
  }, [owner, currentForeground])
  // Monotonic id source for bash cells (distinct namespace from the reducer's
  // `c<seq>` ids, so a streamed result always lands on the right cell).
  const bashSeqRef = useRef(0)
  // The most recent FOREGROUND `!command` that exited non-zero — `/analyze`
  // sends it to the agent. Cleared once analysed or superseded.
  const lastFailedBashRef = useRef<{ owner: string; failure: BashFailure } | null>(null)
  // Completed non-silent `!command` results queued for next-turn context
  // injection, each with the conversation it belongs to.
  const pendingContextRef = useRef<Array<{ owner: string; note: string }>>([])

  // Abort all live foreground/background shell-outs on unmount so exiting the
  // TUI never leaks orphan detached process groups.
  useEffect(() => {
    const runs = runsRef.current
    return () => {
      for (const run of runs.values()) {
        try {
          run.controller.abort()
        } catch {
          // ignore abort errors during teardown
        }
      }
      runs.clear()
      foregroundIdRef.current = null
    }
  }, [])

  const backgroundForegroundBash = useCallback(() => {
    const foreground = currentForeground()
    if (!foreground) return false
    const { id, run } = foreground
    run.background = true
    foregroundIdRef.current = null
    dispatch({ type: "BASH_BACKGROUND", id })
    dispatch({ type: "NOTICE", message: t("bash.backgrounded") })
    return true
  }, [currentForeground, dispatch, t])

  const killForegroundBash = useCallback(() => {
    const foreground = currentForeground()
    if (!foreground) return false
    foregroundIdRef.current = null
    foreground.run.controller.abort()
    dispatch({ type: "NOTICE", message: t("bash.interrupted") })
    return true
  }, [currentForeground, dispatch, t])

  const killBash = useCallback(
    (id: string) => {
      const run = runsRef.current.get(id)
      if (!run) return false
      if (foregroundIdRef.current === id) foregroundIdRef.current = null
      run.controller.abort()
      dispatch({ type: "NOTICE", message: t("bash.killed", { command: run.command }) })
      return true
    },
    [dispatch, t]
  )

  const foregroundBash = useCallback(
    (id: string) => {
      const run = runsRef.current.get(id)
      if (!run) return false
      // A run from a conversation /clear, /resume or /cd replaced has no cell
      // here: it keeps running in the background (`/bashes kill` stops it) but
      // never takes this conversation's lines as stdin.
      if (run.owner !== ownerRef.current) {
        dispatch({
          type: "NOTICE",
          message: t("bash.foregroundOtherConversation", { command: run.command }),
        })
        return false
      }
      // Demote any current foreground run first — single-foreground invariant.
      const prevId = foregroundIdRef.current
      if (prevId && prevId !== id) {
        const prev = runsRef.current.get(prevId)
        if (prev) {
          prev.background = true
          dispatch({ type: "BASH_BACKGROUND", id: prevId })
        }
      }
      run.background = false
      foregroundIdRef.current = id
      dispatch({ type: "BASH_FOREGROUND", id })
      dispatch({ type: "NOTICE", message: t("bash.foreground", { command: run.command }) })
      return true
    },
    [dispatch, t]
  )

  const listBashRuns = useCallback(
    () =>
      Array.from(runsRef.current, ([id, run]) => ({
        id,
        command: run.command,
        startedAt: run.startedAt,
        background: run.background,
      })),
    []
  )

  const runBash = useCallback(
    (command: string, opts?: { silent?: boolean }) => {
      const silent = opts?.silent === true
      // Only one foreground run at a time: send any prior one to the background
      // so this command owns Ctrl+C without killing the old one.
      backgroundForegroundBash()
      const id = `bash-${++bashSeqRef.current}`
      const controller = new AbortController()
      runsRef.current.set(id, {
        command,
        controller,
        startedAt: Date.now(),
        background: false,
        owner,
      })
      foregroundIdRef.current = id
      dispatch({ type: "BASH_START", command, id })
      const interactive = detectInteractiveCommand(command).interactive
      if (interactive) {
        dispatch({
          type: "NOTICE",
          message: t("bash.interactiveOpened"),
        })
      }
      const task = interactive
        ? runInteractiveShell
          ? runInteractiveShell(command, { cwd, signal: controller.signal })
          : Promise.resolve<ShellResult>({
              stdout: "",
              stderr: "Interactive terminal runner is unavailable",
              code: 1,
            })
        : runShell(command, {
            cwd,
            signal: controller.signal,
            // Stream output live into the cell; the final BASH_RESULT reflows it to
            // the clean formatted form (trim + exit note) once the process exits.
            onChunk: (chunk) => dispatch({ type: "BASH_APPEND", chunk, id }),
            // Hand back a stdin writer so a submitted composer line can reach this
            // run while it holds the foreground.
            registerInput: (write) => {
              const run = runsRef.current.get(id)
              if (run) run.writeInput = write
            },
          })
      void Promise.resolve(task)
        .then((r) => {
          const wasForeground = foregroundIdRef.current === id
          if (wasForeground) foregroundIdRef.current = null
          runsRef.current.delete(id)
          const formatted = formatBashResult(r)
          dispatch({
            type: "BASH_RESULT",
            output: formatted,
            status: r.code === 0 ? "done" : "error",
            exitCode: r.code,
            id,
          })
          // Inject non-silent `!command` output into the next model turn.
          if (!silent && !r.aborted) {
            pendingContextRef.current = [
              ...pendingContextRef.current.slice(-4),
              {
                owner,
                note: formatBashContextNote({ command, output: formatted, exitCode: r.code }),
              },
            ]
          }
          // Offer AI diagnosis only for a foreground command that genuinely
          // failed — a user-initiated Ctrl+C (aborted) isn't a failure to debug.
          if (wasForeground && !r.aborted && r.code !== 0) {
            lastFailedBashRef.current = {
              owner,
              failure: { command, output: formatted, exitCode: r.code },
            }
            dispatch({
              type: "NOTICE",
              message: t("bash.failed", { code: r.code }),
            })
          }
        })
        .catch((err: unknown) => {
          if (foregroundIdRef.current === id) foregroundIdRef.current = null
          runsRef.current.delete(id)
          dispatch({
            type: "BASH_RESULT",
            output: err instanceof Error ? err.message : String(err),
            status: "error",
            id,
          })
        })
    },
    [runShell, cwd, owner, dispatch, t, backgroundForegroundBash, runInteractiveShell]
  )

  const hasForegroundRun = useCallback(() => currentForeground() !== null, [currentForeground])
  const sendInputToForeground = useCallback(
    (line: string) => {
      const run = currentForeground()?.run
      if (!run?.writeInput) return false
      run.writeInput(line.endsWith("\n") ? line : `${line}\n`)
      return true
    },
    [currentForeground]
  )
  const takeLastFailedBash = useCallback(() => {
    const last = lastFailedBashRef.current
    lastFailedBashRef.current = null
    return last && last.owner === ownerRef.current ? last.failure : null
  }, [])
  const takePendingBashContext = useCallback((): TakenBashContext => {
    const current = ownerRef.current
    // Notes of a conversation no longer on screen are dropped with it.
    const taken = pendingContextRef.current.filter((entry) => entry.owner === current)
    pendingContextRef.current = []
    return {
      notes: taken.map((entry) => entry.note),
      restore: () => {
        if (taken.length === 0) return
        pendingContextRef.current = [...taken, ...pendingContextRef.current].slice(-5)
      },
    }
  }, [])

  return {
    runBash,
    backgroundForegroundBash,
    killForegroundBash,
    killBash,
    foregroundBash,
    listBashRuns,
    hasForegroundRun,
    sendInputToForeground,
    takeLastFailedBash,
    takePendingBashContext,
  }
}
