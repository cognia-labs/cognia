import { readHooksPanel } from "../runtime/hooks-controller"
import { subscribeSessionMcpStatus } from "../../agent/tool-host/mcp-status"
import { mcpSyncSessionPanel } from "../runtime/mcp-controller"
/**
 * Root of the interactive TUI. Owns the reducer + agent session, routes slash
 * commands, handles global keys (Ctrl+C exit, Esc interrupt/cancel), and lays
 * out the transcript, the in-flight region, overlays, and the composer.
 *
 * Collaborators (session factory, handoff push, exit, clock) are injected so the
 * component tests drive it without a live sidecar.
 */
import fs from "node:fs"
import os from "node:os"
import nodePath from "node:path"
import { randomUUID } from "node:crypto"
import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
import { useApp, useBoxMetrics, useStdout, type DOMElement } from "ink"

import { Banner } from "./Banner"
import { useScroll } from "../hooks/useScroll"
import { useTranscriptCursor } from "../hooks/useTranscriptCursor"
import { resolveLayoutMode, readLayoutCapability, type LayoutCapability } from "../layout-mode"
import {
  type ScreenStream,
  resetMouse,
  exitAltScreen,
  enterAltScreen,
  applyMouseMode,
} from "../screen"
import { type TitleStream, type TitleEnv } from "../terminal-title"
import { ThemeProvider } from "../theme/context"
import { CliI18nProvider, createCliTranslator } from "../i18n"
import { loadGitDiff } from "../runtime/git-diff"
import { inputErrorText } from "../runtime/workflow-inputs"
import { measurePhase } from "../runtime/render-diagnostics"
import { createStreamBatcher } from "../state/stream-batcher"
import { animationClock } from "../render/animation-clock"
import {
  applyEditBranch,
  openEditBranch,
  type EditBranchChoice,
  type PendingEdit,
} from "../runtime/edit-branch"
import { RenderPrefsProvider } from "../render/context"
import { GraphicsSinkProvider, type GraphicsTokenRegistry } from "../render/graphics-sink"
import { resolveTheme } from "../theme/resolve"
import { StartupGate } from "./StartupGate"
import { BackendConnect } from "./BackendConnect"
import { BackendFailure, type BackendFailureAction } from "./BackendFailure"
import { BackendInstall } from "./BackendInstall"
import type { BackendInstallOption, Cell, TuiAction } from "../state/types"
import { createAgentSession, type AgentSession } from "../../agent/session-runner"
import {
  externalCapabilities,
  isBuiltinBackend,
  builtinCapabilities,
  supportsFeature,
  unsupportedFeatureMessage,
} from "../runtime/backend-capabilities"
import {
  defaultBackendModelHost,
  formatExternalModelLabel,
  type ExternalModelOption,
} from "../runtime/backend-models"
import { disconnectBackend } from "../runtime/backend-controller"
import { LaunchShell } from "./LaunchShell"
import { LAUNCH_LIST_CHROME_ROWS, launchListRows, launchShellLayout } from "./launch-shell-layout"
import { createBackendLifecycle, type BackendLifecycle } from "../runtime/backend-lifecycle"
import type {
  connectBackend,
  BackendConnection,
  BackendConnectFailure,
} from "../runtime/backend-controller"
import type { RunInstallResult, InstallMethod } from "../runtime/backend-install"
import { backendIdentity, backendModelMetaTarget } from "../runtime/backend-identity"
import type { ListDirs } from "./FolderPicker"
import { isTrusted, trustFolder as defaultTrustFolder } from "../../config/trusted-folders"
import { runSliced, listSessionsAsync, type ReadDir } from "./sessions-list"
import { recomputeSubagentModelRows } from "../runtime/subagent-models-model"
import { useAskUserOverlay } from "../hooks/use-ask-user-overlay"
import { useClipboardImageMonitor } from "../hooks/use-clipboard-image-monitor"
import { savePlan } from "../runtime/plan-store"
import {
  planFileName,
  planTitle,
  planDecisionMode,
  planApprovedPrompt,
  PLAN_EXECUTE_PROMPT,
  type PlanDecision,
} from "../runtime/plan"
import { collectModelOptions } from "./model-options"
import { dispatchCommand } from "../commands/dispatch"
import { createMentionProviders, type MentionProviders } from "../mention/providers"
import { hasActionableMentions, preprocessMentions } from "../mention/preprocess"
import { skillSetEnabled } from "../runtime/skill-controller"
import { mcpAuthStartupNotices } from "../runtime/mcp-controller"
import { createMcpProbeCache } from "../runtime/mcp-cache"
import {
  readEnabled as readEnabledSkills,
  setEnabled as setSkillEnabled,
} from "../../skill/skill-state"
import { discoverDispatchableAgents } from "../../agent/discover-agents"
import { withBuiltinAgents } from "../../agent/builtin-agents"
import { buildAgentsRunDispatch } from "../../agent/agents-run-dispatch"
import { useTerminalFocus } from "../input/input-router"
import type { CrashFaultCallback } from "../process-guards"
import { parseBang, parseBangCd, parseBangMode } from "../commands/bash-shellout"
import { invalidateCustomCommandsCache } from "../commands/custom-commands"

import { bufferFromText } from "../input/buffer"
import { parseHashMemory } from "../input/hash-memory"
import {
  runInteractiveShell as defaultRunInteractiveShell,
  runShell as defaultRunShell,
  type RunInteractiveShellOpts,
  type ShellResult,
  type RunShellOpts,
} from "../../agent/run-shell"
import { registerFeatureCommands } from "../commands"
import { runGoalStreaming } from "../runtime/goal-run"
import { runLoopStreaming } from "../runtime/loop-run"
import { runFixStreaming } from "../runtime/fix-run"
import { frameSteer } from "../runtime/driven-turns"
import { copilotCheckProposal } from "../runtime/workflow-copilot-controller"
import { resolveModelMeta, type ModelMeta } from "../runtime/model-meta"
import { initOpenRouterCatalog as defaultInitOpenRouterCatalog } from "../runtime/openrouter-catalog-controller"
import { activateCustomCommands as defaultActivateCustomCommands } from "../commands/custom-commands"
import { shouldAutoCompact } from "../../agent/auto-compact"
import { flushOpenCliDb } from "../../db/bootstrap"
import { formSubmit } from "../state/form"
import { createInitialState } from "../state/initial"
import { requiresAcknowledgement } from "../state/permission-mode-meta"
import { startupBypassConfirmOverlay } from "../runtime/permission-mode-switch"
import { tuiReducer } from "../state/reducer"
import { isBusy } from "../state/selectors"
import { transcriptToCells, replayTranscriptBatches } from "../format/transcript"
import { runningSubagents } from "../format/subagent"
import type { StatusSegmentView } from "../format/status-bar"
import {
  countInterruptedCliBackgroundRuns,
  countRunningCliBackgroundRuns,
} from "../../agent/subagent-background-tasks"
import { copyToClipboard, clipboardFailureMessage, type CopyResult } from "../clipboard"
import { readClipboardImage as defaultReadClipboardImage } from "../clipboard-image"
import { searchHistory } from "../input/history-search"
import { appendHistory } from "../input/history-store"
import { useAgentSession, type AgentSessionApi, type CreateSession } from "../hooks/useAgentSession"
import { useLogIngest } from "../hooks/use-log-ingest"
import {
  LAUNCH_PANE_KEY,
  useSessionSidebar,
  useSessionWorkspace,
  type Workspace,
} from "./app/use-session-workspace"
import { terminalLayout } from "../layout/terminal-layout"
import { addToolApproval, readToolApprovals } from "../../agent/tool-approvals"
import { approvalKey } from "../../agent/command-approval"
import type { CapturePermissionDecision } from "@/lib/ai/agent/execution/capture-types"
import { mintSessionId } from "../../agent/run"
import { transcriptBatches, transcriptPreview, type TranscriptFs } from "../../agent/transcript"
import { resolveHome, resolveWorkspaceConfig } from "../../config/load"
import { registerAgentPreview } from "../runtime/preview-agent"
import { configuredContextWindow } from "../../config/context-window"
import { setCredential, type CredentialKind } from "../../config/credentials"
import {
  setConfigValue,
  setAgentBackendModel,
  setProviderModel,
  setStatusBarConfig,
  setMascotConfig,
  setPluginToolsConfig,
  setSubagentModel,
  setEditorConfig,
} from "../../config/mutate"
import { applyConfigFieldMutation } from "../runtime/config-mutations"
import { errorMessage } from "../runtime/shared"
import { openInEditor, detectEditor } from "../runtime/editor"
import { resolveKeybindings } from "../input/keybindings"
import { collectProviderOptions } from "../commands/provider-options"
import {
  cliEngineSelection,
  DEFAULT_MOUSE_MODE,
  DEFAULT_SELECTION_MODE,
  EFFORT_SLIDER_LEVELS,
  resolveGitWorkflowConfig,
  resolveRenderConfig,
  resolveNotices,
  type SubagentModelOverride,
} from "../../config/schema"
import { deriveEffortSliderState } from "../../config/thinking"
import { VERSION } from "../../version"
import type { SettingsRow, SettingsApplyTarget } from "../runtime/settings-sections"
import type { ListDir } from "../commands/file-completer"
import type {
  ResolvedConfig,
  StatusBarConfig,
  MascotConfig,
  EditorConfig,
} from "../../config/schema"
import { clearTerminal, readThemeFile } from "./app/app-helpers"
import { useBashShellout, type TakenBashContext } from "./app/use-bash-shellout"
import { useBacktrack } from "./app/use-backtrack"
import { useSteerQueue } from "./app/use-steer-queue"
import { useBackgroundResults } from "./app/use-background-results"
import { useTerminalChrome } from "./app/use-terminal-chrome"
import { useTextSelection } from "../hooks/use-text-selection"
import type { FrameBuffer } from "../selection/frame-buffer"
import { TranscriptRegion } from "./app/TranscriptRegion"
import { AppOverlays } from "./app/AppOverlays"
import { inlineOverlayRows, overlayTakesScreen } from "../state/overlay-layout"
import { BottomRegion } from "./app/BottomRegion"
import {
  bumpInlineCompleteCredentialVersion,
  createTuiAgentComplete,
  createTuiInlineComplete,
  isAgentSuggestEnabled,
  isAiSuggestEnabled,
  isLocalSuggestEnabled,
} from "../input/ai-complete"
import { TuiViewportFrame } from "./app/TuiViewportFrame"
import type { AgentTreeHit } from "./BottomStatus"
import { copyWithNotice, useGlobalKeys } from "./app/use-global-keys"
import { useApplyEffect } from "./app/use-apply-effect"
import {
  attachLocalHost,
  attachedHostStatus,
  createTransientHostStateDeps,
  detachLocalHost,
  flushAttachedHostStateOutbox,
  queueAttachedHostStateAction,
  readAttachedHostStateOutbox,
  readAttachedHost,
  type AttachedHostConnection,
} from "../../handoff/host-state-client"
import { createAttachedProjection, type HostPrompt } from "../state/event-mapper"
import type { AllowedHostStateIntent } from "@cognia/agent-config-types/host-state"
import { HUMAN_MESSAGE_ORIGIN } from "@cognia/agent-contracts/message-origin"

// Register the feature-command clusters (Cognia runtime, MCP, plugins, skills)
// on top of the core catalog. Idempotent — safe at module load.
registerFeatureCommands()

export type InstallOptionResolver = (
  failure: BackendConnectFailure
) => Promise<BackendInstallOption | null>

export type InstallRunner = (deps: {
  method: InstallMethod
  onLine: (line: string) => void
  signal?: AbortSignal
}) => Promise<RunInstallResult>

/**
 * Resolve the installable fix for a failed connect, or `null`. Only a missing
 * binary (`command` failure) has one, and only when an officially-supported
 * method's prerequisites are present here — so a curl installer is never offered
 * without `curl`, nor an npm install without `npm`. Lazy-imports the install
 * stack so a built-in session never parses it.
 */
async function defaultResolveInstallOption(
  failure: BackendConnectFailure
): Promise<BackendInstallOption | null> {
  if (failure.kind !== "command" || !failure.command) return null
  const [{ resolveInstallPlan }, { pickInstallMethod }, { commandExists }] = await Promise.all([
    import("../runtime/backend-install"),
    import("@/lib/ai/agent/external/config/install-methods"),
    import("../../runtime/external/node-backend"),
  ])
  const plan = resolveInstallPlan(failure)
  if (!plan) return null
  const method = await pickInstallMethod(plan.methods, commandExists)
  if (!method) return null
  return { command: failure.command, name: plan.name, method }
}

/** Run an install method, streaming its output. Lazy-imported so only the
 * install path pays for it. Injected in tests so nothing is spawned. */
async function defaultRunInstall(deps: {
  method: InstallMethod
  onLine: (line: string) => void
  signal?: AbortSignal
}): Promise<RunInstallResult> {
  const { runInstall } = await import("../runtime/backend-install")
  return runInstall(deps)
}

export interface AppProps {
  config: ResolvedConfig
  sessionId: string
  createSession?: CreateSession
  /**
   * Factory for a session that runs on an external agent. Kept separate from
   * `createSession` because the active backend is now switchable at runtime
   * (`/backend`), so the App — not the launcher — has to pick between them, and
   * has to hand the external one the connection made during startup so the turn
   * reuses that process instead of spawning a second.
   */
  createExternalSession?: (params: {
    config: ResolvedConfig
    sessionId?: string
    sessionKind?: import("@cognia/agent-config-types").SessionKind
    connection?: {
      agentId: string
      presetId: string
      capabilities?: {
        resume?: boolean
        negotiated?: import("@cognia/plugin-contract/types/agent/external-agent").AcpCapabilities
      }
    }
    onToolHostStatus?: (snapshot: import("../../agent/tool-host/status").ToolHostSnapshot) => void
  }) => AgentSession
  /** Bring the external backend up. Injected so tests never spawn a process. */
  connectBackendFn?: typeof connectBackend
  /** Resolve the installable fix for a missing-command failure. Injected so
   * tests never probe the real filesystem for package managers. */
  resolveInstallOptionFn?: InstallOptionResolver
  /** Run the chosen install method. Injected so tests never spawn an installer. */
  runInstallFn?: InstallRunner
  pushHandoff?: (sessionId: string) => boolean | Promise<boolean>
  /** Override the exit + clock for tests. */
  onExit?: () => void
  /** Give the process owner the backend cleanup to await before closing storage. */
  onShutdown?: (cleanup: Promise<void>) => void
  now?: () => number
  mintId?: () => string
  /** Directory lister for `@` completion; defaults to the real filesystem. */
  listDir?: ListDir
  /** Config home (`~/.cognia`); defaults to the resolved home. */
  home?: string
  /** OS home (`~`); defaults to `os.homedir()`. Threaded to the `/skill`
   * controller so it can reuse Claude Code (`~/.claude/skills`) + Codex
   * (`~/.agents/skills`) skill dirs. */
  osHome?: string
  /** Session-directory reader for `/sessions`; defaults to the real filesystem. */
  readdir?: ReadDir
  /** Transcript reader for `/sessions` + resume; defaults to the real filesystem. */
  transcriptFs?: TranscriptFs
  /**
   * `--no-session`: the agent sessions write their transcript to
   * `transcriptFs` (the transient store), checkpoints stay in memory and the
   * workspace capture records nothing.
   */
  ephemeral?: boolean
  /** Clipboard writer for `/copy`; defaults to the OS clipboard helper. */
  copyClipboard?: (text: string) => Promise<CopyResult>
  /** Terminal wiper for `/clear`; defaults to the ANSI clear-screen sequence. */
  clearScreen?: () => void
  /**
   * Persist a top-level config key to `~/.cognia/config.json` when changed from
   * the `/config` panel; defaults to the real config writer. Returns false on
   * failure so the App can surface a notice without throwing.
   */
  persistConfig?: (key: string, value: string) => boolean
  /**
   * Remember a model for a specific provider in `~/.cognia/config.json`
   * (`providers[id].model`) when picked from `/model`; defaults to the real
   * per-provider writer. Returns false on failure so the App can surface a
   * notice without throwing.
   */
  persistProviderModel?: (providerId: string, modelId: string) => boolean
  /** Test seam for the per-backend model writer (`agentBackends[presetId]`). */
  persistBackendModel?: (presetId: string, modelId: string) => boolean
  /** Test seam for the external agent's own model catalog (`model/list`). */
  listExternalModels?: (agentId: string) => Promise<ExternalModelOption[]>
  /**
   * Persist a freshly-entered provider credential to
   * `~/.cognia/credentials.json` (0600) when the `/provider` key prompt is
   * submitted; defaults to the real {@link setCredential} writer. `account`
   * is the stored account this session uses for the provider, absent for its
   * default one. Returns false on failure (read-only home) so the prompt can
   * surface the error inline.
   */
  persistCredential?: (
    providerId: string,
    secret: string,
    kind: CredentialKind,
    account?: string
  ) => boolean
  /**
   * Flush the CLI-local Dexie after a runtime feature writes to it; defaults to
   * scheduling a debounced snapshot. Injected as a no-op by tests so they never
   * touch the real `~/.cognia/db.json`.
   */
  persistDb?: () => void
  /** Run a `!command` shell-out; defaults to the real local shell. */
  runShell?: (command: string, opts: RunShellOpts) => Promise<ShellResult>
  /** Run an interactive `!command` with inherited terminal I/O while Ink is
   * suspended. Injected in tests so no full-screen child process is launched. */
  runInteractiveShell?: (command: string, opts: RunInteractiveShellOpts) => Promise<ShellResult>
  /** Persist an "Allow always" tool choice; defaults to the real
   * `tool-approvals.json` writer. Injected as a no-op by tests. */
  persistToolApproval?: typeof addToolApproval
  /**
   * Whether `config.cwd` is already trusted. `false` opens the app in the
   * startup phase (welcome banner + "do you trust this folder?" gate). Defaults
   * to `true` so tests render straight into chat; `mount.tsx` passes the real
   * trust-store result. */
  trusted?: boolean
  /** Persist a folder as trusted; defaults to the real trusted-folders writer. */
  trustFolderFn?: (home: string, cwd: string) => void
  /** Dirs-only lister for the startup folder picker; defaults to the real fs. */
  listDirs?: ListDirs
  /** Persist a `/statusbar` change to config.json; defaults to the real writer. */
  persistStatusBar?: (home: string, patch: StatusBarConfig) => void
  /** Persist a `/mascot` change to config.json; defaults to the real writer. */
  persistMascot?: (home: string, patch: MascotConfig) => void
  /** Persist a `/editor <command>` change to config.json; defaults to the real writer. */
  persistEditor?: (home: string, patch: EditorConfig) => void
  /** Spawn the editor for `/open`; defaults to the real `openInEditor` (injected
   * in tests so they never launch a real editor). */
  openInEditorFn?: typeof openInEditor
  /** Read a persisted plan file back (for fresh-session execution after an
   * "Edit plan first"); defaults to a best-effort fs read. Injected in tests. */
  loadPlanFile?: (file: string) => string | null
  /** Persist the `pluginTools` gate (toggled by the effort slider's `ultracode`
   * tier) to config.json; defaults to the real writer. Injected as a no-op by
   * tests so they never touch the real `~/.cognia/config.json`. */
  persistPluginTools?: (home: string, enabled: boolean) => void
  /** Composer history to seed (oldest → newest); defaults to none. `mount.tsx`
   * passes the persisted `~/.cognia/history.json`. */
  initialHistory?: string[]
  /** Slash command to run once on mount, after the trust gate clears — the
   * `--continue` / `--resume` launch flags (`/continue`, `/resume [id]`). */
  initialCommand?: string
  /** Initial prompt from positional CLI args (`cognia-agent chat "fix bug"`, P01). */
  initialPrompt?: string
  /** Reports active session id changes so AppErrorBoundary can `/resume` on reset (P06). */
  onSessionIdChange?: (sessionId: string) => void
  /** Registers a UI Toast sink for process-level crash guards (P05). */
  onRegisterFaultSink?: (sink: CrashFaultCallback | null) => void
  /** Permission mode supplied as a launch-only CLI overlay; never persist it. */
  sessionOnlyPermissionMode?: ResolvedConfig["permissionMode"]
  /** Persist a newly-submitted composer line to the history store; defaults to
   * the real appender. Injected as a no-op by tests. */
  persistHistory?: (entry: string) => void
  /** Resolve the active model's context window + pricing from the catalog;
   * defaults to the real models.dev reader. Injected by tests so they don't
   * touch the catalog and the async dispatch stays deterministic. */
  resolveMeta?: (provider: string, model: string | undefined) => Promise<ModelMeta>
  /** Prime + (if stale) refresh the OpenRouter live-models catalog at boot, so
   * the `/model` picker reflects the synced real-time list. Defaults to the real
   * controller; injected as a no-op by tests so they don't open the db / network. */
  initOpenRouterCatalog?: () => Promise<void>
  /** Discover + register `.claude/commands` / `.cognia/commands` prompt templates
   * as slash commands. Defaults to the real disk scanner; injected as a no-op by
   * tests so they never touch disk. */
  activateCustomCommands?: (opts: { cwd: string; osHome: string }) => Promise<unknown>
  /** Persist a captured plan to `~/.cognia/plans`; defaults to the real writer.
   * Returns the path written (or null on failure). Injected as a no-op by tests. */
  persistPlan?: (home: string, fileName: string, raw: string) => string | null
  /** Start a streaming `/goal` run; defaults to {@link runGoalStreaming}. Injected
   * by tests so they don't touch the CLI-local db / judge. */
  startGoalRun?: typeof runGoalStreaming
  /** Start a streaming `/loop` run; defaults to {@link runLoopStreaming}. Injected
   * by tests so they don't touch the CLI-local db / loop engine. */
  startLoopRun?: typeof runLoopStreaming
  /** Start a streaming `/fix` test-fix loop; defaults to {@link runFixStreaming}.
   * Injected by tests so they don't spawn a real test process. */
  startFixRun?: typeof runFixStreaming
  /** `@` mention candidate sources for the composer popup + submit-time
   * preprocessing. Defaults to the real disk/db providers; injected by tests so
   * the composer never touches a live db / disk. */
  mentionProviders?: MentionProviders
  /** Enable + persist a skill referenced by a `@skill:` mention; defaults to the
   * real `skill-state.json` writer. Injected as a no-op by tests so they never
   * touch the real home. */
  persistSkillEnabled?: (id: string) => void
  /** Read an image off the OS clipboard (Ctrl+V). Defaults to the real
   * cross-platform helper; injected by tests so they never touch a real
   * clipboard. Resolves the temp file path, or null when the clipboard holds no
   * image. */
  readClipboardImage?: () => Promise<{ path: string } | null>
  /** Cheap "is there an image in the clipboard" check for the composer's
   * paste hint; polled on a short interval while the chat is live. Deliberately
   * NOT defaulted — only `mount.tsx` wires the real probe, so tests that render
   * App directly never spawn clipboard helpers. */
  probeClipboardImage?: () => Promise<boolean>
  /** Terminal capability snapshot that gates the fullscreen layout; defaults to
   * the live process (non-TTY ⇒ scrollback). Injected by tests to exercise the
   * fixed-region tree without a real TTY. */
  layoutCapability?: LayoutCapability
  /** Sink for the alternate-screen enter/exit escapes; defaults to the Ink
   * stdout. Injected by tests to assert the lifecycle. */
  screenOut?: ScreenStream
  /** Tap on Ink's committed frames, created by `mount.tsx` and handed to
   * `render()` as the stdout. In-app drag-to-select reads the on-screen text
   * from it; absent (tests, embedders) the feature simply never engages. */
  frames?: FrameBuffer
  /** Registry backing `<Static>` inline graphics sentinel substitution. */
  graphicsTokens?: GraphicsTokenRegistry
  /** True when `mount.tsx` already entered + cleared the alternate screen BEFORE
   * Ink's first paint (the production fullscreen path). The App's alt-screen
   * effect then skips the redundant enter/clear that would otherwise wipe Ink's
   * first frame and leave a blank screen until a resize. Defaults to false so
   * tests (which render App directly) still drive the full enter on mount. */
  altScreenPreEntered?: boolean
  /** Sink for the dynamic terminal-title escapes; defaults to the Ink stdout.
   * Kept distinct from {@link screenOut} so the title writes never pollute the
   * alt-screen lifecycle assertions. Injected by tests to assert the title. */
  titleOut?: TitleStream
  /** Env slice steering terminal-title adaptation (tmux / screen / dumb);
   * defaults to `process.env`. Injected by tests. */
  titleEnv?: TitleEnv
  loadGitDiffFn?: typeof loadGitDiff
}

