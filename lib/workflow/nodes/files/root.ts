/**
 * Root resolution for the `action.fs.*` nodes.
 *
 * Every `lib/files/workspace-fs.ts` operation is addressed as `(root,
 * relPath)`, and the Host canonicalises both and refuses anything that escapes
 * `root`. Confinement is therefore structural rather than a check this module
 * adds. What this module owns is the *other* half: which root, resolved so that
 * the same saved workflow means something on a desktop, on the cloud brain, and
 * against a remote Host.
 *
 * That is why the node takes a root *selector* and not a path. An absolute path
 * authored on a desktop (`/Users/me/proj`) is refused outright by a brain whose
 * only browsable root is `COGNIA_WORKSPACES_DIR`, so baking one in would make
 * every fs node a desktop-only node by accident.
 *
 * A workspace that was named is the target or the step fails. Nothing stands in
 * for one that is missing or has no folder, because the next best root is some
 * other workspace's. Only a run whose own workspace has no folder (the Default
 * workspace) may use the directory a server keeps for its workspaces, since that
 * one belongs to no workspace in particular.
 */

import type { WorkspaceRoot } from "@/lib/files/types"
import { listWorkspaceRoots } from "@/lib/files/workspace-fs"
import { nonRetryable } from "../shared/executor-support"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

export type FsRootMode = "project" | "host-default" | "explicit"

/** How the resolved root was chosen. Echoed in every node's output. */
export interface ResolvedFsRoot {
  root: string
  mode: FsRootMode
}

function trimmedString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key]
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function fsRootMode(params: Record<string, unknown>): FsRootMode {
  const raw = params.rootMode
  return raw === "explicit" || raw === "host-default" ? raw : "project"
}

/**
 * Resolve the workspace root this step addresses.
 *
 * `host-default` is the first root the Host declares (`fs_workspace_roots`).
 *
 * `explicit` is passed through verbatim. This module deliberately does NOT
 * check it against `listWorkspaceRoots()`: the authoritative answer is
 * per-Host (`authorize_workspace_root` in the companion RPC layer), a remote
 * Host's roots are not the local Host's, and a second opinion here would refuse
 * paths the Host would have accepted while adding no safety the Host does not
 * already provide.
 */
export async function resolveFsRoot(ctx: StepExecutionContext): Promise<ResolvedFsRoot> {
  const params = ctx.params as Record<string, unknown>
  const mode = fsRootMode(params)

  if (mode === "explicit") {
    const explicit = trimmedString(params, "rootPath")
    if (!explicit) {
      throw nonRetryable("action.fs: rootMode is 'explicit' but rootPath is empty")
    }
    return { root: explicit, mode }
  }

  let allowed: (root: WorkspaceRoot) => boolean = () => true
  if (mode === "project") {
    const named = trimmedString(params, "projectId")
    const root = named
      ? await workspaceFolder(named, "action.fs")
      : await runFolder(ctx, "action.fs")
    if (root) return { root, mode }
    if (named) throw nonRetryable(noFolderMessage("action.fs", named))
    allowed = ({ source }) => source === "headless-workspaces-dir"
  }

  const declared = (await listWorkspaceRoots()).find(allowed)
  if (declared) return { root: declared.path, mode: "host-default" }

  throw nonRetryable(
    "action.fs: no workspace root. Run in a workspace that has a folder, or set rootMode to " +
      "'explicit' with a rootPath or to 'host-default' for the first folder this Host will browse."
  )
}

/** `kind` could not use the workspace because it has no folder. */
export function noFolderMessage(kind: string, projectId: string): string {
  return `${kind}: workspace ${projectId} has no folder. Add one to it, or name the path on the step.`
}

/** A workspace on this Host and its folder, if it has one. */
export async function findWorkspace(
  projectId: string
): Promise<{ folder: string | undefined } | undefined> {
  const [{ getDb }, { primaryRootOf }] = await Promise.all([
    import("@/lib/db/schema"),
    import("@/lib/workspace/roots"),
  ])
  const project = await getDb().projects.get(projectId)
  return project && { folder: primaryRootOf(project)?.path?.trim() || undefined }
}

/**
 * The folder of a workspace, or `undefined` when it has none. Throws when there
 * is no such workspace here: the step was meant for it and for nothing else.
 */
export async function workspaceFolder(
  projectId: string,
  kind: string
): Promise<string | undefined> {
  const workspace = await findWorkspace(projectId)
  if (!workspace) {
    throw nonRetryable(
      `${kind}: workspace ${projectId} is not on this Host. Pick another one, or name the path on the step.`
    )
  }
  return workspace.folder
}

/**
 * The directory a run works in, for a step that names no workspace: the one it
 * was admitted with, which for a run from a conversation is that conversation's
 * own worktree. `undefined` when neither the run nor its workspace has one.
 *
 * A run that was admitted without a directory although its workspace has a
 * folder came from a conversation that works in a sandbox or on another
 * machine. The folder here is a different checkout, so the step fails.
 */
export async function runFolder(
  ctx: Pick<StepExecutionContext, "origin" | "projectId">,
  kind: string
): Promise<string | undefined> {
  if (ctx.origin?.workspaceRoot) return ctx.origin.workspaceRoot
  const folder = ctx.projectId ? await workspaceFolder(ctx.projectId, kind) : undefined
  if (folder && ctx.origin) {
    throw nonRetryable(
      `${kind}: this run has no directory on this Host, because the conversation it came from ` +
        "works somewhere else. Name the workspace or the path on the step."
    )
  }
  return folder
}

/**
 * Validate an authored `relPath`.
 *
 * The security boundary is Rust, which canonicalises and range-checks. This is
 * an error-quality gate: an absolute path or a `..` prefix is always an
 * authoring mistake, and saying so by name beats a Host refusal that names a
 * canonicalised path the author never wrote.
 */
export function requireRelPath(params: Record<string, unknown>, key: string, kind: string): string {
  const value = trimmedString(params, key)
  if (!value) throw nonRetryable(`${kind} requires '${key}'`)
  assertRelative(value, key, kind)
  return value
}

export function optionalRelPath(
  params: Record<string, unknown>,
  key: string,
  kind: string
): string | undefined {
  const value = trimmedString(params, key)
  if (value === undefined) return undefined
  assertRelative(value, key, kind)
  return value
}

function assertRelative(value: string, key: string, kind: string): void {
  const normalized = value.replace(/\\/g, "/")
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw nonRetryable(
      `${kind}: '${key}' must be relative to the workspace root, not an absolute path`
    )
  }
  if (normalized === ".." || normalized.startsWith("../")) {
    throw nonRetryable(`${kind}: '${key}' must not escape the workspace root`)
  }
}
