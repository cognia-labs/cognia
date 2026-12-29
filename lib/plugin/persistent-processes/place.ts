/**
 * The workspace that a persistent process starts in (ADR-0277).
 *
 * A plugin names a conversation or a workspace that it got from the Host, also
 * the one of a process it started before, or it runs inside a tool call and
 * names none. The project that happens to be on
 * screen is never the answer, and neither is a path the plugin made up.
 */

import type { PersistentProcessStartOptions } from "@cognia/plugin-contract/types/plugin/index"
import { isDescendant, pathWithin } from "@/lib/agents/instructions/paths"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import {
  invocationSessionId,
  resolveInvocationRoot,
  resolveSessionRoot,
} from "@/lib/plugin/core/invocation-root"
import { issuedRoots } from "@/lib/plugin/workspace/issued-roots"

import { listNativePersistentProcesses, PersistentProcessError } from "./client"

/**
 * Whether the conversation works directly on this machine. In a sandbox or on
 * another machine its files are not the ones a process here would see, and a
 * process here would be outside of what confines the conversation.
 */
export async function sessionRunsHere(sessionId: string): Promise<boolean> {
  const { sandboxSessionRuntime } = await import("@/lib/sandbox/session-runtime")
  const ref = sandboxSessionRuntime.activeRefForSession(sessionId)
  // The placement of the turn that runs. Null says that a sandbox confines it.
  if (ref) return sandboxSessionRuntime.desktopFileOcrRoot(ref) !== null

  const [{ getSession }, { resolveCharacterById }, { getSettings }, { resolveSandboxEnabled }] =
    await Promise.all([
      import("@/lib/db/sessions"),
      import("@/lib/db/characters"),
      import("@/lib/db/settings"),
      import("@/lib/sandbox/binding"),
    ])
  const session = await getSession(sessionId)
  if (!session) return false
  if (session.executionContext?.workspaceBinding?.kind === "ssh") return false
  const [character, appSettings] = await Promise.all([
    session.characterId ? resolveCharacterById(session.characterId) : undefined,
    getSettings(),
  ])
  return !resolveSandboxEnabled({ session, character, appSettings })
}

function outside(detail: string): PersistentProcessError {
  return new PersistentProcessError("directory_outside_workspace", detail)
}

async function requireSessionHere(sessionId: string): Promise<void> {
  const { isRemoteHostActive } = await import("@/lib/tauri/transport-routing")
  if (isRemoteHostActive() || !(await sessionRunsHere(sessionId))) {
    throw new PersistentProcessError(
      "sandboxed_session",
      "This conversation works in a sandbox or on another machine"
    )
  }
}

/** The directory a conversation works in on this machine. Undefined when it has none here. */
export async function conversationDirectory(sessionId: string): Promise<string | undefined> {
  return (await sessionRunsHere(sessionId)) ? resolveSessionRoot(sessionId) : undefined
}

/** What names the workspace of a start. */
export type StartOrigin = Pick<PersistentProcessStartOptions, "workspace" | "invocationId">

/**
 * Take the origin at the moment of the call: after an await another tool call
 * may be the running one. The context names a call only while a single one
 * runs, so two calls at once do not lend each other their workspace.
 */
export function captureStartOrigin(
  pluginId: string,
  { workspace, invocationId }: PersistentProcessStartOptions
): StartOrigin {
  const call = pluginExecutionContext(pluginId) as { invocationId?: string } | undefined
  return { workspace, invocationId: invocationId ?? call?.invocationId }
}

/** The conversation a start comes from, if it comes from one. */
export function conversationOfStart({ workspace, invocationId }: StartOrigin): string | undefined {
  if (workspace && "sessionId" in workspace) return workspace.sessionId
  return invocationSessionId(invocationId)
}

/** Where the plugin's processes were started before: the Host let them in there. */
async function rootsOfOwnProcesses(pluginId: string): Promise<string[]> {
  const records = await listNativePersistentProcesses(pluginId)
  return records.flatMap(({ scope, root }) => (scope === "workspace" && root ? [root] : []))
}

/** Where a start works. */
export interface StartPlace {
  root: string
  /**
   * The workspace that the root lies in: the root itself, or a directory above
   * it when the plugin named a directory inside a workspace.
   */
  workspace: string
}

/** Where a start works. Rejects when that is nowhere, or not in a workspace of its own. */
export async function resolveStartPlace(
  pluginId: string,
  origin: StartOrigin
): Promise<StartPlace> {
  const { workspace, invocationId } = origin
  const callSession = invocationSessionId(invocationId)
  if (callSession) await requireSessionHere(callSession)

  if (workspace && "sessionId" in workspace) {
    if (workspace.sessionId !== callSession) await requireSessionHere(workspace.sessionId)
    const root = await resolveSessionRoot(workspace.sessionId)
    if (!root) throw outside("The conversation has no workspace directory")
    return { root, workspace: root }
  }

  const ofCall = await resolveInvocationRoot(invocationId)
  if (!workspace) {
    if (!ofCall) throw outside("Name a workspace, or start from a tool call that has one")
    return { root: ofCall, workspace: ofCall }
  }
  const { root } = workspace
  const { openWorkspaceRoots } = await import("@/lib/plugin/api/workspace-api")
  const known = [
    ...(ofCall ? [ofCall] : []),
    ...issuedRoots(pluginId),
    ...(await openWorkspaceRoots()),
    ...(await rootsOfOwnProcesses(pluginId)),
  ]
  // `isDescendant` compares text, so a path that climbs could look contained.
  const climbs = root.split(/[\\/]+/).includes("..")
  const around = climbs
    ? []
    : known
        .filter((parent) => parent.trim() && isDescendant(parent, root))
        .sort((a, b) => a.length - b.length)
  if (around.length === 0) throw outside(`${root} is not in a workspace of this app`)
  // The Host gave out this very directory.
  if (around.some((parent) => isDescendant(root, parent))) return { root, workspace: root }
  // Its name lies in the workspace. A link there may still lead out of it.
  const [outermost] = around
  const { statWorkspaceFile } = await import("@/lib/files/workspace-fs")
  const found = await statWorkspaceFile(outermost, pathWithin(outermost, root)).catch(() => null)
  if (!found?.isDir) throw outside(`${root} is no directory of the workspace ${outermost}`)
  return { root, workspace: outermost }
}

/** The root a start works in, as {@link resolveStartPlace} finds it. */
export async function resolveStartRoot(pluginId: string, origin: StartOrigin): Promise<string> {
  return (await resolveStartPlace(pluginId, origin)).root
}
