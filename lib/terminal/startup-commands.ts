/**
 * Startup command runner for terminal profiles.
 *
 * After a session connects and the shell is ready, this module sends the
 * profile's `startupCommands` sequentially. It uses OSC 633 prompt_start
 * as the gate between commands when shell integration is available;
 * otherwise falls back to a delay-based approach.
 *
 * Pure logic — works against the session abstraction without React or store
 * dependencies.
 */

import type { BaseTerminalSession } from "./base-session"

/** Minimum delay between commands when no shell integration is present. */
export const STARTUP_COMMAND_DELAY_MS = 250

/** Maximum time to wait for a prompt between startup commands. */
export const STARTUP_COMMAND_TIMEOUT_MS = 5000

export interface StartupCommandRunner {
  /** Cancel any pending commands in the queue. */
  cancel: () => void
}

export interface StartupCommandSession {
  /** Write data (command + \r) to the PTY. */
  write: (data: string) => void | Promise<void>
  /**
   * Register a one-time listener for the next prompt (OSC 633 A).
   * Returns an unsubscribe function. Returns `null` if shell integration
   * is not available (triggers fallback to delay-based approach).
   */
  onNextPrompt?: (cb: () => void) => (() => void) | null
}

/**
 * Execute startup commands sequentially. Returns a handle with a `cancel`
 * method so the session can abort on close/disconnect.
 */
export interface StartupCommandOptions {
  /** Wait for an initial prompt_start before writing commands[0] (A21). */
  waitForInitialPrompt?: boolean
  /** Abort remaining commands when a wait times out instead of typing into a foreground program (A21). */
  abortOnTimeout?: boolean
  /** Abort if the shell is currently running a foreground command (A21). */
  isShellBusy?: () => boolean
}

export function runStartupCommands(
  session: StartupCommandSession,
  commands: readonly string[],
  options: StartupCommandOptions = {}
): StartupCommandRunner {
  let cancelled = false
  let currentTimeout: ReturnType<typeof setTimeout> | null = null
  let currentUnsub: (() => void) | null = null

  async function execute() {
    if (options.waitForInitialPrompt && session.onNextPrompt && commands.length > 0) {
      const initialReady = await waitForReady(!options.abortOnTimeout)
      if (!initialReady || cancelled) return
    }
    for (let i = 0; i < commands.length; i++) {
      if (cancelled || options.isShellBusy?.()) break
      try {
        const result = session.write(commands[i]! + "\r")
        if (result && typeof (result as PromiseLike<void>).then === "function") {
          await result
        }
      } catch {
        break
      }

      if (i < commands.length - 1) {
        const ready = await waitForReady(!options.abortOnTimeout)
        if (!ready) break
      }
    }
  }

  function waitForReady(proceedOnTimeout: boolean): Promise<boolean> {
    return new Promise((resolve) => {
      if (cancelled) {
        resolve(false)
        return
      }

      if (session.onNextPrompt) {
        const unsub = session.onNextPrompt(() => {
          if (currentTimeout) {
            clearTimeout(currentTimeout)
            currentTimeout = null
          }
          currentUnsub = null
          resolve(true)
        })

        if (unsub) {
          currentUnsub = unsub
          currentTimeout = setTimeout(() => {
            currentTimeout = null
            if (currentUnsub) {
              currentUnsub()
              currentUnsub = null
            }
            resolve(proceedOnTimeout)
          }, STARTUP_COMMAND_TIMEOUT_MS)
          return
        }
      }

      currentTimeout = setTimeout(() => {
        currentTimeout = null
        resolve(true)
      }, STARTUP_COMMAND_DELAY_MS)
    })
  }

  // Start execution.
  execute()

  return {
    cancel: () => {
      cancelled = true
      if (currentTimeout) {
        clearTimeout(currentTimeout)
        currentTimeout = null
      }
      if (currentUnsub) {
        currentUnsub()
        currentUnsub = null
      }
    },
  }
}

/**
 * Wire a freshly spawned session to run its profile's `startupCommands`,
 * gating between commands on OSC 633 `prompt_start` when available and
 * cancelling automatically if the session exits early (T16).
 */
export function attachProfileStartupCommands(
  session: BaseTerminalSession,
  commands: readonly string[] | undefined
): StartupCommandRunner | null {
  if (!commands || commands.length === 0) return null
  const hasOsc633 = session.info.integrationCapabilities
    ? session.info.integrationCapabilities.osc633
    : true
  // A21: if a fast shell already emitted its initial `prompt_start` before
  // `attachProfileStartupCommands` subscribed, don't wait 5s for another one.
  const alreadyAtPrompt = Boolean((session as { isAtPrompt?: boolean }).isAtPrompt)
  let shellBusy = Boolean(
    (session as { hasSeenPromptStart?: boolean; isAtPrompt?: boolean }).hasSeenPromptStart &&
    !(session as { isAtPrompt?: boolean }).isAtPrompt
  )
  const offBusy = session.onIntegration((event) => {
    if (event.kind === "command_start") shellBusy = true
    else if (event.kind === "command_end" || event.kind === "prompt_start") shellBusy = false
  })
  const runner = runStartupCommands(
    {
      write: (data) => session.write(data),
      onNextPrompt: hasOsc633
        ? (cb) => {
            const off = session.onIntegration((event) => {
              if (event.kind === "prompt_start") {
                off()
                cb()
              }
            })
            return off
          }
        : undefined,
    },
    commands,
    {
      waitForInitialPrompt: hasOsc633 && !alreadyAtPrompt,
      abortOnTimeout: hasOsc633,
      isShellBusy: () => shellBusy,
    }
  )
  const cleanup = () => {
    runner.cancel()
    offBusy()
    offExit()
  }
  const offExit = session.onExit(cleanup)
  return { cancel: cleanup }
}
