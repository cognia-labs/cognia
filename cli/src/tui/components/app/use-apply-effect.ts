import { hooksList } from "../../runtime/hooks-controller"
import { useCallback, useEffect, useLayoutEffect, useRef } from "react"
import fs from "node:fs"
import nodePath from "node:path"
import type { Dispatch } from "react"

import { createForm } from "../../state/form"
import { createCliLifecycleFirer } from "../../runtime/lifecycle-firer"
import { computeAddDir } from "../../runtime/add-dir"
import { buildBashAnalysisPrompt } from "../../commands/bash-shellout"
import { REWIND_SUBCOMMAND } from "../../commands/parity-commands"
import { buildReviewPrompt } from "../../commands/review-command"
import { detectEditor, editorInfo, type openInEditor } from "../../runtime/editor"
import { loadGitDiff } from "../../runtime/git-diff"
import { applyMouseMode, type ScreenStream } from "../../screen"
import { runRuntimeRequest } from "../../runtime"
import { loadAgentMode } from "../../../config/agent-mode"
import { buildAgentModeSessionUpdate } from "@/lib/agent/mode-session-update"
import { CliDbSnapshotError } from "../../../db/bootstrap"
import { primeCliPromptContext } from "../../../agent/prompt-overrides"
import { VERSION } from "../../../version"
import {
  setConfigValue,
  setAdditionalRoots,
  setCustomTheme,
  setKeybindings,
} from "../../../config/mutate"
import {
  DEFAULT_SANDBOX_CONFIG,
  applyConfigFieldMutation,
  applyMascotPatch,
  applySandboxToggle,
  applySettingsFieldUpdate,
  applyStatusBarPatch,
} from "../../runtime/config-mutations"
import { sandboxPlatformNotice } from "../../runtime/sandbox-notice"
import { errorMessage } from "../../runtime/shared"
import { expandTilde } from "../../fs-helpers"
import { planRefinePrompt } from "../../runtime/plan"
import type { McpProbeCache } from "../../runtime/mcp-cache"
import { clipboardFailureMessage, type CopyResult } from "../../clipboard"
import type { runGoalStreaming } from "../../runtime/goal-run"
import type { runLoopStreaming, LoopContinuation } from "../../runtime/loop-run"
import type { runFixStreaming } from "../../runtime/fix-run"
import type { CommandEffect } from "../../commands/types"
import type { TuiState, TuiAction } from "../../state/types"
import {
  effectivePermissionMode,
  supportsFeature,
  unsupportedFeatureMessage,
} from "../../runtime/backend-capabilities"
import { createCliTranslator } from "../../i18n"
import { planPermissionModeSwitch } from "../../runtime/permission-mode-switch"
import { requiresAcknowledgement } from "../../state/permission-mode-meta"
import type { AgentSessionApi } from "../../hooks/useAgentSession"
import type { TranscriptCursor } from "../../hooks/useTranscriptCursor"
import type { BashFailure } from "./use-bash-shellout"
import type { ShellResult, RunShellOpts } from "../../../agent/run-shell"
import {
  DEFAULT_MOUSE_MODE,
  DEFAULT_SELECTION_MODE,
  type ResolvedConfig,
  type ResolvedNotices,
  type StatusBarConfig,
  type MascotConfig,
  type EditorConfig,
  type SelectionMode,
} from "../../../config/schema"
import type { SelectionController } from "../../selection/selection-controller"

/**
 * The `/mcp` actions that change the RESOLVED send options (the server set fed to
 * the SDK, or the disabled-tool overlay unioned into `disallowedTools`). Only
 * these justify an `agent.invalidate()` — every other `/mcp` action is read-only
 * (panel/list/show/tools/resources/prompts/reconnect/auth/logout/presets) and
 * must leave the live session's cached options (and its MCP connections) intact.
 */
const MCP_OPTION_MUTATING_ACTIONS = new Set(["add", "remove", "toggle", "enable", "disable"])

/** The `cliUiEffects` key of each `/select` mode's one-line notice after a switch. */
const SELECTION_NOTICES: Record<SelectionMode, string> = {
  off: "selection.off",
  manual: "selection.manual",
  "auto-copy": "selection.autoCopy",
}

export interface ApplyEffectDeps {
  agent: AgentSessionApi
  getBackendAgentId?: () => string | undefined
  dispatch: Dispatch<TuiAction>
  state: TuiState
  home: string
  osHome: string
  /** The session's transcript store (in memory for an incognito chat). */
  transcriptFs?: import("../../../agent/transcript").TranscriptFs
  mintId: () => string
  clearScreen: () => void
  scrollReset: () => void
  cursor: TranscriptCursor
  copyClipboard: (text: string) => Promise<CopyResult>
  notices: ResolvedNotices
  pushHandoff?: (sessionId: string) => boolean | Promise<boolean>
  attachHost?: (options: {
    targetId: string
    sessionId?: string
    accountId?: string
  }) => Promise<string>
  detachHost?: () => Promise<string>
  hostSyncStatus?: () => Promise<string>
  openSessions: () => void
  sidebar?: (action: Extract<CommandEffect, { kind: "sidebar" }>["action"]) => void
  /** Open the `/model` switcher — backend-aware, so it may query the external
   * agent for its own catalog before the overlay can be built. */
  openModelPicker: () => void
  /** Open the `/think` slider — on an external backend it first reads the live
   * session's thinking ladder, since each model publishes its own rungs. */
  openEffortPicker: () => void
  resumeMostRecent: () => void
  /** Resume a specific past session by id (`/resume <id>`); the App validates
   * the id against the session store and notices when it's unknown. */
  resumeSession: (id: string) => void
  runBash: (command: string) => void
  /** Kill a live `!command` run by cell id (`/bashes kill`). */
  killBash: (id: string) => boolean
  /** Re-foreground a backgrounded `!command` run (`/bashes fg`). */
  foregroundBash: (id: string) => boolean
  takeLastFailedBash: () => BashFailure | null
  persistStatusBar: (home: string, patch: StatusBarConfig) => void
  persistMascot: (home: string, patch: MascotConfig) => void
  persistEditor: (home: string, patch: EditorConfig) => void
  suspendTerminal?: (callback: () => Promise<void>) => Promise<void>
  openInEditorFn: typeof openInEditor
  runShell: (command: string, opts: RunShellOpts) => Promise<ShellResult>
  persist: (key: string, value: string) => boolean
  persistDb: () => void
  fullscreen: boolean
  screen: ScreenStream
  /** The live in-app selection, when the frame buffer is available. `/select`
   * drops any painted highlight through it before switching modes. */
  selectionRef: { current: SelectionController | null }
  startGoalRun: typeof runGoalStreaming
  startLoopRun: typeof runLoopStreaming
  startFixRun: typeof runFixStreaming
  syncAndRefreshModelOverlay: () => void
  takeSteer: () => string | null | Promise<string | null>
  /** Deliver follow-ups queued while a goal/loop run held the conversation. */
  drainFollowUps: () => void
  doExit: () => void
  trackRuntimeWork?: (work: Promise<unknown>) => void
  /** Switch the session working directory (owned by App: trusts the folder,
   * dispatches `SET_CWD`, and re-resolves SendOptions). The effect handler
   * validates the path before calling this. */
  changeCwd: (dir: string) => void | Promise<void>
  /** Reclaim the live external-agent process (App-owned `connectionRef`). Called
   * on a `/backend` switch to the built-in agent, where nothing reconnects, so
   * the old external process would otherwise leak until exit. Reconnects retire
   * the previous lifecycle before starting the new one. */
  reclaimBackend: () => void
  /** Mark an external `/backend` switch as pending persistence & notice until
   * connect succeeds, or pass `null` to clear any pending switch. */
  markBackendSwitchPending?: (pending: { previous: string; backend: string } | null) => void
  /** Arm/clear the shared runtime-abort controller (a ref owned by App). Passed
   * as accessors rather than the raw ref so the hook never mutates a prop. */
  setRuntimeAbort: (controller: AbortController | null) => void
  getRuntimeAbort: () => AbortController | null
  /** Shared MCP probe cache (App-owned) — threaded to the runtime so command-path
   * `/mcp` mutators keep it coherent with the panel. */
  mcpProbeCache: McpProbeCache
  /** Mode injected by a session-only CLI flag such as `--bypass`. */
  sessionOnlyPermissionMode?: ResolvedConfig["permissionMode"]
  loadGitDiffFn?: typeof loadGitDiff
  /** Reload custom commands + mention caches (`/reload`, P43/P45). */
  reloadCaches?: () => Promise<number>
  /** Rename the current session (`/rename <title>`, P45). */
  renameSession?: (title: string) => void
}

