/**
 * Persistent processes (`manifest.persistentProcesses`, `ctx.persistentProcesses`,
 * ADR-0277): long-lived local processes that the Host runs for a plugin, such as
 * a dev server, a model server, a database or a file watcher.
 *
 * The plugin declares the process and asks for it by name. The Host finds the
 * program, assigns the ports, checks that the process is up, shows it and stops
 * it. A plugin never holds the process, so closing a panel, reloading the plugin
 * or reloading the window does not end it.
 *
 * Experimental. Desktop on macOS and Linux only: check
 * `ctx.capabilities.persistentProcesses` before offering it.
 */

import type { PluginBrowserTab } from "../../lib/plugin/api/browser-api"
import type { PluginWorkspaceHandle } from "../../lib/plugin/workspace/acquire"
import type { PluginCliArgvToken, PluginCliBinaryRef } from "./plugin-cli-tool"

export type PersistentProcessScope = "workspace" | "app"

/** Where the program comes from. Never templated. */
export type PluginPersistentProcessProgram =
  /** A `requires.binaries` name, or a file inside the plugin. */
  | PluginCliBinaryRef
  /**
   * The first of these files that exists in the start directory, for a tool that
   * the project installs itself. It must stay inside the workspace. Scope
   * `workspace` only.
   */
  | { kind: "workspace"; relPaths: string[] }
  /** `python -m <module>` in the plugin's own Python environment. */
  | { kind: "plugin-python"; module: string }

/** The `cliTools` tokens, plus the number of an assigned port. */
export type PluginPersistentProcessArgvToken =
  | PluginCliArgvToken
  | {
      /** Name of a declared port. */
      port: string
      /** Text in front of the number, for example `--port=`. */
      prefix?: string
    }

export interface PluginPersistentProcessPort {
  name: string
  /** Tried first. If it is taken, the process gets another one. */
  preferred?: number
  /** For a program whose port cannot be changed. No other port is tried. */
  fixed?: number
}

/** How the Host finds out that the process is up. */
export type PluginPersistentProcessReadyCheck =
  | {
      kind: "http"
      port: string
      path: string
      /** Any status from 200 to 399 when absent. */
      status?: number
      bodyIncludes?: string
    }
  | { kind: "listen"; port: string }
  /** A regular expression that a part of the output matches. */
  | { kind: "output"; pattern: string }
  | { kind: "alive"; afterMs: number }

/** One entry of `manifest.persistentProcesses`. */
export interface PluginPersistentProcessDef {
  /** Unique in the plugin. Letters, digits, `-`, `_` and `.`. */
  id: string
  label: string
  /** Key of the label in the manifest's own `i18n.locales`. */
  labelKey?: string
  /** `workspace`: one per workspace directory. `app`: one for this installation. */
  scope: PersistentProcessScope
  program: PluginPersistentProcessProgram
  /** Arguments after the program. Use the form that stays in the foreground. */
  argv: PluginPersistentProcessArgvToken[]
  /**
   * JSON Schema (draft-07 object) of the parameters that `argv` uses. The values
   * are shown to the user in the command line, so never pass a secret here.
   */
  parameters?: Record<string, unknown>
  /**
   * A string, number or boolean parameter. Every value of it gets a process of
   * its own, for example one per device or per model.
   */
  keyParam?: string
  /** Up to 4. The child also finds the first one in `PORT`. */
  ports?: PluginPersistentProcessPort[]
  /**
   * `network` allows the process to listen on other interfaces than loopback.
   * The user is warned at every start. Without it such a process is stopped.
   */
  exposure?: "loopback" | "network"
  /** Fixed variables. `{ port }` becomes the number of an assigned port. */
  env?: Record<string, string | { port: string }>
  /** Names of variables of the Host to pass on. The user sees the names. */
  passEnv?: string[]
  ready: PluginPersistentProcessReadyCheck
  /** Default 60 000, at most 300 000. */
  startTimeoutMs?: number
  /** Default SIGTERM and 3 000 ms, at most 10 000 ms. Then the process is killed. */
  stop?: { signal?: "SIGTERM" | "SIGINT"; timeoutMs?: number }
  /** The page that the Host's process panel shows. */
  preview?: { port: string; path?: string }
  /**
   * `open`: the plugin talks to the process with `write`, and reads its standard
   * output apart from its log. The user is told so before the start. Such a
   * process ends when the app restarts, also for an update, because the Host
   * holds the pipes. Default `closed`: the process finds the end of its input.
   */
  stdin?: "closed" | "open"
}

/**
 * Access of the plugin to a port of its own process
 * (`networkAccess.processes`). It covers `http://127.0.0.1:<assigned port>` while
 * the process is `ready` or `unhealthy`.
 */
export interface PluginProcessAccessRule {
  /** Id of the declaration. */
  process: string
  /** Name of its port. */
  port: string
  methods: Array<"GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS">
  /** URL pathname globs. */
  paths: string[]
}

export type PersistentProcessState =
  | "starting"
  /** Its check passed, and its ports belong to it. */
  | "ready"
  /** Runs, but its check fails. The Host does not restart it. */
  | "unhealthy"
  | "stopping"
  | "stopped"
  /** Ended on its own after it had been ready. */
  | "exited"
  /** Never became ready, broke a rule, or could not be stopped. */
  | "failed"

