/**
 * Git on the host of a lightweight SSH workspace (ADR-0082 D1.2, 2026-12-15
 * amendment): the channel a Squad's member worktrees, its changesets and its
 * integration run through when the conversation works in a folder on an SSH
 * host.
 *
 * Every command goes through the workspace facade's agent `exec`, so it is
 * refused while the folder is restricted (Workspace Trust), its working
 * directory is confined to the root as the machine resolves it, and the host
 * key is checked against `known_hosts` on every dial. Never `personExec`: that
 * door is the person's own `!` line and deliberately skips trust.
 *
 * A Git command runs the way the Host's own changeset Git runs
 * (`git_command` in `crates/cognia-task-workspace/src/changeset.rs`): hooks off
 * (`core.hooksPath=/dev/null`), optional locks off, the repository variables
 * of the login environment unset, and a commit identity that falls back to
 * "Cognia Agent <agent@cognia.invalid>" when `user.name` or `user.email` is
 * unset or empty.
 */

import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"

import {
  LightweightSshTrustError,
  RemoteCommandStoppedError,
  RemoteWorkspaceConfinementError,
  RemoteWorkspaceProfileError,
  openLightweightSshWorkspace,
  type LightweightSshExecResult,
  type LightweightSshWorkspaceHandle,
} from "./lightweight-ssh-workspace"
import {
  parseHostKeyChange,
  parseHostKeyUnknown,
  parseKeyboardInteractiveChallenge,
} from "./ssh-host-key"
import type { RemoteWorkspaceTrust } from "./ssh-workspace-trust"
import { isRemotePathWithin, normalizeRemoteRoot } from "@/lib/workspace/remote-trust"

/** The identity a commit falls back to, the same as the Host's (`changeset.rs`). */
export const SSH_GIT_IDENTITY_FALLBACK = Object.freeze({
  name: "Cognia Agent",
  email: "agent@cognia.invalid",
})

/** The largest output one command may return: the exec ceiling (1 MiB). */
export const SSH_GIT_MAX_OUTPUT_BYTES = 1024 * 1024
/** The longest one Git command may run: the exec ceiling (10 minutes). */
export const SSH_GIT_TIMEOUT_SECS = 600
/** How long the reachability probe may take. */
const PROBE_TIMEOUT_SECS = 20
/** The oldest Git with `git worktree remove` (2.17), which cleanup needs. */
export const SSH_GIT_MIN_VERSION: readonly [number, number] = [2, 17]

// ---------------------------------------------------------------------------
// Quoting
// ---------------------------------------------------------------------------

/**
 * POSIX single quoting, the same as the exec's own working-directory wrapper
 * (`posix_single_quote` in `crates/cognia-terminal/src/ssh_exec.rs`). A NUL
 * byte cannot be passed through a shell at all and is refused.
 */
