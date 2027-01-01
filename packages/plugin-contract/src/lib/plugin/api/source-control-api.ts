/**
 * `ctx.sourceControl`: repositories of a source control system Cognia has no
 * support of its own for, shown in Source Control next to the Git ones.
 *
 * To the Host such a repository is read only. It shows what the plugin answers
 * (repositories, groups of changed files, both sides of a file) and offers the
 * plugin's own actions; an action runs in the plugin, with the permissions the
 * plugin has. Committing, pushing and discarding stay Git's.
 */

import type { GitFileStatus } from "../../../types/git/index"

export interface PluginScmCallOptions {
  /** Aborted when the answer is not wanted any more, or took too long. */
  signal: AbortSignal
}

export interface PluginScmRepository {
  /** Stable, and unique within the provider. */
  id: string
  label: string
  /** Where it is, as a person would recognise it. Shown, never opened. */
  location?: string
}

export interface PluginScmChange {
  /** Relative to the repository, with forward slashes. */
  path: string
  /** Where a renamed file came from. */
  origPath?: string | null
  status: GitFileStatus
  /** A few words beside the file: a lock, a change number. */
  detail?: string
}

export interface PluginScmGroup {
  /** Stable, and unique within the repository. */
  id: string
  label: string
  changes: PluginScmChange[]
}

export interface PluginScmSnapshot {
  /** What the working copy is on: a branch, a stream, a revision. */
  headline?: string
  /** What is to send and to take, in the system's own unit. */
  ahead?: number
  behind?: number
  groups: PluginScmGroup[]
}

/** Both sides of a file as text; `null` where it does not exist. */
export interface PluginScmDiff {
  before: string | null
  after: string | null
  /** Not text, so there is nothing to compare line by line. */
  binary?: boolean
}

export interface PluginScmAction {
  id: string
  label: string
  /** What it is offered on, and so what it is given. */
  on: "repository" | "group" | "file"
  /** Only in these groups. */
  groups?: string[]
  /** Asked before it runs. */
  confirm?: string
  /** It takes something away. The Host always asks first. */
  destructive?: boolean
}

export interface PluginScmActionTarget {
  repositoryId: string
  /** With `on: "group"` and `on: "file"`. */
  groupId?: string
  /** With `on: "file"`. */
  path?: string
}

export interface PluginScmChangeEvent {
  /** Only this repository is read again; without it the list of them is too. */
  repositoryId?: string
}

export interface PluginScmProvider {
  /** Unique within the plugin. */
  id: string
  /** The name of the system: "Perforce", "Jujutsu". */
  label: string
  actions?: PluginScmAction[]
  listRepositories(options: PluginScmCallOptions): Promise<PluginScmRepository[]>
  readRepository(repositoryId: string, options: PluginScmCallOptions): Promise<PluginScmSnapshot>
  /** Without it a file is listed and cannot be opened. */
  readDiff?(
    target: { repositoryId: string; groupId: string; path: string },
    options: PluginScmCallOptions
  ): Promise<PluginScmDiff>
  /** Required with `actions`. What it throws is shown to the person. */
  runAction?(
    actionId: string,
    target: PluginScmActionTarget,
    options: PluginScmCallOptions
  ): Promise<void>
  /** Without it the Host looks again every few seconds while the page is open. */
  onDidChange?(listener: (event: PluginScmChangeEvent) => void): () => void
}

export interface PluginScmRegistration {
  /** `<pluginId>:<id>` */
  providerId: string
  unregister(): void
}

export interface PluginSourceControlAPI {
  /** Show its repositories until it is unregistered or the plugin stops. Requires `scm:provide`. */
  registerProvider(provider: PluginScmProvider): PluginScmRegistration
}
