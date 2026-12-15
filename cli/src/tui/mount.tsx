/**
 * Mounts the Ink TUI for `cognia-agent chat`. The ink `render` is injectable so
 * the wiring is unit-testable without a real terminal.
 */
import os from "node:os"
import React from "react"
import { render as inkRender } from "ink"

import {
  recordRenderDuration,
  resetRenderDiagnostics,
  startTerminalDiagnostics,
} from "./runtime/render-diagnostics"
import { App } from "./components/App"
import { cleanupClipboardTempFiles, hasClipboardImage } from "./clipboard-image"
import { detectGraphics, kittyDeleteAllImages } from "./format/terminal-graphics"
import { createGraphicsTokenRegistry } from "./render/graphics-sink"
import { AppErrorBoundary } from "./components/AppErrorBoundary"
import { defaultCrashLogger } from "./crash-log"
import { installProcessCrashGuards, type CrashFaultCallback } from "./process-guards"
import { createTransientTranscriptFs } from "../agent/transcript"
import {
  SIGNAL_FLUSH_TIMEOUT_MS,
  flushWithin,
  installTuiExitSignals,
  type SignalProcess,
} from "./exit-signals"
import { disposeOpenCliDb } from "../db/bootstrap"
import { installCliSidecarTransport } from "../runtime/shared-sidecar"
import { loadHistory } from "./input/history-store"
import { TuiInputProvider } from "./input/input-router"
import { mintSessionId } from "../agent/run"
import { createExternalAgentSession } from "../agent/external-agent-session"
import { withModeModel } from "../config/active-model"
import { selectedModeModel } from "../config/agent-mode"
import { resolveHome } from "../config/load"
import { isTrusted } from "../config/trusted-folders"
import { resolveLayoutMode, readLayoutCapability } from "./layout-mode"
import {
  enterAltScreen,
  exitAltScreen,
  applyMouseMode,
  resetMouse,
  enableBracketedPaste,
  disableBracketedPaste,
  enableFocusReporting,
  disableFocusReporting,
} from "./screen"
export { enableBracketedPaste, disableBracketedPaste } from "./screen"
import { resetTerminalTitle } from "./terminal-title"
import { createFrameBuffer } from "./selection/frame-buffer"
import {
  DEFAULT_MOUSE_MODE,
  DEFAULT_SELECTION_MODE,
  resolveCliLoggingConfig,
} from "../config/schema"
import type { CreateSession } from "./hooks/useAgentSession"
import type { ResolvedConfig } from "../config/schema"
import { INK_MAX_FPS } from "./state/stream-batcher"

export interface RenderTuiDeps {
  config: ResolvedConfig
  createSession?: CreateSession
  /** Factory for external-agent sessions. The App picks between this and
   * `createSession` from the live `agentBackend`, so `/backend` can switch
   * without restarting the command. */
  createExternalSession?: React.ComponentProps<typeof App>["createExternalSession"]
  pushHandoff?: (sessionId: string) => boolean | Promise<boolean>
  sessionId?: string
  render?: typeof inkRender
  /** Slash command to run once on mount (launch flags: `--continue`/`--resume`). */
  initialCommand?: string
  /** Initial prompt from positional args (`cognia-agent chat "fix bug"`, P01). */
  initialPrompt?: string
  /** Incognito mode (`--no-session`): no transcript/history/db persistence (P01). */
  noSession?: boolean
  /** Launch-only mode overlay (for example `--bypass`) that must not be persisted. */
  sessionOnlyPermissionMode?: ResolvedConfig["permissionMode"]
  /** Persist and release the CLI database on exit. Defaults to {@link disposeOpenCliDb}. */
  flushDb?: () => Promise<void>
  /** Signal source for the exit handlers (tests inject a fake process). */
  signalProcess?: SignalProcess
}

