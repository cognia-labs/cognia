/**
 * The agent's tools for a conversation bound to a lightweight SSH workspace
 * (ADR-0082 D1.2, amended by ADR-0235): list, read, write and run a command in
 * the remote folder. Part of the terminal module's tool family
 * (`./agent-tools.ts`), declared in its manifest.
 *
 * # Consent is the session's, not a scheme of their own
 *
 * Every tool is declared `consent: "default"`: no rule is written for it, so
 * the session's permission mode decides exactly as it does for the local
 * tools they stand in for. `ssh_workspace_list` and `ssh_workspace_read` are
 * `effect: "read"`, `ssh_workspace_write` and `ssh_workspace_exec` are
 * `effect: "write"`. The sidecar's rails treat them as their local
 * equivalents: "accept edits" accepts `ssh_workspace_write` the way it accepts
 * a local edit, plan mode lets the two reads through the way it lets local
 * reads through, and a command is never auto-accepted short of full access,
 * like a local shell command.
 *
 * # What they cannot do whatever the mode
 *
 * They exist only for a conversation bound to a remote workspace, and every
 * call goes through the workspace facade (`./lightweight-ssh-workspace.ts`):
 * a path outside the remote root is refused, and a write or a command in a
 * folder that is not trusted is refused, even in full access. The refusal is
 * returned to the model as the call's result, never thrown.
 *
 * `ssh_workspace_exec` honours the call's cancel signal: a cancelled call
 * stops the command on the host (TERM, then KILL, then the channel is
 * closed) and returns `ssh_workspace_command_stopped`, saying whether the
 * host confirmed that it ended.
 *
 * Paths are remote POSIX paths, relative to the workspace root or absolute
 * inside it. They are deliberately not declared as `pathParams`: those name
 * local filesystem paths for the sidecar's local confinement, and a remote
 * path is not one.
 */

import type { ModuleToolEntry, ToolCallContext } from "@/lib/modules/manifest-types"

import {
  LightweightSshTrustError,
  RemoteCommandStoppedError,
  RemoteWorkspaceConfinementError,
  RemoteWorkspaceProfileError,
  openLightweightSshWorkspace,
  type LightweightSshWorkspaceHandle,
} from "./lightweight-ssh-workspace"
import { sshWorkspaceBindingOf, type SessionSshWorkspaceBinding } from "./ssh-workspace-binding"
import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"

export const SSH_WORKSPACE_TOOL_NAMES = [
  "ssh_workspace_list",
  "ssh_workspace_read",
  "ssh_workspace_write",
  "ssh_workspace_exec",
] as const

export type SshWorkspaceToolName = (typeof SSH_WORKSPACE_TOOL_NAMES)[number]

/** A read the model asks for without a size: enough for source files, small enough for a prompt. */
export const SSH_WORKSPACE_READ_DEFAULT_BYTES = 256 * 1024
/** The most one read may return. */
export const SSH_WORKSPACE_READ_MAX_BYTES = 4 * 1024 * 1024
/** A command's output ceiling, per stream, as `ssh_exec_command` applies it. */
export const SSH_WORKSPACE_EXEC_MAX_OUTPUT_BYTES = 256 * 1024
/** A command's default deadline, and the most a call may ask for. */
export const SSH_WORKSPACE_EXEC_DEFAULT_TIMEOUT_SECS = 120
export const SSH_WORKSPACE_EXEC_MAX_TIMEOUT_SECS = 600

const PATH_DESCRIPTION =
  "Remote POSIX path, relative to the workspace root or absolute inside it. Paths outside the root (including through `..` or a symlink) are refused."

export const SSH_WORKSPACE_LIST_SCHEMA = {
  type: "object",
  properties: {
    path: { type: "string", description: `${PATH_DESCRIPTION} Defaults to the root.` },
  },
  required: [],
  additionalProperties: false,
} as const

export const SSH_WORKSPACE_READ_SCHEMA = {
  type: "object",
  properties: {
    path: { type: "string", description: PATH_DESCRIPTION },
    maxBytes: {
      type: "integer",
      minimum: 1,
      maximum: SSH_WORKSPACE_READ_MAX_BYTES,
      description: `Refuse files larger than this many bytes. Defaults to ${SSH_WORKSPACE_READ_DEFAULT_BYTES}.`,
    },
  },
  required: ["path"],
  additionalProperties: false,
} as const

