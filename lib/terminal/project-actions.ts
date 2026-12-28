/**
 * A workspace's declared project actions (ADR-0147: an environment's
 * `actions`, such as run, test or preview), offered from the command palette
 * and the composer's More menu and run against a conversation's working copy
 * (ADR-0268).
 *
 * An action whose environment carries no secrets runs live in a new terminal
 * tab, titled by the action, so a dev server or a test watcher keeps printing
 * where the person can see and stop it. An action whose environment references
 * keyring secrets runs through the project environment executor instead: only
 * the Host resolves those secrets, never this process, so its output is
 * captured and reported when it ends rather than streamed into a tab. It may run
 * for half an hour, so while it does a message names it and offers to stop it.
 */

import { createStore } from "zustand/vanilla"

import type {
  EnvironmentChoice,
  ProjectEnvironment,
  ProjectEnvironmentAction,
  ProjectEnvironmentOs,
} from "@cognia/plugin-contract/types/project-environment"
import {
  chooseEnvironment,
  type WorkspaceEnvironments,
} from "@/lib/project-environment/environment-choice"
import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ProjectEnvironmentExecutionResult } from "@/lib/project-environment/executor"
import {
  currentEnvironmentHostKey,
  ExecutionRouteChangedError,
} from "@/lib/project-environment/host-route"
import type { EnvironmentForRun } from "@/lib/project-environment/resolve-environment"
import { resolveExecutionRoot } from "@/lib/workspace/session-root"

import { currentTerminalHostKey } from "./host-capabilities"

/** One runnable action and the environment that declares it. */
export interface ProjectAction {
  environment: ProjectEnvironment
  action: ProjectEnvironmentAction
}

/** Where an action runs: a directory, and whether it is a checkout or a worktree. */
export interface ProjectActionTarget {
  cwd: string
  scope: "local" | "managedWorktree"
  projectId: string
  /** What the conversation chose. Absent: the workspace's default. */
  environment?: EnvironmentChoice
  /** The conversation it runs for, when there is one; scopes the terminal tab and the run. */
  sessionId?: string
}

export type ProjectActionOutcome =
  /** Started in a terminal tab; it reports there. */
  | { kind: "terminal" }
  /** Ran on the Host with the environment's secrets; its captured result. */
  | { kind: "completed"; result: ProjectEnvironmentExecutionResult }

/** The Host runs it out of sight, because only the Host may read its secrets. */
function runsOnHost(environment: ProjectEnvironment): boolean {
  return environment.keyringReferences.length > 0
}

/** An action's script has something to run on some OS. */
function runnable(action: ProjectEnvironmentAction): boolean {
  return (
    action.script.default.trim() !== "" ||
    Object.values(action.script.byOs ?? {}).some((value) => Boolean(value?.trim()))
  )
}

export interface ListProjectActionsDeps {
  read: (projectId: string) => Promise<WorkspaceEnvironments>
  /** The environment as a run at `root` would have it, the repository's approved part included. */
  resolve: (environment: ProjectEnvironment, root: string) => Promise<EnvironmentForRun>
}

const DEFAULT_LIST_DEPS: ListProjectActionsDeps = {
  read: async (projectId) =>
    (await import("@/lib/workspace/environment-source")).workspaceEnvironments(projectId),
  resolve: async (environment, executionRoot) => {
    const { resolveEnvironmentForRun } =
      await import("@/lib/project-environment/resolve-environment")
    return resolveEnvironmentForRun(
      {
        environment,
        executionRoot,
        surface: "interactive",
        projectId: environment.projectId,
      },
      // Looking at a menu is no run: what still needs approval is told by one.
      { report: () => {} }
    )
  },
}

/**
 * The actions that can run at `target`, in declaration order. An approved
 * `.cognia/workspace.json` declares them for the whole repository, so they are
 * listed once, with the variables of the environment that `target` uses.
 */
export async function listProjectActions(
  target: ProjectActionTarget,
  deps: Partial<ListProjectActionsDeps> = {}
): Promise<ProjectAction[]> {
  const { read, resolve } = { ...DEFAULT_LIST_DEPS, ...deps }
  const kept = await read(target.projectId)
  const used = chooseEnvironment(kept, target.environment)
  const enabled = kept.environments.filter((environment) => environment.isEnabled)
  const first = used.kind === "environment" ? used.environment.id : undefined
  const environments = [
    ...enabled.filter((environment) => environment.id === first),
    ...enabled.filter((environment) => environment.id !== first),
  ]
  const resolved = await Promise.all(
    environments.map((environment) => resolve(environment, target.cwd))
  )
  const repository = resolved.find(({ verdict }) => verdict.kind === "approved")
  return (repository ? [repository] : resolved).flatMap(({ environment }) =>
    environment.actions.filter(runnable).map((action) => ({ environment, action }))
  )
}

/**
 * Where a conversation's actions run: the directory its turns work in. `null`
 * for one without a directory here, such as a worktree that is not on this
 * device or a folder on an SSH machine.
 */
