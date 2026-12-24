// The topics the pet watches (ADR-0273 §9, `petState.watchList`). Only the
// person puts one here: by adding it in Settings → Pet → Pushes, or by taking
// the pet up on an offer.

import { getPetState, updatePetState } from "@/lib/db/pet"
import type { PetTopicStanding } from "@/types/pet/push"
import type { PetState, PetWatchTopic } from "@cognia/plugin-contract/types/pet/index"

export const WATCH_LIST_LIMIT = 20
/** Topics searched a day, the one left longest first. */
export const RESEARCH_PER_DAY = 5
export const TOPIC_MAX_CHARS = 120
const SEEN_LIMIT = 50
const DECLINED_LIMIT = 100

/** One spelling per topic: trimmed, single spaces, bounded. */
export function normalizeTopic(topic: string): string {
  return topic.replace(/\s+/g, " ").trim().slice(0, TOPIC_MAX_CHARS).trim()
}

const sameTopic = (a: string, b: string) =>
  normalizeTopic(a).toLocaleLowerCase() === normalizeTopic(b).toLocaleLowerCase()

/** What the person said about `topic`, whether or not the list has room for it. */
export function topicStandingIn(
  state: Pick<PetState, "watchList" | "declinedTopics">,
  topic: string
): Exclude<PetTopicStanding, "full"> {
  if (state.watchList.some((entry) => sameTopic(entry.topic, topic))) return "watching"
  return state.declinedTopics.some((entry) => sameTopic(entry, topic)) ? "declined" : "open"
}

export async function topicStanding(topic: string): Promise<PetTopicStanding> {
  const state = await getPetState()
  const standing = topicStandingIn(state, topic)
  return standing === "open" && state.watchList.length >= WATCH_LIST_LIMIT ? "full" : standing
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

/** The little of a search result the watch list remembers. */
export interface WatchedPage {
  title: string
  url: string
}

/** Query fields that say where a click came from, not which page it is. */
const TRACKING_FIELD = /^(utm_.*|gclid|fbclid|msclkid|yclid|igshid|mc_[ce]id|spm|ref_src)$/i
/** A shorter title ("Home", "News") names no story. */
const TITLE_MIN_CHARS = 8

/** One spelling per page: no scheme, `www.`, tracking fields, fragment or trailing slash. */
export function pageKey(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url.trim()
  }
  const query = [...parsed.searchParams]
    .filter(([name]) => !TRACKING_FIELD.test(name))
    .map(([name, value]) => `${name}=${value}`)
    .sort()
    .join("&")
  const host = parsed.host.replace(/^www\./, "")
  return `${host}${parsed.pathname.replace(/\/+$/, "")}${query ? `?${query}` : ""}`
}

/** A headline without the site it ran on, or "" when it is too short to tell a story by. */
export function titleKey(title: string): string {
  const headline = title.replace(/\s+[|–—-]\s+[^|–—-]{1,40}$/, "")
  const key = headline
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
  return key.length < TITLE_MIN_CHARS ? "" : key
}

/** Those of `pages` that are not known yet, each story once. */
export function unseenPages<T extends WatchedPage>(topic: PetWatchTopic, pages: readonly T[]): T[] {
  const urls = new Set(topic.seenUrls.map(pageKey))
  const titles = new Set(topic.seenTitles)
  return pages.filter((page) => {
    const url = pageKey(page.url)
    const title = titleKey(page.title)
    if (urls.has(url) || (title && titles.has(title))) return false
    urls.add(url)
    if (title) titles.add(title)
    return true
  })
}

const withTopic = (
  state: PetState,
  topicId: string,
  change: (topic: PetWatchTopic) => PetWatchTopic
): PetState => ({
  ...state,
  watchList: state.watchList.map((entry) => (entry.id === topicId ? change(entry) : entry)),
})

/** The state after `topicId` was searched, whatever came of it. */
export function afterResearch(state: PetState, topicId: string, now: number): PetState {
  return withTopic(state, topicId, (topic) => ({ ...topic, lastResearchedAt: now }))
}

/** The state once `pages` are nothing new to the person any more. */
export function afterTold(
  state: PetState,
  topicId: string,
  pages: readonly WatchedPage[]
): PetState {
  const newest = (known: readonly string[], added: readonly string[]) =>
    [...new Set([...known, ...added.filter(Boolean)])].slice(-SEEN_LIMIT)
  return withTopic(state, topicId, (topic) => ({
    ...topic,
    seenUrls: newest(
      topic.seenUrls,
      pages.map((page) => page.url)
    ),
    seenTitles: newest(
      topic.seenTitles ?? [],
      pages.map((page) => titleKey(page.title))
    ),
  }))
}