export const SSH_WORKSPACE_WRITE_SCHEMA = {
  type: "object",
  properties: {
    path: { type: "string", description: PATH_DESCRIPTION },
    content: {
      type: "string",
      description:
        "The file's complete new text (UTF-8). Replaces the file, creating it if needed.",
    },
  },
  required: ["path", "content"],
  additionalProperties: false,
} as const

export const SSH_WORKSPACE_EXEC_SCHEMA = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description: "Shell command to run on the remote machine (the login shell, non-interactive).",
    },
    cwd: { type: "string", description: `${PATH_DESCRIPTION} Defaults to the root.` },
    stdin: { type: "string", description: "Text fed to the command's standard input." },
    timeoutSecs: {
      type: "integer",
      minimum: 1,
      maximum: SSH_WORKSPACE_EXEC_MAX_TIMEOUT_SECS,
      description: `Kill the command after this many seconds. Defaults to ${SSH_WORKSPACE_EXEC_DEFAULT_TIMEOUT_SECS}.`,
    },
  },
  required: ["command"],
  additionalProperties: false,
} as const

/** The four tools as the model is offered them. */
export function buildSshWorkspaceToolEntries(): ModuleToolEntry[] {
  return [
    {
      name: "ssh_workspace_list",
      description:
        "List a directory in the remote SSH workspace this conversation is bound to: each entry's name, root-relative path, kind (dir, file, symlink, other), size and modification time.",
      jsonSchema: SSH_WORKSPACE_LIST_SCHEMA,
    },
    {
      name: "ssh_workspace_read",
      description: "Read a text file in the remote SSH workspace this conversation is bound to.",
      jsonSchema: SSH_WORKSPACE_READ_SCHEMA,
    },
    {
      name: "ssh_workspace_write",
      description:
        "Write a whole text file in the remote SSH workspace this conversation is bound to. Refused while the folder is in restricted (untrusted) mode.",
      jsonSchema: SSH_WORKSPACE_WRITE_SCHEMA,
    },
    {
      name: "ssh_workspace_exec",
      description:
        "Run one shell command on the remote machine of the SSH workspace this conversation is bound to, in the workspace root or a folder inside it, and return its exit code and output. No sandbox: the command runs with the SSH user's full rights. Refused while the folder is in restricted (untrusted) mode.",
      jsonSchema: SSH_WORKSPACE_EXEC_SCHEMA,
      timeoutMs: (SSH_WORKSPACE_EXEC_MAX_TIMEOUT_SECS + 30) * 1000,
    },
  ]
}

/** How a call's outcome reaches the model: data, or a refusal it can explain. */
export type SshWorkspaceToolResult =
  ({ ok: true } & Record<string, unknown>) | { ok: false; code: string; reason: string }

export interface SshWorkspaceToolDeps {
  /** The calling conversation's execution context, read fresh at each call. */
  loadExecutionContext: (sessionId: string) => Promise<SessionExecutionContext | null>
  open: (binding: SessionSshWorkspaceBinding) => LightweightSshWorkspaceHandle
}

export const DEFAULT_SSH_WORKSPACE_TOOL_DEPS: SshWorkspaceToolDeps = {
  loadExecutionContext: async (sessionId) => {
    const [{ getDb }, { decodeSubSession }] = await Promise.all([
      import("@/lib/db/schema"),
      import("@/lib/ai/agent/team/session-id"),
    ])
    // A room member's turn runs under a sub-session of its room
    // (`<room>::char::<member>::<turn>`, an IM group's members too), which has
    // no row of its own: it works where the room works.
    const rowId = decodeSubSession(sessionId)?.teamSessionId ?? sessionId
    return (await getDb().sessions.get(rowId))?.executionContext ?? null
  },
  open: (binding) => openLightweightSshWorkspace(binding),
}

export function isSshWorkspaceToolName(name: string): name is SshWorkspaceToolName {
  return (SSH_WORKSPACE_TOOL_NAMES as readonly string[]).includes(name)
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === "string" ? value : undefined
}