export async function renderTui(deps: RenderTuiDeps): Promise<number> {
  const sessionId = deps.sessionId ?? mintSessionId()
  const render = deps.render ?? inkRender
  // Show the startup trust gate the first time the CLI runs in this folder; skip
  // it once the folder has been confirmed (persisted in ~/.cognia).
  const home = resolveHome(process.env, os.homedir())
  const trusted = isTrusted(home, deps.config.cwd)
  // Crash resilience: log render throws (via the error boundary below) and
  // async faults (uncaughtException / unhandledRejection) to ~/.cognia/logs, and
  // keep the TUI alive on a stray rejection instead of letting Node tear it down
  // and smear the terminal. Guards are removed in the `finally` restore below.
  const crashLogger = defaultCrashLogger(
    home,
    resolveCliLoggingConfig(deps.config.logging).crashLogMaxKb * 1024
  )
  let uiFaultSink: CrashFaultCallback | null = null
  const uninstallCrashGuards = installProcessCrashGuards(crashLogger, process, {
    onFault: (source, error) => uiFaultSink?.(source, error),
  })
  let activeSessionId: string | undefined = sessionId
  const graphicsTokens = createGraphicsTokenRegistry()
  const terminal = {
    bracketedPaste: false,
    fullscreen: false,
    title: false,
    kitty: false,
    focus: false,
  }
  const restoreTerminal = () => {
    graphicsTokens.clear()
    if (process.stdout.isTTY && detectGraphics(process.env) === "kitty") {
      try {
        process.stdout.write(kittyDeleteAllImages(process.env))
      } catch {
        // Ignore teardown write errors on closed stdout.
      }
    }
    if (terminal.focus) disableFocusReporting()
    // Ink 7's `kittyKeyboard: { mode: "auto" }` owns Kitty push/pop lifecycle;
    // avoid manually emitting an extra `\x1b[<u` on non-Kitty terminals.
    if (terminal.bracketedPaste) disableBracketedPaste()
    if (terminal.title) resetTerminalTitle()
    if (terminal.fullscreen) {
      resetMouse()
      exitAltScreen()
    }
    terminal.bracketedPaste =
      terminal.fullscreen =
      terminal.title =
      terminal.kitty =
      terminal.focus =
        false
  }
  let uninstallExitSignals = () => {}
  let stopTerminalDiagnostics = () => {}
  let signalExit: number | undefined
  try {
    // Pin the displayed model to the one the agent will actually run with, so the
    // banner/footer/`/model` list are in sync from the very first frame — not just
    // after the user switches providers once (which is what used to set it).
    //
    // Backend-aware on purpose: `config.model` means "the model we explicitly asked
    // this agent to use". For an external backend that is only ever a model the
    // user picked for that backend — never the built-in provider's catalog default,
    // which would otherwise be both displayed as, and *sent to*, the external agent
    // as the model it runs with. Undefined here correctly means "send no model",
    // leaving Codex on its own `~/.codex/config.toml`.
    const config = withModeModel(
      deps.config,
      await selectedModeModel(deps.config.agentMode, { cwd: deps.config.cwd, home })
    )
    // Seed composer history from disk unless `--no-session` incognito mode is on (P01).
    const initialHistory = deps.noSession ? [] : loadHistory(home)
    const transientFs = deps.noSession ? createTransientTranscriptFs() : undefined
    enableBracketedPaste()
    terminal.bracketedPaste = true
    enableFocusReporting()
    terminal.focus = true
    // Enter the alternate screen buffer BEFORE the first paint when the effective
    // layout is fullscreen, so the opening frame draws on the cleared alt buffer
    // instead of flashing on the normal buffer first (the App's own effect also
    // manages this for live `/layout` toggles — the escapes are idempotent). The
    // `finally` below restores the terminal on every exit path as a safety net in
    // case React's unmount cleanup is skipped on a hard signal.
    const fullscreen =
      !config.screenReader &&
      resolveLayoutMode(config.layout, readLayoutCapability()) === "fullscreen"
    // In-app drag-to-select needs to know what is on screen, so Ink renders
    // through a tap that remembers each committed frame. Created unconditionally
    // (it is a transparent passthrough) so `/select` can be switched on mid-session
    // without a restart; the App only wires it up in the fullscreen layout.
    // Times each frame write and the key-to-echo delay for `/doctor` (G06).
    const terminalDiagnostics = startTerminalDiagnostics(process.stdout)
    stopTerminalDiagnostics = terminalDiagnostics.stop
    const frames = createFrameBuffer(terminalDiagnostics.stdout, {
      rewriteOutput: graphicsTokens.rewrite,
      sanitizeCapture: graphicsTokens.stripSentinels,
    })
    if (fullscreen) {
      // Apply the configured mouse model before the first paint. `scroll` (the
      // default) captures the wheel; `select` leaves the mouse to the terminal and
      // disables alternate-scroll. Button-event tracking rides along when in-app
      // selection is on, so a drag is reported from the very first frame. The
      // App's effect also manages this for live `/mouse` / `/select` / `/layout`
      // toggles; the `finally` below is the hard-exit safety net.
      enterAltScreen()
      terminal.fullscreen = true
      applyMouseMode(config.mouse ?? DEFAULT_MOUSE_MODE, process.stdout, {
        drag: (config.selection ?? DEFAULT_SELECTION_MODE) !== "off",
      })
    }
    let sessionCleanup = Promise.resolve()
    resetRenderDiagnostics()
    // Listeners the TUI registers as it mounts must hear the sidecar the first
    // turn starts, so the process transport is the shared one from the outset.
    installCliSidecarTransport()
    // The App sets the window title once it mounts.
    terminal.title = config.terminalTitle !== false
    terminal.kitty = Boolean(process.stdout.isTTY)
    const instance = render(
      <TuiInputProvider>
        <AppErrorBoundary
          locale={config.locale}
          getSessionId={() => (deps.noSession ? undefined : activeSessionId)}
          onCrash={(err, stack) => crashLogger("render", err, stack)}
        >
          <App
            config={config}
            sessionId={sessionId}
            onSessionIdChange={(id) => {
              activeSessionId = id
            }}
            onRegisterFaultSink={(sink) => {
              uiFaultSink = sink
            }}
            onShutdown={(cleanup) => {
              sessionCleanup = cleanup
            }}
            createSession={deps.createSession}
            {...(deps.createExternalSession
              ? { createExternalSession: deps.createExternalSession }
              : { createExternalSession: createExternalAgentSession })}
            pushHandoff={deps.pushHandoff}
            trusted={trusted}
            initialHistory={initialHistory}
            initialCommand={deps.initialCommand}
            {...(deps.initialPrompt ? { initialPrompt: deps.initialPrompt } : {})}
            {...(transientFs ? { transcriptFs: transientFs, ephemeral: true } : {})}
            {...(deps.noSession ? { persistHistory: () => {}, persistDb: () => {} } : {})}
            sessionOnlyPermissionMode={deps.sessionOnlyPermissionMode}
            probeClipboardImage={() => hasClipboardImage()}
            altScreenPreEntered={fullscreen}
            frames={frames}
            graphicsTokens={graphicsTokens}
          />
        </AppErrorBoundary>
      </TuiInputProvider>,
      {
        exitOnCtrlC: false,
        stdout: frames.stdout,
        // FrameBuffer now tracks row-level incremental updates (P03), so Ink 7
        // incremental rendering can stay enabled for lower SSH/tmux bandwidth.
        incrementalRendering: true,
        // Streamed deltas are batched to 30 commits/s, so this cap only lets
        // keystrokes draw at once instead of waiting out a streaming frame.
        maxFps: INK_MAX_FPS,
        kittyKeyboard: { mode: "auto", flags: ["disambiguateEscapeCodes"] },
        onRender: ({ renderTime }) => recordRenderDuration(renderTime),
        isScreenReaderEnabled: config.screenReader ?? false,
      }
    )
    const flushDb = deps.noSession ? async () => {} : (deps.flushDb ?? disposeOpenCliDb)
    const onFlushError = (error: unknown) => crashLogger("database-flush", error)
    let finalFlush: Promise<void> | undefined
    const finalize = () =>
      (finalFlush ??= (async () => {
        await sessionCleanup
        // An incomplete/background run can lazily initialize the renderer scheduler.
        // Its task and prewarm timers belong to this CLI process, not Ink's tree.
        // Stop them before persisting their final state; unmount alone leaves them alive.
        const { stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
        stopTaskScheduler()
        await flushDb()
      })())
    // A killed TUI (SIGTERM, SIGHUP, an external SIGINT) puts the terminal back
    // and persists the database before it goes, instead of dropping whatever
    // the debounce still held.
    uninstallExitSignals = installTuiExitSignals({
      flush: finalize,
      restore: (exitCode) => {
        signalExit = exitCode
        instance.unmount()
        restoreTerminal()
      },
      onFlushError,
      ...(deps.signalProcess ? { proc: deps.signalProcess } : {}),
    })
    try {
      await instance.waitUntilExit()
    } finally {
      // Every exit waits for the last write, including one Ink reports as an
      // error: the debounce timer is not a promise that the process will still
      // be alive when it fires.
      await flushWithin(finalize, SIGNAL_FLUSH_TIMEOUT_MS).catch(onFlushError)
    }
  } finally {
    uiFaultSink = null
    uninstallExitSignals()
    stopTerminalDiagnostics()
    uninstallCrashGuards()
    cleanupClipboardTempFiles()
    restoreTerminal()
  }
  // A signal exit reports its own status, so the caller cannot end the process
  // as a success while the signal handler is still finishing its flush.
  return signalExit ?? 0
}
