// The topics the pet watches (ADR-0273 §9, `petState.watchList`). Only the
// person puts one here: by adding it in Settings → Pet → Pushes, or by taking
// the pet up on an offer.

import { getPetState, updatePetState } from "@/lib/db/pet"
import type { PetTopicStanding } from "@/types/pet/push"
import type { PetState, PetWatchTopic } from "@cognia/plugin-contract/types/pet/index"

export const WATCH_LIST_LIMIT = 20
export const TOPIC_MAX_CHARS = 120
const SEEN_LIMIT = 50
const DECLINED_LIMIT = 100

/** One spelling per topic: trimmed, single spaces, bounded. */
export function normalizeTopic(topic: string): string {
  return topic.replace(/\s+/g, " ").trim().slice(0, TOPIC_MAX_CHARS).trim()
}

const sameTopic = (a: string, b: string) =>
  normalizeTopic(a).toLocaleLowerCase() === normalizeTopic(b).toLocaleLowerCase()

export function topicStandingIn(
  state: Pick<PetState, "watchList" | "declinedTopics">,
  topic: string
): PetTopicStanding {
  if (state.watchList.some((entry) => sameTopic(entry.topic, topic))) return "watching"
  return state.declinedTopics.some((entry) => sameTopic(entry, topic)) ? "declined" : "open"
}

export async function topicStanding(topic: string): Promise<PetTopicStanding> {
  return topicStandingIn(await getPetState(), topic)
}

export type AddTopicResult = "added" | "exists" | "full" | "empty"

export async function addWatchTopic(raw: string, now = Date.now()): Promise<AddTopicResult> {
  const topic = normalizeTopic(raw)
  if (!topic) return "empty"
  let result: AddTopicResult = "added"
  await updatePetState((state) => {
    if (topicStandingIn(state, topic) === "watching") {
      result = "exists"
      return state
    }
    if (state.watchList.length >= WATCH_LIST_LIMIT) {
      result = "full"
      return state
    }
    result = "added"
    const entry: PetWatchTopic = {
      id: crypto.randomUUID(),
      topic,
      addedAt: now,
      lastResearchedAt: null,
      seenUrls: [],
    }
    return {
      ...state,
      watchList: [...state.watchList, entry],
      // Asking for it later takes back a no.
      declinedTopics: state.declinedTopics.filter((declined) => !sameTopic(declined, topic)),
    }
  }, now)
  return result
}

export async function removeWatchTopic(id: string): Promise<void> {
  await updatePetState((state) => {
    const watchList = state.watchList.filter((entry) => entry.id !== id)
    return watchList.length === state.watchList.length ? state : { ...state, watchList }
  })
}

/** The person's answer to the pet's offer. */
export async function answerTopicOffer(topic: string, watch: boolean): Promise<PetTopicStanding> {
  if (watch) await addWatchTopic(topic)
  else {
    await updatePetState((state) =>
      topicStandingIn(state, topic) === "open"
        ? {
            ...state,
            declinedTopics: [...state.declinedTopics, normalizeTopic(topic)].slice(-DECLINED_LIMIT),
          }
        : state
    )
  }
  return topicStanding(topic)
}

/** The state after `topicId` was searched, with `urls` now known to the person. */
export function afterResearch(
  state: PetState,
  topicId: string,
  urls: readonly string[],
  now: number
): PetState {
  return {
    ...state,
    watchList: state.watchList.map((entry) =>
      entry.id === topicId
        ? {
            ...entry,
            lastResearchedAt: now,
            seenUrls: [
              ...entry.seenUrls,
              ...urls.filter((url) => !entry.seenUrls.includes(url)),
            ].slice(-SEEN_LIMIT),
          }
        : entry
    ),
  }
}
