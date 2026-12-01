"use client"

/**
 * Zero-Deployment Lightweight SSH Workspace (D1.2, amending ADR-0082 & ADR-0235).
 *
 * Lets a desktop user open and work in a remote directory over pure SSH + SFTP
 * WITHOUT installing `cognia-server` on the remote machine:
 * - File tree & editor over pooled SFTP (`lib/sftp/client.ts`)
 * - Integrated SSH terminal (`lib/terminal/ssh-connect.ts`)
 * - Port forwarding (`-L` / `-R` / `-D`)
 * - Built-in Agent local orchestration driving Workspace-Trust-gated remote
 *   SFTP file ops and `ssh_exec_command` calls.
 *
 * Security & capability honesty (D1.2):
 * - Explicitly badged: **No Sandbox / Shell-Equivalent / Stops on Disconnect**.
 * - Remote command execution refuses untrusted workspaces unless explicitly
 *   trusted by the operator.
 * - Offline long-running tasks, OS/container sandboxes, bots/schedules, and
 *   remote external CLIs clearly guide the user to one-click Cognia Host
 *   installation (`cognia-host-installer`).
 */

import { isTauri } from "@/lib/platform/detect"
import { localTransport } from "@/lib/tauri/transport-instance"
import { buildForwardedConnectRequest } from "@/lib/terminal/ssh-forwarding"
import type { SshHostProfile } from "@/lib/terminal/ssh-profiles"
import { downloadSftpFile, listSftpDir, uploadSftpFile, type SftpEntry } from "@/lib/sftp/client"

export interface LightweightSshSecurityBadge {
  readonly mode: "lightweight-ssh"
  readonly isolationLevel: "none"
  readonly shellEquivalent: true
  readonly stopsOnDisconnect: true
}

export const LIGHTWEIGHT_SSH_BADGE: LightweightSshSecurityBadge = Object.freeze({
  mode: "lightweight-ssh",
  isolationLevel: "none",
  shellEquivalent: true,
  stopsOnDisconnect: true,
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

/** Probe whether desktop System OpenSSH (`ssh`) is installed on `PATH` (D1.3). */
export async function probeOpenSshTransport(
  call: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> = <T>(
    cmd: string,
    args?: Record<string, unknown>
  ) => localTransport.call<T>(cmd, args)
): Promise<OpenSshProbeResult> {
  if (!isTauri()) {
    return { available: false, path: null, version: null }
  }
  try {
    return await call<OpenSshProbeResult>("ssh_openssh_probe")
  } catch {
    return { available: false, path: null, version: null }
  }
}

export interface LightweightSshExecInput {
  profile: SshHostProfile
  allProfiles: readonly SshHostProfile[]
  command: string
  /** Remote POSIX working directory. */
  cwd?: string
  stdin?: string
  timeoutSecs?: number
  maxOutputBytes?: number
  /**
   * Workspace Trust verdict (D1.2). Must be explicitly `true` before any
   * remote command is sent to the SSH host.
   */
  workspaceTrusted: boolean
  acceptHostKeyFingerprint?: string
  otpCode?: string
  /** Test seam. Defaults to desktop `localTransport.call`. */
  call?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
}

export interface LightweightSshExecResult {
  exitCode: number | null
  stdout: string
  stderr: string
  truncated: boolean
  durationMs: number
  hostKeyFingerprint: string
  transport: "russh" | "openssh"
  security: LightweightSshSecurityBadge
}

export class LightweightSshTrustError extends Error {
  readonly code = "lightweight_ssh_workspace_untrusted"
  constructor(profileName: string) {
    super(
      `Remote SSH command execution on "${profileName}" requires Workspace Trust. Trust this remote workspace before running shell commands.`
    )
    this.name = "LightweightSshTrustError"
  }
}

/**
 * Execute one bounded command over a saved SSH profile without deploying any
 * remote agent binary (D1.2).
 */
export async function runLightweightSshCommand(
  input: LightweightSshExecInput
): Promise<LightweightSshExecResult> {
  if (!input.workspaceTrusted) {
    throw new LightweightSshTrustError(input.profile.name || input.profile.host)
  }
  if (!input.command.trim()) {
    throw new Error("SSH command must not be empty")
  }
  const built = buildForwardedConnectRequest({
    // One-shot exec never opens port forwarding listeners.
    profile: {
      ...input.profile,
      localForwards: [],
      remoteForwards: [],
      dynamicForwards: [],
    },
    allProfiles: input.allProfiles,
    rows: 24,
    cols: 80,
    acceptHostKeyFingerprint: input.acceptHostKeyFingerprint,
    otpCode: input.otpCode,
  })
  if (built.kind === "invalid") {
    throw new Error(`Invalid SSH profile for lightweight workspace: ${built.reason}`)
  }
  const invoke =
    input.call ??
    (<T>(cmd: string, args?: Record<string, unknown>) => localTransport.call<T>(cmd, args))
  const result = await invoke<Omit<LightweightSshExecResult, "security">>("ssh_exec_command", {
    request: {
      profile: built.request,
      command: input.command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
      ...(input.timeoutSecs !== undefined ? { timeoutSecs: input.timeoutSecs } : {}),
      ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
    },
  })
  return {
    ...result,
    security: LIGHTWEIGHT_SSH_BADGE,
  }
}

export interface LightweightSshWorkspaceHandle {
  readonly profile: SshHostProfile
  readonly remoteRoot: string
  readonly security: LightweightSshSecurityBadge
  list(remotePath?: string): Promise<SftpEntry[]>
  readFile(remotePath: string): Promise<string>
  writeFile(remotePath: string, text: string): Promise<void>
  exec(
    command: string,
    options?: {
      cwd?: string
      stdin?: string
      timeoutSecs?: number
      workspaceTrusted?: boolean
      acceptHostKeyFingerprint?: string
      otpCode?: string
    }
  ): Promise<LightweightSshExecResult>
}

/**
 * Create a lightweight SSH workspace facade binding SFTP file operations and
 * Workspace-Trust-gated remote command execution to one saved SSH profile.
 */
export function createLightweightSshWorkspace(options: {
  profile: SshHostProfile
  allProfiles: readonly SshHostProfile[]
  remoteRoot: string
  workspaceTrusted: boolean
  call?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
}): LightweightSshWorkspaceHandle {
  const sftpTarget = { hostScope: options.profile.hostScope }
  return {
    profile: options.profile,
    remoteRoot: options.remoteRoot,
    security: LIGHTWEIGHT_SSH_BADGE,
    list: (remotePath = options.remoteRoot) =>
      listSftpDir(options.profile.id, remotePath, sftpTarget),
    readFile: async (remotePath: string) => {
      const blob = await downloadSftpFile(options.profile.id, remotePath, sftpTarget)
      return blob.text()
    },
    writeFile: async (remotePath: string, text: string) => {
      await uploadSftpFile(
        options.profile.id,
        remotePath,
        new Blob([text], { type: "text/plain;charset=utf-8" }),
        sftpTarget
      )
    },
    exec: (command, execOpts = {}) =>
      runLightweightSshCommand({
        profile: options.profile,
        allProfiles: options.allProfiles,
        command,
        cwd: execOpts.cwd ?? options.remoteRoot,
        stdin: execOpts.stdin,
        timeoutSecs: execOpts.timeoutSecs,
        workspaceTrusted: execOpts.workspaceTrusted ?? options.workspaceTrusted,
        acceptHostKeyFingerprint: execOpts.acceptHostKeyFingerprint,
        otpCode: execOpts.otpCode,
        call: options.call,
      }),
  }
}
