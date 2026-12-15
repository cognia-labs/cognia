/**
 * Roots that name a granted workspace instead of a Host path (ADR-0245).
 *
 * A restricted paired device holds no Host capability. Its owner grants it
 * file or history reads and file writes on single workspaces. The Host honours
 * those grants only on a scoped command that names the workspace by
 * id and names no `root` (`remote_execution::restricted_workspace_access`).
 * The device never learns the workspace's path either: `fs_workspace_roots`
 * answers it with ids and names only.
 *
 * Every function in `workspace-fs.ts` takes a `root` string, and every caller
 * threads that string through unchanged. So a granted workspace is a root of
 * its own shape, `cognia-workspace:<id>`, and the one place that builds the
 * wire arguments ({@link workspaceRootArgs}) turns it into `workspaceId`.
 * Code that browses a granted workspace keeps the `root` API it already has.
 */

const GRANTED_WORKSPACE_ROOT_PREFIX = "cognia-workspace:"

/** A grant the Host reports as in effect (dormant grants are never reported). */
export type GrantedWorkspaceCapability = "files.read" | "files.write" | "sessions.read"

/** One workspace a restricted paired device may browse, as the Host names it. */
export interface GrantedWorkspace {
  workspaceId: string
  displayName: string
  capabilities: GrantedWorkspaceCapability[]
}

/** The root that names granted workspace `workspaceId`. */
export function grantedWorkspaceRoot(workspaceId: string): string {
  const id = workspaceId.trim()
  if (!id) throw new Error("A granted workspace needs an id")
  return `${GRANTED_WORKSPACE_ROOT_PREFIX}${encodeURIComponent(id)}`
}

/** The workspace id `root` names, or `null` when it is a Host path. */
export function grantedWorkspaceIdOf(root: string): string | null {
  if (!root.startsWith(GRANTED_WORKSPACE_ROOT_PREFIX)) return null
  try {
    const id = decodeURIComponent(root.slice(GRANTED_WORKSPACE_ROOT_PREFIX.length)).trim()
    return id || null
  } catch {
    return null
  }
}

/**
 * A command the Host never runs through a workspace grant: the chunked
 * uploads (their handles are bound to no device or workspace) and the local
 * walk. Thrown before anything is sent, so the caller can say why.
 */
export class GrantedWorkspaceUnsupportedError extends Error {
  readonly code = "granted_workspace_unsupported"

  constructor(readonly command: string) {
    super(`${command} is not available through a workspace grant`)
    this.name = "GrantedWorkspaceUnsupportedError"
  }
}

/**
 * The arguments that name `root` on the wire: `{ workspaceId }` for a granted
 * workspace, `{ root }` for a Host path. A granted root that does not decode
 * is refused here rather than sent as a path the Host would try to resolve.
 */
export function workspaceRootArgs(root: string): { root: string } | { workspaceId: string } {
  if (!root.startsWith(GRANTED_WORKSPACE_ROOT_PREFIX)) return { root }
  const workspaceId = grantedWorkspaceIdOf(root)
  if (!workspaceId) throw new Error("Malformed granted workspace root")
  return { workspaceId }
}

/** Refuse `command` for a granted root (see {@link GrantedWorkspaceUnsupportedError}). */
export function assertHostPathRoot(root: string, command: string): void {
  if (root.startsWith(GRANTED_WORKSPACE_ROOT_PREFIX)) {
    throw new GrantedWorkspaceUnsupportedError(command)
  }
}

const CAPABILITIES: readonly GrantedWorkspaceCapability[] = [
  "files.read",
  "files.write",
  "sessions.read",
]

/**
 * Read `grantedWorkspaces` from an `fs_workspace_roots` report: `null` when
 * the caller browses by root (the key is absent), else the workspaces, with
 * anything malformed dropped and unknown capabilities ignored.
 */
export function parseGrantedWorkspaces(report: unknown): GrantedWorkspace[] | null {
  if (!report || typeof report !== "object" || !("grantedWorkspaces" in report)) return null
  const raw = (report as { grantedWorkspaces?: unknown }).grantedWorkspaces
  if (!Array.isArray(raw)) return null
  return raw.flatMap((entry): GrantedWorkspace[] => {
    if (!entry || typeof entry !== "object") return []
    const { workspaceId, displayName, capabilities } = entry as Record<string, unknown>
    if (typeof workspaceId !== "string" || !workspaceId.trim()) return []
    const held = Array.isArray(capabilities)
      ? CAPABILITIES.filter((capability) => capabilities.includes(capability))
      : []
    return [
      {
        workspaceId,
        displayName:
          typeof displayName === "string" && displayName.trim() ? displayName : workspaceId,
        capabilities: held,
      },
    ]
  })
}