function intArg(args: Record<string, unknown>, key: string, min: number, max: number) {
  const value = args[key]
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function relativeTo(root: string, absolute: string): string {
  if (absolute === root) return "."
  const prefix = root === "/" ? "/" : `${root}/`
  return absolute.startsWith(prefix) ? absolute.slice(prefix.length) : absolute
}

function refusal(error: unknown): SshWorkspaceToolResult {
  if (
    error instanceof LightweightSshTrustError ||
    error instanceof RemoteWorkspaceConfinementError ||
    error instanceof RemoteWorkspaceProfileError ||
    error instanceof RemoteCommandStoppedError
  ) {
    return { ok: false, code: error.code, reason: error.message }
  }
  const reason = error instanceof Error ? error.message : String(error)
  const code =
    typeof (error as { code?: unknown })?.code === "string"
      ? (error as { code: string }).code
      : "ssh_workspace_failed"
  return { ok: false, code, reason }
}

/** Run one `ssh_workspace_*` call for the conversation that made it. */
export async function runSshWorkspaceTool(
  name: SshWorkspaceToolName,
  args: Record<string, unknown>,
  call: Pick<ToolCallContext, "sessionId" | "signal">,
  deps: SshWorkspaceToolDeps = DEFAULT_SSH_WORKSPACE_TOOL_DEPS
): Promise<SshWorkspaceToolResult> {
  try {
    const binding = sshWorkspaceBindingOf({
      executionContext: await deps.loadExecutionContext(call.sessionId),
    })
    if (!binding) {
      return {
        ok: false,
        code: "ssh_workspace_not_bound",
        reason: "this conversation is not bound to a remote SSH workspace",
      }
    }
    const workspace = deps.open(binding)
    // Paths come back relative to the root as the machine resolves it: a root
    // that is a symlink lists entries under its target.
    const root = await workspace.resolve()
    switch (name) {
      case "ssh_workspace_list": {
        const path = stringArg(args, "path")
        const dir = await workspace.resolve(path)
        const entries = await workspace.list(path)
        return {
          ok: true,
          root,
          path: relativeTo(root, dir),
          entries: entries.map((entry) => ({
            name: entry.name,
            path: relativeTo(root, entry.path),
            kind: entry.kind,
            size: entry.size,
            modified: entry.modified,
          })),
        }
      }
      case "ssh_workspace_read": {
        const path = stringArg(args, "path")
        if (!path?.trim())
          return { ok: false, code: "invalid_arguments", reason: "path is required" }
        const maxBytes =
          intArg(args, "maxBytes", 1, SSH_WORKSPACE_READ_MAX_BYTES) ??
          SSH_WORKSPACE_READ_DEFAULT_BYTES
        const content = await workspace.readFile(path, { maxBytes })
        return { ok: true, path: relativeTo(root, await workspace.resolve(path)), content }
      }
      case "ssh_workspace_write": {
        const path = stringArg(args, "path")
        const content = stringArg(args, "content")
        if (!path?.trim() || content === undefined) {
          return { ok: false, code: "invalid_arguments", reason: "path and content are required" }
        }
        await workspace.writeFile(path, content)
        return {
          ok: true,
          path: relativeTo(root, await workspace.resolve(path)),
          bytes: new TextEncoder().encode(content).byteLength,
        }
      }
      case "ssh_workspace_exec": {
        const command = stringArg(args, "command")
        if (!command?.trim()) {
          return { ok: false, code: "invalid_arguments", reason: "command is required" }
        }
        const result = await workspace.exec(command, {
          cwd: stringArg(args, "cwd"),
          stdin: stringArg(args, "stdin"),
          timeoutSecs:
            intArg(args, "timeoutSecs", 1, SSH_WORKSPACE_EXEC_MAX_TIMEOUT_SECS) ??
            SSH_WORKSPACE_EXEC_DEFAULT_TIMEOUT_SECS,
          maxOutputBytes: SSH_WORKSPACE_EXEC_MAX_OUTPUT_BYTES,
          ...(call.signal ? { signal: call.signal } : {}),
        })
        return {
          ok: true,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          truncated: result.truncated,
          durationMs: result.durationMs,
          cwd: relativeTo(root, result.cwd),
        }
      }
    }
  } catch (error) {
    return refusal(error)
  }
}
