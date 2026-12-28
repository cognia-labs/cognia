import type { EnvironmentChoice } from "./project-environment"

export type SessionExecutionLocation = "local" | "managedWorktree"

export type SessionWorkspaceBaseSpec =
  | { kind: "workingState" }
  | { kind: "localHead" }
  | { kind: "remoteDefault" }
  | { kind: "gitRef"; gitRef: string }
  | {
      kind: "pullRequest"
      provider: string
      repo: string
      number: number
      fetchRef?: string
      headSha?: string
    }

export interface SessionExecutionRootLease {
  logicalRootId: string
  role: "primary" | "additional"
  aliasPath: string
  workspaceId?: string
}

export interface SessionExecutionBinding {
  mode: "local" | "managed" | "permanent"
  bundleId?: string
  base: SessionWorkspaceBaseSpec
  roots: SessionExecutionRootLease[]
}

/**
 * A folder on a machine reached over a saved SSH profile, worked in without
 * installing anything there: the lightweight SSH workspace (ADR-0082 D1.2,
 * amended by ADR-0235). `remoteRoot` is the absolute POSIX path that machine
 * resolved for the folder (`sftp_realpath`). The conversation has no local
 * directory: its `projectRoot` mirror is empty, every local-root resolver
 * answers none, and its files and commands go through the terminal module's
 * workspace facade (`lib/terminal/lightweight-ssh-workspace.ts`).
 */
export interface SessionSshWorkspaceBinding {
  kind: "ssh"
  /** A saved SSH profile on this desktop (`terminal.sshHosts`). */
  profileId: string
  remoteRoot: string
}

export type SessionWorkspaceBinding =
  | { kind: "project"; projectId: string }
  | { kind: "managed"; workspaceId: string }
  | SessionSshWorkspaceBinding

export type ManagedWorkspaceAvailability = "available" | "missing-on-device" | "deleted"

/**
 * Device-local materialization metadata. Portable sync deliberately removes
 * this object and reconstructs a `missing-on-device` state on the receiver.
 */
export interface ManagedWorkspaceDeviceState {
  availability: ManagedWorkspaceAvailability
  localRoot?: string
  deletedRoot?: string
  materializedAt?: number
  reboundAt?: number
  deletedAt?: number
}

export type ManagedWorktreeLifecycleState =
  | "requested"
  | "creating"
  | "initializing"
  | "ready"
  | "active"
  | "handingOff"
  | "conflict"
  | "snapshotted"
  | "pruned"
  | "restoring"
  | "failed"

export interface TaskWorkspaceBinding {
  taskId: string
  workspaceKey: string
  runId?: string
  bundleTurnId?: string
  /** Device-local binding retained solely for undo after returning to the checkout. */
  handoff?: {
    execution?: SessionExecutionBinding
    worktreePath?: string
    runId?: string
    bundleTurnId?: string
  }
}

export interface ManagedWorktreeLifecycle {
  state: ManagedWorktreeLifecycleState
  createdAt: number
  updatedAt: number
  expiresAt?: number
  pinned: boolean
  snapshotId?: string
  lastError?: string
}

/** Durable execution identity shared by interactive and scheduled chat turns. */
export interface SessionExecutionContext {
  /** Canonical execution identity for new rows. Missing only on legacy data. */
  execution?: SessionExecutionBinding
  location: SessionExecutionLocation
  /** Portable ownership identity. Optional only for legacy persisted rows. */
  workspaceBinding?: SessionWorkspaceBinding
  /** Present only for a managed binding and never authoritative across devices. */
  managedWorkspace?: ManagedWorkspaceDeviceState
  /** @deprecated Compatibility mirror for pre-binding consumers. */
  projectId: string
  /** @deprecated Device-local compatibility mirror; stripped from managed sync rows. */
  projectRoot: string
  rootId?: string
  /** Absent: the project's default. */
  environment?: EnvironmentChoice
  /**
   * Creation-time request: the caller-chosen name for the managed worktree's
   * branch. Only meaningful while `location` is `managedWorktree`; consumed by
   * `ensureSessionExecutionBundle`, which forwards it to the host as
   * `requestedName`. Absent leaves naming to the host.
   */
  requestedWorktreeName?: string
  taskWorkspace: TaskWorkspaceBinding
  baseRef?: string
  branch?: string
  worktreePath?: string
  lifecycle?: ManagedWorktreeLifecycle
}
