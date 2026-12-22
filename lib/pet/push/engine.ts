// When the pet speaks first (ADR-0273 §9). One engine runs in the main window
// while the pet is on. It is told of the person's activity, of a scheduled task
// that came due and of the pet conversation falling idle, and looks on a slow
// tick; each time it sends at most one push, through the conversation's own
// send path. The person's turn comes first: a push never joins or queues
// behind one, it waits and is weighed again.

import { hasNoLeakingPii } from "@cognia/redact"
import { createLogger } from "@cognia/logging"
import type { PetPushMarker } from "@/types/pet/push"
import type {
  PetPushSettings,
  PetState,
  PetWatchTopic,
} from "@cognia/plugin-contract/types/pet/index"

import {
  composeBrief,
  composeGreeting,
  composeOffer,
  composeReminder,
  type PetNewsItem,
} from "./compose"
import { petPushGate, type PetPushRefusal, type PetPushSource } from "./gate"
import { greetingAgenda, greetingSlotAt, type PetAgendaTask } from "./greeting"
import { ledgerAfterPush, ledgerToday, localDayKey } from "./ledger"
import { afterResearch, WATCH_LIST_LIMIT } from "./watch-list"

const log = createLogger("pet")

/** Activity older than this says the person has gone. */
const PRESENT_MS = 5 * 60_000
export const RESEARCH_PER_DAY = 5
/** A reminder that could not be given within this is no longer one. */
const REMINDER_TTL_MS = 60 * 60_000
const NEWS_ITEMS = 5

export type PetPushSendOutcome = "accepted" | "busy" | "refused" | "unavailable"

export interface PetPushDeps {
  now(): number
  timezone(): string
  settings(): PetPushSettings
  readState(): Promise<PetState>
  updateState(change: (state: PetState) => PetState): Promise<unknown>
  /** The pet conversation, or null when there is no pet to speak. */
  conversationId(): string | null
  /** A turn runs in it, or waits on the person. */
  isBusy(conversationId: string): boolean
  agenda(): Promise<PetAgendaTask[]>
  /** The name of a task to remind of, or null when it wants no reminder. */
  dueTask(taskId: string): Promise<string | null>
  search(topic: string): Promise<PetNewsItem[]>
  findTopic(conversationId: string, state: PetState): Promise<string | null>
  send(conversationId: string, text: string, marker: PetPushMarker): Promise<PetPushSendOutcome>
}

export interface PetPushEngine {
  /** The person did something. */
  activity(): void
  /** Look whether something is due. */
  tick(): Promise<void>
  taskDue(taskId: string): Promise<void>
}

