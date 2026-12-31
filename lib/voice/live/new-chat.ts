/**
 * The chat of a call that started on the welcome. What is set there (agent,
 * engine, model, permission, group chat, folder) is for the conversation that
 * starts there, and a call starts one: it is read when the call is asked for and
 * used when the call gets its chat, which can be much later and after the person
 * went on to another page.
 */

import type { ChatSession } from "@cognia/agent-config-types"

import { projectDefaultAgentId } from "@/lib/workspace/project-default-agent"
import { namedOrPrimaryRoot } from "@/lib/workspace/roots"
import type { NewChatDraftSeed } from "@/lib/chat/new-chat-draft"
import type { DatabaseScopeSnapshot } from "@/lib/db/schema"
import { newChatExecutionPickFor } from "@/stores/chat/new-chat-execution-store"
import { useProjectStore } from "@/stores/project/project-store"
import { useUIStore } from "@/stores/ui"
import { VoiceTaskRefusedError } from "./task-refusal"

export interface NewCallChat {
  draft: NewChatDraftSeed
  projectId?: string
  /** The group chat whose welcome was open. */
  teamId?: string
  /** Where it runs, when the person picked a place. */
  execution?: NonNullable<ReturnType<typeof newChatExecutionPickFor>>
}

const projectOf = (id: string | null | undefined) =>
  useProjectStore.getState().projects.find((project) => project.id === id)

/** What the welcome is set to now. */
export async function readNewCallChat(): Promise<NewCallChat> {
  const project = projectOf(useProjectStore.getState().activeProjectId)
  const execution = newChatExecutionPickFor(project)
  const guild = useUIStore.getState().selectedGuild
  const { takeNewChatDraft } = await import("@/lib/chat/take-new-chat-draft")
  return {
    ...(project ? { projectId: project.id } : {}),
    ...(guild.kind === "team" ? { teamId: guild.teamId } : {}),
    ...(execution ? { execution } : {}),
    draft: await takeNewChatDraft(),
  }
}

/**
 * Make the chat, as the welcome's first message would, but leave the person
 * where they are.
 */
export async function startCallChat(
  { draft, projectId, teamId, execution }: NewCallChat,
  { title, scope }: { title?: string; scope: DatabaseScopeSnapshot }
): Promise<ChatSession> {
  const [{ startNewSession }, { resolveCharacterById }] = await Promise.all([
    import("@/lib/chat/start-session"),
    import("@/lib/db/characters"),
  ])
  const project = projectOf(projectId)
  // A chat that does not come to the front would not take the workspace's
  // agent, but a person did start this one.
  const characterId = await projectDefaultAgentId({
    project,
    seed: { characterId: draft.characterId, teamId },
    resolveAgent: resolveCharacterById,
  })
  return startNewSession({
    ...(title ? { title } : {}),
    ...(project ? { projectId: project.id } : {}),
    ...(teamId ? { kind: "team" as const, teamId } : {}),
    ...(characterId ? { characterId } : {}),
    ...(execution && project
      ? {
          executionLocation: execution.location,
          executionBase: execution.base,
          environment: execution.environment,
          rootId: execution.rootId,
          worktreeName: execution.worktreeName,
        }
      : {}),
    draft,
    scope,
    activate: false,
    rememberChoice: false,
  })
}

/**
 * A branch picked on the welcome is switched to with the first message there,
 * which asks when other work is running in the folder. A call cannot do that, and
 * a task on the branch that is out now would work on something else than was
 * picked.
 */
export async function assertPickedBranchIsOut({
  projectId,
  execution,
}: Pick<NewCallChat, "projectId" | "execution">): Promise<void> {
  const branch = execution?.location === "local" ? execution.checkoutBranch : undefined
  const project = branch ? projectOf(projectId) : undefined
  const path = project && namedOrPrimaryRoot(project, execution?.rootId)?.path
  if (!path) return
  const { gitBranches } = await import("@/lib/git/commands")
  const branches = await gitBranches(path).catch((cause) => {
    throw new VoiceTaskRefusedError(
      "folder-unreadable",
      `Could not read which branch ${path} is on, so nothing was started: ${
        cause instanceof Error ? cause.message : String(cause)
      }`
    )
  })
  if (branches.find((entry) => entry.isCurrent)?.name === branch) return
  throw new VoiceTaskRefusedError(
    "branch-waiting",
    `The user picked the branch ${branch} for this conversation, but the folder is not on it yet, and a call does not switch it. The user can switch the folder to it, or write the first message in the chat.`
  )
}
