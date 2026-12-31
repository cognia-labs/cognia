/**
 * Hands work over from a call (ADR-0290 §2, §3). Every task gets a board card
 * and a conversation of its own, made here with the chat's agent, engine,
 * model, permissions and what was said last, so the work never goes through the
 * chat's composer and takes nothing that is written there.
 *
 * It runs where the workspace puts threads: a worktree of its own for a git
 * repository, unless the person chose otherwise. A folder that is gone is said,
 * never replaced by another one.
 */

import type { ChatSession } from "@cognia/agent-config-types"

import { sessionComposition, sessionRuntimeRef } from "@/lib/agent/session-runtime-choice"
import type { AgentTaskGestureOutcome } from "@/lib/agent-tasks/dispatch"
import { PLAIN_ASSISTANT_ID, type AgentTask } from "@/types/agent/agent-task"
import { screenLiveVoiceText } from "./reducer"

/** How much of the chat goes with a task: the last things that were said. */
const CONTEXT_MESSAGES = 8
const TITLE_MAX = 80

export interface VoiceTaskRequest {
  /** The chat the call belongs to. */
  chatId: string
  callId: string
  /** Names this one request, so the same one twice makes one task. */
  requestId: string
  title: string
  instructions: string
  /** Taken back by the call. Counts until the task has its card. */
  signal?: AbortSignal
}

export interface StartedVoiceTask {
  task: AgentTask
  /** Absent when this very request made the task before. */
  start?: AgentTaskGestureOutcome
}

export type VoiceTaskRefusal =
  | "private"
  | "empty"
  | "chat-gone"
  | "other-computer"
  | "needs-app"
  | "ssh-folder"
  | "team-chat"
  | "other-folder"
  | "folder-gone"
  | "folder-unreadable"
  | "branch-waiting"

/**
 * Why nothing was started: `reason` for the screen, the message in words the
 * voice model can pass on.
 */
export class VoiceTaskRefusedError extends Error {
  constructor(
    readonly reason: VoiceTaskRefusal,
    message: string
  ) {
    super(message)
    this.name = "VoiceTaskRefusedError"
  }
}

/** Words the voice model hands to a task. Refuses what may not leave the call. */
export function screenTaskText(text: string, what: string): string {
  const safe = screenLiveVoiceText(text)
  if (safe) return safe
  throw text.trim()
    ? new VoiceTaskRefusedError(
        "private",
        `The ${what} holds personal data or a secret, so it was not handed over.`
      )
    : new VoiceTaskRefusedError("empty", `The ${what} is empty.`)
}

/** A task the chat hands over must do what the chat itself could, or say that it cannot. */
async function assertCanHandOver(chat: ChatSession): Promise<void> {
  const { isHostCopy } = await import("@/lib/execution/dispatch-transport")
  const elsewhere =
    chat.hostBinding?.origin.kind === "remote" || sessionRuntimeRef(chat).kind === "host"
  if (elsewhere || isHostCopy()) {
    throw new VoiceTaskRefusedError(
      "other-computer",
      "This chat runs on another computer, and a call here cannot start a task there. The user can write it in the chat."
    )
  }
  const { getTaskTypeHostSupport } = await import("@/lib/scheduler/host-support")
  if (!getTaskTypeHostSupport("agent").supported) {
    throw new VoiceTaskRefusedError(
      "needs-app",
      "Tasks run in the Cognia desktop app, and this call is in a browser or on a phone. The user can write it in the chat."
    )
  }
  const { roomKindOf } = await import("@/lib/chat/room/kind")
  if (chat.squadId || roomKindOf(chat)) {
    throw new VoiceTaskRefusedError(
      "team-chat",
      "Several people or agents answer in this chat, and a task runs with one agent. The user can write it in the chat."
    )
  }
  const { remoteWorkspaceOf } = await import("@/lib/workspace/remote-workspace-inheritance")
  if (remoteWorkspaceOf(chat)) {
    throw new VoiceTaskRefusedError(
      "ssh-folder",
      "This chat works in a folder on an SSH machine, where a task cannot run by itself. The user can write it in the chat."
    )
  }
}

const folderOf = (path: string | undefined) =>
  path?.trim().replace(/(?<=.)[\\/]+$/, "") || undefined

/** Where the workspace puts a thread that starts from this chat. */
async function placeOf(chat: ChatSession, title: string) {
  const [{ useProjectStore }, { namedOrPrimaryRoot, WorkspaceRootMissingError }] =
    await Promise.all([import("@/stores/project/project-store"), import("@/lib/workspace/roots")])
  if (!useProjectStore.getState().loaded) await useProjectStore.getState().load()
  const project = useProjectStore.getState().projects.find((entry) => entry.id === chat.projectId)
  if (!project && chat.projectId) {
    throw new VoiceTaskRefusedError(
      "folder-gone",
      "The workspace this chat belongs to is not on this computer."
    )
  }
  if (!project) return {}
  // A folder the person typed for this chat wins over the workspace's own.
  const typed = folderOf(chat.workingDir)
  const own = typed && project.roots?.find((entry) => folderOf(entry.path) === typed)
  if (typed && !own) {
    throw new VoiceTaskRefusedError(
      "other-folder",
      `This chat works in ${typed}, which is not a folder of its workspace, and a task cannot start there. The user can add it to the workspace, or write it in the chat.`
    )
  }
  let root: ReturnType<typeof namedOrPrimaryRoot>
  try {
    root = own || namedOrPrimaryRoot(project, chat.executionContext?.rootId)
  } catch (error) {
    if (error instanceof WorkspaceRootMissingError) {
      throw new VoiceTaskRefusedError("folder-gone", error.message)
    }
    throw error
  }
  const [{ resolveThreadExecutionLocation }, { gitIsRepo }, { threadWorktreeName }] =
    await Promise.all([
      import("@/lib/project-coordinator/config"),
      import("@/lib/git/commands"),
      import("@/lib/project-coordinator/thread-session"),
    ])
  const location = await resolveThreadExecutionLocation(project, root, {
    isGitRepo: gitIsRepo,
  }).catch((cause) => {
    throw new VoiceTaskRefusedError(
      "folder-unreadable",
      `Could not check whether ${root?.path} is a git repository, so nothing was started: ${
        cause instanceof Error ? cause.message : String(cause)
      }`
    )
  })
  return {
    executionLocation: location,
    ...(root ? { rootId: root.id } : {}),
    ...(location === "managedWorktree"
      ? {
          executionBase: { kind: "localHead" as const },
          worktreeName: threadWorktreeName(title, Date.now().toString(36)),
        }
      : {}),
  }
}