export function conversationActionTarget(
  session: Pick<ChatSession, "id" | "projectId" | "executionContext">
): ProjectActionTarget | null {
  const context = session.executionContext
  const projectId = context?.projectId || session.projectId
  if (!context || !projectId) return null
  const { root, managed } = resolveExecutionRoot({ executionContext: context })
  if (!root) return null
  return {
    cwd: root,
    scope: managed ? "managedWorktree" : "local",
    projectId,
    ...(context.environment ? { environment: context.environment } : {}),
    sessionId: session.id,
  }
}

/** Where a workspace's actions run without a conversation: its primary checkout. */
export function workspaceActionTarget(
  project: Pick<Project, "id" | "roots">
): ProjectActionTarget | null {
  const root = project.roots.find((candidate) => candidate.isPrimary) ?? project.roots[0]
  return root?.path ? { cwd: root.path, scope: "local", projectId: project.id } : null
}

export interface RunProjectActionDeps {
  /** The Host's OS, to pick the action's script; null when it cannot be told. */
  hostOs: () => Promise<ProjectEnvironmentOs | null>
  runInTerminal: (
    command: string,
    cwd: string,
    chatSessionId: string,
    options: {
      env?: Record<string, string>
      title?: string
      projectId: string
      /** The Host the command was chosen for. */
      hostKey: string
    }
  ) => Promise<void>
  execute: (
    input: import("@/lib/project-environment/executor").ExecuteProjectEnvironmentInput
  ) => Promise<ProjectEnvironmentExecutionResult>
}

const DEFAULT_DEPS: RunProjectActionDeps = {
  hostOs: async () => {
    const { terminalHostPlatform } = await import("./host-capabilities")
    const platform = await terminalHostPlatform()
    return platform === "other" ? null : platform
  },
  runInTerminal: async (command, cwd, chatSessionId, options) => {
    const { runInTerminalDock } = await import("./run-in-dock")
    await runInTerminalDock(command, cwd, chatSessionId, options)
  },
  execute: async (input) => {
    const hostKey = currentEnvironmentHostKey()
    const { executeProjectEnvironment } = await import("@/lib/project-environment/executor")
    assertSameHost(hostKey)
    return executeProjectEnvironment(input)
  },
}

/** An action was picked for one Host. It ends when another one is selected first. */
function assertSameHost(hostKey: string): void {
  if (currentEnvironmentHostKey() !== hostKey) throw new ExecutionRouteChangedError(hostKey)
}

/** Run one action at `target`; see the module comment for which way it runs. */
export async function runProjectAction(
  { environment, action }: ProjectAction,
  target: ProjectActionTarget,
  deps: Partial<RunProjectActionDeps> = {},
  signal?: AbortSignal,
  onStopUnconfirmed?: () => void
): Promise<ProjectActionOutcome> {
  const resolved = { ...DEFAULT_DEPS, ...deps }
  if (runsOnHost(environment)) {
    const result = await resolved.execute({
      environment,
      executionRoot: target.cwd,
      scope: target.scope,
      surface: "interactive",
      actionId: action.id,
      ...(target.sessionId ? { credentialContext: { sessionId: target.sessionId } } : {}),
      ...(signal ? { signal } : {}),
      ...(onStopUnconfirmed ? { onStopUnconfirmed } : {}),
    })
    return { kind: "completed", result }
  }
  const hostKey = currentTerminalHostKey()
  const os = await resolved.hostOs()
  const { resolveEnvironmentScript } = await import("@/lib/project-environment/executor")
  const command = os
    ? resolveEnvironmentScript(action.script, os)
    : action.script.default.trim() || ""
  if (!command) throw new Error(`Project action "${action.name}" has no script for this Host`)
  await resolved.runInTerminal(command, target.cwd, target.sessionId ?? "", {
    ...(Object.keys(environment.variables).length > 0 ? { env: environment.variables } : {}),
    title: action.name,
    projectId: target.projectId,
    hostKey,
  })
  return { kind: "terminal" }
}

/** A root translator (`useTranslations()`, the palette's `ctx.t`). */
type Translate = (key: string, values?: Record<string, string | number | Date>) => string

/**
 * The actions the Host runs now, with the way to stop each. Kept here rather
 * than by the surface that started one, which may be gone long before it ends.
 */
export const runningProjectActions = createStore<{
  runs: Readonly<Record<string, AbortController>>
}>(() => ({ runs: {} }))

/** Names one action in one working copy on one Host. */
export function projectActionRunId(
  entry: ProjectAction,
  target: ProjectActionTarget,
  hostKey: string = currentEnvironmentHostKey()
): string {
  return ["project-action", hostKey, target.cwd, entry.environment.id, entry.action.id].join(":")
}

function trackRun(runId: string, controller: AbortController): () => void {
  runningProjectActions.setState(({ runs }) => ({ runs: { ...runs, [runId]: controller } }))
  return () =>
    runningProjectActions.setState(({ runs }) => {
      const { [runId]: _ended, ...rest } = runs
      return { runs: rest }
    })
}

