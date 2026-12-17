"use client"

/**
 * Zero-Deployment Lightweight SSH Workspace (ADR-0082 D1.2, amended by
 * ADR-0235).
 *
 * Lets a desktop user open and work in a remote directory over pure SSH + SFTP
 * WITHOUT installing `cognia-server` on the remote machine:
 * - file tree and editor over pooled SFTP (`lib/sftp/client.ts`);
 * - the integrated SSH terminal (`./ssh-connect.ts`) and its port forwards;
 * - the built-in agent, running on this desktop, driving the remote folder
 *   through the `ssh_workspace_*` tools (`./ssh-workspace-tools.ts`).
 *
 * # The one door
 *
 * Every workspace operation goes through {@link openLightweightSshWorkspace}:
 * the workspace file tree, the remote editor, the agent's tools and the bind
 * flow. Nothing in a workspace calls `lib/sftp/client.ts` or
 * `ssh_exec_command` directly, which is what makes this the place trust and
 * confinement are enforced. The standalone `/devices` file browser is a person
 * browsing a machine outside any workspace, and keeps calling the SFTP client
 * itself.
 *
 * - **Trust** is asked of the Host's trust file at every write and every
 *   remote command (`./ssh-workspace-trust.ts`), never passed in by a caller
 *   and never cached: a revocation, or a changed host key, refuses the next
 *   call. An untrusted (restricted) workspace lists and reads, and refuses
 *   upload, overwrite, create, rename, delete and command execution, whatever
 *   the session's permission mode says.
 * - **Confinement**: every path is resolved against the remote root. A `..`
 *   segment is refused outright, and the path the machine resolves it to
 *   (`sftp_realpath`, symlinks included) must sit inside the root as the
 *   machine resolves it. A path that does not exist yet is checked through its
 *   nearest existing ancestor. A command's working directory is confined the
 *   same way; what a trusted command does once running is shell-equivalent,
 *   which is what the badge says.
 *
 * # Honesty about what this is (D1.2)
 *
 * Badged **No Sandbox · Shell-Equivalent · Needs This Desktop Connected**: the
 * workspace works only through this desktop's SSH connection. It does not
 * promise that a command stops on disconnect: one started without a terminal
 * can run on until it next writes output (`ssh_exec_job.rs`). Offline
 * runs, OS or container sandboxes, bots, schedules and external CLIs need a
 * Cognia Host on the machine, and the surfaces that would offer them say so
 * and offer the installer (`cognia-host-installer`).
 */

import { isTauri } from "@/lib/platform/detect"
import { localTransport } from "@/lib/tauri/transport-instance"
import { isRemoteHostActive } from "@/lib/tauri/transport-routing"
import type { ProjectFileTreeDeps } from "@/components/editor/project/project-file-tree"
import type { WorkspaceEntry } from "@/lib/files/types"
import {
  createSftpDir,
  deleteSftpEntry,
  downloadSftpFile,
  listSftpDir,
  renameSftpEntry,
  resolveSftpPath,
  statSftpEntry,
  toWorkspaceEntry,
  uploadSftpFile,
  type SftpEntry,
} from "@/lib/sftp/client"
import { isRemotePathWithin, normalizeRemoteRoot } from "@/lib/workspace/remote-trust"

import { readSavedSshHosts } from "./saved-ssh-hosts"
import { cancelSshExec, mintSshExecId, type SshExecJobRecord } from "./ssh-exec-jobs"
import type { SessionSshWorkspaceBinding } from "./ssh-workspace-binding"
import { buildForwardedConnectRequest } from "./ssh-forwarding"
import { isLocalSshHostScope, type SshHostProfile } from "./ssh-profiles"
import {
  DEFAULT_SSH_WORKSPACE_TRUST_DEPS,
  resolveRemoteWorkspaceTrust,
  type RemoteWorkspaceTrust,
  type SshWorkspaceTrustDeps,
} from "./ssh-workspace-trust"

export interface LightweightSshSecurityBadge {
  readonly mode: "lightweight-ssh"
  readonly isolationLevel: "none"
  readonly shellEquivalent: true
  readonly needsDesktopConnected: true
}

export const LIGHTWEIGHT_SSH_BADGE: LightweightSshSecurityBadge = Object.freeze({
  mode: "lightweight-ssh",
  isolationLevel: "none",
  shellEquivalent: true,
  needsDesktopConnected: true,
})