/** The conversation the task works in, with the chat's settings and last words. */
async function openConversation(
  chat: ChatSession,
  task: { id: string; title: string }
): Promise<ChatSession> {
  const [
    { startNewSession },
    { inheritableComposition, inheritableSessionConfig },
    { inheritedBranchSeed },
    { scheduledSessionAttribution },
    { agentTaskScheduleId },
    { deleteSession, updateSession },
  ] = await Promise.all([
    import("@/lib/chat/start-session"),
    import("@/lib/chat/session-config-inheritance"),
    import("@/lib/chat/attached-session"),
    import("@/lib/scheduler/executors/session-attribution"),
    import("@/lib/agent-tasks/runtime"),
    import("@/lib/db/sessions"),
  ])
  const [place, seed] = await Promise.all([
    placeOf(chat, task.title),
    inheritedBranchSeed(chat, { turns: CONTEXT_MESSAGES }),
  ])
  const said = seed && screenLiveVoiceText(seed.content)
  // What the chat runs on now, also when its row does not say.
  const runtimeRef = sessionRuntimeRef(chat)
  const composition = inheritableComposition(sessionComposition(chat))
  const session = await startNewSession({
    ...place,
    ...(chat.projectId ? { projectId: chat.projectId } : {}),
    ...(chat.characterId ? { characterId: chat.characterId } : {}),
    runtimeRef,
    title: task.title,
    programmaticCreator: "voice-task",
    activate: false,
    rememberChoice: false,
  })
  const {
    // In a workspace its folder is the new conversation's own.
    workingDir,
    executionContext: _executionContext,
    ...config
  } = inheritableSessionConfig(chat, "aside")
  const patch: Partial<ChatSession> = {
    ...config,
    ...(chat.projectId ? {} : { workingDir }),
    runtimeRef,
    composition,
    effort: chat.effort,
    thinkingLevel: chat.thinkingLevel,
    memoryUse: chat.memoryUse,
    memoryLearn: chat.memoryLearn,
    workspaceConfinementEnabled: chat.workspaceConfinementEnabled,
    executionPolicy: chat.executionPolicy,
    parentSessionId: chat.id,
    titleAuto: false,
    ...(said ? { branchSeed: { ...seed, content: said } } : {}),
    ...(await scheduledSessionAttribution({
      id: agentTaskScheduleId(task.id),
      name: task.title,
      projectId: session.projectId,
    })),
  }
  try {
    await updateSession(session.id, patch)
  } catch (error) {
    await deleteSession(session.id).catch(() => undefined)
    throw error
  }
  return { ...session, ...patch }
}

export async function startVoiceTask(request: VoiceTaskRequest): Promise<StartedVoiceTask> {
  const title = screenTaskText(request.title, "title").replace(/\s+/g, " ").slice(0, TITLE_MAX)
  const instructions = screenTaskText(request.instructions, "task")
  const [{ createAgentTask, getAgentTask }, { deleteSession, getSession }, { carryOut }] =
    await Promise.all([
      import("@/lib/db/agent-tasks"),
      import("@/lib/db/sessions"),
      import("@/lib/agent-tasks/supervise"),
    ])
  const id = `agent-task:${request.callId}:${request.requestId}`
  const made = await getAgentTask(id)
  if (made) return { task: made }
  const chat = await getSession(request.chatId)
  if (!chat) {
    throw new VoiceTaskRefusedError("chat-gone", "The chat this call belongs to was deleted.")
  }
  await assertCanHandOver(chat)

  const conversation = await openConversation(chat, { id, title })
  let task: AgentTask
  try {
    request.signal?.throwIfAborted()
    task = await createAgentTask({
      id,
      agentId: chat.characterId ?? PLAIN_ASSISTANT_ID,
      ...(conversation.projectId ? { projectId: conversation.projectId } : {}),
      title,
      description: instructions,
      conversationId: conversation.id,
      dispatchedBy: { sessionId: chat.id, callId: request.callId },
    })
  } catch (error) {
    await deleteSession(conversation.id).catch(() => undefined)
    throw error
  }
  // The person asked for it on the call, which is the press of the start button.
  const start = await carryOut(id, { kind: "start" }, { by: { kind: "human" }, confirmed: true })
  return { task, start }
}