/** Why a start was refused, or why a process is in its state. */
export const PERSISTENT_PROCESS_REASONS = [
  "not_supported",
  "permission_denied",
  "approval_declined",
  "program_not_found",
  "directory_outside_workspace",
  "sandboxed_session",
  "limit_reached",
  "ports_exhausted",
  "port_in_use",
  "running_with_other_options",
  "start_timeout",
  "exited_before_ready",
  "exposed_without_declaration",
  "listener_not_owned",
  "listener_tool_missing",
  "check_failed",
  "output_flood",
  "interrupted",
  "handover_expired",
  "stop_unconfirmed",
  "owner_removed",
  /** `write` to a process that takes no input: it never did, or its input has ended. */
  "input_closed",
] as const

export type PersistentProcessReason = (typeof PERSISTENT_PROCESS_REASONS)[number]

export interface PersistentProcessSnapshot {
  instanceId: string
  declarationId: string
  scope: PersistentProcessScope
  /** The value of `keyParam`. */
  key?: string
  /** The workspace directory. Only for the scope `workspace`. */
  root?: string
  state: PersistentProcessState
  reason?: PersistentProcessReason
  /** Technical text that explains the reason. Not translated. */
  detail?: string
  /** Number of every declared port. */
  ports: Record<string, number>
  exposure: "loopback" | "network"
  /** Milliseconds since the Unix epoch, as the other times here. */
  startedAt: number
  readyAt?: number
  endedAt?: number
  /** Unknown after a restart of the app, and for a process that was stopped. */
  exitCode?: number
}

export interface PersistentProcessStartOptions {
  /**
   * The workspace of a process with the scope `workspace`. Inside a tool call it
   * may be left out: the process then starts where the call works. A `root`
   * comes from `ctx.workspace` or from a snapshot of an earlier process.
   */
  workspace?: Pick<PluginWorkspaceHandle, "root"> | { sessionId: string }
  /** Directory inside the workspace. Default: its root. */
  directory?: string
  /** The id that the Host gave the tool call or workflow step (`context.invocationId`). */
  invocationId?: string
  params?: Record<string, unknown>
}

export interface PersistentProcessReadOptions {
  /** Default 0. */
  fromOffset?: number
  /** At most 256 KiB, which is the default. */
  maxBytes?: number
  /**
   * `log`, the default: standard output and error, in the order they were
   * written. `stdout`: standard output alone, of a process that declares
   * `stdin: "open"`. The Host keeps the last 8 MiB of it.
   */
  stream?: "log" | "stdout"
  /**
   * How long to wait when there is no text yet, up to 30 000. Read again in a
   * loop to follow the output. Default 0: answer at once.
   */
  waitMs?: number
}

export interface PersistentProcessOutput {
  text: string
  /** Where `text` begins. Later than asked for when older output is gone. */
  fromOffset: number
  /** Pass it as `fromOffset` to go on. */
  nextOffset: number
  hasMore: boolean
  /** The process has ended, and nothing follows after `nextOffset`. */
  ended: boolean
  /**
   * When the process that wrote it started. Offsets begin at 0 with every start,
   * so read from 0 again when this changes: the user can restart a process.
   */
  startedAt: number
}

export interface PluginPersistentProcessesAPI {
  /**
   * Start a declared process, or return the one that runs already. The user is
   * asked before the first start in a workspace. Resolves as soon as the process
   * exists: follow it with `waitUntilReady` or `onChange`. Rejects with a
   * `PersistentProcessError` when it was refused.
   */
  start(id: string, options?: PersistentProcessStartOptions): Promise<PersistentProcessSnapshot>
  /**
   * Resolves once the start is over: the snapshot is then `ready`, or it says why
   * not. Still `starting` when `timeoutMs` ran out first (default 25 000, at most
   * 300 000). The start itself goes on.
   */
  waitUntilReady(
    instanceId: string,
    options?: { timeoutMs?: number }
  ): Promise<PersistentProcessSnapshot>
  get(instanceId: string): Promise<PersistentProcessSnapshot | null>
  /** This plugin's processes, also the last ended one of each. */
  list(): Promise<PersistentProcessSnapshot[]>
  stop(instanceId: string): Promise<PersistentProcessSnapshot>
  /** Reading consumes nothing: the same offset gives the same text again. */
  readOutput(
    instanceId: string,
    options?: PersistentProcessReadOptions
  ): Promise<PersistentProcessOutput>
  /**
   * Write to a process that declares `stdin: "open"`, once it is ready. Up to 1
   * MiB of UTF-8 text, as it is: add the line break that the program expects.
   * Writes keep their order. Resolves when the process has taken the text, so one
   * that stops reading holds its writer back. `end` closes the input afterwards.
   * Never write a secret that the program repeats in its output: the user sees it.
   */
  write(instanceId: string, text: string, options?: { end?: boolean }): Promise<void>
  /** Every change of one of this plugin's processes. Returns the unsubscribe. */
  onChange(listener: (snapshot: PersistentProcessSnapshot) => void): () => void
  /**
   * Show the declared `preview` page in the browser beside the conversation, in
   * a tab of its own. A second call for the same process brings that tab to the
   * front; naming another conversation opens one there too. Null when the
   * process is not up, declares no page, or when there is no conversation to
   * show it in.
   */
  openPreview(
    instanceId: string,
    options?: { chatSessionId?: string }
  ): Promise<PluginBrowserTab | null>
  /**
   * The tab that `openPreview` opened for the process. Null once it is closed,
   * or once the user went to another site in it. It outlives the process. Of
   * several, the one in the conversation on screen.
   */
  getPreview(instanceId: string): Promise<PluginBrowserTab | null>
  /** Close the tabs of the process, in every conversation. False when there is none. */
  closePreview(instanceId: string): Promise<boolean>
}

/** The error of `ctx.persistentProcesses`. */
export interface PersistentProcessErrorShape {
  name: "PersistentProcessError"
  message: string
  /** Absent for a failure that is no refusal. */
  reason?: PersistentProcessReason
}