export function shellQuote(value: string): string {
  if (value.includes("\u0000")) throw new Error("a shell argument cannot contain a NUL byte")
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

/** A variable name the command line may set. */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/

export interface SshGitCommandLineOptions {
  /** Extra variables for this command, e.g. a private `GIT_INDEX_FILE`. */
  env?: Readonly<Record<string, string>>
}

/**
 * The shell line one Git command runs as: the login environment's repository
 * variables unset, the commit identity resolved as the Host resolves it, and
 * every argument quoted.
 */
export function gitCommandLine(
  args: readonly string[],
  options: SshGitCommandLineOptions = {}
): string {
  if (args.length === 0) throw new Error("a Git command needs arguments")
  const env = Object.entries(options.env ?? {}).map(([name, value]) => {
    if (!ENV_NAME.test(name)) throw new Error(`invalid environment variable name: ${name}`)
    return `${name}=${shellQuote(value)}`
  })
  return [
    "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR;",
    `cognia_n=$(git config --get user.name 2>/dev/null); [ -n "$cognia_n" ] || cognia_n=${shellQuote(SSH_GIT_IDENTITY_FALLBACK.name)};`,
    `cognia_e=$(git config --get user.email 2>/dev/null); [ -n "$cognia_e" ] || cognia_e=${shellQuote(SSH_GIT_IDENTITY_FALLBACK.email)};`,
    [
      'GIT_AUTHOR_NAME="$cognia_n" GIT_COMMITTER_NAME="$cognia_n"',
      'GIT_AUTHOR_EMAIL="$cognia_e" GIT_COMMITTER_EMAIL="$cognia_e"',
      ...env,
      "GIT_OPTIONAL_LOCKS=0",
      "git -c core.hooksPath=/dev/null -c core.quotepath=off",
      ...args.map(shellQuote),
    ].join(" "),
  ].join(" ")
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** The SSH host did not answer: the network, the host or its SSH server is down. */
export class SshWorkspaceUnreachableError extends Error {
  readonly code = "ssh_workspace_unreachable"
  readonly retryable = true
  constructor(workspace: string, options?: { cause?: unknown }) {
    super(`the SSH host of ${workspace} did not answer`, options)
    this.name = "SshWorkspaceUnreachableError"
  }
}

/**
 * The host answered, but this desktop cannot vouch for it until a person
 * acts: its host key changed, it presented a key `known_hosts` has never
 * seen, or it asks for a one-time code.
 */
export class SshWorkspaceHostUnverifiedError extends Error {
  readonly code = "ssh_workspace_host_unverified"
  readonly retryable = false
  readonly reason: "host_key_changed" | "host_key_unknown" | "sign_in_required"
  constructor(
    workspace: string,
    reason: SshWorkspaceHostUnverifiedError["reason"],
    options?: { cause?: unknown }
  ) {
    super(
      reason === "host_key_changed"
        ? `the SSH host of ${workspace} presented a different host key`
        : reason === "host_key_unknown"
          ? `the SSH host of ${workspace} presented a host key this desktop has not pinned`
          : `the SSH host of ${workspace} asks for a one-time code`,
      options
    )
    this.name = "SshWorkspaceHostUnverifiedError"
    this.reason = reason
  }
}

/** A Git command on the host failed, or its output did not fit. */
export class SshWorkspaceGitError extends Error {
  readonly code = "ssh_workspace_git_failed"
  readonly retryable = false
  readonly args: readonly string[]
  readonly exitCode: number | null
  readonly stderr: string
  readonly truncated: boolean
  constructor(
    args: readonly string[],
    result: Pick<LightweightSshExecResult, "exitCode" | "stderr" | "truncated">
  ) {
    const detail = result.truncated
      ? "its output exceeded the 1 MiB ceiling"
      : `exit ${result.exitCode ?? "signal"}: ${result.stderr.trim().slice(0, 2000)}`
    super(`git ${args.slice(0, 3).join(" ")} failed on the SSH host (${detail})`)
    this.name = "SshWorkspaceGitError"
    this.args = [...args]
    this.exitCode = result.exitCode
    this.stderr = result.stderr
    this.truncated = result.truncated
  }
}

/** Errors the facade already types; they pass through unchanged. */
function isTypedWorkspaceError(error: unknown): boolean {
  return (
    error instanceof LightweightSshTrustError ||
    error instanceof RemoteWorkspaceConfinementError ||
    error instanceof RemoteWorkspaceProfileError ||
    error instanceof RemoteCommandStoppedError ||
    error instanceof SshWorkspaceUnreachableError ||
    error instanceof SshWorkspaceHostUnverifiedError
  )
}

/**
 * Whether the failure means the host went away (park and wait for it) rather
 * than a refusal a person must answer.
 */
export function isSshWorkspaceDisconnect(error: unknown): error is SshWorkspaceUnreachableError {
  return error instanceof SshWorkspaceUnreachableError
}

function messageOf(error: unknown): string {
  if (typeof error === "string") return error
  if (error instanceof Error) return error.message
  if (error && typeof error === "object" && "message" in error)
    return String((error as { message: unknown }).message)
  return String(error)
}

// ---------------------------------------------------------------------------
// The channel
// ---------------------------------------------------------------------------

export interface SshGitRunOptions {
  /** Working directory inside the root; the root when omitted. */
  cwd?: string
  stdin?: string
  env?: Readonly<Record<string, string>>
  /** Exit codes that are answers, not failures (e.g. 1 from `merge` on a conflict). */
  okExitCodes?: readonly number[]
  timeoutSecs?: number
  signal?: AbortSignal
}

export interface SshGitResult {
  exitCode: number
  stdout: string
  stderr: string
}

/** One remote folder's Git, through the trust-gated agent exec only. */
export interface SshWorkspaceGitChannel {
  readonly binding: SessionSshWorkspaceBinding
  /** The root as normalized from the binding. */
  readonly remoteRoot: string
  /** `name:/srv/app`, for error messages. */
  label(): string
  /** Where the folder's Workspace Trust stands now. */
  trust(): Promise<RemoteWorkspaceTrust>
  /** A path inside the root, as the machine resolves it. */
  resolve(path?: string): Promise<string>
  /**
   * The root as the machine resolves it (a root reached through a symlink,
   * such as `/home` → `/var/home`, resolves to its target). Git reports every
   * path under this spelling; a `cwd` given under it is spelled under the
   * bound root before the facade confines it, so the two compare like with
   * like.
   */
  realRoot(): Promise<string>
  /** Run Git; a nonzero exit outside `okExitCodes`, or a truncated output, throws {@link SshWorkspaceGitError}. */
  git(args: readonly string[], options?: SshGitRunOptions): Promise<SshGitResult>
  /** Run a POSIX shell script with the same guarantees; its exit code is returned, not thrown. */
  shell(
    script: string,
    options?: Omit<SshGitRunOptions, "env" | "okExitCodes">
  ): Promise<SshGitResult>
  /** Whether the host answers a trivial command right now. */
  reachable(signal?: AbortSignal): Promise<boolean>
}

export interface SshWorkspaceGitDeps {
  open?: (binding: SessionSshWorkspaceBinding) => LightweightSshWorkspaceHandle
}

export function createSshWorkspaceGit(
  binding: SessionSshWorkspaceBinding,
  deps: SshWorkspaceGitDeps = {}
): SshWorkspaceGitChannel {
  const handle = (deps.open ?? ((value) => openLightweightSshWorkspace(value)))(binding)
  const label = () => {
    try {
      return `${handle.profile().name.trim() || binding.profileId}:${handle.remoteRoot}`
    } catch {
      return `${binding.profileId}:${handle.remoteRoot}`
    }
  }

  /** Whether the host answers; a typed refusal from the facade is rethrown. */
  const probe = async (signal?: AbortSignal): Promise<boolean> => {
    try {
      const result = await handle.exec("true", {
        timeoutSecs: PROBE_TIMEOUT_SECS,
        ...(signal ? { signal } : {}),
      })
      return result.exitCode === 0
    } catch (error) {
      if (isTypedWorkspaceError(error)) throw error
      const refusal = unverified(error)
      if (refusal) throw refusal
      return false
    }
  }

  const unverified = (error: unknown): SshWorkspaceHostUnverifiedError | null => {
    const message = messageOf(error)
    if (parseHostKeyChange(message))
      return new SshWorkspaceHostUnverifiedError(label(), "host_key_changed", { cause: error })
    if (parseHostKeyUnknown(message))
      return new SshWorkspaceHostUnverifiedError(label(), "host_key_unknown", { cause: error })
    if (parseKeyboardInteractiveChallenge(message))
      return new SshWorkspaceHostUnverifiedError(label(), "sign_in_required", { cause: error })
    return null
  }

  // The root as the machine resolves it, read once and again on a miss (a
  // root whose link was retargeted). Only a spelling: the facade still
  // resolves and confines every working directory itself.
  let resolvedRoot: Promise<string> | null = null
  const realRoot = (fresh = false): Promise<string> => {
    if (fresh || !resolvedRoot) {
      const pending = handle.resolve().then((path) => normalizeRemoteRoot(path) ?? path)
      resolvedRoot = pending
      pending.catch(() => {
        if (resolvedRoot === pending) resolvedRoot = null
      })
    }
    return resolvedRoot
  }

  /**
   * `cwd` as the facade confines it: spelled under the bound root. Git names
   * paths under the resolved root, which the facade's check of the bound
   * root (as written) would refuse; such a path is respelled under the bound
   * root. Anything else passes through for the facade to judge.
   */
  const spellCwd = async (cwd: string | undefined): Promise<string | undefined> => {
    if (cwd === undefined || !cwd.startsWith("/")) return cwd
    const normalized = normalizeRemoteRoot(cwd)
    if (!normalized || isRemotePathWithin(handle.remoteRoot, normalized)) return cwd
    for (const fresh of [false, true]) {
      const real = await realRoot(fresh)
      if (real !== handle.remoteRoot && isRemotePathWithin(real, normalized)) {
        const rest = normalized.slice(real === "/" ? 0 : real.length)
        return handle.remoteRoot === "/" ? rest || "/" : `${handle.remoteRoot}${rest}`
      }
    }
    return cwd
  }

  /**
   * One command through the agent exec. An untyped failure is classified: a
   * host-key or sign-in refusal is {@link SshWorkspaceHostUnverifiedError}; a
   * host that no longer answers a trivial command is
   * {@link SshWorkspaceUnreachableError}; anything else is rethrown as it came.
   */
  const run = async (
    command: string,
    options: Omit<SshGitRunOptions, "env" | "okExitCodes">
  ): Promise<LightweightSshExecResult> => {
    try {
      const cwd = await spellCwd(options.cwd)
      return await handle.exec(command, {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
        timeoutSecs: options.timeoutSecs ?? SSH_GIT_TIMEOUT_SECS,
        maxOutputBytes: SSH_GIT_MAX_OUTPUT_BYTES,
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } catch (error) {
      if (isTypedWorkspaceError(error)) throw error
      const refusal = unverified(error)
      if (refusal) throw refusal
      if (options.signal?.aborted) throw error
      if (!(await probe(options.signal))) {
        throw new SshWorkspaceUnreachableError(label(), { cause: error })
      }
      throw error
    }
  }

  return {
    binding,
    remoteRoot: handle.remoteRoot,
    label,
    trust: () => handle.trust(),
    resolve: (path) => handle.resolve(path),
    realRoot: () => realRoot(),
    async git(args, options = {}) {
      const result = await run(
        gitCommandLine(args, options.env ? { env: options.env } : {}),
        options
      )
      const ok = options.okExitCodes ?? [0]
      if (result.truncated || result.exitCode === null || !ok.includes(result.exitCode)) {
        throw new SshWorkspaceGitError(args, result)
      }
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
    },
    async shell(script, options = {}) {
      const result = await run(script, options)
      if (result.truncated || result.exitCode === null) {
        throw new SshWorkspaceGitError(["sh"], result)
      }
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
    },
    reachable: (signal) => probe(signal),
  }
}

// ---------------------------------------------------------------------------
// The repository a Squad needs
// ---------------------------------------------------------------------------

/** What the folder is, as far as a Squad's worktrees and integration care. */
export type SshWorkspaceRepositoryState =
  /** `git` is not on the host's PATH. */
  | { kind: "git_missing" }
  /** Git is older than {@link SSH_GIT_MIN_VERSION}. */
  | { kind: "git_too_old"; version: string }
  /** The folder is not inside any repository: `git init` may make it one. */
  | { kind: "not_repository"; gitVersion: string }
  /**
   * The folder is inside a repository but is not its top folder (or it is a
   * bare repository, or inside a `.git` directory). Never initialized here:
   * that would nest a repository inside another.
   */
  | { kind: "not_repository_root"; topLevel: string | null; gitVersion: string }
  /** The folder is a linked worktree or a submodule: its `.git` is a file. */
  | { kind: "linked_checkout"; gitVersion: string }
  | {
      kind: "repository"
      gitVersion: string
      /** `HEAD`'s commit; null while the branch has no commit yet. */
      head: string | null
      /** The branch `HEAD` is on; null when detached. */
      branch: string | null
      /** Staged or unstaged changes to tracked files (untracked files do not count). */
      dirtyFiles: number
    }

const INSPECT_SCRIPT = [
  "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR",
  "if ! command -v git >/dev/null 2>&1; then printf 'git=\\0'; exit 0; fi",
  "printf 'git=%s\\0' \"$(git --version 2>/dev/null)\"",
  "if ! cognia_gd=$(git rev-parse --git-dir 2>/dev/null); then printf 'repo=none\\0'; exit 0; fi",
  "printf 'repo=yes\\0gitdir=%s\\0' \"$cognia_gd\"",
  "printf 'bare=%s\\0' \"$(git rev-parse --is-bare-repository 2>/dev/null)\"",
  "printf 'ingitdir=%s\\0' \"$(git rev-parse --is-inside-git-dir 2>/dev/null)\"",
  "printf 'top=%s\\0' \"$(git rev-parse --show-toplevel 2>/dev/null)\"",
  "printf 'pwd=%s\\0' \"$(pwd -P)\"",
  "if [ -d .git ]; then printf 'dotgit=dir\\0'; elif [ -e .git ]; then printf 'dotgit=file\\0'; else printf 'dotgit=none\\0'; fi",
  "printf 'head=%s\\0' \"$(git rev-parse --verify -q 'HEAD^{commit}' 2>/dev/null)\"",
  "printf 'branch=%s\\0' \"$(git symbolic-ref -q --short HEAD 2>/dev/null)\"",
  "printf 'dirty=%s\\0' \"$(git status --porcelain=v1 --untracked-files=no 2>/dev/null | wc -l | tr -d ' ')\"",
].join("\n")

function records(stdout: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const field of stdout.split("\u0000")) {
    const at = field.indexOf("=")
    if (at > 0) map.set(field.slice(0, at), field.slice(at + 1))
  }
  return map
}

/** `git version 2.43.0` → `[2, 43]`, or null for an unreadable version. */
export function parseGitVersion(text: string): [number, number] | null {
  const match = /(\d+)\.(\d+)/.exec(text)
  return match ? [Number(match[1]), Number(match[2])] : null
}

function supportedGit(version: string): boolean {
  const parsed = parseGitVersion(version)
  if (!parsed) return false
  const [major, minor] = parsed
  const [needMajor, needMinor] = SSH_GIT_MIN_VERSION
  return major > needMajor || (major === needMajor && minor >= needMinor)
}

/** Read what the folder is, in one command. */
export async function inspectSshWorkspaceRepository(
  channel: SshWorkspaceGitChannel,
  options: { signal?: AbortSignal } = {}
): Promise<SshWorkspaceRepositoryState> {
  const result = await channel.shell(
    INSPECT_SCRIPT,
    options.signal ? { signal: options.signal } : {}
  )
  if (result.exitCode !== 0) {
    throw new SshWorkspaceGitError(["rev-parse"], { ...result, truncated: false })
  }
  const fields = records(result.stdout)
  const gitVersion = fields.get("git") ?? ""
  if (!gitVersion) return { kind: "git_missing" }
  if (!supportedGit(gitVersion)) return { kind: "git_too_old", version: gitVersion }
  if (fields.get("repo") !== "yes") return { kind: "not_repository", gitVersion }
  const top = fields.get("top") || null
  if (
    fields.get("bare") === "true" ||
    fields.get("ingitdir") === "true" ||
    !top ||
    top !== fields.get("pwd")
  ) {
    return { kind: "not_repository_root", topLevel: top, gitVersion }
  }
  if (fields.get("dotgit") !== "dir") return { kind: "linked_checkout", gitVersion }
  return {
    kind: "repository",
    gitVersion,
    head: fields.get("head") || null,
    branch: fields.get("branch") || null,
    dirtyFiles: Number.parseInt(fields.get("dirty") ?? "0", 10) || 0,
  }
}

/** Refused: the folder is not one `initSshWorkspaceRepository` may initialize. */
export class SshWorkspaceInitRefusedError extends Error {
  readonly code = "ssh_workspace_init_refused"
  readonly retryable = false
  readonly state: SshWorkspaceRepositoryState["kind"]
  constructor(state: SshWorkspaceRepositoryState["kind"]) {
    super(`this folder cannot be initialized as a repository (${state})`)
    this.name = "SshWorkspaceInitRefusedError"
    this.state = state
  }
}

export interface InitSshWorkspaceRepositoryOptions {
  /**
   * Paths kept out of the initial commit (credentials). They stay in the
   * folder, untracked.
   */
  exclude: (path: string) => boolean
  signal?: AbortSignal
}

/**
 * Make the folder a repository with a first commit, after a person confirmed
 * it on this host and folder. Only a folder inside no repository, or the top
 * folder of a repository with no commit yet, qualifies; anything else is
 * refused with {@link SshWorkspaceInitRefusedError}, so it never nests a
 * repository inside another. Every file in the folder goes into the first
 * commit except the excluded ones and what `.gitignore` already ignores.
 */
export async function initSshWorkspaceRepository(
  channel: SshWorkspaceGitChannel,
  options: InitSshWorkspaceRepositoryOptions
): Promise<SshWorkspaceRepositoryState> {
  const signal = options.signal ? { signal: options.signal } : {}
  const before = await inspectSshWorkspaceRepository(channel, signal)
  const unborn = before.kind === "repository" && before.head === null
  if (before.kind !== "not_repository" && !unborn) {
    throw new SshWorkspaceInitRefusedError(before.kind)
  }
  if (before.kind === "not_repository") await channel.git(["init", "-q"], signal)
  await channel.git(["add", "-A", "--", "."], signal)
  const staged = await channel.git(["diff", "--cached", "--name-only", "-z"], signal)
  const excluded = staged.stdout
    .split("\u0000")
    .filter((path) => path.length > 0 && options.exclude(path))
  if (excluded.length > 0) {
    await channel.git(
      ["--literal-pathspecs", "rm", "-q", "--cached", "--ignore-unmatch", "--", ...excluded],
      signal
    )
  }
  await channel.git(["commit", "-q", "--allow-empty", "-m", "Initial commit"], signal)
  return inspectSshWorkspaceRepository(channel, signal)
}
