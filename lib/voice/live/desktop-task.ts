/**
 * Whether a call may hand work on the desktop over, where, and to what
 * (ADR-0290 §7). The work gets the window the person chose and nothing else, so
 * without one nothing starts. Every refusal says what the person can change.
 */

import type { Character, ChatSession } from "@cognia/agent-config-types"

import { sessionRuntimeRef } from "@/lib/agent/session-runtime-choice"
import { taskHoldingDesktop } from "@/lib/agent-tasks/desktop"
import { giveTaskWindow, isWindowOpen, windowOfTask } from "@/lib/agent-tasks/task-window"
import { builtinRuntimeRef, defaultEngineForProvider } from "@/lib/ai/agent/runtime-catalog/types"
import { desktop } from "@/lib/automation/client"
import type { DesktopWindow, SessionDesktopWindow } from "@/lib/automation/desktop-window"
import { resolveComputerUseTarget } from "@/lib/automation/sandbox-target"
import { speechSettingsView } from "@/lib/speech/settings"
import type { AgentTask } from "@/types/agent/agent-task"

import { desktopTasksPossible, useDesktopChoice } from "./desktop-choice"
import { readDesktopTaskModel } from "./desktop-model"
import { VoiceTaskRefusedError } from "./task-refusal"

/** What the conversation of a desktop task has besides the chat's own settings. */
export type DesktopTaskSettings = Pick<
  ChatSession,
  "model" | "providerOverride" | "accountId" | "runtimeRef" | "engineMode"
> &
  SessionDesktopWindow

const AGENT_SETTINGS = "The user can change that in the agent's settings."

async function assertDesktopIsHere(): Promise<void> {
  if (!(await desktopTasksPossible())) {
    throw new VoiceTaskRefusedError(
      "no-desktop",
      "Nothing can operate the desktop of this computer from here. That needs the Cognia desktop app on macOS or Windows."
    )
  }
  const { enabled } = await desktop.settingsGet()
  if (!enabled) {
    throw new VoiceTaskRefusedError(
      "no-desktop",
      "Desktop automation is switched off. The user can switch it on in Settings, under UI Automation."
    )
  }
}

function assertAgentMay(chat: ChatSession, agent: Character | undefined): void {
  const refuse = (message: string) => {
    throw new VoiceTaskRefusedError("agent-without-desktop", message)
  }
  // The plain assistant has no such setting. The window is the permission.
  if (agent && agent.enableComputerUse !== true) {
    refuse(`${agent.name} may not use the computer. ${AGENT_SETTINGS}`)
  }
  if (agent?.computerUseSettings?.screenOffMode) {
    refuse(
      `${agent.name} works on a display of its own, not in the user's windows. ${AGENT_SETTINGS}`
    )
  }
  if (
    resolveComputerUseTarget(chat.computerUseTarget, agent?.computerUseTarget).kind === "remote"
  ) {
    throw new VoiceTaskRefusedError(
      "other-desktop",
      "This chat uses the desktop of another machine, and a desktop task from a call only works on this one."
    )
  }
}

/** The chosen window, or the list to choose one from, opened for the person. */
async function windowOfCall(): Promise<DesktopWindow> {
  const choice = useDesktopChoice.getState()
  if (choice.window && (await isWindowOpen(choice.window))) return choice.window
  const gone = choice.window
  if (gone) choice.choose(null)
  choice.ask()
  throw new VoiceTaskRefusedError(
    "no-window",
    `${
      gone
        ? `The window ${JSON.stringify(gone.appName)} that was chosen is closed.`
        : "The user has not chosen a window yet, and a desktop task works only in one they chose."
    } The list of windows is open in the Cognia window now. Ask the user to choose one there, and start the task again when they have.`
  )
}

async function assertNobodyElse(taskId?: string): Promise<void> {
  const other = await taskHoldingDesktop(taskId)
  if (!other) return
  throw new VoiceTaskRefusedError(
    "desktop-busy",
    `Another task uses the desktop: ${JSON.stringify(other.title)}. One works there at a time. The user can wait for it, or have it stopped.`
  )
}

/** What a desktop task of this chat starts with. Rejects when it cannot. */
export async function desktopTaskSettings(chat: ChatSession): Promise<DesktopTaskSettings> {
  await assertDesktopIsHere()
  const agent = chat.characterId
    ? await (await import("@/lib/db/characters")).resolveCharacterById(chat.characterId)
    : undefined
  assertAgentMay(chat, agent)
  const model = readDesktopTaskModel(speechSettingsView.get()?.liveVoice)
  if (!model && sessionRuntimeRef(chat).kind === "external") {
    throw new VoiceTaskRefusedError(
      "agent-needs-model",
      "The agent of this chat brings its own tools and cannot operate the desktop. The user can choose a model for desktop tasks in the live voice settings."
    )
  }
  await assertNobodyElse()
  const desktopWindow = await windowOfCall()
  if (!model) return { desktopWindow }
  return {
    desktopWindow,
    model: model.modelId,
    providerOverride: model.providerId,
    runtimeRef: builtinRuntimeRef(defaultEngineForProvider(model.providerId)),
    // Both belong to what the chat runs on.
    accountId: undefined,
    engineMode: undefined,
  }
}

/**
 * A desktop task goes on in its own window. When that has been closed, in the
 * one that is chosen now.
 */
export async function renewDesktopWindow(
  task: Pick<AgentTask, "id" | "conversationId">
): Promise<void> {
  const window = await windowOfTask(task)
  if (!window) return
  await assertDesktopIsHere()
  await assertNobodyElse(task.id)
  if (!(await isWindowOpen(window))) await giveTaskWindow(task.id, await windowOfCall())
}
