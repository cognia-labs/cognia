// The push engine over the real app: the main window's settings, database,
// search and chat runtime (ADR-0273 §9).

import {
  AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
  type AgentCapabilityGrantV1,
} from "@cognia/agent-config-types/agent-capability-grant"
import { submitUnattendedChatTurn } from "@/hooks/chat/chat-send-bridge"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import { agentModelTarget } from "@cognia/agent-config-types/agent-models"
import { chatTurnOutcomeOf } from "@/lib/chat/continuation"
import { petPushMetadata, readPetPush } from "@/lib/chat/pet-turns"
import { resolveCharacterById } from "@/lib/db/characters"
import { getPetState, updatePetState } from "@/lib/db/pet"
import { getSession } from "@/lib/db/sessions"
import { petSettingsView } from "@/lib/pet/settings"
import { readTopic } from "@/lib/runtime/topics"
import { useChatStore } from "@/stores/chat/chat-store"
import { DEFAULT_PET_PUSH } from "@cognia/plugin-contract/types/pet/index"

import type { PetPushDeps } from "./engine"
import { pickNewPages } from "./news"
import { findTopicToOffer } from "./topic"

const WEEK_MS = 7 * 24 * 60 * 60_000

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

/** One small answer on the conversation's own utility model, or null without one. */
async function complete(input: {
  session: ChatSession
  settings: AppSettings | null
  system: string
  user: string
  featureId: string
  label: string
}): Promise<string | null> {
  const { buildAgentBackedLlmClient } = await import("@/lib/ai/generation/agent-backed-client")
  const client = await buildAgentBackedLlmClient({
    session: input.session,
    appSettings: input.settings,
    featureId: input.featureId,
    label: input.label,
  })
  return client ? client.complete(input.user, { system: input.system }) : null
}

/**
 * Settles once the turn of the push just sent has ended: false when it failed,
 * so the person was told nothing. The send stamps how a turn ended on the row
 * that started it. A row that is gone (the conversation was cleared or closed)
 * can say no more, and nothing should be sent again for it.
 */
function repliedTo(conversationId: string): Promise<boolean> {
  const messages = () => useChatStore.getState().sessions[conversationId]?.messages ?? []
  const rowId = messages().findLast((message) => readPetPush(message.metadata) !== null)?.id
  if (rowId === undefined) return Promise.resolve(true)
  return new Promise((resolve) => {
    let stop: (() => void) | null = null
    let settled = false
    const check = () => {
      if (settled) return
      const row = messages().find((message) => message.id === rowId)
      const state = row ? (chatTurnOutcomeOf(row.metadata)?.state ?? "running") : "completed"
      if (state === "running") return
      settled = true
      stop?.()
      resolve(state !== "failed")
    }
    stop = useChatStore.subscribe(check)
    check()
    if (settled) stop()
  })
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
    const midnight = new Date()
    midnight.setHours(0, 0, 0, 0)
    // Every task, not only the active ones: a one-time task is over once it ran.
    const [tasks, runs] = await Promise.all([
      schedulerDb.getAllTasks(),
      schedulerDb.getExecutionsSinceMatching(() => true, midnight.toISOString()),
    ])
    const own = new Map(
      tasks.filter((task) => !isMaintenanceTask(task)).map((task) => [task.id, task])
    )
    return {
      planned: [...own.values()].flatMap((task) =>
        task.status === "active" && task.nextRunAt
          ? [{ name: task.name, at: task.nextRunAt.getTime() }]
          : []
      ),
      ran: runs
        .filter(
          (run) => own.has(run.taskId) && (run.status === "completed" || run.status === "failed")
        )
        .map((run) => ({
          name: own.get(run.taskId)!.name,
          at: (run.completedAt ?? run.startedAt).getTime(),
          ok: run.status === "completed",
        }))
        .sort((a, b) => a.at - b.at),
      // The activity tray is followed in React; `usePetPushes` fills this in.
      waiting: [],
    }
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
  async search(topic, since) {
    const { searchWithAppSettings } = await import("@/lib/search/configured-search")
    const { results } = await searchWithAppSettings(topic, {
      // A long watch list comes round to a topic less than once a week.
      options: {
        maxResults: 10,
        recency: since !== null && Date.now() - since > WEEK_MS ? "month" : "week",
      },
      useCache: false,
    })
    return results.map(({ title, url, content }) => ({ title, url, content }))
  },
  async pickNews(conversationId, topic, pages) {
    const session = await getSession(conversationId)
    if (!session) return []
    return pickNewPages(
      { session, settings: petSettingsView.get(), topic, pages },
      {
        complete: (input) =>
          complete({ ...input, featureId: "pet-watch-news", label: "Pet watch news" }),
      }
    )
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
        complete: (input) =>
          complete({ ...input, featureId: "pet-watch-topic", label: "Pet watch topic" }),
      }
    )
  },
  async send(conversationId, text, marker) {
    const session = await getSession(conversationId)
    const character = session?.characterId
      ? await resolveCharacterById(session.characterId)
      : undefined
    const utility = agentModelTarget("utility", character)
    const outcome = await submitUnattendedChatTurn(conversationId, text, "pet", {
      legKind: "pet",
      capabilityGrants: [PET_PUSH_GRANT],
      metadata: petPushMetadata(marker),
      // The Character's cheap model when it names one, else its usual model.
      ...(utility.model
        ? { modelOverride: { modelId: utility.model, providerId: utility.providerId } }
        : {}),
    })
    return outcome === "accepted" ? { outcome, replied: repliedTo(conversationId) } : { outcome }
  },
}
