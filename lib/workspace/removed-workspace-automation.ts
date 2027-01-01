/**
 * What becomes of a removed workspace's Bots and auto-replies.
 *
 * A Bot belongs to a workspace by id and owns its own schedules, so it goes to
 * Default itself, and its schedules follow it there
 * (`lib/bot/schedule/reconcile-timed-triggers.ts`). Left behind, it would answer
 * no event of any workspace and file each new schedule under an id that is gone.
 *
 * Archiving pauses nothing: each entry point asks whether the workspace is
 * archived when a run would start (`lib/workspace/archived-workspace.ts`).
 * Default is not archived, so what an archived workspace kept from running
 * arrives there stopped, in the same write that moves it: its Bots paused, its
 * conversations answered by hand. The person lifts that where they still want
 * it. Until that write lands the archived workspace is what stops them, so a
 * removal that fails first leaves nothing held. Its schedules follow their own
 * plan (`rebind-workspace-schedules.ts`).
 */

import type { ChatSession } from "@cognia/agent-config-types"
import {
  botInstallationWorkspaceId,
  listBotInstallations,
  moveBotInstallation,
} from "@/lib/db/bot-installations"
import type { BotInstallationRow } from "@/lib/db/bot-types"
import { readForResolution, updateConversationConfigSection } from "@/lib/db/conversation-overrides"
import { isOwnedElsewhere } from "@/lib/placement/ownership"

export interface AutoReply {
  sessionId: string
  adapterId: string
  conversationKey: string
}

/**
 * The workspace's Bots that run here. One that runs on another Host follows
 * that Host's copy of the workspace.
 */
export async function listWorkspaceBots(projectId: string): Promise<BotInstallationRow[]> {
  return (await listBotInstallations()).filter(
    (bot) =>
      botInstallationWorkspaceId(bot) === projectId &&
      !bot.syncedFromHost &&
      !isOwnedElsewhere(bot.owner)
  )
}

/** Hand the workspace's Bots to `landingId`. Repeating it finds none left. */
export async function moveWorkspaceBots(
  projectId: string,
  landingId: string,
  pause: boolean,
  scope?: { assertActive(): void }
): Promise<void> {
  for (const { id } of await listWorkspaceBots(projectId)) {
    scope?.assertActive()
    await moveBotInstallation(id, landingId, pause)
  }
}

/** The platform conversations among `sessions` that are not answered by hand. */
export async function listAutoReplies(
  sessions: readonly Pick<ChatSession, "id" | "platformBinding">[]
): Promise<AutoReply[]> {
  const replies: AutoReply[] = []
  for (const { id, platformBinding } of sessions) {
    if (!platformBinding) continue
    const { adapterId, conversationKey } = platformBinding
    if ((await readForResolution(conversationKey))?.mode === "manual") continue
    replies.push({ sessionId: id, adapterId, conversationKey })
  }
  return replies
}

/**
 * Have these conversations answered by hand. Joins the transaction that moves
 * them, which holds the override and connector audit tables.
 */
export async function holdAutoReplies(replies: readonly AutoReply[]): Promise<void> {
  for (const reply of replies) {
    await updateConversationConfigSection({
      ...reply,
      section: "behavior",
      patch: { mode: "manual" },
      source: "workspace.removal",
    })
  }
}