export function createPetPushEngine(deps: PetPushDeps): PetPushEngine {
  let lastActivityAt: number | null = null
  const reminders: { name: string; at: number }[] = []
  let running: Promise<void> = Promise.resolve()

  const decide = (
    source: PetPushSource,
    outcome: "delivered" | "skipped" | "deferred" | "failed",
    reason?: PetPushRefusal | PetPushSendOutcome
  ) => log.info("pet push", { source, outcome, ...(reason ? { reason } : {}) })

  const present = () => lastActivityAt !== null && deps.now() - lastActivityAt <= PRESENT_MS

  /** Send `text`; true once the conversation took it. */
  const deliver = async (
    source: PetPushSource,
    text: string,
    marker: PetPushMarker
  ): Promise<boolean> => {
    const conversationId = deps.conversationId()
    if (conversationId === null) return false
    const outcome = await deps.send(conversationId, text, marker)
    if (outcome === "accepted") decide(source, "delivered")
    else decide(source, outcome === "busy" ? "deferred" : "failed", outcome)
    return outcome === "accepted"
  }

  /** Weigh a source. `null` says go; refusals of a routine look are not logged. */
  const refusal = (source: PetPushSource, state: PetState): PetPushRefusal | null => {
    const conversationId = deps.conversationId()
    if (conversationId === null) return "no-pet"
    const refused = petPushGate({
      source,
      settings: deps.settings(),
      state,
      now: deps.now(),
      timezone: deps.timezone(),
    })
    return refused ?? (deps.isBusy(conversationId) ? "busy" : null)
  }

  const remind = async (state: PetState): Promise<boolean> => {
    while (reminders.length > 0 && deps.now() - reminders[0]!.at > REMINDER_TTL_MS) {
      reminders.shift()
    }
    const next = reminders[0]
    if (!next) return false
    const refused = refusal("reminder", state)
    if (refused === "busy") {
      decide("reminder", "deferred", refused)
      return false
    }
    if (refused) {
      // Do not disturb and a switched-off source drop it: the moment is what
      // a reminder is for.
      reminders.shift()
      decide("reminder", "skipped", refused)
      return false
    }
    const text = await composeReminder(next.name)
    if (text === null) {
      reminders.shift()
      decide("reminder", "skipped", "pii")
      return false
    }
    if (!(await deliver("reminder", text, { kind: "reminder" }))) return false
    reminders.splice(reminders.indexOf(next), 1)
    return true
  }

  const greet = async (state: PetState): Promise<boolean> => {
    const now = deps.now()
    const slot = greetingSlotAt(now)
    if (!slot || ledgerToday(state.pushLedger, now).greeted.includes(slot)) return false
    if (refusal("greeting", state)) return false
    const agenda = greetingAgenda(slot, await deps.agenda(), now)
    const sent = await deliver("greeting", await composeGreeting(slot, agenda), {
      kind: slot === "morning" ? "greeting-morning" : "greeting-evening",
    })
    if (sent) {
      await deps.updateState((current) => ({
        ...current,
        pushLedger: ledgerAfterPush(current.pushLedger, { kind: "greeting", slot }, now),
      }))
    }
    return sent
  }

  const nextTopic = (state: PetState): PetWatchTopic | null => {
    const today = localDayKey(deps.now())
    const searchedToday = (topic: PetWatchTopic) =>
      topic.lastResearchedAt !== null && localDayKey(topic.lastResearchedAt) === today
    if (state.watchList.filter(searchedToday).length >= RESEARCH_PER_DAY) return null
    return (
      state.watchList
        .filter((topic) => !searchedToday(topic))
        .sort((a, b) => (a.lastResearchedAt ?? 0) - (b.lastResearchedAt ?? 0))[0] ?? null
    )
  }

  const brief = async (state: PetState): Promise<boolean> => {
    const topic = nextTopic(state)
    if (!topic || refusal("brief", state)) return false
    const now = deps.now()
    const searched = (urls: readonly string[], sent: boolean) =>
      deps.updateState((current) => {
        const next = afterResearch(current, topic.id, urls, now)
        return sent
          ? { ...next, pushLedger: ledgerAfterPush(next.pushLedger, { kind: "brief" }, now) }
          : next
      })
    if (!hasNoLeakingPii(topic.topic)) {
      await searched([], false)
      decide("brief", "skipped", "pii")
      return false
    }
    let found: PetNewsItem[]
    try {
      found = await deps.search(topic.topic)
    } catch (error) {
      // Not again today: a missing search provider would fail every minute.
      await searched([], false)
      log.warn("pet brief search failed", {
        error: error instanceof Error ? error.name : "unknown",
      })
      return false
    }
    const news = found.filter((item) => !topic.seenUrls.includes(item.url)).slice(0, NEWS_ITEMS)
    if (news.length === 0) {
      await searched([], false)
      decide("brief", "skipped", "no-news")
      return false
    }
    const text = await composeBrief(topic.topic, news)
    if (text === null) {
      await searched([], false)
      decide("brief", "skipped", "pii")
      return false
    }
    // Refused by a turn that began meanwhile, it is searched again later: what
    // the person was not told stays unseen.
    if (!(await deliver("brief", text, { kind: "brief", topic: topic.topic }))) return false
    await searched(
      news.map((item) => item.url),
      true
    )
    return true
  }

  const offer = async (state: PetState): Promise<boolean> => {
    if (state.watchList.length >= WATCH_LIST_LIMIT || refusal("offer", state)) return false
    const conversationId = deps.conversationId()!
    const now = deps.now()
    const topic = await deps.findTopic(conversationId, state)
    const text = topic === null ? null : await composeOffer(topic)
    if (topic === null || text === null) {
      // Looked and found nothing: that costs a model call, so not again soon.
      await deps.updateState((current) => ({
        ...current,
        pushLedger: { ...current.pushLedger, lastOfferAt: now },
      }))
      return false
    }
    if (!(await deliver("offer", text, { kind: "offer", topic }))) return false
    await deps.updateState((current) => ({
      ...current,
      pushLedger: ledgerAfterPush(current.pushLedger, { kind: "offer" }, now),
    }))
    return true
  }

  const look = async () => {
    if (reminders.length === 0 && !present()) return
    const state = await deps.readState()
    if (await remind(state)) return
    if (!present()) return
    if (await greet(state)) return
    if (await brief(state)) return
    await offer(state)
  }

  /** One look at a time, so two causes never push twice. */
  const tick = () => {
    running = running.then(look).catch((error: unknown) => {
      log.warn("pet push failed", { error: error instanceof Error ? error.message : String(error) })
    })
    return running
  }

  return {
    activity() {
      const wasAway = !present()
      lastActivityAt = deps.now()
      if (wasAway) void tick()
    },
    tick,
    async taskDue(taskId) {
      const name = await deps.dueTask(taskId)
      if (name === null) return
      reminders.push({ name, at: deps.now() })
      await tick()
    },
  }
}