export type LightweightSshCapability =
  "sftpFiles" | "sshTerminal" | "portForwarding" | "builtinAgentRemoteTools"

export type HostInstallOnlyCapability =
  "offlineRuns" | "sandboxIsolation" | "scheduledTasks" | "bots" | "externalClis"

export const LIGHTWEIGHT_SSH_CAPABILITIES: {
  readonly supported: readonly LightweightSshCapability[]
  readonly requiresHostInstall: readonly HostInstallOnlyCapability[]
} = Object.freeze({
  supported: ["sftpFiles", "sshTerminal", "portForwarding", "builtinAgentRemoteTools"],
  requiresHostInstall: [
    "offlineRuns",
    "sandboxIsolation",
    "scheduledTasks",
    "bots",
    "externalClis",
  ],
})

export interface OpenSshProbeResult {
  available: boolean
  path: string | null
  version: string | null
}

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>

const desktopCall: Call = <T>(cmd: string, args?: Record<string, unknown>) =>
  localTransport.call<T>(cmd, args)

/** Probe whether desktop System OpenSSH (`ssh`) is installed on `PATH` (D1.3). */
export async function probeOpenSshTransport(call: Call = desktopCall): Promise<OpenSshProbeResult> {
  if (!isTauri()) {
    return { available: false, path: null, version: null }
  }
  try {
    return await call<OpenSshProbeResult>("ssh_openssh_probe")
  } catch {
    return { available: false, path: null, version: null }
  }
}

/**
 * Why a workspace cannot be opened from here right now, or `null` when it can.
 *
 * - `not-desktop`: the browser and the phone have no SSH or SFTP of their own.
 * - `remote-host`: this desktop is driving another Cognia Host, so the
 *   conversation's turns would run there, where neither the saved SSH profile
 *   nor this desktop's pinned host keys are, and the workspace tools are not
 *   offered. Switching back to this desktop's own Host opens it.
 */
export type LightweightSshWorkspaceUnavailable = "not-desktop" | "remote-host"

export function lightweightSshWorkspaceUnavailable(
  probe: { desktop: () => boolean; remoteHostActive: () => boolean } = {
    desktop: isTauri,
    remoteHostActive: isRemoteHostActive,
  }
): LightweightSshWorkspaceUnavailable | null {
  if (!probe.desktop()) return "not-desktop"
  if (probe.remoteHostActive()) return "remote-host"
  return null
}