type DrivenEffect = Extract<CommandEffect, { kind: "goalRun" | "loop" }>
interface DrivenJob {
  effect: DrivenEffect
  sessionId: string
  controller: AbortController
  pending: Promise<void>
  settled: boolean
  disposition: "running" | "paused" | "resuming" | "stopped"
  continuation: LoopContinuation
}

/**
 * Interpret a pure {@link CommandEffect} produced by the dispatcher. The only
 * place the slash commands' side effects happen — keeps every handler
 * unit-testable. Lifted out of {@link App}; the memoization deps array is
 * preserved exactly so `runCommandLine`/`activateSettings` keep their identity.
 */
export function useApplyEffect(deps: ApplyEffectDeps): (effect: CommandEffect) => void {
  const {
    agent,
    getBackendAgentId,
    dispatch,
    state,
    home,
    osHome,
    transcriptFs,
    mintId,
    clearScreen,
    scrollReset,
    cursor,
    copyClipboard,
    notices,
    pushHandoff,
    attachHost,
    detachHost,
    hostSyncStatus,
    openSessions,
    sidebar,
    openModelPicker,
    openEffortPicker,
    resumeMostRecent,
    resumeSession,
    runBash,
    killBash,
    foregroundBash,
    takeLastFailedBash,
    persistStatusBar,
    persistMascot,
    persistEditor,
    openInEditorFn,
    suspendTerminal,
    persist,
    persistDb,
    fullscreen,
    screen,
    selectionRef,
    startGoalRun,
    startLoopRun,
    startFixRun,
    syncAndRefreshModelOverlay,
    takeSteer,
    drainFollowUps,
    doExit,
    trackRuntimeWork,
    changeCwd,
    reclaimBackend,
    markBackendSwitchPending,
    setRuntimeAbort,
    getRuntimeAbort,
    mcpProbeCache,
    sessionOnlyPermissionMode,
    reloadCaches,
    renameSession,
    loadGitDiffFn = loadGitDiff,
  } = deps
  const drivenJob = useRef<DrivenJob | null>(null)
  const diffRequest = useRef(0)
  const diffScan = useRef<AbortController | null>(null)
  const showingDiff = state.overlay.kind === "gitDiff"
  useEffect(() => {
    if (showingDiff) return () => diffScan.current?.abort()
  }, [showingDiff, state.sessionId, state.config.cwd])
  const modeRequest = useRef(0)
  // Keep latest `state` in a commit-phase ref so `applyEffect` keeps a stable
  // callback identity across streaming tokens, tool updates, and usage ticks
  // while staying fresh for every child `useEffect` and input handler.
  const stateRef = useRef(state)
  useLayoutEffect(() => {
    stateRef.current = state
  }, [state])
  useEffect(
    () => () => {
      modeRequest.current++
    },
    [state.sessionId, state.config.cwd]
  )
  useEffect(
    () => () => {
      const job = drivenJob.current
      if (job?.sessionId === state.sessionId) {
        job.controller.abort("pause")
        drivenJob.current = null
      }
    },
    [state.sessionId]
  )
  return useCallback(
    (effect: CommandEffect) => {
      const state = stateRef.current
      const notice = (message: string) => dispatch({ type: "NOTICE", message })
      const t = createCliTranslator(state.config.locale, "cliUiEffects")
      const launchDriven = (
        next: DrivenEffect,
        resume = false,
        continuation: LoopContinuation = {}
      ) => {
        const current = drivenJob.current
        if (current || (getRuntimeAbort() && !getRuntimeAbort()!.signal.aborted)) {
          notice(t("runExists"))
          return
        }
        const controller = new AbortController()
        const job: DrivenJob = {
          effect: next,
          sessionId: state.sessionId,
          controller,
          pending: Promise.resolve(),
          settled: false,
          disposition: "running",
          continuation,
        }
        drivenJob.current = job
        setRuntimeAbort(controller)
        const onAbort = () => {
          if (drivenJob.current === job) agent.abort()
        }
        controller.signal.addEventListener("abort", onAbort, { once: true })
        const emit: Dispatch<TuiAction> = (action) => {
          if (drivenJob.current === job) {
            if (
              action.type === "ACTIVITY_END" &&
              action.status === "error" &&
              job.disposition === "running"
            ) {
              job.disposition = "paused"
            }
            dispatch(action)
          }
        }
        const common = {
          send: async (prompt: string) => {
            const result = await agent.send(prompt)
            if (
              state.attached &&
              result &&
              (!result.text.trim() ||
                result.usage?.incomplete ||
                result.usage?.inputTokens === undefined ||
                result.usage.outputTokens === undefined)
            )
              throw new Error(
                createCliTranslator(state.config.locale, "cliHostState")("incompleteResult")
              )
            return result
          },
          dispatch: emit,
          sessionId: state.sessionId,
          config: state.config,
          signal: controller.signal,
          takeSteer,
        }
        job.pending = (async () => {
          if (next.kind === "goalRun") {
            await startGoalRun(next.objective, {
              ...common,
              abortTurn: () => {
                if (drivenJob.current === job) agent.abort()
              },
              resume,
              firer: createCliLifecycleFirer({ home, osHome, cwd: state.config.cwd }),
            })
          } else {
            await startLoopRun({
              ...next,
              ...common,
              continuation,
              ...(resume ? { action: "resume" as const } : {}),
            })
          }
        })()
          .catch((error: unknown) => {
            emit({
              type: "ACTIVITY_END",
              status: "error",
              summary: t("runFailed", { error: errorMessage(error) }),
            })
          })
          .finally(() => {
            job.settled = true
            controller.signal.removeEventListener("abort", onAbort)
            if (getRuntimeAbort() === controller) setRuntimeAbort(null)
            let finished = false
            if (drivenJob.current === job && job.disposition === "running") {
              if (controller.signal.aborted) job.disposition = "paused"
              else {
                drivenJob.current = null
                finished = true
              }
            }
            persistDb()
            // The run handed the conversation back: lines typed during its last
            // turn go out now, in typing order (A08). A paused, failed or
            // stopped run keeps them queued for its resume or the next message.
            if (finished) drainFollowUps()
          })
      }
      const controlDriven = async (
        kind: "goalRun" | "loop",
        action: "pause" | "resume" | "stop"
      ) => {
        const job = drivenJob.current
        if (!job || job.sessionId !== state.sessionId || job.effect.kind !== kind) {
          if (kind === "goalRun" && action === "resume" && !job) {
            launchDriven({ kind: "goalRun", objective: "" }, true)
          } else {
            notice(
              t(
                action === "resume"
                  ? kind === "loop"
                    ? "noPausedLoop"
                    : "noPausedGoal"
                  : kind === "loop"
                    ? "noActiveLoop"
                    : "noActiveGoal"
              )
            )
          }
          return
        }
        if (action === "resume") {
          if (
            job.disposition !== "paused" &&
            !(job.disposition === "running" && job.controller.signal.aborted)
          ) {
            notice(t("runNotPaused"))
            return
          }
          job.disposition = "resuming"
          await job.pending
          if (drivenJob.current !== job || job.disposition !== "resuming") return
          const other = getRuntimeAbort()
          if (other && other !== job.controller && !other.signal.aborted) {
            job.disposition = "paused"
            notice(t("otherForeground"))
            return
          }
          drivenJob.current = null
          launchDriven(job.effect, true, job.continuation)
          return
        }
        if (action === "pause" && job.disposition !== "running") {
          notice(t("runChanging"))
          return
        }
        if (job.disposition === "stopped") {
          notice(t("runStopping"))
          return
        }
        job.disposition = action === "pause" ? "paused" : "stopped"
        const needsPersistedStop =
          action === "stop" && (job.controller.signal.aborted || job.settled)
        job.controller.abort(action)
        await job.pending
        if (drivenJob.current !== job) return
        try {
          if (needsPersistedStop) {
            if (job.effect.kind === "loop") {
              await startLoopRun({
                ...job.effect,
                continuation: job.continuation,
                action: "stop",
                send: agent.send,
                dispatch,
                sessionId: state.sessionId,
                config: state.config,
                signal: new AbortController().signal,
              })
            } else {
              await runRuntimeRequest(
                { feature: "goal", action: "stop" },
                {
                  dispatch,
                  sessionId: state.sessionId,
                  config: state.config,
                  signal: new AbortController().signal,
                  home,
                  osHome,
                  roots: [state.config.cwd, home],
                  version: VERSION,
                }
              )
            }
          }
        } catch (error) {
          if (drivenJob.current === job) job.disposition = "paused"
          throw error
        }
        if (drivenJob.current !== job) return
        if (action === "stop" && drivenJob.current === job) drivenJob.current = null
        notice(
          t(
            kind === "loop"
              ? action === "pause"
                ? "loopPaused"
                : "loopStopped"
              : action === "pause"
                ? "goalPaused"
                : "goalStopped"
          )
        )
        persistDb()
      }

      // Recolour the committed scrollback after a display-only change (theme).
      // In scrollback mode the transcript + banner live inside Ink's `<Static>`,
      // which freezes already-emitted rows and never re-renders them in place —
      // so a new palette reaches only NEW cells and the switch looks like a no-op.
      // Clearing the screen and bumping `renderEpoch` remounts `<Static>` so every
      // cell re-prints with the active palette (same pattern as resize recovery /
      // the clear-screen chord). Fullscreen renders the transcript live and
      // recolours on its own, so the repaint is a no-op there — skip it.
      const repaintScrollback = () => {
        if (fullscreen) return
        clearScreen()
        dispatch({ type: "REPAINT" })
      }
      const scalarPersist = (_home: string, key: string, value: string) => persist(key, value)
      switch (effect.kind) {
        case "none":
          break
        case "notice":
          dispatch({ type: "NOTICE", message: effect.message })
          break
        case "openOverlay":
          dispatch({ type: "OVERLAY_OPEN", overlay: effect.overlay })
          // The `/model` command opens with a synchronous snapshot of the model
          // list; for OpenRouter, refresh it once the live catalog sync lands.
          if (effect.overlay.kind === "model") syncAndRefreshModelOverlay()
          break
        case "openForm":
          dispatch({
            type: "OVERLAY_OPEN",
            overlay: {
              kind: "form",
              form: createForm(
                effect.form.specs,
                effect.form.title,
                effect.form.commandName,
                effect.form.subcommand
              ),
            },
          })
          break
        case "send":
          void agent.send(effect.prompt)
          break
        case "compact":
          // A supported external backend receives its own native control.
          if (!supportsFeature(state.backendCapabilities, "compact")) {
            dispatch({
              type: "NOTICE",
              message: unsupportedFeatureMessage(state.backendCapabilities, "compact"),
              severity: "warn",
            })
            break
          }
          // Light up the PreCompact lifecycle hook (ADR-0040 follow-up) just
          // before the context window is trimmed. Fire-and-forget observational.
          void createCliLifecycleFirer({ home, osHome, cwd: state.config.cwd })(
            "PreCompact",
            {
              agentId: "cli",
              // A CLI-local shell event, not an agent turn.
              agentKind: "system",
              sessionId: state.sessionId,
            },
            { payload: { focus: effect.focus ?? null } }
          )
          if (effect.fromCheckpoint === undefined) void agent.compact(effect.focus)
          else void agent.compact(effect.focus, effect.fromCheckpoint)
          break
        case "clear":
          // Wipe the terminal first (Static scrollback won't clear itself), then
          // reset state so Ink repaints the empty transcript onto a blank screen.
          clearScreen()
          scrollReset()
          // Drop any find cursor — its focused cell id is about to be wiped.
          cursor.clear()
          void agent.clear(mintId())
          break
        case "copy":
          void Promise.resolve(copyClipboard(effect.text)).then((res) =>
            dispatch({
              type: "NOTICE",
              message: res.ok ? notices.copiedReply : clipboardFailureMessage(res.reason, notices),
            })
          )
          break
        case "handoff":
          if (!pushHandoff) {
            dispatch({
              type: "NOTICE",
              message: t("handoffNoDesktop"),
              severity: "warn",
            })
            break
          }
          void Promise.resolve(pushHandoff(state.sessionId))
            .then((ok) =>
              dispatch({
                type: "NOTICE",
                message: ok ? t("handoffPushed") : t("handoffNoDesktop"),
                ...(ok ? {} : { severity: "warn" as const }),
              })
            )
            .catch((error: unknown) =>
              dispatch({
                type: "NOTICE",
                message: t("handoffFailed", { error: errorMessage(error) }),
                severity: "error",
              })
            )
          break
        case "attachHost":
          if (!attachHost) {
            dispatch({
              type: "NOTICE",
              message: createCliTranslator(state.config.locale, "cliHostState")("unavailable"),
              severity: "warn",
            })
            break
          }
          void attachHost({
            targetId: effect.targetId,
            ...(effect.sessionId ? { sessionId: effect.sessionId } : {}),
            ...(effect.accountId ? { accountId: effect.accountId } : {}),
          })
            .then((message) => dispatch({ type: "NOTICE", message }))
            .catch((error: unknown) =>
              dispatch({
                type: "NOTICE",
                message: createCliTranslator(state.config.locale, "cliHostState")("attachFailed", {
                  error: errorMessage(error),
                }),
                severity: "error",
              })
            )
          break
        case "detachHost":
          if (!detachHost) {
            dispatch({
              type: "NOTICE",
              message: createCliTranslator(state.config.locale, "cliHostState")("unavailable"),
              severity: "warn",
            })
            break
          }
          void detachHost()
            .then((message) => dispatch({ type: "NOTICE", message }))
            .catch((error: unknown) =>
              dispatch({
                type: "NOTICE",
                message: createCliTranslator(state.config.locale, "cliHostState")("detachFailed", {
                  error: errorMessage(error),
                }),
                severity: "error",
              })
            )
          break
        case "hostSyncStatus":
          if (!hostSyncStatus) {
            dispatch({
              type: "NOTICE",
              message: createCliTranslator(state.config.locale, "cliHostState")("unavailable"),
              severity: "warn",
            })
            break
          }
          void hostSyncStatus()
            .then((message) => dispatch({ type: "NOTICE", message }))
            .catch((error: unknown) =>
              dispatch({
                type: "NOTICE",
                message: createCliTranslator(state.config.locale, "cliHostState")(
                  "syncStatusFailed",
                  {
                    error: errorMessage(error),
                  }
                ),
                severity: "error",
              })
            )
          break
        case "modelPicker":
          openModelPicker()
          break
        case "effortPicker":
          openEffortPicker()
          break
        case "openSessions":
          openSessions()
          break
        case "resumeLast":
          resumeMostRecent()
          break
        case "resumeSession":
          resumeSession(effect.id)
          break
        case "rewindList": {
          if (state.attached) {
            dispatch({
              type: "NOTICE",
              message: createCliTranslator(state.config.locale, "cliHostState")("hostOwned"),
              severity: "warn",
            })
            break
          }
          const t = createCliTranslator(state.config.locale, "cliUiRewind")
          const { scope } = effect
          // A checkpoint whose turn left the conversation can only restore files.
          const checkpoints = agent
            .listCheckpoints()
            .filter((c) => scope === undefined || scope === "files" || !c.filesOnly)
          if (checkpoints.length === 0) {
            dispatch({ type: "NOTICE", message: t("empty") })
            break
          }
          dispatch({
            type: "OVERLAY_OPEN",
            overlay: {
              kind: "select",
              title: t("picker.title"),
              items: checkpoints.map((c) => {
                const label = c.label.length > 48 ? `${c.label.slice(0, 47)}…` : c.label
                const parts = [`#${c.seq}`, label]
                if (c.fileCount)
                  parts.push(
                    c.fileCount === 1
                      ? t("picker.fileOne")
                      : t("picker.files", { count: c.fileCount })
                  )
                if (c.filesOnly) parts.push(t("picker.filesOnly"))
                return { id: String(c.seq), label: parts.join(" · ") }
              }),
              index: 0,
              // No scope yet: the pick runs `/rewind <seq>`, which asks for one.
              onSelectCommand: scope ? `rewind ${REWIND_SUBCOMMAND[scope]}` : "rewind",
            },
          })
          break
        }
        case "rewindScopes": {
          const t = createCliTranslator(state.config.locale, "cliUiRewind")
          const checkpoint = agent.listCheckpoints().find((c) => c.seq === effect.seq)
          if (!checkpoint) {
            dispatch({ type: "NOTICE", message: t("notFound", { seq: effect.seq }) })
            break
          }
          const scopes = checkpoint.filesOnly
            ? (["files"] as const)
            : (["both", "files", "conversation"] as const)
          dispatch({
            type: "OVERLAY_OPEN",
            overlay: {
              kind: "select",
              title: t("picker.scopeTitle", { seq: checkpoint.seq, label: checkpoint.label }),
              items: scopes.map((scope) => ({
                id: `${REWIND_SUBCOMMAND[scope]} ${checkpoint.seq}`,
                label: t(scope === "files" ? "picker.files_scope" : `picker.${scope}`),
              })),
              index: 0,
              onSelectCommand: "rewind",
            },
          })
          break
        }
        case "redo":
          void agent.redo()
          break
        case "rewind":
          void agent.rewind(effect.seq, effect.scope, state.cells)
          break
        case "recoverPatch": {
          if (effect.recoveryId) {
            void agent.recoverPartialPatch(effect.recoveryId)
            break
          }
          const t = createCliTranslator(state.config.locale, "cliUiRewind")
          void agent.listPatchRecoveries().then((recoveries) => {
            if (recoveries.length === 0) {
              dispatch({ type: "NOTICE", message: t("patchNone") })
              return
            }
            dispatch({
              type: "OVERLAY_OPEN",
              overlay: {
                kind: "select",
                title: t("patchTitle"),
                items: recoveries.map((r) => {
                  const params = {
                    id: r.recoveryId.slice(0, 8),
                    count: r.written.length,
                    file: nodePath.basename(r.failed.path),
                  }
                  return {
                    id: r.recoveryId,
                    label: t(r.written.length === 1 ? "patchItemOne" : "patchItemMany", params),
                  }
                }),
                index: 0,
                onSelectCommand: "rewind patch",
              },
            })
          })
          break
        }
        case "addDir": {
          const r = computeAddDir(effect.op, effect.arg, {
            config: state.config,
            cwd: state.config.cwd,
            exists: (p) => fs.existsSync(p),
            isDir: (p) => {
              try {
                return fs.statSync(p).isDirectory()
              } catch {
                return false
              }
            },
          })
          if (r.roots) {
            // Persist (best-effort — a read-only home keeps it in-memory only),
            // patch the live config, and re-resolve options so the next turn
            // exposes the new dirs to the Read tool.
            try {
              setAdditionalRoots(home, r.roots)
            } catch {
              dispatch({
                type: "NOTICE",
                message: createCliTranslator(
                  state.config.locale,
                  "cliUiSettings"
                )("workspaceRootsMemory"),
              })
            }
            dispatch({ type: "SET_ADDITIONAL_ROOTS", roots: r.roots })
            agent.invalidate({ additionalRoots: r.roots })
            // Light up the CwdChanged lifecycle hook (ADR-0040 follow-up): the
            // agent's readable working roots just changed. Fire-and-forget.
            void createCliLifecycleFirer({ home, osHome, cwd: state.config.cwd })(
              "CwdChanged",
              {
                agentId: "cli",
                // A CLI-local shell event, not an agent turn.
                agentKind: "system",
                sessionId: state.sessionId,
              },
              { payload: { roots: r.roots } }
            )
          }
          dispatch({ type: "NOTICE", message: r.message })
          break
        }
        case "reloadAll": {
          if (state.turnStatus !== "idle") {
            dispatch({
              type: "NOTICE",
              message: t("reloadBusy"),
            })
            break
          }
          void Promise.resolve()
            .then(async () => {
              const count = (await reloadCaches?.()) ?? 0
              await (agent.reloadHooks ? agent.reloadHooks() : agent.invalidate())
              dispatch({
                type: "NOTICE",
                message: t(count === 1 ? "reloadedOne" : "reloadedMany", { count }),
              })
            })
            .catch((err: unknown) => {
              dispatch({
                type: "NOTICE",
                message: t("reloadFailed", { error: errorMessage(err) }),
              })
            })
          break
        }
        case "renameSession": {
          renameSession?.(effect.title)
          dispatch({ type: "NOTICE", message: t("renamed", { title: effect.title }) })
          break
        }
        case "sandboxControl": {
          if (effect.action === "status") {
            const cur = state.config.sandbox ?? DEFAULT_SANDBOX_CONFIG
            const net = cur.policy?.network ?? "off"
            const status = t("sandboxStatus", {
              state: t(cur.enabled !== false ? "on" : "off"),
              tier: cur.tier ?? "os",
              network: net,
            })
            const gap = sandboxPlatformNotice({ ...state.config, sandbox: cur })
            dispatch({ type: "NOTICE", message: gap ? `${status}\n${gap}` : status })
            break
          }
          const nextEnabled = effect.action === "on"
          const { patch, invalidate } = applySandboxToggle(home, state.config, nextEnabled, null)
          dispatch({ type: "SET_CONFIG_PATCH", patch })
          if (invalidate) agent.invalidate(patch)
          dispatch({
            type: "NOTICE",
            message: t(nextEnabled ? "sandboxEnabled" : "sandboxDisabled"),
          })
          break
        }
        case "reloadHooks": {
          const t = createCliTranslator(state.config.locale, "cliUiHooks")
          if (state.turnStatus !== "idle") {
            notice(t("data.busy"))
            break
          }
          void Promise.resolve()
            .then(() => (agent.reloadHooks ? agent.reloadHooks() : agent.invalidate()))
            .then(() => {
              hooksList({ dispatch, config: state.config, home, osHome })
              notice(t("data.reloaded"))
            })
            .catch((error: unknown) =>
              notice(t("data.reloadFailed", { error: errorMessage(error) }))
            )
          break
        }
        case "changeCwd": {
          const t = createCliTranslator(state.config.locale, "cliUiSettings")
          if (state.turnStatus !== "idle") {
            dispatch({ type: "NOTICE", message: t("workspaceBusy") })
            break
          }
          const target = nodePath.resolve(state.config.cwd, expandTilde(effect.dir, osHome))
          try {
            if (!fs.statSync(target).isDirectory()) throw new Error("not-directory")
            fs.accessSync(target, fs.constants.R_OK | fs.constants.X_OK)
          } catch {
            dispatch({ type: "NOTICE", message: t("workspaceInvalid", { path: target }) })
            break
          }
          if (target === nodePath.resolve(state.config.cwd)) {
            dispatch({ type: "NOTICE", message: t("workspaceSame", { path: target }) })
            break
          }
          void Promise.resolve()
            .then(() => changeCwd(target))
            .then(() => {
              dispatch({ type: "NOTICE", message: t("workspaceChanged", { path: target }) })
            })
            .catch((error: unknown) => {
              dispatch({
                type: "NOTICE",
                message: t("workspaceFailed", {
                  error: errorMessage(error),
                }),
              })
            })
          break
        }
        case "runBash":
          runBash(effect.command)
          break
        case "bashKill":
          // The registry owns the success notice; only the miss needs a message
          // (the run settled between the picker opening and the choice).
          if (!killBash(effect.id)) {
            dispatch({ type: "NOTICE", message: t("commandGone") })
          }
          break
        case "bashForeground":
          if (!foregroundBash(effect.id)) {
            dispatch({ type: "NOTICE", message: t("commandGone") })
          }
          break
        case "analyzeBash": {
          // Diagnose the last failed foreground `!command` with the agent. The
          // captured command + output flow into a single send; clear it after so
          // a second /analyze doesn't re-debug a stale failure.
          const failure = takeLastFailedBash()
          if (!failure) {
            dispatch({ type: "NOTICE", message: t("noFailedCommand") })
            break
          }
          void primeCliPromptContext(state.config.cwd, home).then((promptContext) =>
            agent.send(buildBashAnalysisPrompt(failure, promptContext))
          )
          break
        }
        case "review":
          // Prime first: `/review` can be the session's first turn, before the
          // option build loaded the Prompt Center overrides its wording uses.
          void primeCliPromptContext(state.config.cwd, home).then((promptContext) =>
            agent.send(
              buildReviewPrompt(effect.base, promptContext, {
                codeGraph: state.config.builtinTools?.codeGraph === true,
              })
            )
          )
          break
        case "statusBar": {
          // Live-apply the footer change, then persist it to config.json so it
          // survives the next launch. A read-only home only loses persistence.
          const { persisted } = applyStatusBarPatch(
            home,
            state.config,
            effect.patch,
            persistStatusBar
          )
          dispatch({ type: "SET_STATUS_BAR", statusBar: effect.patch })
          if (!persisted) {
            dispatch({ type: "NOTICE", message: t("unsaved.statusBar") })
          }
          break
        }
        case "mascot": {
          // Live-apply the mascot change, then persist it. A read-only home only
          // loses persistence (the live change still takes effect this session).
          const { persisted } = applyMascotPatch(home, state.config, effect.patch, persistMascot)
          dispatch({ type: "SET_MASCOT", mascot: effect.patch })
          if (!persisted) {
            dispatch({ type: "NOTICE", message: t("unsaved.mascot") })
          }
          break
        }
        case "openFile": {
          // Resolve the editor from config/env and spawn it; report the outcome.
          const { editor } = detectEditor(process.env, { config: state.config.editor })
          const abs = nodePath.isAbsolute(effect.file)
            ? effect.file
            : nodePath.resolve(state.config.cwd, effect.file)
          if (state.overlay.kind === "hooks" && suspendTerminal) {
            const t = createCliTranslator(state.config.locale, "cliUiHooks")
            void suspendTerminal(async () => {
              const ok = await openInEditorFn(abs, { editor, wait: true })
              notice(t(ok ? "data.edited" : "data.editFailed", { path: abs }))
            }).catch(() => notice(t("data.editFailed", { path: abs })))
            break
          }
          void openInEditorFn(abs, { line: effect.line, col: effect.col, editor }).then((ok) =>
            dispatch({
              type: "NOTICE",
              message: ok
                ? t("editorOpened", { file: effect.file, editor: editor.displayName })
                : t("editorOpenFailed", { editor: editor.displayName, file: abs }),
            })
          )
          break
        }
        case "editorInfo": {
          const info = editorInfo(process.env, { config: state.config.editor })
          const lines = [
            `Editor: ${info.editor.displayName} (${info.editor.command}) · source: ${info.source}`,
            `Terminal: ${info.terminalProgram ?? "unknown"}${info.launchedFromEditor ? " · launched from editor" : ""}`,
            `Clickable paths (OSC-8 hyperlinks): ${info.hyperlinks ? "yes" : "no"}`,
          ]
          dispatch({ type: "NOTICE", message: lines.join("\n") })
          break
        }
        case "setEditor":
          dispatch({ type: "SET_EDITOR", editor: { command: effect.command } })
          try {
            persistEditor(home, { command: effect.command })
            dispatch({ type: "NOTICE", message: t("editor", { command: effect.command }) })
          } catch {
            dispatch({ type: "NOTICE", message: t("unsaved.editor") })
          }
          break
        case "gitDiff": {
          const requestId = ++diffRequest.current
          const previous = state.overlay.kind === "gitDiff" ? state.overlay.review : undefined
          dispatch({
            type: "OVERLAY_OPEN",
            overlay: {
              kind: "gitDiff",
              requestId,
              loading: true,
              ...(effect.ignoreWhitespace ? { pendingIgnoreWhitespace: true } : {}),
              review: previous ?? {
                files: [],
                ...(effect.baseRef ? { baseRef: effect.baseRef } : {}),
              },
            },
          })
          diffScan.current?.abort()
          const controller = new AbortController()
          diffScan.current = controller
          const pending = loadGitDiffFn(state.config.cwd, effect.baseRef, undefined, {
            signal: controller.signal,
            ...(effect.ignoreWhitespace ? { ignoreWhitespace: true } : {}),
          })
          void pending.then(
            (review) => dispatch({ type: "GIT_DIFF_RESULT", requestId, review }),
            (error: unknown) =>
              dispatch({
                type: "GIT_DIFF_RESULT",
                requestId,
                error: errorMessage(error),
              })
          )
          break
        }
        case "theme": {
          // Live-apply the colour theme (the reducer re-resolves the palette),
          // persist the scalar key, then force a scrollback re-print so the
          // already-printed transcript + banner recolour too. The theme is
          // display-only, so no SendOptions invalidation is needed.
          const { persisted } = applyConfigFieldMutation(
            home,
            state.config,
            { kind: "theme" },
            effect.theme,
            { setConfigValue: scalarPersist }
          )
          dispatch({ type: "SET_THEME", theme: effect.theme })
          dispatch({
            type: "NOTICE",
            message: persisted ? t("theme", { theme: effect.theme }) : t("unsaved.theme"),
          })
          repaintScrollback()
          break
        }
        case "outputStyle": {
          // Live-apply the response mode, persist it (scalar config key), and
          // re-resolve SendOptions so the next turn uses the new system prompt.
          const { patch, invalidate, persisted } = applyConfigFieldMutation(
            home,
            state.config,
            { kind: "outputStyle" },
            effect.style,
            { setConfigValue: scalarPersist }
          )
          dispatch({ type: "SET_OUTPUT_STYLE", style: effect.style })
          if (!persisted) {
            dispatch({ type: "NOTICE", message: t("unsaved.outputStyle") })
          }
          if (invalidate) agent.invalidate(patch)
          dispatch({ type: "NOTICE", message: t("outputStyle", { style: effect.style }) })
          break
        }
        case "permissionMode": {
          // The ONE place a permission mode is applied. `/mode`, `/mode <name>`,
          // Shift+Tab and the footer click all arrive here, so the danger-tier
          // acknowledgement cannot be skipped by picking a different entry point.
          const plan = planPermissionModeSwitch({
            next: effect.mode,
            locale: state.config.locale,
            acknowledged: state.bypassAcknowledged || state.config.bypassConfirmation === "never",
            ...(effect.force ? { force: true } : {}),
          })
          if (plan.kind === "confirm") {
            dispatch({ type: "OVERLAY_OPEN", overlay: plan.overlay })
            break
          }
          // Reaching apply on a danger-tier mode means the warning was accepted
          // (now or earlier this session) — remember it so cycling back through
          // the mode doesn't re-ask.
          if (requiresAcknowledgement(plan.mode)) dispatch({ type: "BYPASS_ACK" })
          if (effect.remember && requiresAcknowledgement(plan.mode)) {
            if (persist("bypassConfirmation", "never")) {
              dispatch({ type: "SET_CONFIG_PATCH", patch: { bypassConfirmation: "never" } })
            } else {
              dispatch({
                type: "NOTICE",
                message: createCliTranslator(
                  state.config.locale,
                  "cliUiApproval"
                )("bypassRememberFailed"),
              })
            }
          }

          if (
            !sessionOnlyPermissionMode &&
            !(effect.force && requiresAcknowledgement(plan.mode)) &&
            !persist("permissionMode", plan.mode)
          ) {
            dispatch({
              type: "NOTICE",
              message: t("unsaved.permissionMode"),
            })
          }
          void agent.switchMode(plan.mode)
          dispatch({ type: "NOTICE", message: plan.notice })
          // The backend may not be able to enforce what was picked (an `a2a` /
          // `http` / `websocket` agent has no client-side approval loop, so the
          // manager clamps down to `default` before the agent sees it). Saying so
          // is the point — a footer reading `bypassPermissions` while the agent
          // runs under `default` is exactly the silent lie to avoid.
          const effective = effectivePermissionMode(state.backendCapabilities, plan.mode)
          if (effective !== plan.mode) {
            dispatch({
              type: "NOTICE",
              message: t("permissionClamped", {
                backend: state.backendCapabilities?.backend ?? t("thisBackend"),
                mode: plan.mode,
                effective,
              }),
            })
          }
          break
        }
        case "agentMode": {
          const request = ++modeRequest.current
          const work = loadAgentMode(effect.modeId, { cwd: state.config.cwd, home })
            .then(async ({ mode, diagnostics }) => {
              if (request !== modeRequest.current) return
              const { model } = buildAgentModeSessionUpdate(mode)
              await agent.switchAgentMode(mode.id, model)
              if (request !== modeRequest.current) return
              for (const { message } of diagnostics) notice(message)
              if (!persist("agentMode", mode.id)) {
                notice(t("unsaved.agentMode"))
              }
              notice(mode.id === "general" ? t("agentModeNone") : t("agentMode", { mode: mode.id }))
            })
            .catch((error: unknown) => {
              if (request === modeRequest.current) notice(errorMessage(error))
            })
          trackRuntimeWork?.(work)
          break
        }
        case "sidebar":
          if (state.overlay.kind === "settings") dispatch({ type: "OVERLAY_CLOSE" })
          sidebar?.(effect.action)
          break
        case "layout":
          // Live-apply the layout (the alt-screen useEffect below enters/exits
          // the alternate buffer as `fullscreen` flips) and persist the scalar
          // key. Display-only, so no SendOptions invalidation. The effective mode
          // still degrades to scrollback on a non-TTY terminal.
          dispatch({ type: "SET_LAYOUT", layout: effect.mode })
          if (!persist("layout", effect.mode)) {
            dispatch({ type: "NOTICE", message: t("unsaved.layout") })
          } else {
            dispatch({ type: "NOTICE", message: t("layout", { mode: effect.mode }) })
          }
          break
        case "backend": {
          // A backend switch is a lifecycle event, not a setting: the live
          // session belongs to the old agent and its context cannot follow it.
          const previous = state.config.agentBackend ?? "builtin"
          const work = agent
            .switchBackend(effect.backend)
            .then(() => {
              if (effect.backend !== "builtin") {
                // Persist only when the connection has succeeded.
                markBackendSwitchPending?.({ previous, backend: effect.backend })
                dispatch({ type: "BACKEND_CONNECT_RETRY", backend: effect.backend })
                return
              }
              markBackendSwitchPending?.(null)
              reclaimBackend()
              if (!persist("agentBackend", effect.backend)) {
                notice(t("unsaved.backend", { backend: effect.backend }))
              }
              notice(t("backendSwitched", { previous, backend: effect.backend }))
            })
            .catch((error: unknown) => notice(t("backendFailed", { error: errorMessage(error) })))
          trackRuntimeWork?.(work)
          break
        }
        case "mouse": {
          // Live-apply the mouse model by rewriting the terminal tracking /
          // alternate-scroll escapes in place (only meaningful while fullscreen
          // owns the screen; a no-op on a non-TTY). Then persist the scalar key.
          // Drag reporting rides along whenever in-app selection is on, so the
          // two features stay consistent through a live `/mouse` switch.
          const selecting = (state.config.selection ?? DEFAULT_SELECTION_MODE) !== "off"
          dispatch({ type: "SET_MOUSE", mode: effect.mode })
          if (fullscreen) applyMouseMode(effect.mode, screen, { drag: selecting })
          if (!persist("mouse", effect.mode)) {
            dispatch({ type: "NOTICE", message: t("unsaved.mouse") })
          } else {
            dispatch({
              type: "NOTICE",
              message: t(effect.mode === "select" ? "mouse.select" : "mouse.scroll"),
            })
          }
          break
        }
        case "selection": {
          // In-app selection reads the mouse, so switching it on/off has to
          // re-issue the tracking escapes: `?1002h` (motion while held) is what
          // makes a drag visible to the TUI at all.
          const configuredMouse = state.config.mouse ?? DEFAULT_MOUSE_MODE
          // `mouse=select` deliberately disables SGR tracking so the terminal
          // can own native selection. That makes in-app drag selection
          // impossible, so enabling `/select` switches to the tracked scroll
          // mode atomically with the selection setting.
          const mouse =
            effect.mode !== "off" && configuredMouse === "select" ? "scroll" : configuredMouse
          if (mouse !== configuredMouse) {
            dispatch({ type: "SET_MOUSE", mode: mouse })
            if (!persist("mouse", mouse)) {
              dispatch({ type: "NOTICE", message: t("unsaved.mouse") })
            }
          }
          dispatch({ type: "SET_SELECTION", mode: effect.mode })
          selectionRef.current?.clear()
          if (fullscreen) applyMouseMode(mouse, screen, { drag: effect.mode !== "off" })
          if (!persist("selection", effect.mode)) {
            dispatch({
              type: "NOTICE",
              message: t("unsaved.selection"),
            })
          } else {
            dispatch({ type: "NOTICE", message: t(SELECTION_NOTICES[effect.mode]) })
          }
          break
        }
        case "customTheme": {
          // Write the user's edited base colours to ~/.cognia/themes/<slug>.json
          // and activate `custom:<slug>` (P41: honour optional slug instead of
          // hardcoding `"cli"`).
          const slug = effect.slug || "cli"
          try {
            setCustomTheme(home, slug, {
              base: effect.base,
              ...(effect.overrides ? { overrides: effect.overrides } : {}),
            })
            setConfigValue(home, "theme", `custom:${slug}`)
          } catch {
            dispatch({ type: "NOTICE", message: t("unsaved.customTheme") })
          }
          dispatch({ type: "SET_THEME", theme: `custom:${slug}` })
          dispatch({ type: "NOTICE", message: t("themeApplied", { slug }) })
          repaintScrollback()
          break
        }
        case "settingsSet": {
          // Apply a previously file-only field edited from the settings panel's
          // single-field form (system prompt / skill dirs / allowed-tools list).
          const field = effect.field
          const { patch, invalidate, persisted } = applySettingsFieldUpdate(
            home,
            state.config,
            field,
            effect.value
          )
          if (!persisted) {
            dispatch({
              type: "NOTICE",
              message: createCliTranslator(state.config.locale, "cliUiSettings")("saveFailed"),
            })
          }
          dispatch({ type: "SET_CONFIG_PATCH", patch })
          if (invalidate) agent.invalidate(patch)
          dispatch({
            type: "NOTICE",
            message: createCliTranslator(state.config.locale, "cliUiSettings")("fieldUpdated", {
              field,
            }),
          })
          break
        }
        case "flag": {
          // Toggle a top-level boolean config flag (e.g. `/route auto on|off`
          // → `autoRoute`). Persist to config.json, live-merge, and re-resolve
          // SendOptions so the next turn honors it.
          const { patch, invalidate, persisted } = applyConfigFieldMutation(
            home,
            state.config,
            { kind: "flag", key: effect.key },
            effect.value
          )
          if (!persisted) {
            dispatch({ type: "NOTICE", message: t("unsaved.setting") })
          }
          dispatch({ type: "SET_CONFIG_PATCH", patch })
          if (invalidate) agent.invalidate(patch)
          dispatch({
            type: "NOTICE",
            message: t(effect.value ? "flagEnabled" : "flagDisabled", { key: effect.key }),
          })
          break
        }
        case "keybind": {
          // Rebind (spec) or reset (empty spec) a keyboard chord. Persisted to
          // config.keybindings and live-merged so the next keypress honours it.
          const action = effect.action
          try {
            if (effect.spec === "") {
              setKeybindings(home, { [action]: null })
              const next = { ...state.config.keybindings }
              delete next[action]
              dispatch({ type: "SET_CONFIG_PATCH", patch: { keybindings: next } })
              dispatch({ type: "NOTICE", message: t("keybindReset", { action }) })
            } else {
              setKeybindings(home, { [action]: effect.spec })
              dispatch({
                type: "SET_CONFIG_PATCH",
                patch: { keybindings: { ...state.config.keybindings, [action]: effect.spec } },
              })
              dispatch({
                type: "NOTICE",
                message: [t("keybindBound", { action, key: effect.spec }), effect.warning]
                  .filter(Boolean)
                  .join("\n"),
              })
            }
          } catch {
            dispatch({ type: "NOTICE", message: t("unsaved.keybinding") })
          }
          break
        }
        case "goalRun":
        case "loop":
          launchDriven(effect)
          break
        case "loopControl":
          void controlDriven("loop", effect.action).catch((error: unknown) =>
            notice(t("loopControlFailed", { error: errorMessage(error) }))
          )
          break
        case "fixRun": {
          // Bounded test-fix loop: run the tests, feed failures to the agent, and
          // re-run until green or the round cap (reuses runDrivenTurns). Esc aborts
          // the controller (killing an in-flight test + ending the loop); `btw`
          // steers via `takeSteer`.
          const controller = new AbortController()
          setRuntimeAbort(controller)
          void startFixRun({
            send: agent.send,
            dispatch,
            cwd: state.config.cwd,
            home,
            signal: controller.signal,
            testCommand: effect.testCommand,
            maxRounds: effect.maxRounds,
            takeSteer,
          }).finally(() => {
            if (getRuntimeAbort() === controller) setRuntimeAbort(null)
            persistDb()
          })
          break
        }
        case "runtime": {
          if (effect.runtime.feature === "goal") {
            const action = effect.runtime.action
            if (
              action === "resume" ||
              ((action === "pause" || action === "stop") && drivenJob.current)
            ) {
              void controlDriven("goalRun", action).catch((error: unknown) =>
                notice(t("goalControlFailed", { error: errorMessage(error) }))
              )
              break
            }
          }
          const controller = new AbortController()
          if (!getRuntimeAbort() || getRuntimeAbort()!.signal.aborted) setRuntimeAbort(controller)
          const roots = [state.config.cwd, home]
          const work = runRuntimeRequest(effect.runtime, {
            prepareForSubagent: agent.prepareForSubagent,
            requestSubagentPermission: agent.requestSubagentPermission,
            awaitSubagentApprovals: agent.awaitSubagentApprovals,
            dispatch,
            backendAgentId: getBackendAgentId?.(),
            config: state.config,
            sessionId: state.sessionId,
            signal: controller.signal,
            home,
            osHome,
            ...(transcriptFs ? { transcriptFs } : {}),
            roots,
            version: VERSION,
            usage: state.usage,
            contextWindow: state.modelMeta?.contextWindow,
            ...(state.backendCapabilities ? { capabilities: state.backendCapabilities } : {}),
            usageHistory: state.usageHistory,
            toolStats: state.toolStats,
            ...(state.rateLimits ? { rateLimits: state.rateLimits } : {}),
            ...(state.agentRateLimits ? { agentRateLimits: state.agentRateLimits } : {}),
            ...(state.initDraft ? { initDraft: state.initDraft } : {}),
            ...(state.commitDraft ? { commitDraft: state.commitDraft } : {}),
            ...(state.prDraft ? { prDraft: state.prDraft } : {}),
            inflightTools: state.inflight.tools,
            mcpProbeCache,
          })
            .catch((err: unknown) => {
              if (err instanceof CliDbSnapshotError) {
                dispatch({
                  type: "TURN_ERROR",
                  message: err.message,
                  title: t("dbRestoreFailed"),
                })
                return
              }
              dispatch({
                type: "NOTICE",
                message: t("runtimeError", { error: errorMessage(err) }),
              })
            })
            .finally(() => {
              if (getRuntimeAbort() === controller) setRuntimeAbort(null)
              // Config-mutating features (MCP / skill / plugin toggles) must
              // re-resolve SendOptions so the change reaches the next turn. But
              // MCP has many READ-ONLY actions (opening the panel, list, show,
              // tools, resources, prompts, reconnect, auth, presets) — those must
              // NOT invalidate, or merely opening `/mcp` would drop the cached
              // options and force the live session to re-connect its MCP servers
              // on the next turn (the "opening /mcp triggers a reload" bug). Only
              // the mutators that change the resolved server / disabled set do.
              const mcpMutates =
                effect.runtime.feature === "mcp" &&
                MCP_OPTION_MUTATING_ACTIONS.has(effect.runtime.action ?? "")
              if (
                mcpMutates ||
                (effect.runtime.feature === "skill" &&
                  !["marketplace", "install"].includes(effect.runtime.action ?? "")) ||
                effect.runtime.feature === "plugin" ||
                effect.runtime.feature === "permissions"
              ) {
                agent.invalidate()
              }
              // Persist any db writes the runtime performed.
              persistDb()
            })
          trackRuntimeWork?.(work)
          break
        }
        case "planRefine":
          // Drop back into plan mode (persist + live) and seed a revise turn —
          // the OpenCode "keep iterating" loop. Mirrors the plan-approval switch:
          // switchMode mutates the live session in place, so the plan above is
          // still in context for the refine turn.
          void (async () => {
            try {
              await agent.switchMode("plan")
              persist("permissionMode", "plan")
              const promptContext = await primeCliPromptContext(state.config.cwd, home)
              await agent.send(
                planRefinePrompt(
                  {
                    ...(state.lastPlan ? { plan: state.lastPlan.raw } : {}),
                    ...(effect.feedback ? { feedback: effect.feedback } : {}),
                  },
                  promptContext
                )
              )
            } catch (error) {
              dispatch({
                type: "NOTICE",
                message: t("planRefineFailed", { error: errorMessage(error) }),
              })
            }
          })()
          break
        case "exit":
          doExit()
          break
      }
    },
    [
      agent,
      clearScreen,
      copyClipboard,
      doExit,
      trackRuntimeWork,
      home,
      osHome,
      transcriptFs,
      mintId,
      openSessions,
      sidebar,
      openModelPicker,
      openEffortPicker,
      persist,
      persistDb,
      persistStatusBar,
      persistMascot,
      persistEditor,
      openInEditorFn,
      suspendTerminal,
      pushHandoff,
      attachHost,
      detachHost,
      hostSyncStatus,
      resumeMostRecent,
      resumeSession,
      runBash,
      killBash,
      foregroundBash,
      takeLastFailedBash,
      loadGitDiffFn,
      startGoalRun,
      startLoopRun,
      startFixRun,
      syncAndRefreshModelOverlay,
      takeSteer,
      drainFollowUps,
      changeCwd,
      reclaimBackend,
      markBackendSwitchPending,
      scrollReset,
      cursor,
      fullscreen,
      screen,
      selectionRef,
      notices,
      dispatch,
      setRuntimeAbort,
      getRuntimeAbort,
      mcpProbeCache,
      sessionOnlyPermissionMode,
      reloadCaches,
      renameSession,
      getBackendAgentId,
    ]
  )
}
