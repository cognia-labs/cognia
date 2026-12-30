"use client"

/**
 * Wait for the next command in a live tab to finish, and report what it printed.
 *
 * Shared by the two callers that drive a dock tab programmatically and hand the
 * result to an agent or a workflow: `runInDockTab` (write, then wait) and the
 * Dock `wait_for_exit` tool (wait for whatever is already running). Both used
 * to answer `output` with the command line from the store's recent-commands
 * ring, which is metadata, not output: a downstream step reading stdout got
 * the text it had just sent.
 *
 * The output is read from the byte stream through `BaseTerminalSession.tapData`,
 * which observes without draining the early-data buffer the dock's xterm will
 * replay on mount, and is sliced on the OSC 633 `C`/`D` sequences by
 * `extractMarkedCommandOutput`. A wait that starts after the command did (the
 * `wait_for_exit` case) sees only what was printed from then on — the stream
 * cannot be read backwards — and says so through `fromStart: false`.
 */

import type { BaseTerminalSession } from "./base-session"
import type { SessionInfo } from "./types"
import {
  extractMarkedCommandOutput,
  hasCommandEndMarker,
  trailingCommandStart,
} from "./command-output"

/** How much decoded text a single wait keeps; the newest text wins. */
export const MAX_CAPTURED_CHARS = 512 * 1024
// osc633.rs accepts a 4096-byte body between the OSC 633 prefix and BEL or ST.
const MAX_OSC_633_BYTES = 6 + 4096 + 2

/**
 * How long to wait for the chunk carrying the `D` sequence after the
 * integration event. The current PTY sends marker bytes first. Older streams
 * can deliver integration events before their data.
 */
export const END_CHUNK_GRACE_MS = 150

export type CommandEndOutcome =
  | {
      kind: "ended"
      exitCode: number | null
      output: string
      /** The capture exceeded {@link MAX_CAPTURED_CHARS} or lacks a command boundary. */
      truncated: boolean
    }
  | { kind: "timeout"; awaitingCommandStart?: true }
  | { kind: "exited" }
  | { kind: "write_failed"; message: string }
  | { kind: "unsupported"; reason: string | null; started: boolean }

export function unsupportedOutcome(
  info: SessionInfo
): Extract<CommandEndOutcome, { kind: "unsupported" }> | null {
  const capabilities = info.integrationCapabilities
  // Older hosts omit capabilities; preserve their existing event-based wait.
  if (
    capabilities &&
    (capabilities.commandStatus === false || capabilities.degradedReason != null)
  ) {
    return { kind: "unsupported", reason: capabilities.degradedReason, started: false }
  }
  return null
}

export interface AwaitCommandEndOptions {
  timeoutMs: number
  signal?: AbortSignal
  /**
   * Runs after every listener is attached, so a write it performs cannot
   * produce output or a `command_end` the wait misses. Returning a rejected
   * promise settles the wait immediately with `{ kind: "write_failed" }`.
   */
  start?: () => void | Promise<void>
  /**
   * When true (for example a command submitted while another command is already
   * running in the same tab), ignore any `command_end` until a fresh
   * `command_start` arrives for this invocation.
   */
  requireCommandStart?: boolean
}

export function awaitCommandEnd(
  session: Pick<BaseTerminalSession, "info" | "tapData" | "onIntegration" | "onExit" | "onInfo">,
  options: AwaitCommandEndOptions
): Promise<CommandEndOutcome> {
  if (options.signal?.aborted) return Promise.reject(options.signal.reason)
  const unsupported = unsupportedOutcome(session.info)
  if (unsupported) return Promise.resolve(unsupported)
  return new Promise<CommandEndOutcome>((resolve, reject) => {
    const decoder = new TextDecoder()
    let raw = ""
    let truncated = false
    let ended: { exitCode: number | null } | null = null
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    let started = false
    let awaitingCommandStart = options.requireCommandStart === true
    const initialShellGeneration = session.info.shellGeneration

    const cleanups: Array<() => void> = []
    const finish = (outcome: CommandEndOutcome | "aborted") => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (graceTimer) clearTimeout(graceTimer)
      for (const cleanup of cleanups) {
        try {
          cleanup()
        } catch {
          /* listener already gone */
        }
      }
      if (outcome === "aborted") reject(options.signal?.reason)
      else resolve(outcome)
    }
    const finishEnded = () => {
      if (!ended) return
      raw += decoder.decode()
      const capture = extractMarkedCommandOutput(raw)
      finish({
        kind: "ended",
        exitCode: ended.exitCode,
        output: capture.output,
        truncated: truncated || capture.truncated,
      })
    }

    const timeoutTimer = setTimeout(() => {
      if (ended) finishEnded()
      else if (awaitingCommandStart) finish({ kind: "timeout", awaitingCommandStart: true })
      else finish({ kind: "timeout" })
    }, options.timeoutMs)

    cleanups.push(
      session.onInfo((info) => {
        // If SSH reconnect swapped the underlying shell process, this
        // waiter belongs to the dead shell and must never adopt events from the
        // replacement shell.
        if (
          initialShellGeneration !== undefined &&
          info.shellGeneration !== undefined &&
          info.shellGeneration !== initialShellGeneration
        ) {
          finish({ kind: "exited" })
          return
        }
        const unsupported = unsupportedOutcome(info)
        if (unsupported) finish({ ...unsupported, started })
      })
    )
    cleanups.push(
      session.tapData((bytes) => {
        if (awaitingCommandStart) {
          const tail = decoder.decode(bytes.subarray(-MAX_OSC_633_BYTES), { stream: true })
          raw = (raw + tail).slice(-MAX_OSC_633_BYTES)
          return
        }
        raw += decoder.decode(bytes, { stream: true })
        if (raw.length > MAX_CAPTURED_CHARS) {
          raw = raw.slice(raw.length - MAX_CAPTURED_CHARS)
          truncated = true
        }
        if (ended && hasCommandEndMarker(raw)) finishEnded()
      })
    )
    cleanups.push(
      session.onIntegration((event) => {
        if (event.kind === "command_start" && !ended) {
          if (!awaitingCommandStart && !hasCommandEndMarker(raw)) return
          raw = trailingCommandStart(raw + decoder.decode())
          awaitingCommandStart = false
          truncated = false
          return
        }
        if (event.kind !== "command_end" || ended || awaitingCommandStart) return
        ended = { exitCode: event.exit_code ?? null }
        if (hasCommandEndMarker(raw)) {
          finishEnded()
          return
        }
        graceTimer = setTimeout(finishEnded, END_CHUNK_GRACE_MS)
      })
    )
    cleanups.push(
      session.onExit(() => {
        // The shell died before reporting the command: there is no exit code
        // to give, and waiting out the timeout would only delay the caller.
        if (ended) finishEnded()
        else finish({ kind: "exited" })
      })
    )

    if (options.signal) {
      const abort = () => finish("aborted")
      options.signal.addEventListener("abort", abort, { once: true })
      cleanups.push(() => options.signal?.removeEventListener("abort", abort))
      if (options.signal.aborted) return abort()
    }

    if (options.start) {
      // A synchronous snapshot from inside start must also be reported as sent.
      started = true
      try {
        const result = options.start()
        if (result && typeof (result as PromiseLike<void>).then === "function") {
          void Promise.resolve(result).catch((error) => {
            finish({
              kind: "write_failed",
              message: error instanceof Error ? error.message : String(error),
            })
          })
        }
      } catch (error) {
        finish({
          kind: "write_failed",
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
  })
}