export interface ProjectActionReportDeps {
  /** The action as it is declared now; `undefined` once it is gone or disabled. */
  current: (
    action: ProjectAction,
    target: ProjectActionTarget
  ) => Promise<ProjectAction | undefined>
  run: (
    action: ProjectAction,
    target: ProjectActionTarget,
    signal?: AbortSignal,
    onStopUnconfirmed?: () => void
  ) => Promise<ProjectActionOutcome>
  /**
   * Tell the person how an action ended, or why it could not start. With a
   * `runId` it takes the place of that run's progress message.
   */
  notify: (
    kind: "success" | "error" | "info",
    title: string,
    detail?: string,
    runId?: string
  ) => void
  /** Show that a run is under way, until `notify` ends it; `stop` offers to end it. */
  progress: (runId: string, title: string, stop?: { label: string; run: () => void }) => void
}

const DEFAULT_REPORT_DEPS: ProjectActionReportDeps = {
  current: async ({ environment, action }, target) =>
    (await listProjectActions(target)).find(
      (entry) => entry.environment.id === environment.id && entry.action.id === action.id
    ),
  run: (action, target, signal, onStopUnconfirmed) =>
    runProjectAction(action, target, {}, signal, onStopUnconfirmed),
  notify: (kind, title, detail, runId) => {
    void import("sonner").then(({ toast }) =>
      toast[kind](title, {
        ...(runId ? { id: runId, action: undefined } : {}),
        ...(detail ? { description: detail } : {}),
      })
    )
  },
  progress: (runId, title, stop) => {
    void import("sonner").then(({ toast }) =>
      toast.loading(title, {
        id: runId,
        action: stop && {
          label: stop.label,
          onClick: (event) => {
            // Keep the message: it goes on to say what became of the stop.
            event.preventDefault()
            stop.run()
          },
        },
      })
    )
  },
}

/** The last lines of an action's output, enough to say why it failed. */
function outputTail(text: string | undefined, lines = 6): string | undefined {
  const tail = text?.trim().split("\n").slice(-lines).join("\n").trim()
  return tail || undefined
}

/**
 * Run an action as it is declared now and tell the person how it went: a
 * terminal tab speaks for itself, a Host run is reported with the tail of its
 * output. A run that could not start is reported and thrown, for a caller that
 * keeps its own log.
 */
export async function runProjectActionAndReport(
  entry: ProjectAction,
  target: ProjectActionTarget,
  t: Translate,
  deps: Partial<ProjectActionReportDeps> = {}
): Promise<void> {
  const { current, run, notify, progress } = { ...DEFAULT_REPORT_DEPS, ...deps }
  const name = entry.action.name
  const hostKey = currentEnvironmentHostKey()
  const runId = runsOnHost(entry.environment)
    ? projectActionRunId(entry, target, hostKey)
    : undefined
  // Started again while it runs: its message is still on screen.
  if (runId && runningProjectActions.getState().runs[runId]) return
  const controller = new AbortController()
  let untrack = () => {}
  if (runId) {
    untrack = trackRun(runId, controller)
    progress(runId, t("terminal.projectActions.running", { name }), {
      label: t("terminal.projectActions.stopLabel"),
      run: () => controller.abort(),
    })
    controller.signal.addEventListener("abort", () =>
      progress(runId, t("terminal.projectActions.stopping", { name }))
    )
  }
  let outcome: ProjectActionOutcome
  try {
    const declared = await current(entry, target)
    if (!declared) throw new Error(t("terminal.projectActions.gone", { name }))
    assertSameHost(hostKey)
    outcome = await run(declared, target, controller.signal, () => {
      if (runId) progress(runId, t("terminal.projectActions.stopUnconfirmed", { name }))
    })
  } catch (error) {
    notify(
      "error",
      t("terminal.projectActions.startFailed", { name }),
      error instanceof Error ? error.message : String(error),
      runId
    )
    throw error
  } finally {
    untrack()
  }
  if (outcome.kind === "terminal") return
  const { result } = outcome
  if (result.success) {
    notify(
      "success",
      t("terminal.projectActions.succeeded", { name }),
      outputTail(result.stdout),
      runId
    )
    return
  }
  if (result.cancelled) {
    notify("info", t("terminal.projectActions.stopped", { name }), undefined, runId)
    return
  }
  if (result.needsApproval) {
    const code = result.needsApproval.consentCode
    notify(
      "info",
      t("terminal.projectActions.needsApproval", { name }),
      code
        ? t("terminal.projectActions.approveCode", { code })
        : t("terminal.projectActions.approve"),
      runId
    )
    return
  }
  if (result.stopUnconfirmed) {
    notify("error", t("terminal.projectActions.stopUnconfirmed", { name }), result.error, runId)
    return
  }
  const output = outputTail(result.stderr) || outputTail(result.stdout)
  if (result.timedOut) {
    notify("error", t("terminal.projectActions.timedOut", { name }), output, runId)
    return
  }
  notify("error", t("terminal.projectActions.failed", { name }), output || result.error, runId)
}