const defaultMintId = () => mintSessionId()
const defaultPersistDb = () => {
  // Runtime mutations already dirty their own tables through the database
  // middleware. A read-only command must neither open nor dirty the store.
  void flushOpenCliDb().catch(() => {})
}
const defaultLoadPlanFile = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
}

/**
 * Where a resume request ended up: resumed in this pane, moved to a pane for
 * the session's own project, focused in the pane that already shows it,
 * refused because another process writes it, or failed.
 */
type ResumeOutcome =
  { kind: "resumed"; sessionId: string } | { kind: "moved" | "focused" | "refused" | "failed" }

/** External backend registrations this process has made (see the connect effect). */
let backendRegistrationSeq = 0

export function App(props: AppProps) {
  const home = props.home ?? resolveHome(process.env, os.homedir())
  const workspace = useSessionWorkspace(
    { sessionId: props.sessionId, config: props.config, trusted: props.trusted ?? true },
    home,
    !props.transcriptFs && (props.home !== undefined || Boolean(process.stdout.isTTY)),
    props.mintId ?? defaultMintId
  )
  return (
    <>
      {workspace.panes.map(({ launchPrompt, ...pane }, index) => (
        <SessionPane
          key={pane.paneKey}
          {...props}
          {...pane}
          home={home}
          index={index}
          workspace={workspace}
          // The launch request belongs to the launch pane alone: closing it must
          // not hand the request to whichever pane moves into its position.
          initialCommand={pane.paneKey === LAUNCH_PANE_KEY ? props.initialCommand : undefined}
          initialPrompt={pane.paneKey === LAUNCH_PANE_KEY ? props.initialPrompt : launchPrompt}
        />
      ))}
    </>
  )
}

