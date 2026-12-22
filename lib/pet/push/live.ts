// The push engine over the real app: the main window's settings, database,
// search and chat runtime (ADR-0273 §9).

import {
  AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
  type AgentCapabilityGrantV1,
} from "@cognia/agent-config-types/agent-capability-grant"
import { submitUnattendedChatTurn } from "@/hooks/chat/chat-send-bridge"
import { petPushMetadata } from "@/lib/chat/pet-turns"
import { resolveCharacterById } from "@/lib/db/characters"
import { getPetState, updatePetState } from "@/lib/db/pet"
import { getSession } from "@/lib/db/sessions"
import { petSettingsView } from "@/lib/pet/settings"
import { readTopic } from "@/lib/runtime/topics"
import { useChatStore } from "@/stores/chat/chat-store"
import { DEFAULT_PET_PUSH } from "@cognia/plugin-contract/types/pet/index"

import type { PetPushDeps } from "./engine"
import { findTopicToOffer } from "./topic"

/**
 * The pet speaking first has no tools, servers, skills or helpers: nobody may
 * be there to approve anything, and what it reads (a page, a task's name) must
 * not be able to make it act.
 */
export const PET_PUSH_GRANT: AgentCapabilityGrantV1 = {
  schemaVersion: AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
  source: { kind: "automation", id: "pet-push" },
  maxTurns: 1,
  tools: { restrictTo: [] },
  mcpServers: { only: [] },
  skills: { only: [] },
  subagents: { only: [] },
}

export const petPushDeps: PetPushDeps = {
  now: () => Date.now(),
  timezone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  settings: () => petSettingsView.get()?.petSettings?.push ?? DEFAULT_PET_PUSH,
  readState: getPetState,
  updateState: updatePetState,
  conversationId: () => readTopic("pet.conversation")?.conversationId ?? null,
  isBusy(conversationId) {
    const status = useChatStore.getState().sessions[conversationId]?.status
    return status === "streaming" || status === "awaiting_approval"
  },
  async agenda() {
    const [{ schedulerDb }, { isMaintenanceTask }] = await Promise.all([
      import("@/lib/scheduler/scheduler-db"),
      import("@/lib/scheduler/maintenance-tasks"),
    ])
    const tasks = await schedulerDb.getTasksByStatus("active")
    return tasks
      .filter((task) => !isMaintenanceTask(task))
      .map((task) => ({
        name: task.name,
        nextRunAt: task.nextRunAt?.getTime() ?? null,
        lastRunAt: task.lastRunAt?.getTime() ?? null,
      }))
  },
  async dueTask(taskId) {
    const [{ schedulerDb }, { isMaintenanceTask }] = await Promise.all([
      import("@/lib/scheduler/scheduler-db"),
      import("@/lib/scheduler/maintenance-tasks"),
    ])
    const task = await schedulerDb.getTask(taskId)
    if (!task) return null
    // The task's own "Remind when due" switch; the app's housekeeping reminds
    // only when somebody turned it on.
    const wanted = task.notification?.dueReminder ?? !isMaintenanceTask(task)
    return wanted ? task.name : null
  },
  async search(topic) {
    const { searchWithAppSettings } = await import("@/lib/search/configured-search")
    const { results } = await searchWithAppSettings(topic, {
      options: { maxResults: 10, recency: "week" },
      useCache: false,
    })
    return results.map(({ title, url, content }) => ({ title, url, content }))
  },
  async findTopic(conversationId, state) {
    const session = await getSession(conversationId)
    if (!session) return null
    return findTopicToOffer(
      { session, settings: petSettingsView.get(), state },
      {
        async memories({ id }) {
          const [{ listMemoriesExternal }, { localUserCaller }] = await Promise.all([
            import("@/lib/memory/api/read-memory"),
            import("@/lib/memory/api/caller"),
          ])
          // Read as the pet: what its Character may not recall it may not use.
          const read = await listMemoriesExternal(
            { limit: 200 },
            {
              ...localUserCaller(),
              sessionId: id,
              ...(session.characterId ? { policyCharacterId: session.characterId } : {}),
            }
          )
          return read.ok ? read.memories.map((memory) => memory.text) : []
        },
        async complete({ session: owner, settings, system, user }) {
          const { buildAgentBackedLlmClient } =
            await import("@/lib/ai/generation/agent-backed-client")
          const client = await buildAgentBackedLlmClient({
            session: owner,
            appSettings: settings,
            featureId: "pet-watch-topic",
            label: "Pet watch topic",
          })
          return client ? client.complete(user, { system }) : null
        },
      }
    )
  },
  async send(conversationId, text, marker) {
    const session = await getSession(conversationId)
    const character = session?.characterId
      ? await resolveCharacterById(session.characterId)
      : undefined
    const utility = character?.modelRouting?.utility?.trim()
    return submitUnattendedChatTurn(conversationId, text, "pet", {
      legKind: "pet",
      capabilityGrants: [PET_PUSH_GRANT],
      metadata: petPushMetadata(marker),
      // The Character's cheap model when it names one, else its usual model.
      ...(utility ? { modelOverride: { modelId: utility } } : {}),
    })
  },
}