/** Whether a saved profile can back a workspace: dialed from this desktop, completely filled in. */
export function canOpenWorkspaceOn(profile: SshHostProfile): boolean {
  return (
    isLocalSshHostScope(profile.hostScope) &&
    profile.name.trim().length > 0 &&
    profile.host.trim().length > 0 &&
    profile.username.trim().length > 0
  )
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** What a refused operation was trying to do. */
export type RemoteWorkspaceMutation = "write" | "create" | "rename" | "delete" | "exec"

/** The folder is not trusted: a write or a command was refused. */
export class LightweightSshTrustError extends Error {
  readonly code = "lightweight_ssh_workspace_untrusted"
  readonly retryable = false
  readonly operation: RemoteWorkspaceMutation
  readonly trust: RemoteWorkspaceTrust["state"]
  constructor(
    workspace: string,
    operation: RemoteWorkspaceMutation,
    trust: RemoteWorkspaceTrust["state"]
  ) {
    super(
      trust === "unpinned"
        ? `"${workspace}" has no pinned host key on this desktop yet, so it cannot be trusted; it is open in restricted mode and refuses ${operation}.`
        : `"${workspace}" is open in restricted mode: ${operation} needs Workspace Trust. Trust this folder first.`
    )
    this.name = "LightweightSshTrustError"
    this.operation = operation
    this.trust = trust
  }
}

/** A path outside the workspace root, by spelling or by where the machine resolves it. */
export class RemoteWorkspaceConfinementError extends Error {
  readonly code = "remote_workspace_outside_root"
  readonly retryable = false
  constructor(path: string, root: string) {
    super(`"${path}" is outside the workspace root ${root}`)
    this.name = "RemoteWorkspaceConfinementError"
  }
}

/** The binding names a profile this desktop no longer has, or one it cannot dial. */
export class RemoteWorkspaceProfileError extends Error {
  readonly code = "remote_workspace_profile_unavailable"
  readonly retryable = false
  constructor(profileId: string, reason: "missing" | "remote-scope") {
    super(
      reason === "missing"
        ? `the SSH host "${profileId}" this workspace uses is no longer saved on this desktop`
        : `the SSH host "${profileId}" is dialed by another Cognia Host, not this desktop`
    )
    this.name = "RemoteWorkspaceProfileError"
  }
}

/**
 * A command stopped from here before it finished: its call was cancelled.
 * `confirmed` is whether the host reported that the command ended. When it
 * did not, the channel was closed anyway, and a command with no terminal can
 * keep running until it next writes output (`crates/cognia-terminal/src/ssh_exec_job.rs`).
 */
export class RemoteCommandStoppedError extends Error {
  readonly code = "ssh_workspace_command_stopped"
  readonly retryable = false
  readonly confirmed: boolean
  constructor(workspace: string, command: string, outcome: "unsent" | "confirmed" | "unconfirmed") {
    super(
      outcome === "unsent"
        ? `"${command}" was cancelled before it was sent to ${workspace}`
        : outcome === "confirmed"
          ? `"${command}" was stopped on ${workspace}`
          : `"${command}" was stopped from here, but ${workspace} did not confirm that it ended; without a terminal it may keep running until it next writes output`
    )
    this.name = "RemoteCommandStoppedError"
    this.confirmed = outcome !== "unconfirmed"
  }
}

// ---------------------------------------------------------------------------
// The facade
// ---------------------------------------------------------------------------

export interface LightweightSshExecOptions {
  /** Remote working directory, inside the root; the root when omitted. */
  cwd?: string
  stdin?: string
  timeoutSecs?: number
  maxOutputBytes?: number
  acceptHostKeyFingerprint?: string
  otpCode?: string
  /**
   * Stops the command when aborted: it is sent TERM, then KILL, and its
   * channel is closed. The call then rejects with {@link RemoteCommandStoppedError}.
   */
  signal?: AbortSignal
}

/** A `!` line started as a job (`./ssh-exec-jobs.ts`). */
export interface LightweightSshJobOptions {
  /** Minted by the caller, so its card can go in before the host is dialled. */
  jobId: string
  /** The conversation the job belongs to. */
  sessionId: string
  /** Job Center label, already translated. */
  label?: string
  /** Remote working directory, inside the root; the root when omitted. */
  cwd?: string
}

export interface LightweightSshExecResult {
  exitCode: number | null
  stdout: string
  stderr: string
  truncated: boolean
  durationMs: number
  hostKeyFingerprint: string
  transport: "russh" | "openssh"
  /** The confined working directory the command ran in. */
  cwd: string
  security: LightweightSshSecurityBadge
}

/** What `ssh_exec_command` answers. */
type SshExecCommandResult = Omit<LightweightSshExecResult, "security" | "cwd"> & {
  /**
   * Set when the command was stopped through its `execId`. `sent` is false
   * when the stop landed while the host was still being dialled.
   */
  stopped?: { sent: boolean; confirmed: boolean } | null
}

/** How often a cancel is retried while the command is not registered yet. */
const CANCEL_RETRY_MS = 100

/** The default ceiling on a file read through the workspace (8 MiB). */
export const REMOTE_WORKSPACE_READ_LIMIT = 8 * 1024 * 1024

export interface LightweightSshWorkspaceDeps {
  /** The saved profiles, for the binding's profile and its jump chain. */
  profiles: () => readonly SshHostProfile[]
  call: Call
  sftp: {
    list: (profileId: string, path: string) => Promise<SftpEntry[]>
    stat: (profileId: string, path: string) => Promise<SftpEntry>
    realpath: (profileId: string, path: string) => Promise<string>
    download: (profileId: string, path: string, maxBytes: number) => Promise<Blob>
    upload: (profileId: string, path: string, body: Blob) => Promise<void>
    mkdir: (profileId: string, path: string) => Promise<void>
    rename: (profileId: string, from: string, to: string) => Promise<void>
    remove: (profileId: string, path: string, isDir: boolean) => Promise<void>
  }
  trust: SshWorkspaceTrustDeps
}

/** Local SSH profiles always route through this desktop's own transport. */
const LOCAL = { hostScope: "local" } as const

export const DEFAULT_LIGHTWEIGHT_SSH_WORKSPACE_DEPS: LightweightSshWorkspaceDeps = {
  profiles: () => readSavedSshHosts(),
  call: desktopCall,
  sftp: {
    list: (profileId, path) => listSftpDir(profileId, path, LOCAL),
    stat: (profileId, path) => statSftpEntry(profileId, path, LOCAL),
    realpath: (profileId, path) => resolveSftpPath(profileId, path, LOCAL),
    download: (profileId, path, maxBytes) =>
      downloadSftpFile(profileId, path, { ...LOCAL, maxBytes }),
    upload: async (profileId, path, body) => {
      await uploadSftpFile(profileId, path, body, LOCAL)
    },
    mkdir: (profileId, path) => createSftpDir(profileId, path, LOCAL),
    rename: (profileId, from, to) => renameSftpEntry(profileId, from, to, LOCAL),
    remove: (profileId, path, isDir) => deleteSftpEntry(profileId, path, isDir, LOCAL),
  },
  trust: DEFAULT_SSH_WORKSPACE_TRUST_DEPS,
}

export interface LightweightSshWorkspaceHandle {
  readonly binding: SessionSshWorkspaceBinding
  readonly remoteRoot: string
  readonly security: LightweightSshSecurityBadge
  /** The binding's saved profile. Throws {@link RemoteWorkspaceProfileError}. */
  profile(): SshHostProfile
  /** Where the folder stands now, asked of the Host's trust file. */
  trust(): Promise<RemoteWorkspaceTrust>
  /** A path inside the root, as the machine resolves it. Throws {@link RemoteWorkspaceConfinementError}. */
  resolve(path?: string): Promise<string>
  list(path?: string): Promise<SftpEntry[]>
  stat(path: string): Promise<SftpEntry>
  readFile(path: string, options?: { maxBytes?: number }): Promise<string>
  writeFile(path: string, text: string): Promise<void>
  createDir(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  remove(path: string, isDir: boolean): Promise<void>
  /** A command the agent runs: refused unless the folder is trusted. */
  exec(command: string, options?: LightweightSshExecOptions): Promise<LightweightSshExecResult>
  /**
   * A command the person typed (a `!` line in the conversation's composer).
   * It is the person at the keyboard, as in the interactive SSH terminal tab,
   * so Workspace Trust does not gate it: restricted mode refuses the agent's
   * commands, not the person's. Its working directory is still confined to
   * the root, and it runs on the SSH host only.
   */
  personExec(
    command: string,
    options?: LightweightSshExecOptions
  ): Promise<LightweightSshExecResult>
  /**
   * A `!` line the person typed, started as a job that streams, runs on and
   * is stopped by id (`./ssh-exec-jobs.ts`). Like {@link personExec}, not
   * gated by Workspace Trust; its working directory is confined to the root.
   * Resolves once the job is registered, before the host is dialled.
   */
  personStart(command: string, options: LightweightSshJobOptions): Promise<SshExecJobRecord>
  /**
   * The workspace tree's dependencies, root-relative. Its writes go through
   * this handle, so a restricted folder refuses them as the agent's do.
   */
  fileTreeDeps(): ProjectFileTreeDeps
}

function lastSegment(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1)
}

function parentOf(path: string): string {
  const at = path.lastIndexOf("/")
  return at <= 0 ? "/" : path.slice(0, at)
}

/** A path relative to the root, or absolute; normalized, or `null` with a `..` in it. */
function spell(root: string, path: string | undefined): string | null {
  const raw = (path ?? "").trim()
  if (!raw || raw === ".") return root
  const joined = raw.startsWith("/") ? raw : root === "/" ? `/${raw}` : `${root}/${raw}`
  return normalizeRemoteRoot(joined)
}

/**
 * Open a lightweight SSH workspace over its binding. Cheap: nothing is dialed
 * until an operation runs, and every operation re-reads the profile, the trust
 * file and the remote paths it needs.
 */
export function openLightweightSshWorkspace(
  binding: SessionSshWorkspaceBinding,
  deps: LightweightSshWorkspaceDeps = DEFAULT_LIGHTWEIGHT_SSH_WORKSPACE_DEPS
): LightweightSshWorkspaceHandle {
  const root = normalizeRemoteRoot(binding.remoteRoot)
  if (!root) throw new RemoteWorkspaceConfinementError(binding.remoteRoot, "/")
  const profileId = binding.profileId

  const profile = (): SshHostProfile => {
    const found = deps.profiles().find((candidate) => candidate.id === profileId)
    if (!found) throw new RemoteWorkspaceProfileError(profileId, "missing")
    if (!isLocalSshHostScope(found.hostScope)) {
      throw new RemoteWorkspaceProfileError(profileId, "remote-scope")
    }
    return found
  }
  const label = () => {
    const found = deps.profiles().find((candidate) => candidate.id === profileId)
    return `${found?.name.trim() || profileId}:${root}`
  }

  /** The root as the machine resolves it now (a root swapped for a link moves it). */
  const realRoot = async () =>
    normalizeRemoteRoot(await deps.sftp.realpath(profileId, root)) ?? root

  /**
   * Resolve `path` and refuse it unless it lands inside the root. `mustExist`
   * false checks a path about to be created through its nearest existing
   * ancestor, the missing tail appended as spelled.
   */
  const confine = async (path: string | undefined, mustExist: boolean): Promise<string> => {
    const spelled = spell(root, path)
    if (!spelled || !isRemotePathWithin(root, spelled)) {
      throw new RemoteWorkspaceConfinementError(path ?? "", root)
    }
    const base = await realRoot()
    let probe = spelled
    const tail: string[] = []
    for (;;) {
      try {
        const real = normalizeRemoteRoot(await deps.sftp.realpath(profileId, probe))
        const resolved = real ? [real, ...tail].join("/").replace(/^\/\//, "/") : null
        if (!resolved || !isRemotePathWithin(base, resolved)) {
          throw new RemoteWorkspaceConfinementError(path ?? "", root)
        }
        return resolved
      } catch (error) {
        if (error instanceof RemoteWorkspaceConfinementError) throw error
        // The root itself must resolve; a missing path is only acceptable for
        // a create, and only below the root.
        if (mustExist || probe === root || probe === "/") throw error
        tail.unshift(lastSegment(probe))
        probe = parentOf(probe)
      }
    }
  }

  const requireTrusted = async (operation: RemoteWorkspaceMutation) => {
    const verdict = await resolveRemoteWorkspaceTrust(profile(), root, deps.trust)
    if (verdict.state !== "trusted") {
      throw new LightweightSshTrustError(label(), operation, verdict.state)
    }
  }

  /** The profile as `ssh_exec_command` and `ssh_exec_job_start` take it. */
  const profileRequest = (
    options: Pick<LightweightSshExecOptions, "acceptHostKeyFingerprint" | "otpCode">
  ) => {
    const host = profile()
    const built = buildForwardedConnectRequest({
      // A command never opens the profile's forwarding listeners.
      profile: { ...host, localForwards: [], remoteForwards: [], dynamicForwards: [] },
      allProfiles: deps.profiles(),
      rows: 24,
      cols: 80,
      acceptHostKeyFingerprint: options.acceptHostKeyFingerprint,
      otpCode: options.otpCode,
    })
    if (built.kind === "invalid") {
      throw new Error(`Invalid SSH profile for lightweight workspace: ${built.reason}`)
    }
    return built.request
  }

  /**
   * One bounded command over `ssh_exec_command`, its cwd confined to the
   * root. With a signal it carries an `execId`, and an abort stops it
   * through `ssh_exec_cancel`; a cancel that lands before the command is
   * registered is retried until it is, or until the command returns.
   */
  const runCommand = async (
    command: string,
    options: LightweightSshExecOptions,
    trusted: boolean
  ): Promise<LightweightSshExecResult> => {
    if (!command.trim()) throw new Error("SSH command must not be empty")
    profile()
    const { signal } = options
    if (signal?.aborted) throw new RemoteCommandStoppedError(label(), command, "unsent")
    if (trusted) await requireTrusted("exec")
    const cwd = await confine(options.cwd, true)
    const request = profileRequest(options)
    if (signal?.aborted) throw new RemoteCommandStoppedError(label(), command, "unsent")
    const execId = signal ? mintSshExecId("exec") : undefined
    let settled = false
    const onAbort = async () => {
      if (!execId) return
      while (!settled) {
        try {
          if (await cancelSshExec(execId, deps.call)) return
        } catch {
          // Retried below; the command's own answer ends the loop.
        }
        await new Promise((resolve) => setTimeout(resolve, CANCEL_RETRY_MS))
      }
    }
    const listener = () => void onAbort()
    signal?.addEventListener("abort", listener, { once: true })
    let result: SshExecCommandResult
    try {
      result = await deps.call<SshExecCommandResult>("ssh_exec_command", {
        request: {
          profile: request,
          command,
          cwd,
          ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
          ...(options.timeoutSecs !== undefined ? { timeoutSecs: options.timeoutSecs } : {}),
          ...(options.maxOutputBytes !== undefined
            ? { maxOutputBytes: options.maxOutputBytes }
            : {}),
          ...(execId ? { execId } : {}),
        },
      })
    } finally {
      settled = true
      signal?.removeEventListener("abort", listener)
    }
    if (result.stopped) {
      const { sent, confirmed } = result.stopped
      throw new RemoteCommandStoppedError(
        label(),
        command,
        !sent ? "unsent" : confirmed ? "confirmed" : "unconfirmed"
      )
    }
    const { stopped: _stopped, ...rest } = result
    return { ...rest, cwd, security: LIGHTWEIGHT_SSH_BADGE }
  }

  const handle: LightweightSshWorkspaceHandle = {
    binding,
    remoteRoot: root,
    security: LIGHTWEIGHT_SSH_BADGE,
    profile,
    trust: () => resolveRemoteWorkspaceTrust(profile(), root, deps.trust),
    resolve: (path) => confine(path, true),
    list: async (path) => {
      profile()
      return deps.sftp.list(profileId, await confine(path, true))
    },
    stat: async (path) => {
      profile()
      return deps.sftp.stat(profileId, await confine(path, true))
    },
    readFile: async (path, options = {}) => {
      profile()
      const target = await confine(path, true)
      const blob = await deps.sftp.download(
        profileId,
        target,
        options.maxBytes ?? REMOTE_WORKSPACE_READ_LIMIT
      )
      return blob.text()
    },
    writeFile: async (path, text) => {
      await requireTrusted("write")
      const target = await confine(path, false)
      await deps.sftp.upload(
        profileId,
        target,
        new Blob([text], { type: "text/plain;charset=utf-8" })
      )
    },
    createDir: async (path) => {
      await requireTrusted("create")
      await deps.sftp.mkdir(profileId, await confine(path, false))
    },
    rename: async (from, to) => {
      await requireTrusted("rename")
      const source = await confine(from, true)
      const target = await confine(to, false)
      if (source === (await realRoot())) throw new RemoteWorkspaceConfinementError(from, root)
      await deps.sftp.rename(profileId, source, target)
    },
    remove: async (path, isDir) => {
      await requireTrusted("delete")
      const target = await confine(path, true)
      // Deleting the workspace itself is never an operation inside it.
      if (target === (await realRoot())) throw new RemoteWorkspaceConfinementError(path, root)
      await deps.sftp.remove(profileId, target, isDir)
    },
    exec: (command, options = {}) => runCommand(command, options, true),
    personExec: (command, options = {}) => runCommand(command, options, false),
    personStart: async (command, options) => {
      if (!command.trim()) throw new Error("SSH command must not be empty")
      profile()
      const cwd = await confine(options.cwd, true)
      return deps.call<SshExecJobRecord>("ssh_exec_job_start", {
        request: {
          profile: profileRequest({}),
          sessionId: options.sessionId,
          jobId: options.jobId,
          command,
          cwd,
          ...(options.label ? { label: options.label } : {}),
        },
      })
    },
    fileTreeDeps: (): ProjectFileTreeDeps => {
      const at = (treeRoot: string, relPath?: string) => {
        const rel = (relPath ?? "").replace(/^\/+/, "")
        if (!rel) return treeRoot
        return treeRoot === "/" ? `/${rel}` : `${treeRoot.replace(/\/+$/, "")}/${rel}`
      }
      return {
        listDir: async (treeRoot: string, relPath?: string): Promise<WorkspaceEntry[]> =>
          (await handle.list(at(treeRoot, relPath))).map((entry) =>
            toWorkspaceEntry(treeRoot, entry)
          ),
        createDir: async (treeRoot: string, relPath: string) => {
          await handle.createDir(at(treeRoot, relPath))
        },
        writeFile: async (treeRoot: string, relPath: string, contents: string) => {
          await handle.writeFile(at(treeRoot, relPath), contents)
        },
        deleteEntry: async (treeRoot: string, relPath: string, isDir?: boolean) => {
          await handle.remove(at(treeRoot, relPath), isDir === true)
        },
        renameEntry: async (treeRoot: string, from: string, to: string) => {
          await handle.rename(at(treeRoot, from), at(treeRoot, to))
        },
        readFile: async (treeRoot: string, relPath: string, maxBytes?: number) =>
          handle.readFile(at(treeRoot, relPath), maxBytes ? { maxBytes } : {}),
      }
    },
  }
  return handle
}