function SessionPane({
  workspace,
  index,
  paneKey,
  replay,
  config,
  sessionId,
  createSession,
  createExternalSession,
  connectBackendFn,
  resolveInstallOptionFn,
  runInstallFn,
  pushHandoff,
  onExit,
  onShutdown,
  now = Date.now,
  mintId = defaultMintId,
  listDir,
  home,
  osHome = os.homedir(),
  readdir,
  transcriptFs,
  ephemeral = false,
  copyClipboard: injectedCopyClipboard,
  persistConfig,
  persistProviderModel,
  persistBackendModel,
  listExternalModels,
  persistCredential,
  clearScreen = clearTerminal,
  persistDb = defaultPersistDb,
  runShell = defaultRunShell,
  runInteractiveShell = defaultRunInteractiveShell,
  persistToolApproval = addToolApproval,
  trusted = true,
  trustFolderFn = defaultTrustFolder,
  listDirs,
  persistStatusBar = setStatusBarConfig,
  persistMascot = setMascotConfig,
  persistEditor = setEditorConfig,
  openInEditorFn = openInEditor,
  loadPlanFile = defaultLoadPlanFile,
  persistPluginTools = setPluginToolsConfig,
  initialHistory = [],
  initialCommand,
  initialPrompt,
  onSessionIdChange,
  onRegisterFaultSink,
  sessionOnlyPermissionMode,
  persistHistory: injectedPersistHistory,
  resolveMeta = resolveModelMeta,
  initOpenRouterCatalog = defaultInitOpenRouterCatalog,
  activateCustomCommands = defaultActivateCustomCommands,
  persistPlan = savePlan,
  startGoalRun = runGoalStreaming,
  startLoopRun = runLoopStreaming,
  startFixRun = runFixStreaming,
  mentionProviders: mentionProvidersProp,
  persistSkillEnabled,
  readClipboardImage = defaultReadClipboardImage,
  probeClipboardImage,
  layoutCapability,
  screenOut,
  frames,
  graphicsTokens,
  altScreenPreEntered,
  titleOut,
  titleEnv,
  loadGitDiffFn = loadGitDiff,
}: AppProps & {
  home: string
  workspace: Workspace
  /** Position on screen, which shifts as earlier panes close. */
  index: number
  /** The pane's stable identity (see `useSessionWorkspace`). */
  paneKey: string
  replay?: boolean
}) {
  const active = workspace.selected === paneKey
  const persistHistory = useCallback(
    (entry: string) => {
      if (injectedPersistHistory) {
        injectedPersistHistory(entry)
        return
      }
      try {
        appendHistory(home, entry)
      } catch {
        // best-effort — a read-only home shouldn't break the turn.
      }
    },
    [injectedPersistHistory, home]
  )
  const { syncTerminal, shutdown, ids, open } = workspace
  const [screenReader] = useState(config.screenReader ?? false)
  const { exit, suspendTerminal, waitUntilRenderFlush } = useApp()
  const externalModelRequestRef = useRef(0)
  const effortRequestRef = useRef(0)
  const [state, reducerDispatch] = useReducer(tuiReducer, undefined, () =>
    createInitialState(config, sessionId, trusted, initialHistory)
  )
  // App-level notices (connection, plan, backend, draft editor) share the
  // apply-effect namespace.
  const te = useMemo(
    () => createCliTranslator(state.config.locale, "cliUiEffects"),
    [state.config.locale]
  )
  // Streamed deltas reach the reducer at most once per stream frame, so Ink's
  // frame window stays open for keystrokes (`state/stream-batcher`). Every
  // dispatch goes through it, so actions keep their order. Each delivery is a
  // frame that animation ticks due around now join (`render/animation-clock`).
  const streamBatcher = useMemo(
    () =>
      createStreamBatcher((action) => {
        reducerDispatch(action)
        animationClock.joinFrame()
      }),
    []
  )
  useEffect(() => () => streamBatcher.dispose(), [streamBatcher])
  const batchedDispatch = streamBatcher.dispatch
  // `btw` messages typed while a turn runs, and the turn-boundary drain that
  // delivers them. Both belong to the conversation on screen: a RESET drops them.
  const steerQueue = useSteerQueue(batchedDispatch)
  const drainRef = useRef<Promise<void> | null>(null)
  // The follow-up drain is defined after the sender, hence the ref hop.
  const drainFollowUpsRef = useRef<() => Promise<void>>(async () => undefined)
  const drainAtTurnBoundary = useCallback(() => void drainFollowUpsRef.current(), [])
  // Async catalogs belong to one overlay opening, including close/reopen in
  // the same React batch. Query and selection changes keep that ownership.
  // The conversation on screen. Every RESET (/clear, /resume, /cd, a cut, a
  // Host attach or detach) replaces it; work typed for one conversation checks
  // it is still current before it reaches the agent.
  const conversationRef = useRef(0)
  const dispatch = useCallback(
    (action: TuiAction) => {
      if (
        action.type === "OVERLAY_OPEN" ||
        action.type === "OVERLAY_CLOSE" ||
        action.type === "RESET"
      ) {
        externalModelRequestRef.current += 1
      }
      if (action.type === "RESET") {
        conversationRef.current += 1
        steerQueue.reset()
        drainRef.current = null
      }
      batchedDispatch(action)
      if (action.type === "SET_LAYOUT") syncTerminal(paneKey, { layout: action.layout })
      if (action.type === "SET_MOUSE") syncTerminal(paneKey, { mouse: action.mode })
      if (action.type === "SET_SELECTION") syncTerminal(paneKey, { selection: action.mode })
    },
    [batchedDispatch, paneKey, steerQueue, syncTerminal]
  )
  const modelContextRef = useRef({ config: state.config, sessionId: state.sessionId })
  useEffect(() => {
    modelContextRef.current = { config: state.config, sessionId: state.sessionId }
  }, [state.config, state.sessionId])
  useEffect(
    () => () => {
      externalModelRequestRef.current += 1
    },
    []
  )
  const copyClipboard = useCallback(
    (text: string) =>
      injectedCopyClipboard
        ? injectedCopyClipboard(text)
        : copyToClipboard(text, {
            osc52: state.config.clipboard?.osc52,
            osc52MaxBytes: state.config.clipboard?.osc52MaxBytes,
          }),
    [injectedCopyClipboard, state.config.clipboard]
  )
  // One owner for the external backend's connect attempt, process, and
  // teardown. A ref (not state) because it is read when a session is lazily
  // created, never rendered. Cancellation here is AUTHORITATIVE: a process that
  // finishes registering after a cancel is reclaimed rather than merely ignored,
  // which is what the old local `cancelled` flag could not do.
  const connectionRef = useRef<BackendConnection | null>(null)
  const lifecycleRef = useRef<BackendLifecycle<BackendConnection> | null>(null)
  const connectingAgentIdRef = useRef<string | null>(null)
  // The install option resolved for the current failure (a ref so the failure
  // page's "install" handler reads the latest without recreating the callback).
  const installOptionRef = useRef<BackendInstallOption | null>(null)
  const installAbortRef = useRef<AbortController | null>(null)
  // An external `/backend` switch is persisted and announced only after
  // `connectBackend` succeeds so a missing or failing backend never overwrites
  // config.json or leaves a false "Switched" notice.
  const pendingBackendPersistRef = useRef<{ previous: string; backend: string } | null>(null)
  const activeBackend = state.config.agentBackend ?? "builtin"
  useEffect(() => {
    // Invalidate an in-flight external catalog read whenever the selected/live
    // backend identity changes. The resolver also checks the connection ref,
    // so disconnects cannot publish their late results.
    externalModelRequestRef.current += 1
  }, [activeBackend, state.backendCapabilities?.backend])
  // Route session creation to the backend the user has selected RIGHT NOW.
  // `/backend` drops the live session, so a changed identity here always lands
  // on a fresh session rather than being ignored by the existing one.
  const claimWriter = useCallback(
    (id: string) => {
      if (!workspace.catalog.claimWriter(id, paneKey)) {
        throw new Error(createCliTranslator(state.config.locale, "cliUiCommon")("sidebar.inUse"))
      }
    },
    [workspace.catalog, paneKey, state.config.locale]
  )
  const activeCreateSession = useCallback<CreateSession>(
    (params) => {
      if (params.sessionId) claimWriter(params.sessionId)
      const selectedBackend = params.config.agentBackend ?? "builtin"
      if (isBuiltinBackend(selectedBackend)) {
        return (createSession ?? createAgentSession)({
          ...params,
          onToolHostStatus: (snapshot) =>
            dispatch({
              type: "BACKEND_CAPABILITIES_UPDATE",
              capabilities: builtinCapabilities(snapshot),
            }),
        })
      }
      if (!createExternalSession) {
        // Refuse rather than quietly answering on the built-in agent — the whole
        // point of the backend selection is that the user knows who replied.
        // `send` catches this and renders it as a turn error.
        throw new Error(`No external-agent session factory is available for "${selectedBackend}".`)
      }
      const connection = connectionRef.current
      if (connection?.backend !== selectedBackend) {
        throw new Error(`The ${selectedBackend} agent is not connected yet.`)
      }
      return createExternalSession({
        ...params,
        ...(connection
          ? {
              connection: {
                agentId: connection.agentId,
                presetId: connection.presetId,
                capabilities: {
                  resume: supportsFeature(connection.capabilities, "resume"),
                  ...(connection.negotiated ? { negotiated: connection.negotiated } : {}),
                },
              },
              onToolHostStatus: (toolHost) => {
                const live = connectionRef.current
                if (!live || live.agentId !== connection.agentId) return
                dispatch({
                  type: "BACKEND_CAPABILITIES_UPDATE",
                  capabilities: externalCapabilities({
                    backend: live.backend,
                    presetId: live.presetId,
                    ...(live.capabilities.protocol ? { protocol: live.capabilities.protocol } : {}),
                    ...(live.negotiated ? { negotiated: live.negotiated } : {}),
                    toolHost,
                  }),
                })
              },
            }
          : {}),
      })
    },
    [createExternalSession, createSession, dispatch, claimWriter]
  )
  // Mounted ONCE for the app's lifetime (never per turn): the external-agent
  // emitter has the default 10-listener cap, and a MaxListenersExceededWarning
  // would print to stderr straight through the Ink frame.
  const { pushLog, clearLogs } = useLogIngest({ dispatch, active })
  const standaloneAgent = useAgentSession({
    config: state.config,
    dispatch,
    onLog: pushLog,
    // Bind the chat session to the live app id so its transcript lands under the
    // id `/export`/`/handoff`/`/resume` read (it tracks `/clear` + `/resume`).
    sessionId: state.parkedSessionId ?? state.sessionId,
    mintId,
    claimWriter,
    createSession: activeCreateSession,
    flushPendingInput: waitUntilRenderFlush,
    ...(state.backendCapabilities ? { capabilities: state.backendCapabilities } : {}),
    ...(transcriptFs ? { transcriptFs } : {}),
    ...(ephemeral ? { ephemeral: true } : {}),
    onSettled: drainAtTurnBoundary,
    // Seed the live auto-approve set from THIS app's home (not the OS home) so
    // it matches `persistToolApproval`'s store and stays hermetic under test.
    resolveApprovedTools: () => readToolApprovals(home, undefined, state.config.cwd),
  })
  // Read the locale through a ref so the Host callbacks keep one identity.
  const localeRef = useRef(state.config.locale)
  useEffect(() => {
    localeRef.current = state.config.locale
  }, [state.config.locale])
  const resolveHostStateMessage = useCallback(
    (key: string, params?: Record<string, string | number>) =>
      createCliTranslator(localeRef.current, "cliHostState")(key, params),
    []
  )
  // Host-state files for this pane. Incognito keeps the attachment record and
  // the outbox in memory: the saved attachment is never restored implicitly and
  // what it sends never lands in `attached-host-outbox.json` (A04).
  const hostDeps = useMemo(
    () =>
      ephemeral
        ? createTransientHostStateDeps(home)
        : { home, pane: { remember: paneKey === LAUNCH_PANE_KEY } },
    [ephemeral, home, paneKey]
  )
  // The attach still connecting, if any: resolves whether it attached. A
  // message sent meanwhile waits for it instead of failing for a missing
  // connection (A07).
  const hostAttachingRef = useRef<Promise<boolean> | null>(null)
  const attachedHostAbortRef = useRef<AbortController | null>(null)
  const attachedHostConnectionRef = useRef<AttachedHostConnection | null>(null)
  const projectionRef = useRef<ReturnType<typeof createAttachedProjection> | null>(null)
  const [hostPrompt, setHostPrompt] = useState<HostPrompt>()
  // An @agent invocation can own a local permission while this pane is
  // attached. Keep the Host request available when the local gate closes.
  useEffect(() => {
    const current = state.overlay
    const remote = (current.kind === "permission" || current.kind === "askUser") && current.host
    if (!remote && current.kind !== "none") return
    if (!hostPrompt) {
      if (remote) dispatch({ type: "OVERLAY_CLOSE", ifKind: current.kind })
      return
    }
    if (
      remote &&
      ((current.kind === "permission" &&
        hostPrompt.kind === "permission" &&
        current.req === hostPrompt.req) ||
        (current.kind === "askUser" &&
          hostPrompt.kind === "askUser" &&
          current.request === hostPrompt.request))
    )
      return
    dispatch({ type: "OVERLAY_OPEN", overlay: hostPrompt, replace: true })
  }, [dispatch, hostPrompt, state.overlay])
  const restoreHostQueue = useCallback(() => {
    const text = steerQueue.takeSteer()
    if (text) dispatch({ type: "RESTORE_QUEUED_INPUT", text, imagePaths: [] })
  }, [dispatch, steerQueue])
  const localView = useRef<Pick<typeof state, "sessionId" | "cells"> | null>(null)
  const currentView = useRef({ sessionId: state.sessionId, cells: state.cells })
  useEffect(() => {
    currentView.current = { sessionId: state.sessionId, cells: state.cells }
  }, [state.sessionId, state.cells])
  const leaveAttachment = useCallback(() => {
    if (projectionRef.current) restoreHostQueue()
    attachedHostAbortRef.current?.abort()
    attachedHostAbortRef.current = null
    attachedHostConnectionRef.current = null
    const view = localView.current
    if (view) {
      localView.current = null
      dispatch({ type: "RESET", sessionId: view.sessionId })
      dispatch({ type: "LOAD_CELLS", cells: view.cells })
    }
    // Report any unsubmitted input in the restored view, after RESET.
    projectionRef.current?.end()
    projectionRef.current = null
  }, [dispatch, restoreHostQueue])
  const attachHost = useCallback(
    async (options: { targetId: string; sessionId?: string; accountId?: string }) => {
      // A local turn still streaming would finish into the Host's view.
      if (standaloneAgent.sendInFlight()) throw new Error(resolveHostStateMessage("attachBusy"))
      if (projectionRef.current) restoreHostQueue()
      attachedHostAbortRef.current?.abort()
      attachedHostConnectionRef.current = null
      projectionRef.current?.end()
      // Follow-ups queued during a Host turn go out when it ends, whoever
      // started it (A09). A turn ended by losing the connection is not an
      // idle boundary: unsubmitted text returns to the composer.
      const controller = new AbortController()
      const projection = createAttachedProjection(
        dispatch,
        () => {
          if (attachedHostConnectionRef.current) drainAtTurnBoundary()
        },
        setHostPrompt,
        resolveHostStateMessage,
        () => {
          attachedHostConnectionRef.current = null
          restoreHostQueue()
          controller.abort(new Error(resolveHostStateMessage("unavailable")))
        }
      )
      projectionRef.current = projection
      localView.current ??= currentView.current
      dispatch({ type: "RESET", sessionId: options.sessionId ?? options.targetId, attached: true })
      attachedHostAbortRef.current = controller
      let settleAttempt!: (attached: boolean) => void
      const attempt = new Promise<boolean>((resolve) => {
        settleAttempt = resolve
      })
      hostAttachingRef.current = attempt
      try {
        const connection = await attachLocalHost(
          {
            ...options,
            signal: controller.signal,
            needsAgentReplay: () => projection.needsAgentReplay,
            onAgentEventGap: () => projection.agentGap(),
            onHostStateSnapshot: (snapshot) => {
              if (controller.signal.aborted) return
              projection.snapshot(snapshot)
            },
            onHostStateEvent: (event) => {
              if (controller.signal.aborted) return
              if (event.mutation) projection.mutation(event.mutation)
              if (event.outcome === "rejected" || event.outcome === "conflicted") {
                dispatch({
                  type: "NOTICE",
                  message: resolveHostStateMessage("outcome", {
                    outcome: event.outcome,
                    code: event.rejection?.code ?? "unknown",
                  }),
                  severity: "warn",
                })
              }
            },
            onAgentEvent: (envelope) => {
              if (
                controller.signal.aborted ||
                !options.sessionId ||
                envelope.sessionId !== options.sessionId
              )
                return
              projection.agent(envelope)
            },
          },
          hostDeps
        )
        controller.signal.throwIfAborted()
        attachedHostConnectionRef.current = connection
        for (const subscription of connection.subscriptions) {
          void subscription.catch((error: unknown) => {
            if (controller.signal.aborted) return
            controller.abort()
            attachedHostConnectionRef.current = null
            restoreHostQueue()
            projection.end({ type: "TURN_ABORTED" })
            dispatch({
              type: "NOTICE",
              message: resolveHostStateMessage("disconnected", {
                error: errorMessage(error),
              }),
              severity: "error",
            })
          })
        }
        await flushAttachedHostStateOutbox(connection, hostDeps)
        controller.signal.throwIfAborted()
        settleAttempt(true)
        // Incognito keeps nothing Cognia controls on disk, but the Host itself
        // keeps the conversation: say so instead of implying otherwise.
        if (ephemeral) {
          dispatch({
            type: "NOTICE",
            message: resolveHostStateMessage("incognitoHostKeeps"),
            severity: "warn",
          })
        }
        return resolveHostStateMessage("attached", {
          target: connection.record.runtimeTargetId,
          session: connection.record.sessionId
            ? resolveHostStateMessage("sessionSuffix", { session: connection.record.sessionId })
            : "",
          generation: connection.record.hostGeneration,
        })
      } catch (error) {
        settleAttempt(false)
        if (attachedHostAbortRef.current === controller) leaveAttachment()
        throw error
      } finally {
        if (hostAttachingRef.current === attempt) hostAttachingRef.current = null
      }
    },
    [
      dispatch,
      drainAtTurnBoundary,
      ephemeral,
      hostDeps,
      leaveAttachment,
      restoreHostQueue,
      resolveHostStateMessage,
      standaloneAgent,
    ]
  )
  const detachHost = useCallback(async () => {
    leaveAttachment()
    detachLocalHost(hostDeps)
    return resolveHostStateMessage("detached")
  }, [hostDeps, leaveAttachment, resolveHostStateMessage])
  const hostSyncStatus = useCallback(async () => {
    if (!projectionRef.current) return resolveHostStateMessage("standalone")
    if (!attachedHostConnectionRef.current) return resolveHostStateMessage("unavailable")
    const connection = await attachedHostStatus(hostDeps)
    if (!connection) return resolveHostStateMessage("standalone")
    const { record, status } = connection
    if (record.hostId !== status.hostId || record.hostGeneration !== status.hostGeneration)
      return resolveHostStateMessage("unavailable")
    const rows = readAttachedHostStateOutbox(hostDeps).filter(
      (row) =>
        row.action.accountId === record.accountId &&
        row.action.runtimeTargetId === record.runtimeTargetId &&
        row.action.hostId === record.hostId &&
        row.action.hostGeneration === record.hostGeneration &&
        row.action.sessionId === record.sessionId
    )
    const pending = rows.filter(
      (row) => row.status === "pending" || row.status === "sending"
    ).length
    const terminal = rows.filter(
      (row) => row.status === "rejected" || row.status === "conflicted"
    ).length
    return resolveHostStateMessage("status", {
      target: record.runtimeTargetId,
      generation: status.hostGeneration,
      hostSeq: status.hostSeq,
      pending,
      terminal,
      pendingDispatch: status.pendingDispatch,
      pendingBroadcast: status.pendingBroadcast,
    })
  }, [hostDeps, resolveHostStateMessage])
  useEffect(
    () => () => {
      attachedHostAbortRef.current?.abort()
      attachedHostAbortRef.current = null
      attachedHostConnectionRef.current = null
      projectionRef.current?.end()
      projectionRef.current = null
    },
    []
  )
  // The saved attachment is restored once, by the launch pane. The effect's
  // inputs change identity on every render (the agent API object is rebuilt),
  // and re-running it opened a new Host connection each time; switching and
  // retrying are explicit `/host` actions.
  const autoReattachedRef = useRef(false)
  useEffect(() => {
    if (paneKey !== LAUNCH_PANE_KEY || autoReattachedRef.current) return
    autoReattachedRef.current = true
    let record: ReturnType<typeof readAttachedHost>
    try {
      record = readAttachedHost({ home })
    } catch (error) {
      if (ephemeral) return
      dispatch({
        type: "NOTICE",
        message: resolveHostStateMessage("invalidSavedAttachment", {
          error: errorMessage(error),
        }),
        severity: "error",
      })
      return
    }
    if (!record) return
    // An incognito launch does not inherit the saved attachment: the Host
    // would keep everything sent here. `/attach` connects on purpose.
    if (ephemeral) {
      dispatch({ type: "NOTICE", message: resolveHostStateMessage("incognitoNotRestored") })
      return
    }
    void attachHost({
      targetId: record.runtimeTargetId,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      accountId: record.accountId,
    })
      .then((message) => dispatch({ type: "NOTICE", message }))
      .catch((error: unknown) =>
        dispatch({
          type: "NOTICE",
          message: resolveHostStateMessage("reattachFailed", {
            error: errorMessage(error),
          }),
          severity: "warn",
        })
      )
  }, [attachHost, dispatch, ephemeral, home, paneKey, resolveHostStateMessage])
  const submitAttachedIntent = useCallback(
    async (intent: AllowedHostStateIntent) => {
      const connection = attachedHostConnectionRef.current
      if (!connection) return null
      const action = queueAttachedHostStateAction(connection.record, intent, hostDeps)
      const rows = await flushAttachedHostStateOutbox(connection, hostDeps)
      const row = rows.find((candidate) => candidate.action.actionId === action.actionId)
      if (!row?.receipt) throw new Error(row?.lastError ?? "host_state_receipt_missing")
      if (row.status === "rejected" || row.status === "conflicted") {
        throw new Error(row.receipt.rejection?.code ?? `host_state_${row.status}`)
      }
      return row.receipt
    },
    [hostDeps]
  )
  const respondToHost = useCallback(
    (
      projection: ReturnType<typeof createAttachedProjection>,
      intent: Extract<AllowedHostStateIntent, { kind: "approval.respond" | "elicitation.respond" }>
    ) => {
      void submitAttachedIntent(intent).catch((error: unknown) => {
        if (projectionRef.current !== projection) return
        projection.release(intent.requestId)
        dispatch({
          type: "NOTICE",
          severity: "warn",
          message: resolveHostStateMessage(
            intent.kind === "approval.respond" ? "approvalPending" : "answerPending",
            { error: errorMessage(error) }
          ),
        })
      })
    },
    [dispatch, resolveHostStateMessage, submitAttachedIntent]
  )
  // While a Host is attached it owns the conversation on screen. Every member
  // is decided here — no spread of the standalone API — so an operation on the
  // local session can never act behind the Host's view: it is routed to the
  // Host, leaves the Host first (like `/clear`), or is refused with a notice.
  const agent = useMemo<AgentSessionApi>(() => {
    const hostOwned = (): boolean => {
      if (!projectionRef.current) return false
      dispatch({ type: "NOTICE", message: resolveHostStateMessage("hostOwned"), severity: "warn" })
      return true
    }
    const leaveHost = async () => {
      if (projectionRef.current) await detachHost()
    }
    return {
      sendInFlight() {
        return projectionRef.current?.busy ?? standaloneAgent.sendInFlight()
      },
      async send(prompt, preparePrompt, messageOrigin) {
        const projection = projectionRef.current
        if (!projection) return standaloneAgent.send(prompt, preparePrompt, messageOrigin)
        const attaching = hostAttachingRef.current
        // Until the outbox has accepted this exact message the composer owns
        // it. Never resubmit it to a different binding after an await.
        const keep = (reason = "promptKept") => {
          dispatch({ type: "RESTORE_QUEUED_INPUT", text: prompt, imagePaths: [] })
          dispatch({ type: "NOTICE", message: resolveHostStateMessage(reason), severity: "warn" })
          return null
        }
        return projection.serialize(async (handoff) => {
          if (attaching && !(await attaching)) return null
          const connection = attachedHostConnectionRef.current
          if (!connection || projectionRef.current !== projection) return null
          if (!connection.record.sessionId) return keep("sessionRequired")
          let actionId: string | undefined
          try {
            const text = preparePrompt ? await preparePrompt() : prompt
            if (connection !== attachedHostConnectionRef.current) return null
            const action = queueAttachedHostStateAction(
              connection.record,
              {
                kind: "message.enqueue",
                messageId: randomUUID(),
                text,
                attachments: [],
              },
              hostDeps
            )
            handoff()
            actionId = action.actionId
            const finished = projection.begin(actionId, text)
            const rows = await flushAttachedHostStateOutbox(connection, hostDeps)
            const row = rows.find((candidate) => candidate.action.actionId === actionId)
            if (!row?.receipt) throw new Error(row?.lastError ?? "host_state_receipt_missing")
            if (row.status === "rejected" || row.status === "conflicted")
              throw new Error(row.receipt.rejection?.code ?? "host_state_" + row.status)
            const ended = await finished
            return ended?.type === "TURN_COMMIT" ? ended.result : null
          } catch (error) {
            if (connection !== attachedHostConnectionRef.current) return null
            if (!actionId) {
              dispatch({ type: "RESTORE_QUEUED_INPUT", text: prompt, imagePaths: [] })
              dispatch({ type: "NOTICE", severity: "error", message: errorMessage(error) })
            } else {
              projection.fail(actionId, errorMessage(error))
            }
            return null
          }
        }, keep)
      },
      abort() {
        if (!attachedHostConnectionRef.current) {
          standaloneAgent.abort()
          return
        }
        const projection = projectionRef.current
        const releaseAbort = projection?.beginAbort()
        if (!releaseAbort) return
        const expectedTurnId = projection?.turnId
        if (!expectedTurnId) {
          queueMicrotask(releaseAbort)
          dispatch({
            type: "NOTICE",
            message: resolveHostStateMessage("abortPending", {
              error: "host_state_turn_not_running",
            }),
            severity: "warn",
          })
          return
        }
        void submitAttachedIntent({ kind: "turn.abort", expectedTurnId }).catch(
          (error: unknown) => {
            if (projection !== projectionRef.current) return
            releaseAbort()
            dispatch({
              type: "NOTICE",
              message: resolveHostStateMessage("abortPending", {
                error: errorMessage(error),
              }),
              severity: "warn",
            })
          }
        )
      },
      denyPendingPermissions(message) {
        // Attached or not, the local gate is the thing holding the resolver for
        // a locally-driven turn; when a host owns the turn its own approval
        // plane is answered through `resolvePermission` below.
        return standaloneAgent.denyPendingPermissions(message)
      },
      resolvePermission(decision) {
        const overlay = state.overlay
        if (overlay.kind !== "permission") return
        if (!overlay.host) {
          if (standaloneAgent.isCurrentPermission?.(overlay.req) !== false)
            standaloneAgent.resolvePermission(decision)
          return
        }
        const projection = projectionRef.current
        if (
          !attachedHostConnectionRef.current ||
          projection?.permission?.req !== overlay.req ||
          !projection.permission.choices.some((choice) => choice.value === decision.decision)
        )
          return
        const requestId = overlay.req.requestId
        projection.resolve(requestId)
        respondToHost(projection, {
          kind: "approval.respond",
          requestId,
          decision: decision.decision,
        })
      },
      ...(standaloneAgent.isCurrentPermission
        ? { isCurrentPermission: standaloneAgent.isCurrentPermission }
        : {}),
      rememberApproval: standaloneAgent.rememberApproval,
      // Identity changes start a local session: leave the Host first.
      async clear(id) {
        await leaveHost()
        return standaloneAgent.clear(id)
      },
      async resume(id, cells) {
        await leaveHost()
        return standaloneAgent.resume(id, cells)
      },
      async switchBackend(backend) {
        await leaveHost()
        return standaloneAgent.switchBackend(backend)
      },
      async switchProvider(provider, model) {
        await leaveHost()
        return standaloneAgent.switchProvider(provider, model)
      },
      async changeCwd(dir, project) {
        await leaveHost()
        return standaloneAgent.changeCwd(dir, project)
      },
      // Settings of the local session; they take effect when it next runs.
      switchModel: standaloneAgent.switchModel,
      listModels: standaloneAgent.listModels,
      listThinkingLevels: standaloneAgent.listThinkingLevels,
      applyThinkingLevel: standaloneAgent.applyThinkingLevel,
      switchMode: standaloneAgent.switchMode,
      switchThinking: standaloneAgent.switchThinking,
      switchAgentMode: standaloneAgent.switchAgentMode,
      invalidate: standaloneAgent.invalidate,
      ...(standaloneAgent.reloadHooks ? { reloadHooks: standaloneAgent.reloadHooks } : {}),
      ...(standaloneAgent.prepareForSubagent
        ? { prepareForSubagent: standaloneAgent.prepareForSubagent }
        : {}),
      ...(standaloneAgent.requestSubagentPermission
        ? { requestSubagentPermission: standaloneAgent.requestSubagentPermission }
        : {}),
      ...(standaloneAgent.awaitSubagentApprovals
        ? { awaitSubagentApprovals: standaloneAgent.awaitSubagentApprovals }
        : {}),
      // History and context of the local session: not the one on screen.
      async compact(focus, fromCheckpoint) {
        if (hostOwned()) return
        return standaloneAgent.compact(focus, fromCheckpoint)
      },
      async stopTask(taskId) {
        if (projectionRef.current) return false
        return standaloneAgent.stopTask(taskId)
      },
      listCheckpoints() {
        return projectionRef.current ? [] : standaloneAgent.listCheckpoints()
      },
      async redo() {
        if (hostOwned()) return
        return standaloneAgent.redo()
      },
      async rewind(seq, scope, cells) {
        if (hostOwned()) return
        return standaloneAgent.rewind(seq, scope, cells)
      },
      async listPatchRecoveries() {
        return projectionRef.current ? [] : standaloneAgent.listPatchRecoveries()
      },
      async recoverPartialPatch(recoveryId) {
        if (hostOwned()) return
        return standaloneAgent.recoverPartialPatch(recoveryId)
      },
      async forkConversationAt(index, cells) {
        if (hostOwned()) return false
        return standaloneAgent.forkConversationAt(index, cells)
      },
      // Forward live mid-turn steering so `agent.steer` is actually reachable
      // while a local turn streams (P12). Attached-Host turns queue synchronously.
      ...(standaloneAgent.steer
        ? {
            async steer(text: string) {
              if (projectionRef.current) return false
              return standaloneAgent.steer!(text)
            },
          }
        : {}),
      // Copilot turns are local sends; the Host would receive them instead.
      enterCopilot(workflowId) {
        if (hostOwned()) return
        standaloneAgent.enterCopilot(workflowId)
      },
      exitCopilot: standaloneAgent.exitCopilot,
      close: standaloneAgent.close,
    }
  }, [
    detachHost,
    dispatch,
    hostDeps,
    resolveHostStateMessage,
    standaloneAgent,
    state.overlay,
    respondToHost,
    submitAttachedIntent,
  ])
  const previewCleanup = useRef<(() => void) | undefined>(undefined)
  const invalidateSession = agent.invalidate
  useEffect(
    () => () => {
      if (previewCleanup.current) {
        previewCleanup.current()
        previewCleanup.current = undefined
        invalidateSession()
      }
    },
    [
      active,
      state.attached,
      state.sessionId,
      state.config.cwd,
      state.config.permissionMode,
      state.config.sandbox,
      activeBackend,
      invalidateSession,
    ]
  )
  const busy = isBusy(state)
  const overlayOpen = state.overlay.kind !== "none"
  // Terminal focus from CSI ?1004h reports (CSI I / CSI O, P04/P08/P09). Ink
  // drops those reports before `useInput`, so the input router's raw stdin tap
  // reads them; `undefined` until the terminal sends one (many never do).
  const terminalFocused = useTerminalFocus()
  // Keep AppErrorBoundary recovery & process-level crash Toast sink synced (P05/P06).
  useEffect(() => {
    if (active) onSessionIdChange?.(state.sessionId)
  }, [active, state.sessionId, onSessionIdChange])
  useEffect(() => {
    if (!active || !onRegisterFaultSink) return
    onRegisterFaultSink((source, err) => {
      const msg = errorMessage(err)
      dispatch({
        type: "TOAST_PUSH",
        severity: "error",
        message: te("app.fault", { source, error: msg.slice(0, 120) }),
      })
    })
    return () => onRegisterFaultSink(null)
  }, [active, onRegisterFaultSink, dispatch, te])

  // Poll the OS clipboard so the composer can advertise the paste-image chord
  // only while the terminal is focused and no modal owns input (P04/P08).
  const clipboardImageReady = useClipboardImageMonitor({
    probe: probeClipboardImage,
    active: active && state.phase === "chat" && !overlayOpen,
    focused: terminalFocused,
  })
  const [interruptedBackgroundSubagents, setInterruptedBackgroundSubagents] = useState(0)

  // Session-enabled skill ids — drives the ●/○ badge in the `@` mention popup and
  // is kept live so a Shift+Tab toggle reflects immediately. Seeded from
  // `skill-state.json` under THIS app's home (best-effort; empty on a fresh home).
  const [enabledSkillIds, setEnabledSkillIds] = useState<Set<string>>(() => {
    try {
      return readEnabledSkills(home)
    } catch {
      return new Set<string>()
    }
  })
  // Flip a skill's enabled state from the popup: persist, refresh the live set so
  // the badge updates, and invalidate the cached SendOptions so the next turn
  // reflects the change. Routes through the injected `persistSkillEnabled` writer
  // when present (tests) but always derives the new set locally.
  const toggleSkillEnabled = useCallback(
    (id: string, enabled: boolean) => {
      try {
        setSkillEnabled(home, id, enabled)
      } catch {
        // read-only home shouldn't break the popup; the in-memory set still updates.
      }
      setEnabledSkillIds((prev) => {
        const next = new Set(prev)
        if (enabled) next.add(id)
        else next.delete(id)
        return next
      })
      agent.invalidate()
      dispatch({
        type: "NOTICE",
        message: te(enabled ? "app.skillEnabled" : "app.skillDisabled", { id }),
      })
    },
    [agent, dispatch, home, te]
  )
  // Whether the composer popup currently owns input — read by the wheel handler
  // so the transcript doesn't scroll while the popup is being wheel-scrolled.
  const composerPopupOpen = useRef(false)
  // The run-state chip row in the BottomStatus, so a click on the subagent chip
  // opens the `/agents` panel (parity with Ctrl+B).
  const subagentChipRef = useRef<DOMElement | null>(null)
  // The running-agents tree in the BottomStatus: BottomStatus publishes the
  // rendered box + agent rows here so a click on a row opens that agent's live
  // run page directly (Claude Code parity).
  const agentTreeRef = useRef<AgentTreeHit | null>(null)
  // The persistent status footer row + its rendered segments, so a click on the
  // model/mode/thinking segment opens the matching picker (Claude Code parity).
  const footerRowRef = useRef<DOMElement | null>(null)
  const footerSegmentsRef = useRef<StatusSegmentView[] | null>(null)
  // The fullscreen scroll viewport's content box (its `marginTop={-offset}`
  // encodes the scroll position), so a transcript click can be mapped to the
  // cell under it when the click-to-expand pref is on.
  const scrollContentRef = useRef<DOMElement | null>(null)
  // Stable callbacks for the memoized <Input>: an inline arrow / default-param
  // arrow would be a fresh reference each render and defeat React.memo, making
  // the composer re-render (and re-run slash/mention matching) on every delta.
  const handlePopupOpenChange = useCallback((open: boolean) => {
    composerPopupOpen.current = open
  }, [])
  const vimNormalActiveRef = useRef(false)
  const handleVimModeChange = useCallback((mode: "insert" | "normal" | "replace") => {
    vimNormalActiveRef.current = mode === "normal"
  }, [])
  const persistHistoryRef = useRef(persistHistory)
  useEffect(() => {
    persistHistoryRef.current = persistHistory
  }, [persistHistory])
  const handleHistoryPush = useCallback((entry: string) => {
    persistHistoryRef.current(entry)
  }, [])

  // Bridge the `ask_user` elicitation store into the overlay system: when the
  // agent calls `ask_user`, mirror the active prompt into an `askUser` overlay
  // and hand the dialog a resolver that settles the blocked tool call. Without
  // this the tool call never resolves and the turn hangs.
  const localAskUser = useAskUserOverlay(
    state.overlay.kind === "askUser" && state.overlay.host ? "none" : state.overlay.kind,
    dispatch,
    state.sessionId,
    active,
    ids
  )
  const askUser: typeof localAskUser = {
    resolve(answer, requestId) {
      const overlay = state.overlay
      if (overlay.kind !== "askUser" || !overlay.host)
        return localAskUser.resolve(answer, requestId)
      const projection = projectionRef.current
      if (!attachedHostConnectionRef.current || !projection || overlay.requestId !== requestId)
        return
      const intent = projection.answer(overlay.request, answer)
      if (intent?.kind === "elicitation.respond") respondToHost(projection, intent)
    },
  }

  // Composer inline-autosuggest tiers. The local one is opt-out; the model one
  // is opt-in (it bills) and resolves its client lazily on first use, so a
  // configured-but-unused tier costs nothing. Memoised on the inputs the
  // completion closure actually captures, so the composer's engine is not torn
  // down on unrelated config churn.
  const localSuggestEnabled = isLocalSuggestEnabled(state.config)
  const aiSuggestEnabled = isAiSuggestEnabled(state.config)
  const aiComplete = useMemo(
    () =>
      aiSuggestEnabled
        ? createTuiInlineComplete({ sessionId: state.sessionId, config: state.config })
        : null,
    [aiSuggestEnabled, state.sessionId, state.config]
  )
  // The agent tier. Separate from `aiComplete` because it resolves its
  // credentials somewhere else entirely — a headless turn rather than a
  // settings key — which is what lets it work on a subscription and against
  // every external agent. Never runs on a keystroke; the composer binds it to
  // alt+\.
  const agentSuggestEnabled = isAgentSuggestEnabled(state.config)
  const agentComplete = useMemo(
    () => (agentSuggestEnabled ? createTuiAgentComplete({ config: state.config }) : null),
    [agentSuggestEnabled, state.config]
  )

  // `@` mention providers — shared by the composer popup and submit-time
  // preprocessing. Reuse the same skill/agent discovery the `/skill` + `/agents`
  // controllers use. Rebuilt only when the cwd / skill config changes.
  const mentionProviders = useMemo(
    () =>
      mentionProvidersProp ??
      createMentionProviders({
        cwd: state.config.cwd,
        home,
        osHome,
        roots: [state.config.cwd, home],
        externalSkills: state.config.externalSkills,
        skillDirs: state.config.skillDirs,
      }),
    [
      mentionProvidersProp,
      state.config.cwd,
      home,
      osHome,
      state.config.externalSkills,
      state.config.skillDirs,
    ]
  )
  // Resolve the active colour palette from the theme config. Re-resolves only
  // when the theme name changes (reuse/custom themes read a file; built-ins
  // don't), so the whole UI recolours in place on `/theme`. `resolveTheme` only
  // reads `config.theme`; pinning deps to the theme name avoids re-reading
  // reuse/custom theme files on every unrelated config change.
  const [previewTheme, setPreviewTheme] = useState<string | null>(null)
  const activeThemeName =
    state.overlay.kind === "settings" && previewTheme ? previewTheme : state.config.theme
  const themePalette = useMemo(
    () =>
      resolveTheme(
        { ...state.config, theme: activeThemeName },
        { osHome, cogniaHome: home, read: readThemeFile }
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeThemeName, osHome, home]
  )
  // Resolved transcript render preferences (highlight/line-numbers/truncation),
  // re-derived only when the `render` config object changes.
  const t = useMemo(
    () => createCliTranslator(state.config.locale, "cliUiCommon"),
    [state.config.locale]
  )
  const renderPrefs = useMemo(
    () =>
      resolveRenderConfig(
        screenReader
          ? { ...state.config.render, streamReveal: false, syntaxHighlightInline: false }
          : state.config.render
      ),
    [state.config.render, screenReader]
  )
  // Resolved copy/clipboard notice strings (defaults ⊕ user overrides).
  const notices = useMemo(() => resolveNotices(state.config.notices), [state.config.notices])
  // Resolved keyboard bindings (defaults ⊕ user overrides), for both the global
  // chord handler below and the composer's editor chords.
  const keybindings = useMemo(
    () => resolveKeybindings(state.config.keybindings),
    [state.config.keybindings]
  )
  // Abort controller for the active background runtime run (goal/workflow/…).
  // Exposed to `useApplyEffect` through stable accessors (not the raw ref) so the
  // hook never mutates a prop.
  const runtimeAbort = useRef<AbortController | null>(null)
  const runtimeWork = useRef(new Set<Promise<unknown>>())
  const trackRuntimeWork = useCallback((work: Promise<unknown>) => {
    runtimeWork.current.add(work)
    void work.finally(() => runtimeWork.current.delete(work)).catch(() => {})
  }, [])
  const setRuntimeAbort = useCallback((c: AbortController | null) => {
    runtimeAbort.current = c
  }, [])
  const getRuntimeAbort = useCallback(() => runtimeAbort.current, [])

  // Effective layout: the configured preference (default `fullscreen`) gated by
  // terminal capability — a non-TTY / dumb terminal always falls back to the
  // scrollback `<Static>` tree (which is also why every existing test, rendered
  // under jsdom with no TTY, keeps the historic layout untouched).
  const capability = layoutCapability ?? readLayoutCapability()
  const fullscreen =
    !screenReader && resolveLayoutMode(state.config.layout, capability) === "fullscreen"
  // Fullscreen mouse model (default = native click-drag selection). Drives the
  // alt-screen mouse escapes below and whether the wheel scrolls the transcript.
  const mouseMode = state.config.mouse ?? DEFAULT_MOUSE_MODE
  // In-app drag-to-select. Only engages in fullscreen (the layout that owns the
  // mouse) and only once a frame buffer is available to select over.
  const selectionMode = state.config.selection ?? DEFAULT_SELECTION_MODE

  const { stdout } = useStdout()
  // Sink for the alt-screen enter/exit + mouse escapes (also re-applied live by
  // `applyEffect`'s `mouse` case, so it stays in App scope).
  const screen: ScreenStream = screenOut ?? (stdout as unknown as ScreenStream)

  const runSuspendedInteractiveShell = useCallback(
    async (command: string, opts: RunInteractiveShellOpts) => {
      let result: ShellResult | undefined
      await suspendTerminal(async () => {
        // Ink owns raw input, but Cognia owns these terminal modes. Release
        // them too so clicks cannot become escape-sequence input in the child.
        resetMouse(screen)
        if (fullscreen) exitAltScreen(screen)
        try {
          result = await runInteractiveShell(command, opts)
        } finally {
          resetMouse(screen)
          if (fullscreen) {
            enterAltScreen(screen)
            applyMouseMode(mouseMode, screen, { drag: selectionMode !== "off" })
          }
        }
      })
      if (!result) throw new Error("Interactive shell exited without a result")
      return result
    },
    [runInteractiveShell, suspendTerminal, screen, fullscreen, mouseMode, selectionMode]
  )

  // The `!command` shell-out cluster (live cells + foreground/background lifecycle
  // + last-failure capture for `/analyze`). `runBash` is consumed by `applyEffect`
  // and `handleSubmit`; the kill/background entry points by the key handler.
  const {
    runBash,
    backgroundForegroundBash,
    killForegroundBash,
    killBash,
    foregroundBash,
    hasForegroundRun,
    sendInputToForeground,
    takeLastFailedBash,
    takePendingBashContext,
  } = useBashShellout(
    runShell,
    state.config.cwd,
    dispatch,
    runSuspendedInteractiveShell,
    state.sessionId,
    state.config.locale
  )

  // Double-Esc backtrack-to-edit selection (armed/disarmed state + timer).
  const { backtrackArmed, backtrackArmedRef, armBacktrack, disarmBacktrack } = useBacktrack()

  // `btw` steer mirror — the ref the async goal/loop driver + plain-turn drain
  // read, plus `takeSteer` to drain the queue into one framed prompt.
  const { takeSteer } = steerQueue

  // Background sub-agent completion push: a run this session started settles
  // ⇒ its result is injected as a framed turn while the session is idle, or
  // queued behind the running turn and drained with the `btw` steers.
  const deliverBackgroundResults = useCallback(
    async (framed: string) => {
      const sent = await agent.send(framed)
      if (sent && modelContextRef.current.sessionId === state.sessionId)
        await drainFollowUpsRef.current()
      return sent !== null
    },
    [agent, state.sessionId]
  )
  const {
    takeBackgroundResults,
    pendingCount: pendingBackgroundResults,
    settleSeq: backgroundSettleSeq,
  } = useBackgroundResults({
    enabled: !state.attached && state.phase === "chat",
    sessionId: state.sessionId,
    home,
    dispatch,
    idle: !busy && runtimeAbort.current === null && state.copilot === undefined,
    deliver: deliverBackgroundResults,
  })

  const footerBackgroundSubagents = useMemo(() => {
    void state.inflight.tools
    void backgroundSettleSeq
    // Scope to this chat session so the footer counts only the background
    // subagents the current session started (the registry is process-global).
    // Recomputed on each tool event AND on each settlement this session owns,
    // so a run finishing while the model is idle drops the count at once.
    return countRunningCliBackgroundRuns(state.sessionId)
  }, [state.inflight.tools, backgroundSettleSeq, state.sessionId])
  const persist = useCallback(
    (key: string, value: string): boolean => {
      try {
        if (persistConfig) return persistConfig(key, value)
        setConfigValue(home, key, value)
        return true
      } catch {
        return false
      }
    },
    [home, persistConfig]
  )
  const close = useCallback(() => {
    dispatch({ type: "EXIT" })
    agent.abort()
    getRuntimeAbort()?.abort()
    return (async () => {
      try {
        // Cancellation must finish journaling a manual child before its shared
        // sidecar and database are retired.
        await Promise.allSettled([...runtimeWork.current])
        await agent.close()
      } finally {
        const lifecycle = lifecycleRef.current
        if (lifecycle) await lifecycle.dispose()
        else await disconnectBackend(connectionRef.current)
        connectionRef.current = null
      }
    })().catch(() => {
      // A stopped backend must not turn teardown into an unhandled rejection.
    })
  }, [agent, dispatch, getRuntimeAbort])
  const awaitingInput = state.overlay.kind === "permission" || state.overlay.kind === "askUser"
  const sidebar = useSessionSidebar({
    workspace,
    paneKey,
    state,
    dispatch,
    close,
    fullscreen,
    persist,
    mintId,
    transcriptFs,
    shortcut: keybindings.sidebar,
    onCopyId: (id) =>
      copyWithNotice({ copyClipboard, dispatch, notices }, id, t("sidebar.copiedId"), "TOAST_PUSH"),
    status: awaitingInput
      ? "needsYou"
      : busy || state.activity?.status === "running" || footerBackgroundSubagents > 0
        ? "working"
        : "ready",
  })
  // Reactive terminal size. `columns` drives the full-width composer/overlays
  // (so the UI fills the terminal like Claude Code) and `rows` budgets how many
  // list rows fit before scrolling. The live frame reflows the instant this
  // updates; only the heavy `<Static>` repaint below is debounced.
  const columns = workspace.size.columns - sidebar.width
  const { rows } = workspace.size
  const hasUserCell = state.cells.some((cell) => cell.kind === "user")
  const layoutBudget = useMemo(
    () => ({
      ...terminalLayout(columns, rows),
      ...(screenReader ? { showMascot: false } : {}),
      ...(screenReader || hasUserCell ? { showBanner: false } : {}),
    }),
    [columns, rows, screenReader, hasUserCell]
  )
  // Row budget for inline popups, which sit above the composer so they stay
  // compact while the composer consumes its separate density-tier row budget.
  const popupRows = Math.max(3, Math.min(10, rows - 6))

  // One shared MCP probe cache for the whole App session: the startup warm seeds
  // it, and every `/mcp` panel / tool-list / reconnect reuses it, so re-opening
  // `/mcp` renders instantly instead of re-connecting to every server.
  const mcpProbeCache = useMemo(() => createMcpProbeCache(), [])

  // Minimal MCP deps for the interactive panel's in-place actions (toggle /
  // reconnect / tools / remove). Memoized against the live config/session so
  // both AppOverlays and the live session-status effect share one builder.
  const mcpPanelDeps = useCallback(
    () => ({
      dispatch,
      roots: [state.config.cwd, home],
      home,
      probeCache: mcpProbeCache,
      config: state.config,
      sessionId: state.sessionId,
    }),
    [dispatch, state.config, home, mcpProbeCache, state.sessionId]
  )

  useEffect(() => {
    if (state.overlay.kind !== "mcp") return
    const sync = () => mcpSyncSessionPanel(mcpPanelDeps())
    sync()
    return subscribeSessionMcpStatus(state.sessionId, sync)
  }, [state.overlay.kind, state.sessionId, mcpPanelDeps])

  // One-time boot warm: probe every enabled MCP server once and seed the shared
  // cache (so `/mcp` opens instantly), and warn (via a NOTICE cell) about any
  // enabled remote server that needs authorization. Fires once per session as
  // soon as we enter the chat phase; the probe is async and never blocks the
  // first frame.
  const mcpAuthChecked = useRef(false)
  useEffect(() => {
    if (state.phase !== "chat" || mcpAuthChecked.current) return
    mcpAuthChecked.current = true
    void mcpAuthStartupNotices({
      dispatch,
      roots: [state.config.cwd, home],
      home,
      probeCache: mcpProbeCache,
    })
  }, [state.phase, state.config.cwd, home, dispatch, mcpProbeCache])

  const overlayRegionRef = useRef<DOMElement | null>(null)
  const overlayMetrics = useBoxMetrics(overlayRegionRef)
  // The region is measured after Yoga allocates the fixed bottom chrome. Until
  // that first pass, use a conservative fallback; overflow clipping still makes
  // the actual region authoritative.
  const measuredOverlayRows = overlayMetrics.hasMeasured
    ? overlayMetrics.height
    : Math.max(1, rows - (layoutBudget.tier === "tiny" ? 1 : 3))
  // A docked prompt shares the column with the transcript instead of replacing
  // it, and the measured region belongs to the full-screen branch — so it gets
  // its own bounded budget rather than the whole viewport it no longer owns.
  const takesOverlayScreen =
    overlayTakesScreen(state.overlay) || (rows < 20 && state.overlay.kind === "permission")
  const overlayViewportRows = takesOverlayScreen
    ? measuredOverlayRows
    : inlineOverlayRows(Math.min(measuredOverlayRows, rows - 2 - (layoutBudget.showBanner ? 3 : 0)))
  // Title/bell inputs, derived once and fed to the terminal-chrome hook below.
  const titleEnabled = state.config.terminalTitle !== false
  const titleSink: TitleStream = titleOut ?? (stdout as unknown as TitleStream)
  const activityKind =
    state.activity && state.activity.status === "running" ? state.activity.kind : undefined
  const notifyEnabled = state.config.notify === true
  // Desktop notifications ride on top of the bell: enabled only when notify is on
  // AND the user hasn't explicitly opted out (`desktopNotifications: false`).
  const desktopNotifyEnabled = notifyEnabled && state.config.desktopNotifications !== false

  // Terminal-integration effects: alt-screen + mouse lifecycle, dynamic
  // window/tab title, opt-in completion bell, and the scrollback resize repaint.
  useTerminalChrome({
    ownsScreen: index === 0,
    fullscreen,
    screen,
    mouseMode,
    // Button-event tracking (`?1002h`) is what makes a drag visible to the TUI,
    // so it is seeded with the alt screen whenever selection is on.
    mouseDrag: selectionMode !== "off",
    altScreenPreEntered,
    stdout: active ? stdout : undefined,
    clearScreen,
    dispatch,
    extensionTitle: state.extensionUi?.title,
    titleEnabled: active && titleEnabled,
    titleSink,
    titleEnv,
    busy,
    awaitingInput,
    activityKind,
    cwd: state.config.cwd,
    notifyEnabled,
    desktopNotifyEnabled,
    terminalFocused,
    lastCompletion: state.lastCompletion,
    now,
    locale: state.config.locale,
  })

  // In-app drag-to-select over the captured frame. Held in a ref (never in
  // state) so a drag repaints the highlight without re-rendering the tree —
  // see `selection/selection-controller`. Only mounted in fullscreen, since the
  // frame the selection reads is the alt-screen frame.
  const selectionRef = useTextSelection({
    frames: active && fullscreen ? frames : undefined,
    mode: selectionMode,
    copy: copyClipboard,
    notify: (message) => dispatch({ type: "NOTICE", message }),
    failureMessage: (reason) => clipboardFailureMessage(reason, notices),
    now,
  })

  // Scroll controller for the fullscreen viewport (no-op in scrollback mode,
  // where the terminal's native scrollback handles it).
  const scroll = useScroll()
  // Stable reference for the submit/clear re-pin (the rest of `scroll` is read
  // during render, but this one is closed over by callbacks).
  const scrollReset = scroll.reset
  // Find-in-viewport cursor (fullscreen only). Drives the FindBar, the focused
  // cell's highlight, per-cell copy, and the jump-to-match scroll below.
  const cursor = useTranscriptCursor(
    state.cells,
    fullscreen && renderPrefs.clickToExpand,
    fullscreen && state.backtrack ? state.cells[state.backtrack.index]?.id : undefined,
    scroll.blockIndex
  )
  // Jump the viewport so the focused match lands ~1/3 down, re-running as the
  // gated per-cell measurements settle (cursor.targetRow folds in their version).
  const cursorTargetRow = cursor.targetRow
  useEffect(() => {
    if (cursorTargetRow !== null) scroll.toRow(cursorTargetRow)
    // Re-center after a resize even when the hit's absolute row stays the same.
    // Keep ordinary manual scrolling independent of this jump.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursorTargetRow, scroll.viewportRows, columns])

  // Resolve the active model's context window + pricing from the models.dev
  // catalog whenever the provider or model changes, so the context gauge sizes
  // to the real window (not the 200k fallback) and the cost segment can price
  // turns the SDK reports as $0 (every non-Anthropic provider). Best-effort and
  // async — a missing catalog leaves the pattern-table window in place.
  const activeMetaTarget = useMemo(
    () => backendModelMetaTarget(state.config, state.backendCapabilities?.presetId),
    [state.config, state.backendCapabilities?.presetId]
  )
  const activeModel = activeMetaTarget.model
  const activeProvider = activeMetaTarget.provider
  useEffect(() => {
    let cancelled = false
    void countInterruptedCliBackgroundRuns({ home, owner: state.sessionId })
      .then((count) => {
        if (!cancelled) setInterruptedBackgroundSubagents(count)
      })
      .catch(() => {
        if (!cancelled) setInterruptedBackgroundSubagents(0)
      })
    return () => {
      cancelled = true
    }
    // Recount when a run this session owns settles (a child can settle as interrupted).
  }, [home, state.sessionId, backgroundSettleSeq])

  // A window the user declared in `config.providers` beats the catalog: it
  // exists precisely for ids the catalog does not know (a proxied model would
  // otherwise read as 128k in `/context` and the footer).
  const declaredContextWindow = configuredContextWindow(state.config, activeProvider, activeModel)
  useEffect(() => {
    let cancelled = false
    void resolveMeta(activeProvider, activeModel)
      .then((meta) => {
        if (cancelled) return
        dispatch({
          type: "SET_MODEL_META",
          meta: declaredContextWindow ? { ...meta, contextWindow: declaredContextWindow } : meta,
        })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [resolveMeta, activeProvider, activeModel, declaredContextWindow, dispatch])

  // Prime + background-refresh the OpenRouter live-models catalog whenever
  // OpenRouter is the active provider, so the `/model` picker reflects the synced
  // real-time list (the same shared row the desktop GUI uses). Gated on the
  // provider so a user who never touches OpenRouter pays no db/network cost.
  // Best-effort — the controller swallows its own failures.
  useEffect(() => {
    if (activeProvider !== "openrouter") return
    void initOpenRouterCatalog()
  }, [activeProvider, initOpenRouterCatalog])

  // The active pane's project supplies the user-authored `.claude/commands` /
  // `.cognia/commands` prompt templates: each activation or `/cd` installs that
  // project's set in place of the previous one. `matchSlash` reads the registry
  // live, so the commands surface the moment the scan resolves — same contract
  // as the OpenRouter catalog init above. Best-effort (a failed scan leaves none).
  useEffect(() => {
    if (active) void activateCustomCommands({ cwd: state.config.cwd, osHome }).catch(() => {})
  }, [active, activateCustomCommands, state.config.cwd, osHome])

  // For a dynamic-catalog provider (OpenRouter) the synced live list may not be
  // primed when the `/model` picker opens. Kick off a sync and swap the full
  // real-time catalog into the still-open picker the moment it lands — without
  // this the picker shows the static fallback subset and looks like it "never
  // updates". No-op for every other provider (their lists are static/synchronous).
  const syncAndRefreshModelOverlay = useCallback(() => {
    if (state.config.provider !== "openrouter") return
    const requestId = externalModelRequestRef.current
    const context = modelContextRef.current
    void initOpenRouterCatalog()
      .then(() => {
        if (externalModelRequestRef.current !== requestId || modelContextRef.current !== context)
          return
        dispatch({
          type: "OVERLAY_REFRESH_MODEL_OPTIONS",
          options: collectModelOptions(context.config),
        })
      })
      .catch(() => {})
  }, [state.config, dispatch, initOpenRouterCatalog])

  // Open the `/model` switcher instantly with whatever models are cached, then
  // live-refresh once the dynamic catalog sync resolves.
  const openModelPicker = useCallback(() => {
    // While an external agent hosts, the built-in provider's catalog is the
    // wrong list — those are not models that agent can run, and picking one used
    // to send the id straight into its session. Native Codex has a global
    // `model/list`; ACP exposes model options only from the live session.
    const caps = state.backendCapabilities
    if (caps && !caps.builtin) {
      if (!supportsFeature(caps, "modelPicker")) {
        dispatch({ type: "NOTICE", message: unsupportedFeatureMessage(caps, "modelPicker") })
        return
      }
      const agentId = connectionRef.current?.agentId
      if (!agentId) {
        dispatch({ type: "NOTICE", message: te("app.notConnected") })
        return
      }
      const isAcp = caps.protocol === "acp"
      const list = listExternalModels ?? defaultBackendModelHost().listExternalModels
      const unavailableMessage = isAcp
        ? `${caps.backend} did not expose model options for the active ACP session. Send a message first, then retry.`
        : `${caps.backend} did not report any models.`
      const requestId = ++externalModelRequestRef.current
      const context = modelContextRef.current
      const isCurrentRequest = () => {
        return (
          externalModelRequestRef.current === requestId &&
          modelContextRef.current === context &&
          connectionRef.current?.agentId === agentId
        )
      }
      const modelsPromise = isAcp ? agent.listModels() : list(agentId)
      void modelsPromise.then(
        (models) => {
          if (!isCurrentRequest()) return
          if (models.length === 0) {
            dispatch({ type: "NOTICE", message: unavailableMessage })
            return
          }
          dispatch({
            type: "OVERLAY_OPEN",
            overlay: {
              kind: "model",
              options: models.map((m) => m.id),
              labels: Object.fromEntries(
                models.map((model) => [model.id, formatExternalModelLabel(model)])
              ),
              index: 0,
              query: "",
            },
          })
        },
        () => {
          if (!isCurrentRequest()) return
          dispatch({ type: "NOTICE", message: unavailableMessage })
        }
      )
      return
    }
    const options = collectModelOptions(state.config)
    if (options.length === 0) {
      dispatch({
        type: "NOTICE",
        message: te("app.noModels", { placeholder: "<id>" }),
      })
      return
    }
    dispatch({ type: "OVERLAY_OPEN", overlay: { kind: "model", options, index: 0, query: "" } })
    syncAndRefreshModelOverlay()
  }, [
    state.config,
    state.backendCapabilities,
    dispatch,
    syncAndRefreshModelOverlay,
    listExternalModels,
    agent,
    te,
  ])

  // Open the `/think` slider. The ladder it offers is not a constant: an
  // external agent's session publishes the rungs its CURRENT model honours —
  // Devin's `swe-2-*` family has three where the built-in ladder has six — so
  // the overlay is seeded from the live surface, not the app-wide list.
  const openEffortPicker = useCallback(() => {
    const caps = state.backendCapabilities
    if (caps && !caps.builtin) {
      if (!supportsFeature(caps, "thinking")) {
        dispatch({ type: "NOTICE", message: unsupportedFeatureMessage(caps, "thinking") })
        return
      }
      const agentId = connectionRef.current?.agentId
      if (!agentId) {
        dispatch({ type: "NOTICE", message: te("app.notConnected") })
        return
      }
      const requestId = ++effortRequestRef.current
      const context = modelContextRef.current
      const isCurrentRequest = () =>
        effortRequestRef.current === requestId &&
        modelContextRef.current === context &&
        connectionRef.current?.agentId === agentId
      void agent.listThinkingLevels().then(
        (levels) => {
          if (!isCurrentRequest()) return
          // `[]` is a real answer — the session read fine and the model simply
          // has no depth axis (Devin's `adaptive`, …): say so instead of
          // opening a slider whose every rung is a silent no-op. `null` means
          // the read never ran, where the generic ladder is the honest
          // fallback rather than a claim of absence.
          if (levels !== null && levels.length === 0) {
            dispatch({
              type: "NOTICE",
              message: activeModel
                ? te("app.noThinkingLevels", { model: activeModel, backend: caps.backend })
                : te("app.noThinkingLevelsCurrent", { backend: caps.backend }),
            })
            return
          }
          const ladder = levels ?? EFFORT_SLIDER_LEVELS
          dispatch({
            type: "OVERLAY_OPEN",
            overlay: {
              kind: "effortSlider",
              levels: [...ladder],
              ...deriveEffortSliderState(state.config.thinkingLevel, ladder),
            },
          })
        },
        () => {
          if (!isCurrentRequest()) return
          dispatch({
            type: "NOTICE",
            message: te("app.thinkingLevelsFailed", { backend: caps.backend }),
          })
        }
      )
      return
    }
    dispatch({
      type: "OVERLAY_OPEN",
      overlay: {
        kind: "effortSlider",
        ...deriveEffortSliderState(state.config.thinkingLevel),
      },
    })
  }, [state.backendCapabilities, state.config.thinkingLevel, activeModel, dispatch, agent, te])

  // When a plan-mode turn proposes a plan (the reducer captured it as
  // `lastPlan`), persist it to `~/.cognia/plans` and open the approval prompt —
  // the OpenCode `plan_exit` flow. Incognito keeps the plan in memory only: it
  // can be reviewed, refined and approved, and reaches disk only when saved on
  // purpose (A05). The ref guards against re-firing for the same
  // plan when unrelated state changes re-run the effect.
  // Keyed by session + seq so a RESET (which restarts seq from 0) can't make a
  // fresh plan collide with one already handled in a previous session.
  const handledPlanSeq = useRef<string | null>(null)
  useEffect(() => {
    const plan = state.lastPlan
    const key = plan ? `${state.sessionId}:${plan.seq}` : null
    if (!plan || handledPlanSeq.current === key) return
    handledPlanSeq.current = key
    let savedTo: string | undefined
    if (!ephemeral) {
      try {
        savedTo = persistPlan(home, planFileName(state.sessionId, plan.seq), plan.raw) ?? undefined
      } catch {
        savedTo = undefined
      }
    }
    if (savedTo) dispatch({ type: "NOTICE", message: te("app.planSaved", { path: savedTo }) })
    dispatch({
      type: "OVERLAY_OPEN",
      overlay: {
        kind: "plan",
        raw: plan.raw,
        index: 0,
        ...(savedTo ? { savedTo } : {}),
        ...(plan.prevRaw ? { prevPlan: plan.prevRaw } : {}),
      },
    })
  }, [state.lastPlan, state.sessionId, home, ephemeral, persistPlan, dispatch, te])

  // Bridge `state.copilot` (driven by the COPILOT_* actions the runtime
  // controller dispatches) to the agent session: entering routes `send` to a
  // dedicated workflow-editor session, exiting tears it down. A ref to the
  // latest agent api keeps this effect keyed only on the workflow id (the hook
  // returns a fresh object each render), so enter/exit fires once per change.
  const agentRef = useRef(agent)
  useEffect(() => {
    agentRef.current = agent
  })

  // OpenCode-style auto-compaction: when the live context crosses the configured
  // fill threshold, compact it between turns (idle only) so a long session shrinks
  // itself instead of overflowing into dropped history. Armed off the usage
  // fraction so it fires once per crossing, not on every render — it re-arms once
  // the fraction falls back under the threshold after a compaction.
  const autoCompactArmed = useRef(true)
  const engineMode = cliEngineSelection(state.config)?.mode
  useEffect(() => {
    if (state.turnStatus !== "idle") return
    if (
      state.phase !== "chat" ||
      attachedHostConnectionRef.current ||
      state.copilot ||
      !supportsFeature(state.backendCapabilities, "compact")
    )
      return
    const fire = shouldAutoCompact({
      usage: state.usage,
      model: activeModel,
      contextWindow: state.modelMeta?.contextWindow,
      enabled: state.config.autoCompact !== false,
      engineMode,
      threshold: state.config.autoCompactThreshold,
    })
    if (!fire) {
      autoCompactArmed.current = true
      return
    }
    if (!autoCompactArmed.current) return
    autoCompactArmed.current = false
    void agentRef.current.compact()
  }, [
    state.phase,
    state.backendCapabilities,
    state.copilot,
    state.usage,
    state.turnStatus,
    activeModel,
    state.modelMeta?.contextWindow,
    state.config.autoCompact,
    engineMode,
    state.config.autoCompactThreshold,
  ])
  const copilotWorkflowId = state.copilot?.workflowId
  useEffect(() => {
    if (copilotWorkflowId) agentRef.current.enterCopilot(copilotWorkflowId)
    else void agentRef.current.exitCopilot()
  }, [copilotWorkflowId])

  const exitingRef = useRef(false)
  const doExit = useCallback(() => {
    if (exitingRef.current) return
    exitingRef.current = true
    // Restore Ink immediately, but hand the owner the actual cleanup promise.
    // Storage must remain writable until session/backend cleanup has settled.
    const cleanup = shutdown()
    onShutdown?.(cleanup)
    if (onExit) onExit()
    else exit()
  }, [exit, onExit, onShutdown, shutdown])

  // Changing directories does not grant trust. The startup picker is already
  // an explicit trust decision. All other entries go through the same gate.
  const changeCwd = useCallback(
    async (dir: string) => {
      const accepted = state.phase === "startup"
      const trusted = accepted || isTrusted(home, dir)
      const project = resolveWorkspaceConfig(home, dir, state.config, trusted)
      await agent.changeCwd(dir, { config: project, trusted })
      if (isBuiltinBackend(project.agentBackend) || !trusted) {
        const previous = lifecycleRef.current
        if (previous) await previous.dispose()
        else await disconnectBackend(connectionRef.current)
        connectionRef.current = null
      }
      if (accepted) {
        try {
          trustFolderFn(home, dir)
        } catch {
          // A read-only home keeps this choice local.
        }
      }
    },
    [agent, home, state.config, state.phase, trustFolderFn]
  )
  const trustCwd = useCallback(() => {
    try {
      trustFolderFn(home, state.config.cwd)
    } catch {
      // A read-only home shouldn't block the session — just don't remember it.
    }
    if (state.config.cwd !== config.cwd || replay) {
      const project = resolveWorkspaceConfig(home, state.config.cwd, state.config, true)
      dispatch({ type: "SET_CWD", config: project, trusted: true })
    } else dispatch({ type: "STARTUP_TRUST" })
  }, [dispatch, trustFolderFn, home, state.config, config.cwd, replay])

  // Bring the external backend up while the composer is still closed. Runs on
  // every entry into the `"connecting"` phase — first launch after the trust
  // gate, a retry from the failure page, and a `/backend` switch all land here.
  // The config is read from a ref so the effect's identity depends only on the
  // phase, which is what makes "one connect per entry" true.
  const liveConfigRef = useRef(state.config)
  useEffect(() => {
    liveConfigRef.current = state.config
  }, [state.config])
  const [failureIndex, setFailureIndex] = useState(0)
  useEffect(() => {
    if (state.phase !== "connecting") return
    const backend = liveConfigRef.current.agentBackend ?? "builtin"
    const previous = lifecycleRef.current
    connectionRef.current = null
    // Each attempt registers under its own id, unique in the process: a
    // cancelled handshake that settles after a retry, or another pane showing
    // the same session (reopened after /clear), never reuses a live agent's id,
    // so registering or reclaiming one never removes another.
    const agentId = `cli-backend-${sessionId}-${++backendRegistrationSeq}`
    connectingAgentIdRef.current = agentId
    let failure: BackendConnectFailure | null = null
    const lifecycle = createBackendLifecycle<BackendConnection>({
      // Loaded on demand: the external protocol stack is ~200KB of manager + ACP
      // client that a built-in session must never pay to parse.
      connect: async (attempt) => {
        // Release a live agent even when the next preflight never registers.
        if (previous?.current()) await previous.dispose()
        else void previous?.dispose()
        if (attempt !== lifecycle.attempt || lifecycle.isDisposed()) return null
        const controllerModule = connectBackendFn
          ? undefined
          : await import("../runtime/backend-controller")
        const run = connectBackendFn ?? controllerModule!.connectBackend
        const { commandExists } = await import("../../runtime/external/node-backend")
        const result = await run({
          backend,
          config: liveConfigRef.current,
          agentId,
          commandExists,
          ...(controllerModule
            ? { checkManagedRuntime: controllerModule.defaultCheckManagedRuntime }
            : {}),
          onStage: (stage) => {
            // A superseded attempt must not repaint the progress line.
            if (attempt === lifecycle.attempt && !lifecycle.isDisposed()) {
              dispatch({ type: "BACKEND_CONNECT_STAGE", backend, stage })
            }
          },
        })
        if (result.ok) return result.connection
        failure = result.failure
        return null
      },
      // The statically-imported reclaim, not a dynamic one: teardown must reach
      // the process synchronously enough that an unmount cannot outrun it, and
      // `disconnectBackend` is already in this module's graph anyway.
      disconnect: (connection) => disconnectBackend(connection),
    })
    lifecycleRef.current = lifecycle
    void lifecycle.start().then(async (connection) => {
      if (
        lifecycle.isDisposed() ||
        lifecycleRef.current !== lifecycle ||
        connectingAgentIdRef.current !== agentId
      )
        return
      if (connection) {
        connectionRef.current = connection
        const pending = pendingBackendPersistRef.current
        if (pending && pending.backend === connection.backend) {
          pendingBackendPersistRef.current = null
          if (!persistRef.current("agentBackend", connection.backend)) {
            dispatch({
              type: "NOTICE",
              message: te("app.backendUnsaved", { backend: connection.backend }),
            })
          }
          dispatch({
            type: "NOTICE",
            message: te("app.backendSwitchedFrom", {
              previous: pending.previous,
              backend: connection.backend,
            }),
          })
        } else if (pending) {
          pendingBackendPersistRef.current = null
        }
        dispatch({ type: "BACKEND_CONNECT_OK", capabilities: connection.capabilities })
        return
      }
      // Superseded/cancelled attempts have already reclaimed themselves and
      // carry no failure to report.
      if (!failure) return
      const result = { ok: false as const, failure }
      // Reset the recovery cursor here rather than when the connect starts:
      // a synchronous set inside the effect body would cascade a render.
      setFailureIndex(0)
      installOptionRef.current = null
      // Only a missing binary can be fixed by installing something; every other
      // failure (platform, launcher, handshake) goes straight to the page. This
      // branch also stays synchronous so it never shifts the failure-page timing.
      if (result.failure.kind !== "command" || !result.failure.command) {
        dispatch({ type: "BACKEND_CONNECT_FAIL", failure: result.failure })
        return
      }
      // Resolve the first official install method whose prerequisites are present
      // so the failure page can offer to run it in place.
      const resolveInstallOption = resolveInstallOptionFn ?? defaultResolveInstallOption
      const installOption = await resolveInstallOption(result.failure)
      if (lifecycle.isDisposed() || connectingAgentIdRef.current !== agentId) return
      installOptionRef.current = installOption
      dispatch({
        type: "BACKEND_CONNECT_FAIL",
        failure: result.failure,
        ...(installOption ? { installOption } : {}),
      })
    })
    return () => {
      // Leaving the connecting phase supersedes the attempt. A result that lands
      // afterwards is reclaimed by the lifecycle rather than left registered.
      lifecycle.cancel()
    }
    // The config is read through `liveConfigRef`, deliberately keeping it out of
    // the deps: the effect must fire once per ENTRY into the connecting phase,
    // not on every unrelated config change while a connect is in flight.
  }, [state.phase, connectBackendFn, resolveInstallOptionFn, sessionId, dispatch, te])

  // Esc during the connect: reclaim whatever the in-flight connect may have
  // registered under the stable id (the connect writes `connectionRef` only on
  // success, so at cancel time it's still null — remove by the known id), then
  // route to the recovery page. Leaving the connecting phase runs the effect's
  // cleanup, which flips its `cancelled` flag so the settling connect is a no-op.
  const cancelBackendConnect = useCallback(() => {
    // The lifecycle reclaims a process that registers after this point; the
    // by-id removal stays as a belt-and-braces for a connect that never
    // reported (no lifecycle yet, e.g. cancelled before the effect ran).
    lifecycleRef.current?.cancel()
    const agentId = connectingAgentIdRef.current
    connectingAgentIdRef.current = null
    if (agentId) void disconnectBackend({ agentId })
    connectionRef.current = null
    installOptionRef.current = null
    setFailureIndex(0)
    dispatch({
      type: "BACKEND_CONNECT_FAIL",
      failure: { kind: "handshake", stage: "launch", message: te("app.connectionCancelled") },
    })
  }, [dispatch, te])

  // Reclaim the external agent process on unmount. The controller — not the
  // session — owns the process it started, so exiting without this orphans the
  // spawned agent (and its sandboxed child). Runs once, on teardown.
  useEffect(() => {
    return () => {
      // Dispose, not disconnect: teardown must also wait out a connect that is
      // still settling, or its process outlives the TUI.
      const lifecycle = lifecycleRef.current
      if (lifecycle) void lifecycle.dispose()
      else void disconnectBackend(connectionRef.current)
      connectionRef.current = null
    }
  }, [])

  // Reclaim the live external process when `/backend` switches to the built-in
  // agent. External reconnects retire the previous lifecycle before preflight.
  const reclaimBackend = useCallback(() => {
    connectingAgentIdRef.current = null
    const lifecycle = lifecycleRef.current
    if (lifecycle) void lifecycle.dispose()
    else void disconnectBackend(connectionRef.current)
    connectionRef.current = null
  }, [])

  // Best-effort write of a changed setting to `~/.cognia/config.json` so a
  // `/config`-panel switch survives the next launch. A failure (read-only home,
  // bad value) surfaces as a notice rather than throwing.
  const persistRef = useRef(persist)
  useEffect(() => {
    persistRef.current = persist
  }, [persist])
  const markBackendSwitchPending = useCallback(
    (pending: { previous: string; backend: string } | null) => {
      pendingBackendPersistRef.current = pending
    },
    []
  )

  // Persist a model under a specific provider (per-provider memory). Keyed to the
  // provider so each one reuses its own last pick and no global pin bleeds across
  // providers. Failures are swallowed (read-only home just loses persistence).
  const persistProviderModelFn = useCallback(
    (providerId: string, modelId: string): boolean => {
      try {
        if (persistProviderModel) return persistProviderModel(providerId, modelId)
        setProviderModel(home, providerId, modelId)
        return true
      } catch {
        return false
      }
    },
    [home, persistProviderModel]
  )

  // Persist a model under the EXTERNAL BACKEND that is hosting, keyed by the
  // launched preset. Separate from the provider writer above because an external
  // agent is not a chat provider — sharing that record would make a Claude Code
  // pick rewrite the built-in Anthropic model. Same swallow-on-failure contract.
  const persistBackendModelFn = useCallback(
    (presetId: string, modelId: string): boolean => {
      try {
        if (persistBackendModel) return persistBackendModel(presetId, modelId)
        setAgentBackendModel(home, presetId, modelId)
        return true
      } catch {
        return false
      }
    },
    [home, persistBackendModel]
  )

  // Write a provider credential (api key / subscription token) to
  // `~/.cognia/credentials.json` when the `/provider` key prompt is submitted,
  // into the stored account this session uses for the provider (the default
  // one when none is). Failures (read-only home) return false so the prompt
  // surfaces the error inline instead of the App throwing.
  const providerAccounts = state.config.providerAccounts
  const persistCredentialFn = useCallback(
    (providerId: string, secret: string, kind: CredentialKind): boolean => {
      try {
        const account = providerAccounts?.[providerId]?.name
        if (persistCredential) {
          const ok = account
            ? persistCredential(providerId, secret, kind, account)
            : persistCredential(providerId, secret, kind)
          if (ok) bumpInlineCompleteCredentialVersion()
          return ok
        }
        setCredential(home, providerId, secret, undefined, {
          kind,
          keepAddress: true,
          ...(account ? { account } : {}),
        })
        bumpInlineCompleteCredentialVersion()
        return true
      } catch {
        return false
      }
    },
    [home, persistCredential, providerAccounts]
  )

  // Resolve a plan-approval choice (Claude Code parity — the execution mode is
  // chosen at approval time):
  //   - approve-auto / approve-confirm: switch to a build mode (acceptEdits /
  //     default) and implement IN CONTEXT (the plan above is still visible).
  //   - approve-new-session: mint a FRESH session (clean context), switch to
  //     acceptEdits, and inject the plan text (reloaded from disk so any
  //     "Edit plan first" revisions are honoured). The leading plan title
  //     auto-names the run in the sessions list.
  //   - edit-then-approve: open the saved plan in $EDITOR and KEEP the overlay
  //     open so the user can revise, then approve.
  //   - keep: close and stay in plan mode.
  const planDecisionBusy = useRef(false)
  const onPlanDecision = useCallback(
    (decision: PlanDecision) => {
      const planOverlay = state.overlay.kind === "plan" ? state.overlay : null
      if (!planOverlay || planDecisionBusy.current) return
      if (decision === "keep") {
        dispatch({ type: "OVERLAY_CLOSE" })
        return
      }
      planDecisionBusy.current = true
      // Incognito edits an unsaved plan through a private temp file that is
      // removed once the editor returns, never through `~/.cognia/plans`.
      let scratch: string | null = null
      void (async () => {
        try {
          if (decision === "edit-then-approve") {
            if (!planOverlay.savedTo && ephemeral) {
              scratch = nodePath.join(os.tmpdir(), `cognia-plan-${process.pid}-${Date.now()}.md`)
              fs.writeFileSync(scratch, planOverlay.raw, { encoding: "utf8", mode: 0o600 })
            }
            const file =
              planOverlay.savedTo ??
              scratch ??
              persistPlan(
                home,
                planFileName(state.sessionId, state.lastPlan?.seq ?? state.seq),
                planOverlay.raw
              )
            if (!file) throw new Error("Could not save the plan for editing.")
            const { editor } = detectEditor(process.env, { config: state.config.editor })
            let ok = false
            await suspendTerminal(async () => {
              ok = await openInEditorFn(file, { editor, wait: true })
            })
            if (!ok)
              throw new Error(
                "The editor did not finish successfully. The plan has not been approved."
              )
            const revised = loadPlanFile(file)
            if (revised == null || !revised.trim())
              throw new Error(
                "The edited plan is empty or unreadable. Restore its content and edit again."
              )
            if (revised !== planOverlay.raw) dispatch({ type: "COMMIT_PLAN", raw: revised })
            else
              dispatch({
                type: "NOTICE",
                message: te("app.planUnchanged"),
              })
            return
          }
          // An external editor may have changed the file since it was displayed.
          // Reopen that revision for review instead of silently approving unseen text.
          const saved = planOverlay.savedTo ? loadPlanFile(planOverlay.savedTo) : null
          if (saved != null && saved !== planOverlay.raw) {
            if (!saved.trim())
              throw new Error("The saved plan is empty. Restore its content before approving.")
            dispatch({ type: "COMMIT_PLAN", raw: saved })
            return
          }
          const raw = planOverlay.raw
          if (!raw.trim()) throw new Error("There is no plan content to approve.")
          const fresh = decision === "approve-new-session"
          const mode = fresh ? "acceptEdits" : planDecisionMode(decision)
          if (!mode) return
          dispatch({ type: "OVERLAY_CLOSE" })
          if (fresh) await agent.clear(mintId())
          await agent.switchMode(mode)
          persist("permissionMode", mode)
          await agent.send(fresh ? PLAN_EXECUTE_PROMPT(raw) : planApprovedPrompt(raw))
        } catch (err) {
          dispatch({
            type: "NOTICE",
            message: te("app.planActionFailed", { error: errorMessage(err) }),
          })
        } finally {
          planDecisionBusy.current = false
          if (scratch) fs.rmSync(scratch, { force: true })
        }
      })()
    },
    [
      state.overlay,
      state.sessionId,
      state.lastPlan,
      state.seq,
      state.config.editor,
      dispatch,
      loadPlanFile,
      agent,
      mintId,
      persist,
      persistPlan,
      ephemeral,
      home,
      suspendTerminal,
      openInEditorFn,
      te,
    ]
  )

  // Past sessions as every list shows them: the title a sidebar rename gave,
  // and archived sessions left out the way the sidebar's "All" view leaves
  // them out (they stay reachable from its Archived tab and `/resume <id>`).
  // The scan reads every transcript (B05): it runs in slices that hand the
  // event loop back, so keys are handled while a long or cold history is read.
  // A newer scan, a new conversation or a panel opened meanwhile retires it.
  const sessionsScanRef = useRef<AbortController | null>(null)
  const overlayKindRef = useRef(state.overlay.kind)
  overlayKindRef.current = state.overlay.kind
  const readSessions = useMemo(() => {
    const fsRead: ReadDir =
      readdir ?? ((dir) => measurePhase("diskRead", () => fs.readdirSync(dir)))
    return async () => {
      sessionsScanRef.current?.abort()
      const controller = new AbortController()
      sessionsScanRef.current = controller
      const conversation = conversationRef.current
      try {
        const listed = await listSessionsAsync(
          home,
          { readdir: fsRead, ...(transcriptFs ? { transcriptFs } : {}) },
          controller.signal
        )
        if (controller.signal.aborted || conversation !== conversationRef.current) return null
        const presentation = workspace.catalog.presentation()
        return listed
          .filter((item) => !presentation.get(item.sessionId)?.archived)
          .map((item) => {
            const title = presentation.get(item.sessionId)?.title
            return title ? { ...item, title } : item
          })
      } catch (error) {
        if (controller.signal.aborted) return null
        throw error
      } finally {
        if (sessionsScanRef.current === controller) sessionsScanRef.current = null
      }
    }
  }, [home, readdir, transcriptFs, workspace.catalog])
  useEffect(() => () => sessionsScanRef.current?.abort(), [])

  const openSessions = useCallback(async () => {
    const items = await readSessions()
    // Retired, or the user opened another panel while the list was read.
    if (items === null || overlayKindRef.current !== "none") return
    if (items.length === 0) {
      dispatch({
        type: "NOTICE",
        message: createCliTranslator(
          liveConfigRef.current.locale,
          "cliUiCommon"
        )("resume.noSessions"),
      })
      return
    }
    dispatch({ type: "OVERLAY_OPEN", overlay: { kind: "sessions", items, index: 0 } })
  }, [dispatch, readSessions])

  const { lookup: lookupSession } = sidebar
  /**
   * Resume session `id` wherever it belongs. Every way of resuming (`/resume`,
   * `/sessions`, `/continue`, `--resume`, a pane opened to replay a session)
   * decides here, so they all behave the same: a session another pane of this
   * terminal shows is focused there; one another process writes is refused
   * (two writers would interleave one transcript); one recorded in another
   * project opens in a pane for that project instead of being re-homed into
   * this one. `prompt` travels with a session that opens in another pane and
   * is sent there once it has resumed.
   */
  const replayRef = useRef<AbortController | null>(null)
  const [resumePreview, setResumePreview] = useState<Cell[]>()
  useEffect(() => () => replayRef.current?.abort(), [])
  const doResume = useCallback(
    async (id: string, prompt?: string): Promise<ResumeOutcome> => {
      const t = createCliTranslator(liveConfigRef.current.locale, "cliUiCommon")
      const shownBy = ids.get(id)
      if (shownBy !== undefined && shownBy !== paneKey) {
        open(id, liveConfigRef.current)
        return { kind: "focused" }
      }
      if (shownBy === undefined) {
        const found = lookupSession(id)
        if (found.held) {
          dispatch({ type: "NOTICE", message: t("sidebar.inUse") })
          return { kind: "refused" }
        }
        const cwd = liveConfigRef.current.cwd
        if (found.workspace && nodePath.resolve(found.workspace) !== nodePath.resolve(cwd)) {
          open(id, liveConfigRef.current, found.workspace, prompt)
          return { kind: "moved" }
        }
      }
      if (replayRef.current) return { kind: "refused" }
      const replay = new AbortController()
      replayRef.current = replay
      const newlyClaimed = !workspace.catalog.ownsWriter(id, paneKey)
      const conversation = conversationRef.current
      let resumed = false
      try {
        if (!workspace.catalog.claimWriter(id, paneKey)) {
          dispatch({ type: "NOTICE", message: t("sidebar.inUse") })
          return { kind: "refused" }
        }
        const options = {
          t: createCliTranslator(liveConfigRef.current.locale, "cliUiReplay"),
          collapseTools: liveConfigRef.current.render?.collapseToolsByDefault !== false,
        }
        // Preview only on a repaintable screen. Its tail-relative row numbers
        // must never enter the reducer or become editable turn boundaries.
        const tail = fullscreen ? transcriptPreview(home, id, transcriptFs) : []
        setResumePreview(tail.length ? transcriptToCells(tail, options) : [])
        const cells = await runSliced(
          replayTranscriptBatches(transcriptBatches(home, id, transcriptFs), options),
          replay.signal
        )
        replay.signal.throwIfAborted()
        if (conversation !== conversationRef.current) return { kind: "refused" }
        if (cells.length === 0) {
          dispatch({ type: "NOTICE", message: t("resume.notFound", { id }) })
          return { kind: "failed" }
        }
        await agent.resume(id, cells)
        resumed = true
        return { kind: "resumed", sessionId: id }
      } catch (error) {
        if (!replay.signal.aborted)
          dispatch({ type: "NOTICE", message: t("resume.failed", { error: errorMessage(error) }) })
        return { kind: "failed" }
      } finally {
        replayRef.current = null
        setResumePreview(undefined)
        if (!resumed && newlyClaimed) workspace.catalog.releaseWriter(id, paneKey)
      }
    },
    [
      agent,
      home,
      transcriptFs,
      dispatch,
      ids,
      lookupSession,
      paneKey,
      open,
      workspace.catalog,
      fullscreen,
    ]
  )

  // Resume the most-recently-active session directly (`/continue`), through
  // the same list and resume path the `/sessions` browser uses.
  const resumeMostRecent = useCallback(
    async (prompt?: string): Promise<ResumeOutcome> => {
      const items = await readSessions()
      if (items === null) return { kind: "failed" }
      if (items.length === 0) {
        dispatch({
          type: "NOTICE",
          message: createCliTranslator(
            liveConfigRef.current.locale,
            "cliUiCommon"
          )("resume.nothingToResume"),
        })
        return { kind: "failed" }
      }
      return doResume(items[0].sessionId, prompt)
    },
    [dispatch, doResume, readSessions]
  )

  // doResume validates the requested transcript without scanning other sessions.
  const resumeSession = doResume

  // Resolve `@skill:` / `@agent:` mentions in a submitted line before it is sent:
  // enable + persist mentioned skills, synchronously dispatch mentioned agents and
  // fold their output into the prompt, and strip the tokens. Reuses the same
  // skill/agent discovery the `/skill` + `/agents` controllers use. Returns the
  // rewritten prompt and the ids of any skills enabled (so the caller can
  // invalidate the cached SendOptions for the next turn).
  const runMentionPreprocess = useCallback(
    (text: string) =>
      preprocessMentions(text, {
        locale: state.config.locale,
        setSkillEnabled: (id) => {
          if (persistSkillEnabled) {
            persistSkillEnabled(id)
            return
          }
          return skillSetEnabled(id, true, {
            dispatch,
            home,
            cwd: state.config.cwd,
            osHome,
            externalSkills: state.config.externalSkills,
            skillDirs: state.config.skillDirs,
          })
        },
        dispatchAgent: async (id, prompt) => {
          // Share the EXACT same authoritative discovery source as `@agent:`
          // autocomplete (`withBuiltinAgents(discoverDispatchableAgents)`), and
          // execute over the CLI's live sidecar via `buildAgentsRunDispatch` (P26).
          const agents = withBuiltinAgents(
            await discoverDispatchableAgents([state.config.cwd, home])
          )
          const match = agents.find((a) => a.id === id)
          if (!match) return { text: `subagent "${id}" not found`, ok: false }
          dispatch({
            type: "ACTIVITY_START",
            kind: "agent",
            label: `${id}: ${prompt}`.slice(0, 60),
          })
          try {
            const runAgent = buildAgentsRunDispatch({
              prepare: agent.prepareForSubagent,
              gate: agent.requestSubagentPermission,
              awaitApprovals: agent.awaitSubagentApprovals,
              config: state.config,
              home,
              sessionId: state.sessionId,
            })
            const result = await runAgent(match.def, prompt, { cwd: state.config.cwd })
            dispatch({
              type: "ACTIVITY_END",
              status: "done",
              summary: te("app.subagentDone", { id }),
            })
            return { text: result.text, ok: true }
          } catch (err) {
            const message = errorMessage(err)
            dispatch({
              type: "ACTIVITY_END",
              status: "error",
              summary: te("app.subagentFailed", { id }),
            })
            return { text: message, ok: false }
          }
        },
        notice: (message) => dispatch({ type: "NOTICE", message }),
        // Map every accepted `@skill:` token (the friendly slug the popup inserts
        // AND the raw id, for back-compat) to the real Dexie id to enable.
        skillIdsByToken: async () => {
          const map = new Map<string, string>()
          for (const c of await mentionProviders.skills("")) {
            if (c.slug) map.set(c.slug, c.id)
            map.set(c.id, c.id)
          }
          return map
        },
        knownAgentIds: async () => new Set((await mentionProviders.agents("")).map((c) => c.id)),
      }),
    [
      persistSkillEnabled,
      dispatch,
      home,
      state.config,
      state.sessionId,
      agent.prepareForSubagent,
      agent.requestSubagentPermission,
      agent.awaitSubagentApprovals,
      osHome,
      mentionProviders,
      te,
    ]
  )

  const prepareFollowUp = useCallback(
    async (text: string) => {
      const { prompt, enabledSkills } = await runMentionPreprocess(text)
      if (enabledSkills.length) agent.invalidate()
      return prompt
    },
    [agent, runMentionPreprocess]
  )
  const takeDrivenSteer = useCallback(async () => {
    const text = takeSteer()
    return text === null ? null : prepareFollowUp(text)
  }, [prepareFollowUp, takeSteer])

  // Interpret a pure CommandEffect produced by the dispatcher — see useApplyEffect.
  const applyEffect = useApplyEffect({
    ...(transcriptFs ? { transcriptFs } : {}),
    sidebar: sidebar.sidebar,
    agent,
    getBackendAgentId: () => connectionRef.current?.agentId,
    dispatch,
    state,
    home,
    osHome,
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
    runShell,
    loadGitDiffFn,
    persist,
    persistDb,
    fullscreen,
    screen,
    selectionRef,
    startGoalRun,
    startLoopRun,
    startFixRun,
    syncAndRefreshModelOverlay,
    takeSteer: takeDrivenSteer,
    drainFollowUps: drainAtTurnBoundary,
    doExit,
    trackRuntimeWork,
    changeCwd,
    reclaimBackend,
    markBackendSwitchPending,
    setRuntimeAbort,
    getRuntimeAbort,
    mcpProbeCache,
    sessionOnlyPermissionMode,
    reloadCaches: async () => {
      invalidateCustomCommandsCache()
      mentionProviders.invalidate?.()
      const loaded = await activateCustomCommands({ cwd: state.config.cwd, osHome })
      return Array.isArray(loaded) ? loaded.length : 0
    },
    renameSession: (title) => {
      workspace.catalog.edit(state.sessionId, { title })
      workspace.refresh()
    },
  })

  // Ctrl+click "smart action at point" needs two capabilities the resolver
  // deliberately doesn't own: whether a path-shaped token is a real file, and
  // how to open it. Both route through the existing editor plumbing, so a click
  // and `/open` behave identically.
  const fileExists = useCallback(
    (candidate: string) => {
      try {
        const abs = nodePath.isAbsolute(candidate)
          ? candidate
          : nodePath.resolve(state.config.cwd, candidate)
        return fs.statSync(abs).isFile()
      } catch {
        return false
      }
    },
    [state.config.cwd]
  )
  const openFileAt = useCallback(
    (file: string, line?: number, col?: number) => {
      applyEffect({
        kind: "openFile",
        file,
        ...(line === undefined ? {} : { line }),
        ...(col === undefined ? {} : { col }),
      })
    },
    [applyEffect]
  )

  const runCommandLine = useCallback(
    (line: string) => {
      applyEffect(
        dispatchCommand(line, { state, config: state.config, version: VERSION, args: "" })
      )
    },
    [applyEffect, state]
  )

  // G02: a session opened from a message-text hit lands on the match: the find
  // bar takes the query (fullscreen), or `/search` lists its hits.
  const { pendingFind, clearFind } = sidebar
  useEffect(() => {
    if (pendingFind === undefined) return
    clearFind()
    if (fullscreen) {
      cursor.open()
      cursor.setQuery(pendingFind)
    } else runCommandLine(`/search ${pendingFind}`)
    // Runs once per request; `cursor` and `runCommandLine` change every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingFind])

  // Recovery actions on the connect-failure page. Defined after `runCommandLine`
  // so the `/doctor` route can reuse the normal command path.
  const onBackendFailureAction = useCallback(
    (action: BackendFailureAction) => {
      const backend = liveConfigRef.current.agentBackend ?? "builtin"
      if (action === "install") {
        const option = installOptionRef.current
        // Belt-and-braces: the choice only exists when an option is present, but
        // a stale keypress must never spawn nothing.
        if (!option) return
        dispatch({
          type: "BACKEND_INSTALL_START",
          name: option.name,
          display: option.method.display,
          // Carried so the page can say whether Cognia will own what this
          // installs, or hands off to the user's own package manager.
          ownership: option.method.kind === "managed" ? "cognia-managed" : "user-managed",
        })
        const run = runInstallFn ?? defaultRunInstall
        const controller = new AbortController()
        installAbortRef.current = controller
        void run({
          method: option.method,
          onLine: (line) => dispatch({ type: "BACKEND_INSTALL_OUTPUT", chunk: `${line}\n` }),
          signal: controller.signal,
        }).then((result) => {
          if (installAbortRef.current === controller) installAbortRef.current = null
          if (controller.signal.aborted) return
          if (result.ok) {
            // The binary is now on PATH — re-enter the connect flow, which
            // re-probes and proceeds to the handshake.
            dispatch({ type: "BACKEND_CONNECT_RETRY", backend })
          } else {
            dispatch({
              type: "BACKEND_INSTALL_FAIL",
              message:
                result.exitCode === null
                  ? te("app.installFailed", {
                      name: option.name,
                      command: option.method.display,
                    })
                  : te("app.installFailedExit", {
                      name: option.name,
                      code: result.exitCode,
                      command: option.method.display,
                    }),
            })
          }
        })
        return
      }
      if (action === "retry") {
        dispatch({ type: "BACKEND_CONNECT_RETRY", backend })
        return
      }
      if (action === "quit") {
        doExit()
        return
      }
      // Both remaining routes land in the chat on the built-in agent. Falling
      // back is stated outright rather than applied quietly — a user who is not
      // told would keep believing the agent they asked for is answering.
      pendingBackendPersistRef.current = null
      dispatch({ type: "SET_BACKEND", backend: "builtin" })
      dispatch({ type: "STARTUP_TRUST" })
      dispatch({
        type: "NOTICE",
        message: createCliTranslator(localeRef.current, "cliUiStartup")("fallbackNotice", {
          backend,
        }),
      })
      if (action === "doctor") runCommandLine("/doctor")
    },
    [dispatch, doExit, runCommandLine, runInstallFn, te]
  )

  const cancelBackendInstall = useCallback(() => {
    installAbortRef.current?.abort()
    installAbortRef.current = null
    dispatch({ type: "BACKEND_INSTALL_CANCEL" })
  }, [dispatch])

  // Startup acknowledgement for a session that OPENS with no guardrails —
  // `--bypass` on the command line, or a `permissionMode` persisted in config.
  // A launch flag is an intent, not informed consent: the composer must not
  // accept its first message while every approval gate is silently disarmed.
  // Runs once, after the trust gate has cleared (same reason as the launch
  // command above), and declining de-escalates the session rather than leaving
  // it armed — see `startupBypassConfirmOverlay`.
  // Opening the dialog does not authorize work. Acknowledgement or a completed
  // mode downgrade unlocks both the interactive composer and launch commands.
  const awaitingBypassChoice =
    !state.bypassAcknowledged &&
    state.config.bypassConfirmation !== "never" &&
    requiresAcknowledgement(state.config.permissionMode)
  useEffect(() => {
    if (state.phase === "chat" && awaitingBypassChoice && !overlayOpen) {
      dispatch({
        type: "OVERLAY_OPEN",
        overlay: startupBypassConfirmOverlay(state.config.permissionMode, state.config.locale),
      })
    }
  }, [
    state.phase,
    awaitingBypassChoice,
    overlayOpen,
    state.config.permissionMode,
    state.config.locale,
    dispatch,
  ])

  // Turn-boundary drain: `btw` steers typed during the turn first, then settled
  // background sub-agent results, each as its own follow-up turn, until both
  // queues are empty. Stops if a goal/loop run takes over (that driver owns
  // the steer drain, and background results wait for the next idle edge).
  //
  // One drain runs at a time: a caller arriving mid-drain shares it, so items
  // keep their order. Each round first waits for every live steer still owed a
  // verdict, so a refusal that arrives after the turn ended is delivered here,
  // in typing order, instead of sitting in the queue until the next prompt.
  const drainFollowUps = useCallback((): Promise<void> => {
    if (drainRef.current) return drainRef.current
    const owner = { drain: Promise.resolve() }
    const drain = (async () => {
      for (;;) {
        await steerQueue.settled()
        // A RESET replaced the conversation (and cleared `drainRef`) meanwhile.
        if (drainRef.current !== owner.drain) return
        if (runtimeAbort.current !== null || modelContextRef.current.sessionId !== state.sessionId)
          return
        const steer = takeSteer()
        if (steer !== null) {
          // Steers are lines the person typed during the previous turn.
          await agent.send(
            projectionRef.current ? steer : frameSteer(steer),
            async () => frameSteer(await prepareFollowUp(steer)),
            HUMAN_MESSAGE_ORIGIN
          )
          continue
        }
        const background = takeBackgroundResults()
        if (background !== null) {
          const sent = await agent.send(background.text)
          background.settle(sent !== null)
          if (!sent) return
          continue
        }
        return
      }
    })().finally(() => {
      if (drainRef.current === owner.drain) drainRef.current = null
    })
    owner.drain = drain
    drainRef.current = drain
    return drain
  }, [agent, steerQueue, takeSteer, takeBackgroundResults, state.sessionId, prepareFollowUp])
  useEffect(() => {
    drainFollowUpsRef.current = drainFollowUps
  }, [drainFollowUps])

  // Send a plain message, then run the turn-boundary drain, so a steer never
  // interrupts the turn it was typed during.
  const sendThenDrainSteer = useCallback(
    async (text: string, owner?: number) => {
      // A message typed for a conversation that was replaced while it waited
      // is not sent into the new one (A02).
      if (owner !== undefined && owner !== conversationRef.current) return
      // Resolve @-mentions + inject any completed non-silent `!command` output (P42).
      // Restore captured notes if `agent.send` aborts or throws before starting.
      let taken = undefined as TakenBashContext | undefined
      let result: unknown = null
      try {
        result = await agent.send(
          text,
          async () => {
            const { prompt, enabledSkills } = await runMentionPreprocess(text)
            // Apply newly enabled skills to the backend after displaying the input.
            if (enabledSkills.length > 0) agent.invalidate()
            taken = takePendingBashContext()
            return taken.notes.length > 0 ? `${taken.notes.join("\n\n")}\n\n${prompt}` : prompt
          },
          // Typed at this terminal: the one kind of turn the SDK may read as human.
          HUMAN_MESSAGE_ORIGIN
        )
      } catch (err) {
        taken?.restore()
        throw err
      }
      if (result === null) taken?.restore()
      await drainFollowUps()
    },
    [agent, drainFollowUps, runMentionPreprocess, takePendingBashContext]
  )

  // In copilot mode a plain message goes to the workflow-editor session; after
  // the turn, surface any newly-staged proposal as an Apply/Discard overlay.
  const sendCopilot = useCallback(
    async (workflowId: string, text: string) => {
      await agent.send(text, undefined, HUMAN_MESSAGE_ORIGIN)
      copilotCheckProposal(workflowId, { dispatch })
    },
    [agent, dispatch]
  )

  const handleSubmit = useCallback(
    (text: string, nextTurn = false): boolean | void => {
      // Re-pin the fullscreen viewport to the bottom on any submit, so sending a
      // message always snaps back to the live turn even if the user had scrolled
      // up to read history. No-op in scrollback mode.
      scrollReset()
      // Editing a prior message: say what the edit replaces and ask where it
      // goes (a new session that keeps this one, or a cut of this one) before
      // anything changes (`runtime/edit-branch`). Only a plain message edits —
      // submitting a `/command` or `!bash` instead abandons the pending edit
      // (clear the target so its stale index can't apply to a later send).
      const editTarget = state.editTarget
      if (editTarget) {
        if (!text.startsWith("/") && parseBang(text) === null) {
          openEditBranch(
            state.cells,
            { target: editTarget.index, text },
            dispatch,
            state.config.locale
          )
          return
        }
        dispatch({ type: "EDIT_CLEAR" })
      }
      // `# fact` quick-captures a memory (Claude Code parity) instead of sending
      // to the model — reuses /remember (→ memory add). Checked before bang/slash.
      const memo = parseHashMemory(text)
      if (memo !== null) {
        runCommandLine(`/remember ${memo}`)
        return
      }
      const bang = parseBangMode(text)
      if (bang !== null) {
        const cd = parseBangCd(bang.command)
        if (cd?.kind === "cd") {
          runCommandLine(`/cd ${cd.dir}`)
          return
        }
        if (cd?.kind === "compound-cd") {
          dispatch({
            type: "NOTICE",
            message: createCliTranslator(state.config.locale, "cliUiCommon")("bash.subshellCd"),
          })
        }
        runBash(bang.command, { silent: bang.silent })
        return
      }
      // A plain line submitted while a foreground `!command` holds the terminal
      // is input for that command's stdin (a `y/n`, a passphrase), not a model
      // message. To steer the model instead, background the run first (Ctrl+B).
      if (!text.startsWith("/") && hasForegroundRun() && sendInputToForeground(text)) {
        return false
      }
      if (!text.startsWith("/")) {
        // A message typed while a turn or a goal/loop run is in flight becomes a
        // `btw` steer: queued and delivered at the next turn boundary so it never
        // interrupts the running turn. `sendInFlight` is checked alongside the
        // render-derived `busy` because a submit can land between the previous
        // send's TURN_START dispatch and the repaint that would flag it busy —
        // without the synchronous check that message would open a second
        // concurrent turn instead of queueing.
        if (busy || agent.sendInFlight() || runtimeAbort.current !== null) {
          // Try live mid-turn steering (`session.steer`, P12) for backends that
          // support it (Pi / Codex); fall back to follow-up queue otherwise.
          // The message takes its place in the queue's order now; its verdict
          // (steered, queued, or dropped by a RESET) is applied in that order.
          const steer = agent.steer
          const verdict =
            !nextTurn &&
            !hasActionableMentions(text) &&
            !projectionRef.current &&
            (busy || agent.sendInFlight()) &&
            runtimeAbort.current === null &&
            steer
              ? steerQueue.steerOrQueue(text, steer)
              : steerQueue.enqueue(text)
          const t = createCliTranslator(state.config.locale, "cliUiCommon")
          void verdict.then((outcome) => {
            if (outcome !== "dropped") dispatch({ type: "NOTICE", message: t(`steer.${outcome}`) })
          })
          return
        }
        // Earlier messages are still waiting for a live-steer verdict or the
        // turn-boundary drain: this one goes after them, not ahead. It belongs
        // to the conversation it was typed in: if /clear or /resume replaces
        // that conversation while it waits, the send is dropped (A02).
        if (steerQueue.pending() || steerQueue.steerRef.current.length > 0 || drainRef.current) {
          const owner = conversationRef.current
          void (async () => {
            await drainFollowUps()
            await sendThenDrainSteer(text, owner)
          })()
          return
        }
        // Copilot mode routes free-text to the workflow-editor session.
        const copilotWf = state.copilot?.workflowId
        if (copilotWf) {
          void sendCopilot(copilotWf, text)
          return
        }
        void sendThenDrainSteer(text)
        return
      }
      runCommandLine(text)
      // A target may contain a private path or a query, even when it is rejected.
      if (/^\/preview(?:\s|$)/i.test(text)) return false
    },
    [
      scrollReset,
      state.editTarget,
      state.cells,
      state.copilot?.workflowId,
      state.config.locale,
      hasForegroundRun,
      sendInputToForeground,
      runCommandLine,
      dispatch,
      agent,
      steerQueue,
      drainFollowUps,
      sendThenDrainSteer,
      runBash,
      busy,
      sendCopilot,
    ]
  )

  // The choice made in the edit-branch overlay: fork into a new pane that
  // keeps this conversation, cut this one in place, or keep editing.
  const onEditBranch = useCallback(
    (choice: EditBranchChoice, edit: PendingEdit) => {
      void applyEditBranch(choice, edit, {
        cells: state.cells,
        sessionId: state.sessionId,
        locale: state.config.locale,
        dispatch,
        fork: sidebar.fork,
        // Native scrollback cannot take printed turns back: wipe the screen so
        // the reset reprints only what the cut kept (as /clear does).
        cut: async (index, cells) => {
          if (!fullscreen) clearScreen()
          const cut = await agent.forkConversationAt(index, cells)
          if (!cut && !fullscreen) dispatch({ type: "REPAINT" })
          return cut
        },
        send: sendThenDrainSteer,
      })
    },
    [
      agent,
      clearScreen,
      dispatch,
      fullscreen,
      sendThenDrainSteer,
      sidebar.fork,
      state.cells,
      state.config.locale,
      state.sessionId,
    ]
  )

  const submitForm = useCallback(() => {
    if (state.overlay.kind !== "form") return
    const form = state.overlay.form
    const ts = createCliTranslator(state.config.locale, "cliUiSettings")
    const tw = createCliTranslator(state.config.locale, "cliUiWorkflow")
    const result = formSubmit(
      form,
      (label) => ts("fieldRequired", { label }),
      (error) => inputErrorText(error, tw)
    )
    if (!result.ok) {
      dispatch({ type: "FORM_UPDATE", form: result.form })
      return
    }
    dispatch({ type: "OVERLAY_CLOSE" })
    const sub = form.subcommand ? ` ${form.subcommand}` : ""
    runCommandLine(`/${form.commandName}${sub} ${result.args}`.trim())
  }, [state.overlay, state.config.locale, dispatch, runCommandLine])

  // Apply an inline settings-panel edit (enum cycle / boolean toggle): persist
  // via the matching mutate helper, live-merge the config, then RE-OPEN the panel
  // so the new value shows immediately (the panel snapshot is rebuilt from the
  // post-edit config). Nested objects are pre-merged here so SET_CONFIG_PATCH can
  // stay a shallow merge. Tool/flag/hook/output edits invalidate the cached
  // SendOptions so the next turn picks them up; theme/mascot are display-only.
  const applySettings = useCallback(
    (target: SettingsApplyTarget, value: string | boolean) => {
      const cfg = state.config
      const hooksText = createCliTranslator(cfg.locale, "cliUiHooks")
      if (target.kind === "hook" && state.turnStatus !== "idle") {
        dispatch({ type: "NOTICE", message: hooksText("data.busy") })
        return
      }
      const { patch, invalidate, persisted } = applyConfigFieldMutation(home, cfg, target, value)
      if (!persisted) {
        if (target.kind === "hook") {
          dispatch({ type: "NOTICE", message: hooksText("data.saveFailed") })
          return
        }
        dispatch({
          type: "NOTICE",
          message: createCliTranslator(cfg.locale, "cliUiSettings")("saveFailed"),
        })
      } else if (target.kind === "flag" && target.key === "screenReader") {
        dispatch({ type: "NOTICE", message: t("restartRequired") })
      }
      dispatch({ type: "SET_CONFIG_PATCH", patch })
      if (invalidate) {
        if (target.kind === "hook" && agent.reloadHooks) {
          void agent
            .reloadHooks()
            .then(() => {
              dispatch({ type: "NOTICE", message: hooksText("data.reloaded") })
            })
            .catch((error) => {
              dispatch({
                type: "NOTICE",
                message: hooksText("data.reloadFailed", { error: String(error) }),
              })
            })
        } else agent.invalidate(patch)
      }
      const ov = state.overlay
      if (ov.kind === "hooks") {
        dispatch({
          type: "OVERLAY_OPEN",
          replace: true,
          overlay: {
            kind: "hooks",
            ...readHooksPanel({ home, osHome, config: { ...cfg, ...patch } }),
          },
        })
      }
      // A theme change from the settings panel recolours the palette, but in
      // scrollback mode the committed transcript + banner live inside `<Static>`,
      // which never repaints in place — clear + bump the render epoch so they
      // re-print with the new colours (mirrors the `/theme` command path).
      if (target.kind === "theme") {
        setPreviewTheme(null)
        if (!fullscreen) {
          clearScreen()
          dispatch({ type: "REPAINT" })
        }
      }
    },
    [
      state.config,
      state.overlay,
      state.turnStatus,
      dispatch,
      agent,
      fullscreen,
      home,
      osHome,
      clearScreen,
      t,
    ]
  )

  // Enter on a delegate/form settings row: delegate rows run the existing slash
  // command (opening its overlay); form rows open a single-/multi-field editor.
  const activateSettings = useCallback(
    (row: SettingsRow) => {
      const c = row.control
      if (c.type === "delegate") {
        if (row.id.startsWith("root:") && c.command.startsWith("/add-dir remove ")) {
          const ts = createCliTranslator(state.config.locale, "cliUiSettings")
          dispatch({
            type: "OVERLAY_OPEN",
            overlay: {
              kind: "confirm",
              title: ts("confirmRemoveRootTitle"),
              body: ts("confirmRemoveRootBody", { path: row.value }),
              format: "markdown",
              onConfirmCommand: c.command.slice(1),
            },
          })
          return
        }
        if (
          (c.command === "/cd" || c.command === "/add-dir") &&
          state.overlay.kind === "settings"
        ) {
          dispatch({
            type: "OVERLAY_OPEN",
            push: true,
            overlay: {
              kind: "workspaceFolder",
              mode: c.command === "/cd" ? "cwd" : "add",
            },
          })
          return
        }
        if (c.command === "/provider" && state.overlay.kind === "settings") {
          dispatch({
            type: "OVERLAY_OPEN",
            overlay: {
              kind: "provider",
              options: collectProviderOptions(state.config),
              index: 0,
              query: "",
              returnToSettings: {
                section: state.overlay.section,
                index: state.overlay.index,
              },
            },
          })
          return
        }
        runCommandLine(c.command)
        return
      }
      if (c.type === "keybind") {
        const ts = createCliTranslator(state.config.locale, "cliUiSettings")
        const bindings = resolveKeybindings(state.config.keybindings)
        applyEffect({
          kind: "openForm",
          form: {
            title: ts("rebindTitle", { action: row.label }),
            commandName: "keybind",
            subcommand: c.action,
            specs: [
              {
                name: "key",
                label: ts("rebindField"),
                type: "string",
                style: "positional",
                required: true,
                placeholder: "ctrl+j",
                default: bindings[c.action],
              },
            ],
          },
        })
        return
      }
      if (c.type === "credential" && state.overlay.kind === "settings") {
        const provider = collectProviderOptions(state.config).find(
          (option) => option.id === state.config.provider
        )
        if (!provider) return
        const current = state.config.providers[provider.id]
        const credentialKind = current?.authToken && !current.apiKey ? "authToken" : "apiKey"
        const secret = current?.[credentialKind] ?? ""
        dispatch({
          type: "OVERLAY_OPEN",
          overlay: {
            kind: "providerKey",
            providerId: provider.id,
            providerName: provider.name,
            credentialKind,
            value: secret,
            reveal: false,
            ...(secret ? { existing: true } : {}),
            ...(provider.keyUrl ? { keyUrl: provider.keyUrl } : {}),
            returnToSettings: {
              section: state.overlay.section,
              index: state.overlay.index,
            },
          },
        })
        return
      }
      if (c.type !== "form") return
      if (c.field === "customTheme") {
        runCommandLine("/theme custom")
        return
      }
      const cfg = state.config
      let current = ""
      if (c.field === "systemPrompt") current = cfg.systemPrompt ?? ""
      else if (c.field === "skillDirs") current = (cfg.skillDirs ?? []).join(" ")
      else if (c.field === "allowedTools") current = (cfg.allowedTools ?? []).join(" ")
      else if (c.field === "disabledTools") current = (cfg.disabledTools ?? []).join(" ")
      else if (c.field === "gitProtectedBranches")
        current = resolveGitWorkflowConfig(cfg.git).protectedBranches.join(" ")
      else if (c.field === "gitBaseBranch") current = cfg.git?.baseBranch ?? ""
      const cleanLabel = row.label.replace(/…$/, "")
      applyEffect({
        kind: "openForm",
        form: {
          title: cleanLabel,
          commandName: "settings",
          subcommand: c.field,
          specs: [
            {
              name: "value",
              label: cleanLabel,
              type: "string",
              style: "positional",
              default: current,
            },
          ],
        },
      })
    },
    [state.overlay, state.config, applyEffect, runCommandLine, dispatch]
  )

  // `/agents models` panel edit: persist one subagent's provider/model override
  // (or clear it on `null`), patch the live config, invalidate the session so the
  // next dispatch picks up the change, and reopen the panel with rows recomputed
  // against the new config (cursor index preserved). Mirrors `applySettings`.
  const applySubagentModelEdit = useCallback(
    (agentId: string, override: SubagentModelOverride | null) => {
      const ov = state.overlay
      if (ov.kind !== "subagentModels") return
      const nextMap = { ...(state.config.subagentModels ?? {}) }
      if (override === null) delete nextMap[agentId]
      else nextMap[agentId] = override
      const subagentModels = Object.keys(nextMap).length > 0 ? nextMap : undefined
      const patch: Partial<ResolvedConfig> = { subagentModels }
      try {
        setSubagentModel(home, agentId, override)
      } catch {
        dispatch({ type: "NOTICE", message: te("app.settingUnsaved") })
      }
      dispatch({ type: "SET_CONFIG_PATCH", patch })
      agent.invalidate(patch)
      dispatch({
        type: "OVERLAY_OPEN",
        overlay: {
          kind: "subagentModels",
          rows: recomputeSubagentModelRows(ov.rows, { ...state.config, ...patch }),
          index: ov.index,
        },
      })
    },
    [state.overlay, state.config, dispatch, agent, home, te]
  )

  // Reverse-history-search handlers. The pure `searchHistory` matcher scans the
  // composer history (oldest-first); `fromIndex = entries.length` finds the most
  // recent match, and passing the last hit's index cycles to the next-older one.
  // Refining the query always restarts from the most-recent end.
  const applyHistorySearch = useCallback(
    (query: string, fromIndex: number) => {
      const hit = searchHistory(state.input.history.entries, query, fromIndex)
      dispatch({
        type: "OVERLAY_OPEN",
        overlay: {
          kind: "historySearch",
          query,
          match: hit ? hit.match : null,
          // Keep the cursor where it was so a no-match Ctrl+R doesn't reset the
          // cycle to the top; on a hit, advance to the hit so the next Ctrl+R
          // continues older.
          matchIndex: hit ? hit.index : fromIndex,
        },
      })
    },
    [dispatch, state.input.history.entries]
  )

  // Apply the completed clipboard read against the reducer's live draft so
  // typing while the platform helper runs is never replaced by a stale buffer.
  const pasteClipboardImage = useCallback(async () => {
    const result = await readClipboardImage()
    if (!result) {
      dispatch({ type: "NOTICE", message: te("app.noClipboardImage") })
      return
    }
    dispatch({ type: "INPUT_ADD_IMAGES", paths: [result.path] })
  }, [dispatch, readClipboardImage, te])

  const abortRuntime = useCallback(() => {
    replayRef.current?.abort()
    if (runtimeAbort.current) {
      runtimeAbort.current.abort()
      runtimeAbort.current = null
    }
  }, [])

  // Resolve a permission prompt. On "Allow always", persist the tool so it never
  // prompts again (the desktop's always-allow store, ported to the CLI) and
  // invalidate the cached SendOptions so the next turn re-resolves with it.
  const resolvePermission = useCallback(
    (decision: CapturePermissionDecision) => {
      // A cancelled child may have promoted a sibling before React replaced
      // the displayed overlay. Its stale callback cannot approve or persist a
      // rule for the new request.
      if (
        state.overlay.kind === "permission" &&
        !state.overlay.host &&
        agent.isCurrentPermission?.(state.overlay.req) === false
      )
        return
      if (
        state.overlay.kind === "permission" &&
        state.overlay.req.suppressAlwaysAllowRule &&
        decision.decision === "allow_always"
      )
        decision = { ...decision, decision: "allow" }
      if (
        decision.decision === "allow_always" &&
        state.overlay.kind === "permission" &&
        !state.overlay.host
      ) {
        // What gets remembered is the CALL, not the tool. "Allow always" on a
        // shell tool used to grant every future `bash`, so agreeing to one
        // `pnpm build` silently bought `git push --force` and `rm -rf` for the
        // rest of time.
        const toolName = approvalKey(state.overlay.req.toolName, state.overlay.req.input)
        try {
          persistToolApproval(home, toolName, undefined, { cwd: state.config.cwd })
        } catch {
          // best-effort — a read-only home shouldn't break the turn.
        }
        // Add to the live set so later calls THIS session auto-approve silently
        // (invalidate only re-resolves options on the NEXT session respawn, so
        // without this the same tool keeps prompting for the rest of the turn).
        agent.rememberApproval(toolName)
        agent.invalidate()
      }
      agent.resolvePermission(decision)
    },
    [agent, home, persistToolApproval, state.overlay, state.config.cwd]
  )

  // Global key handler: Ctrl+C ladder, find-in-viewport, backtrack-to-edit,
  // fullscreen scroll/mouse routing, chord actions, Shift+Tab, double-Esc.
  useGlobalKeys({
    active,
    sidebar,
    state,
    dispatch,
    overlayOpen,
    busy: busy || !!resumePreview,
    fullscreen,
    mouseMode,
    selectionMode,
    selection: selectionRef,
    screenRows: () => frames?.plain() ?? [],
    fileExists,
    openFileAt,
    notices,
    keybindings,
    renderPrefs,
    now,
    doExit,
    cancelBackendConnect,
    cancelBackendInstall,
    agent,
    abortRuntime,
    askUser,
    hasForegroundRun,
    killForegroundBash,
    backgroundForegroundBash,
    copyClipboard,
    composeInEditor: () => {
      const draft = state.input.buffer.lines.join("\n")
      const tmpFile = nodePath.join(os.tmpdir(), `cognia-draft-${process.pid}-${Date.now()}.md`)
      try {
        fs.writeFileSync(tmpFile, draft, "utf8")
      } catch (err) {
        dispatch({
          type: "NOTICE",
          message: te("app.draftFileFailed", { error: errorMessage(err) }),
        })
        return
      }
      const { editor } = detectEditor(process.env, { config: state.config.editor })
      const runEdit = async () => {
        try {
          const ok = await openInEditorFn(tmpFile, { editor, wait: true })
          if (!ok) {
            dispatch({
              type: "NOTICE",
              message: te("app.draftEditorFailed", { editor: editor.displayName }),
            })
            return
          }
          const updated = fs.readFileSync(tmpFile, "utf8").replace(/\r\n?/g, "\n")
          dispatch({ type: "INPUT_SET", buffer: bufferFromText(updated) })
        } finally {
          try {
            fs.unlinkSync(tmpFile)
          } catch {
            // ignore cleanup errors
          }
        }
      }
      if (suspendTerminal) void suspendTerminal(runEdit)
      else void runEdit()
    },
    vimNormalActiveRef,
    runCommandLine,
    openModelPicker,
    openEffortPicker,
    pasteClipboardImage,
    scrollReset,
    disarmBacktrack,
    armBacktrack: () => {
      externalModelRequestRef.current += 1
      armBacktrack()
    },
    cursor,
    scroll,
    clearScreen,
    composerPopupOpen,
    subagentChipRef,
    agentTreeRef,
    footerRowRef,
    footerSegmentsRef,
    scrollContentRef,
    backtrackArmedRef,
  })

  // Identity line: on an external backend the built-in provider/model would be
  // an outright lie — that agent is not what answers — so the backend and the
  // model it reported take their place.
  const identity = useMemo(
    () => backendIdentity(state.config, state.backendCapabilities?.presetId),
    [state.config, state.backendCapabilities]
  )
  const banner = useMemo(
    () => (
      // No `?? activeModel` fallback: `identity.model` is absent exactly when we
      // never told the agent which model to use, and substituting the built-in
      // provider's catalog default there is the fabrication `backendIdentity`
      // exists to prevent. Absent renders as no model at all, which is honest.
      <Banner
        version={VERSION}
        provider={identity.provider}
        {...(identity.model ? { model: identity.model } : {})}
        cwd={state.config.cwd}
        density={layoutBudget.bannerDensity}
      />
    ),
    [identity, state.config.cwd, layoutBudget.bannerDensity]
  )
  const lastPlanRaw = state.lastPlan?.raw
  const footerPlanTitle = useMemo(
    () => (lastPlanRaw ? planTitle(lastPlanRaw) : undefined),
    [lastPlanRaw]
  )
  const inflightTools = state.inflight.tools
  const footerSubagentRunning = useMemo(() => runningSubagents(inflightTools), [inflightTools])
  const copilotName = state.copilot?.name
  const hasCopilot = state.copilot !== undefined
  const footerCopilot = useMemo(
    () => (hasCopilot ? { name: copilotName ?? "" } : undefined),
    [copilotName, hasCopilot]
  )
  // Timestamp the current turn entered "streaming", for the BottomStatus elapsed
  // timer. Captured in an effect — Date.now() is impure and refs/state must not
  // be touched during render. The deferred set keeps it out of the synchronous
  // effect body; one tick of lag before `since` lands is invisible to the
  // 1s-resolution elapsed timer (BottomStatus renders no elapsed while null).
  const isStreaming = state.turnStatus === "streaming"
  const [streamStartedAt, setStreamStartedAt] = useState<number | null>(null)
  useEffect(() => {
    const t = setTimeout(() => setStreamStartedAt(isStreaming ? Date.now() : null), 0)
    return () => clearTimeout(t)
  }, [isStreaming])

  // The launch request: `--continue` / `--resume [id]`, the positional prompt
  // (`cognia-agent chat "fix bug"`), or the replay of a pane opened for a past
  // session. It runs exactly once, after the startup trust gate has cleared
  // (resuming under the gate would fight its phase transition), and in order:
  // the prompt goes to the session the launch resumed, once it has resumed.
  // When the resume did not land here (unknown id, refused, failed, a picker
  // still open) the prompt stays in the composer as an editable draft rather
  // than going to whichever session happened to be current.
  // A launch prompt waits for the session it belongs to: it is submitted from
  // an effect once that session's RESET has rendered, so the submit reads the
  // resumed session's state rather than the empty one the launch started in.
  const launchSubmitRef = useRef<{ prompt: string; sessionId?: string } | null>(null)
  const [launchSubmitSeq, setLaunchSubmitSeq] = useState(0)
  useEffect(() => {
    const pending = launchSubmitRef.current
    if (
      awaitingBypassChoice ||
      !pending ||
      (pending.sessionId && state.sessionId !== pending.sessionId)
    )
      return
    launchSubmitRef.current = null
    handleSubmit(pending.prompt)
  }, [awaitingBypassChoice, launchSubmitSeq, state.sessionId, handleSubmit])
  const launchRanRef = useRef(false)
  useEffect(() => {
    if (launchRanRef.current || state.phase !== "chat" || awaitingBypassChoice) return
    if (!initialCommand && !replay && !initialPrompt) return
    launchRanRef.current = true
    const runLaunchCommand = async (command: string): Promise<ResumeOutcome | { kind: "none" }> => {
      const [name, ...rest] = command.trim().split(/\s+/)
      if (name === "/continue") return resumeMostRecent(initialPrompt)
      if (name === "/resume" && rest.length > 0) return doResume(rest.join(" "), initialPrompt)
      runCommandLine(command)
      // A bare `/resume` opens the picker: nothing has resumed yet.
      return { kind: name === "/resume" ? "focused" : "none" }
    }
    void (async () => {
      const outcome = replay
        ? await doResume(sessionId)
        : initialCommand
          ? await runLaunchCommand(initialCommand)
          : ({ kind: "none" } as const)
      if (!initialPrompt || outcome.kind === "moved") return
      if (outcome.kind === "resumed" || outcome.kind === "none") {
        launchSubmitRef.current = {
          prompt: initialPrompt,
          ...(outcome.kind === "resumed" ? { sessionId: outcome.sessionId } : {}),
        }
        setLaunchSubmitSeq((seq) => seq + 1)
        return
      }
      dispatch({ type: "RESTORE_QUEUED_INPUT", text: initialPrompt, imagePaths: [] })
      dispatch({
        type: "NOTICE",
        message: createCliTranslator(
          liveConfigRef.current.locale,
          "cliUiCommon"
        )("resume.promptKept"),
      })
    })()
  }, [
    awaitingBypassChoice,
    dispatch,
    doResume,
    initialCommand,
    initialPrompt,
    replay,
    resumeMostRecent,
    runCommandLine,
    sessionId,
    state.phase,
  ])

  // Timestamp the last live stream delta in a ref (never calling setState per
  // token, eliminating double full-tree App re-renders on every delta, P10).
  const lastActivityAtRef = useRef<number | null>(null)
  useEffect(() => {
    lastActivityAtRef.current = isStreaming ? Date.now() : null
  }, [isStreaming, state.streamSeq])

  const handlePreview = useCallback(
    async (
      result: Parameters<typeof registerAgentPreview>[0]["result"],
      allowAgent: boolean,
      signal: AbortSignal
    ) => {
      const previous = previewCleanup.current
      previous?.()
      previewCleanup.current = undefined
      if (
        active &&
        !state.attached &&
        allowAgent &&
        result.binding &&
        agent.requestSubagentPermission
      ) {
        previewCleanup.current = registerAgentPreview({
          sessionId: state.sessionId,
          config: state.config,
          result,
          approve: agent.requestSubagentPermission,
          invalidate: invalidateSession,
        })
      }
      if (previous || previewCleanup.current) invalidateSession()
      const release = previewCleanup.current
      if (!release) return false
      if (isBuiltinBackend(state.config.agentBackend)) return true
      // Check the current policy on every binding, including retries on a live host.
      const ready = await standaloneAgent.preparePreviewHost?.(signal).catch(() => false)
      if (previewCleanup.current !== release) return false
      if (ready && !signal.aborted) return true
      release()
      previewCleanup.current = undefined
      invalidateSession()
      return false
    },
    [
      active,
      state.attached,
      state.sessionId,
      state.config,
      agent.requestSubagentPermission,
      invalidateSession,
      standaloneAgent,
    ]
  )

  const handleSkillsChanged = useCallback(() => {
    mentionProviders.invalidate?.()
    persistDb()
    setEnabledSkillIds(readEnabledSkills(home))
    agent.invalidate()
  }, [mentionProviders, persistDb, home, agent])

  const handlePluginInstalled = useCallback(() => {
    persistDb()
    agent.invalidate()
  }, [persistDb, agent])

  // Every pre-chat phase draws in the SAME shell (see LaunchShell): a fixed
  // banner region, a bounded body, and a hint line the body can never push off.
  // Before this they each replaced the whole layout tree, so in fullscreen the
  // frame collapsed and repainted on every transition, and a long install log or
  // failure message could hide the very rows the user had to act on.
  if (!active) return null
  const launchShell = (body: React.ReactNode, hint?: string) => (
    <CliI18nProvider locale={state.config.locale}>
      <ThemeProvider palette={themePalette}>
        <RenderPrefsProvider prefs={renderPrefs} screenReader={screenReader}>
          <LaunchShell
            banner={screenReader ? null : banner}
            {...(hint ? { hint } : {})}
            columns={columns}
            rows={rows}
            fullscreen={fullscreen}
          >
            {body}
          </LaunchShell>
        </RenderPrefsProvider>
      </ThemeProvider>
    </CliI18nProvider>
  )
  const launchBodyRows = launchShellLayout(rows, true).bodyRows

  // Startup phase: the "do you trust this folder?" gate only — no transcript,
  // composer or footer until the user proceeds.
  if (state.phase === "startup") {
    return launchShell(
      <StartupGate
        cwd={state.config.cwd}
        onTrust={trustCwd}
        onChangeCwd={changeCwd}
        listDirs={listDirs}
        width={columns}
        maxRows={launchListRows(launchBodyRows, LAUNCH_LIST_CHROME_ROWS)}
      />
    )
  }

  // The external agent is coming up. The composer stays closed so a message
  // cannot be typed into a backend that may still fail to start.
  if (state.phase === "connecting") {
    return launchShell(
      <BackendConnect
        backend={state.backendConnect?.backend ?? state.config.agentBackend ?? "builtin"}
        stage={state.backendConnect?.stage ?? "preset"}
        width={columns}
      />,
      // The shell owns the cancellation hint, so it stays visible even when the
      // progress line wraps on a narrow terminal.
      t("cancel")
    )
  }

  // The agent's CLI is being installed from the failure page. Like connecting,
  // the composer stays closed — there is nothing to type into yet.
  if (state.phase === "installing" && state.backendInstall) {
    return launchShell(
      <BackendInstall
        install={state.backendInstall}
        width={columns}
        maxRows={launchListRows(launchBodyRows, LAUNCH_LIST_CHROME_ROWS)}
      />,
      t("cancel")
    )
  }

  if (state.phase === "connect-failed" && state.backendFailure) {
    return launchShell(
      <BackendFailure
        backend={state.config.agentBackend ?? "builtin"}
        failure={state.backendFailure}
        installOption={state.backendInstallOption}
        installError={state.backendInstallError}
        index={failureIndex}
        onIndexChange={setFailureIndex}
        onSelect={onBackendFailureAction}
        width={columns}
        maxRows={launchListRows(launchBodyRows, LAUNCH_LIST_CHROME_ROWS)}
      />
    )
  }

  const overlays = (
    <AppOverlays
      osHome={osHome}
      onPreview={handlePreview}
      onSkillsChanged={handleSkillsChanged}
      onPluginInstalled={handlePluginInstalled}
      state={state}
      dispatch={dispatch}
      agent={agent}
      columns={columns}
      viewportRows={overlayViewportRows}
      activeModel={activeModel}
      home={home}
      resolvePermission={resolvePermission}
      persist={persist}
      persistProviderModelFn={persistProviderModelFn}
      persistBackendModelFn={persistBackendModelFn}
      persistCredentialFn={persistCredentialFn}
      persistPluginTools={persistPluginTools}
      applySettings={applySettings}
      activateSettings={activateSettings}
      onPreviewTheme={setPreviewTheme}
      applySubagentModelEdit={applySubagentModelEdit}
      applyHistorySearch={applyHistorySearch}
      doResume={doResume}
      searchSessionBodies={sidebar.searchBodies}
      findOnOpen={sidebar.findOnOpen}
      runCommandLine={runCommandLine}
      submitForm={submitForm}
      onPlanDecision={onPlanDecision}
      askUser={askUser}
      mcpPanelDeps={mcpPanelDeps}
      clearLogs={clearLogs}
      copyClipboard={copyClipboard}
      steerQueue={steerQueue}
      onEditBranch={onEditBranch}
    />
  )

  return (
    <CliI18nProvider locale={state.config.locale}>
      <ThemeProvider palette={themePalette}>
        <RenderPrefsProvider prefs={renderPrefs} screenReader={screenReader}>
          <GraphicsSinkProvider frames={frames} tokenRegistry={graphicsTokens}>
            <TuiViewportFrame
              sidebar={sidebar.panel}
              columns={columns}
              rows={rows}
              fullscreen={fullscreen}
              overlayOpen={overlayOpen}
              overlayTakesScreen={takesOverlayScreen}
              overlayRegionRef={overlayRegionRef}
              transcript={
                <TranscriptRegion
                  state={resumePreview?.length ? { ...state, cells: resumePreview } : state}
                  fullscreen={fullscreen}
                  banner={screenReader ? null : banner}
                  identity={identity}
                  activeModel={activeModel}
                  columns={columns}
                  scroll={scroll}
                  scrollContentRef={scrollContentRef}
                  cursor={cursor}
                  mutedColor={themePalette.muted}
                  popupOpenRef={composerPopupOpen}
                  layout={layoutBudget}
                />
              }
              overlays={overlays}
              bottom={
                <BottomRegion
                  home={home}
                  state={state}
                  dispatch={dispatch}
                  cursor={cursor}
                  overlayOpen={overlayOpen}
                  composerFocused={!sidebar.focused && !resumePreview}
                  clipboardImageReady={clipboardImageReady}
                  columns={columns}
                  popupRows={popupRows}
                  composerRows={layoutBudget.composerRows}
                  layout={layoutBudget}
                  warningColor={themePalette.warning}
                  streamStartedAt={streamStartedAt}
                  lastActivityAtRef={lastActivityAtRef}
                  footerSubagentRunning={footerSubagentRunning}
                  footerBackgroundSubagents={footerBackgroundSubagents}
                  interruptedBackgroundSubagents={interruptedBackgroundSubagents}
                  pendingBackgroundResults={pendingBackgroundResults}
                  footerCopilot={footerCopilot}
                  backtrackArmed={backtrackArmed}
                  subagentChipRef={subagentChipRef}
                  agentTreeRef={agentTreeRef}
                  handleSubmit={handleSubmit}
                  handleHistoryPush={handleHistoryPush}
                  recallQueued={steerQueue.recall}
                  listDir={listDir}
                  mentionProviders={mentionProviders}
                  keybindings={keybindings}
                  enabledSkillIds={enabledSkillIds}
                  toggleSkillEnabled={toggleSkillEnabled}
                  handlePopupOpenChange={handlePopupOpenChange}
                  handleVimModeChange={handleVimModeChange}
                  localSuggestEnabled={localSuggestEnabled}
                  aiComplete={aiComplete}
                  agentComplete={agentComplete}
                  suggestDebounceMs={state.config.autosuggest?.debounceMs}
                  footerPlanTitle={footerPlanTitle}
                  footerRowRef={footerRowRef}
                  footerSegmentsRef={footerSegmentsRef}
                />
              }
            />
          </GraphicsSinkProvider>
        </RenderPrefsProvider>
      </ThemeProvider>
    </CliI18nProvider>
  )
}
