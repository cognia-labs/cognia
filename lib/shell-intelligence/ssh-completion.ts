/**
 * `!` completion in a conversation bound to a lightweight SSH workspace
 * (ADR-0082 D1.2, amended by ADR-0235).
 *
 * The line runs on the SSH host (`./ssh-shell-run.ts`), so nothing about THIS
 * machine may be offered for it: not its files, not the commands on its
 * `$PATH`, not its shell. What stays is what describes no machine at all —
 * the shell builtins and the in-repo CLI specs — plus the remote folder
 * itself:
 *
 * - **Paths** are listed on the host through the workspace facade's confined
 *   `list` (SFTP), relative to the workspace root, which is where the line
 *   runs. A fragment outside the root (`/etc/`, `../`, a symlink that
 *   escapes) completes nothing: the facade refuses it, as it refuses the
 *   agent's reads there. `~` is not expanded: only the host knows where it
 *   points.
 * - **Commands** are never looked up. Only the host could say what is on its
 *   `$PATH`, and asking it would run a command there on every keystroke, so
 *   the head word completes from the static lists alone, and a name they miss
 *   is never underlined as "not found" (the hook skips that probe).
 * - **The shell** is POSIX `sh`: the host runs the line under its login shell
 *   inside `cd -- <root> && (…)`, whatever this machine's own shell is, so
 *   quoting and the builtin list follow POSIX rather than, say, PowerShell.
 *
 * Completion needs the desktop that holds the saved SSH host, driving its own
 * Host; anywhere else it is static-only, exactly when the line itself is
 * refused (`lightweightSshWorkspaceUnavailable`).
 */

import {
  lightweightSshWorkspaceUnavailable,
  openLightweightSshWorkspace,
  type LightweightSshWorkspaceHandle,
} from "@/lib/terminal/lightweight-ssh-workspace"
import type { RemotePathCandidate } from "@/lib/terminal/remote-api"
import type { SessionSshWorkspaceBinding } from "@/lib/terminal/ssh-workspace-binding"
import type { ShellContext } from "./availability"
import type { CompletionSources } from "./providers"
import type { ResolvedShell } from "./types"

/** The shell an SSH workspace's line is completed for. */
export const SSH_WORKSPACE_SHELL: ResolvedShell = {
  path: "sh",
  kind: "sh",
  source: "host-default",
}

/** How long one remote directory listing answers the keystrokes inside it. */
export const SSH_LISTING_TTL_MS = 5_000

/**
 * Which shell, and whether the remote folder can be asked at all: only from
 * the desktop that holds the saved host, driving its own Host.
 */
export function sshWorkspaceShellContext(
  reachable: boolean = lightweightSshWorkspaceUnavailable() === null
): ShellContext {
  return reachable
    ? { shell: SSH_WORKSPACE_SHELL, availability: "full" }
    : { shell: SSH_WORKSPACE_SHELL, availability: "static-only", reason: "no-host" }
}

/** The directory part of a fragment, trailing `/` kept; `""` for a bare name. */
function directoryOf(fragment: string): string {
  const slash = fragment.lastIndexOf("/")
  return slash < 0 ? "" : fragment.slice(0, slash + 1)
}

export interface SshCompletionDeps {
  open: (binding: SessionSshWorkspaceBinding) => Pick<LightweightSshWorkspaceHandle, "list">
  now: () => number
}

const DEFAULT_DEPS: SshCompletionDeps = {
  open: (binding) => openLightweightSshWorkspace(binding),
  now: () => Date.now(),
}

/**
 * Completion sources for `binding`'s remote folder. Make one per binding and
 * keep it: it remembers the last directory it listed for a few seconds, so
 * typing `src/comp` lists `src/` once rather than once per character.
 */
export function sshWorkspaceCompletionSources(
  binding: SessionSshWorkspaceBinding,
  deps: Partial<SshCompletionDeps> = {}
): CompletionSources {
  const { open, now } = { ...DEFAULT_DEPS, ...deps }
  let workspace: Pick<LightweightSshWorkspaceHandle, "list"> | null = null
  let listing: { directory: string; at: number; entries: RemotePathCandidate[] } | null = null

  const list = async (directory: string): Promise<RemotePathCandidate[]> => {
    if (listing && listing.directory === directory && now() - listing.at < SSH_LISTING_TTL_MS) {
      return listing.entries
    }
    workspace ??= open(binding)
    const entries = (await workspace.list(directory || undefined))
      .map((entry) => ({ name: entry.name, isDir: entry.kind === "dir" }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    listing = { directory, at: now(), entries }
    return entries
  }

  return {
    // Only the host could answer, by running a command there per keystroke.
    listPathExecutables: async () => [],
    completePaths: async ({ fragment, showHidden = false, limit = 40 }) => {
      // `~` is the remote user's home, which only the host can resolve.
      if (fragment.startsWith("~")) return []
      const directory = directoryOf(fragment)
      const prefix = fragment.slice(directory.length)
      let entries: RemotePathCandidate[]
      try {
        // Relative to the workspace root, where the line runs; an absolute
        // or `..` directory outside it is refused by the facade.
        entries = await list(directory)
      } catch {
        return []
      }
      const hidden = showHidden || prefix.startsWith(".")
      return entries
        .filter((entry) => entry.name.startsWith(prefix))
        .filter((entry) => hidden || !entry.name.startsWith("."))
        .slice(0, limit)
    },
  }
}
