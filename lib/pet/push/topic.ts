// The topic the pet offers to watch: one the person's memories say they
// follow. The memories pass the redaction gate one by one, and what comes back
// is checked again before it is ever searched or shown.

import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import { hasNoLeakingPii } from "@cognia/redact"
import { resolvePromptAsync } from "@/lib/prompts/resolve"
import type { PetState } from "@cognia/plugin-contract/types/pet/index"
import { PET_TOPIC_PROMPT } from "./prompts"
import { normalizeTopic, topicStandingIn } from "./watch-list"

const MEMORY_LIMIT = 60

export interface FindTopicDeps {
  /** What the pet's Character may recall, newest first. */
  memories(session: ChatSession): Promise<string[]>
  complete(input: {
    session: ChatSession
    settings: AppSettings | null
    system: string
    user: string
  }): Promise<string | null>
}

export function parseTopic(raw: string): string | null {
  const start = raw.indexOf("{")
  const end = raw.lastIndexOf("}")
  if (start < 0 || end <= start) return null
  try {
    const { topic } = JSON.parse(raw.slice(start, end + 1)) as { topic?: unknown }
    return typeof topic === "string" ? normalizeTopic(topic) || null : null
  } catch {
    return null
  }
}

export async function findTopicToOffer(
  input: {
    session: ChatSession
    settings: AppSettings | null
    state: Pick<PetState, "watchList" | "declinedTopics">
  },
  deps: FindTopicDeps
): Promise<string | null> {
  const memories = (await deps.memories(input.session))
    .filter((memory) => memory.trim() && hasNoLeakingPii(memory))
    .slice(0, MEMORY_LIMIT)
  if (memories.length === 0) return null
  const { text: system } = await resolvePromptAsync(PET_TOPIC_PROMPT)
  const leaveOut = [
    ...input.state.watchList.map((entry) => entry.topic),
    ...input.state.declinedTopics,
  ].filter((topic) => hasNoLeakingPii(topic))
  const answer = await deps.complete({
    session: input.session,
    settings: input.settings,
    system,
    user: JSON.stringify({ memories, leaveOut }),
  })
  const topic = answer === null ? null : parseTopic(answer)
  if (!topic || !hasNoLeakingPii(topic)) return null
  return topicStandingIn(input.state, topic) === "open" ? topic : null
}
