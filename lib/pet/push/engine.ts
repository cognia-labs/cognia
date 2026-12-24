// When the pet speaks first (ADR-0273 §9). One engine runs in the main window
// while the pet is on. It is told of the person's activity, of a scheduled task
// that comes due and of the pet conversation falling idle, and looks on a slow
// tick; each time it sends at most one push, through the conversation's own
// send path. The person's turn comes first: a push never joins or queues
// behind one, it waits and is weighed again.
//
// Finding something to say takes a while (a search, a model). What was allowed
// when that began may not be when it ends, so every push is weighed once more
// right before it is sent, against the conversation it was prepared for. What
// the conversation did not take is kept and offered again without a second
// search, and it counts as told only once the pet's reply to it is there.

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
import { greetingAgenda, greetingSlotAt, type PetAgenda } from "./greeting"
import { ledgerAfterAttempt, ledgerAfterPush, ledgerToday, localDayKey } from "./ledger"
import {
  afterResearch,
  afterTold,
  RESEARCH_PER_DAY,
  topicStandingIn,
  unseenPages,
  WATCH_LIST_LIMIT,
  type WatchedPage,
} from "./watch-list"

const log = createLogger("pet")

/** Activity older than this says the person has gone. */
const PRESENT_MS = 5 * 60_000
/** A reminder that could not be given within this is no longer one. */
const REMINDER_TTL_MS = 60 * 60_000
/** A send the conversation turned down gets the same answer soon enough. */
const REMINDER_REFUSALS = 3
/** How often the pet may fail to answer the same push before it is let go. */
const REPLY_ATTEMPTS = 2
const NEWS_ITEMS = 5

export type PetPushSendOutcome = "accepted" | "busy" | "refused" | "unavailable"

export type PetPushSent =
  /** `replied` settles once the pet's turn ended: true when it said something. */
  | { outcome: "accepted"; replied: Promise<boolean> }
  | { outcome: Exclude<PetPushSendOutcome, "accepted"> }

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
  agenda(): Promise<PetAgenda>
  /** The name of a task to remind of, or null when it wants no reminder. */
  dueTask(taskId: string): Promise<string | null>
  /** Recent pages on `topic`, reaching back to `since` when that is longer ago. */
  search(topic: string, since: number | null): Promise<PetNewsItem[]>
  /** Those of `pages` that bring something the person was not told. */
  pickNews(
    conversationId: string,
    topic: PetWatchTopic,
    pages: PetNewsItem[]
  ): Promise<PetNewsItem[]>
  findTopic(conversationId: string, state: PetState): Promise<string | null>
  send(conversationId: string, text: string, marker: PetPushMarker): Promise<PetPushSent>
}

export interface PetPushEngine {
  /** The person did something. */
  activity(): void
  /** Look whether something is due. */
  tick(): Promise<void>
  /**
   * The scheduler began a task's planned run. `catchUp` marks a run it makes up
   * for: several missed times of one task are one reminder.
   */
  taskDue(taskId: string, options?: { catchUp?: boolean }): Promise<void>
  /** Nothing is sent from here on, whatever is still being prepared. */
  stop(): void
}

/** What a look at one source came to. */
type Look =
  /** The conversation took a push, or cannot take any now: the look is over. */
  | "over"
  /** Nothing from this source; the next one may have something. */
  | "nothing"

interface Reminder {
  taskId: string
  name: string
  at: number
  refusals: number
}

interface HeldBrief {
  topicId: string
  topic: string
  text: string
  pages: WatchedPage[]
  day: string
}

interface HeldOffer {
  /** Found in what this conversation's Character may recall: it is no other's. */
  conversationId: string
  topic: string
  text: string
}

export function createPetPushEngine(deps: PetPushDeps): PetPushEngine {
  let stopped = false
  let lastActivityAt: number | null = null
  const reminders: Reminder[] = []
  const remindedAt = new Map<string, number>()
  let heldBrief: HeldBrief | null = null
  let heldOffer: HeldOffer | null = null
  /** Sources whose accepted push the pet has not answered yet. */
  const unanswered = new Set<PetPushSource>()
  /** Pushes the pet failed to answer, by what they were about. */
  const failures = new Map<string, number>()

  const decide = (
    source: PetPushSource,
    outcome: "delivered" | "skipped" | "deferred" | "failed",
    reason?: PetPushRefusal | PetPushSendOutcome | "no-reply"
  ) => log.info("pet push", { source, outcome, ...(reason ? { reason } : {}) })

  const present = () => lastActivityAt !== null && deps.now() - lastActivityAt <= PRESENT_MS

  /** Weigh a source for `conversationId`. `null` says go. */
  const refusal = (
    source: PetPushSource,
    state: PetState,
    conversationId: string | null
  ): PetPushRefusal | null => {
    if (stopped || conversationId === null || deps.conversationId() !== conversationId) {
      return "no-pet"
    }
    const refused = petPushGate({
      source,
      settings: deps.settings(),
      state,
      now: deps.now(),
      timezone: deps.timezone(),
    })
    return refused ?? (deps.isBusy(conversationId) ? "busy" : null)
  }

  let sending: Promise<unknown> = Promise.resolve()
  /** Send `text`, one push at a time, if it still may be sent. */
  const give = (
    source: PetPushSource,
    conversationId: string,
    text: string,
    marker: PetPushMarker,
    wanted: (state: PetState) => boolean = () => true
  ): Promise<PetPushSent | { outcome: PetPushRefusal }> => {
    const attempt = sending.then(async () => {
      const state = await deps.readState()
      const refused = refusal(source, state, conversationId) ?? (wanted(state) ? null : "disabled")
      if (refused) {
        decide(source, refused === "busy" ? "deferred" : "skipped", refused)
        return { outcome: refused }
      }
      const sent = await deps.send(conversationId, text, marker)
      if (sent.outcome === "accepted") decide(source, "delivered")
      else decide(source, sent.outcome === "refused" ? "failed" : "deferred", sent.outcome)
      return sent
    })
    sending = attempt.catch(() => undefined)
    return attempt
  }

  /**
   * Account for a push the conversation took: the gap to the next one starts
   * now, and `told` is written once the pet has answered. One it failed to
   * answer goes to `again`, or to `givenUp` when that keeps happening.
   */
  const account = async (push: {
    source: PetPushSource
    /** What it is about, to count failures by. */
    about: string
    replied: Promise<boolean>
    told(state: PetState): PetState
    givenUp(state: PetState): PetState
    again?(): void
  }) => {
    const { source, about } = push
    const at = deps.now()
    unanswered.add(source)
    void push.replied
      .then(async (answered) => {
        if (answered) {
          failures.delete(about)
          await deps.updateState(push.told)
          return
        }
        decide(source, "failed", "no-reply")
        const failed = (failures.get(about) ?? 0) + 1
        if (failed < REPLY_ATTEMPTS) {
          failures.set(about, failed)
          push.again?.()
          return
        }
        failures.delete(about)
        await deps.updateState(push.givenUp)
      })
      .catch((error: unknown) => log.warn("pet push was not recorded", { error: messageOf(error) }))
      .finally(() => unanswered.delete(source))
    await deps.updateState((state) => ({
      ...state,
      pushLedger: ledgerAfterAttempt(state.pushLedger, at),
    }))
  }

  /** Give the waiting reminders; true once one was taken. */
  const remind = async (): Promise<boolean> => {
    for (const next of [...reminders]) {
      const drop = (reason: PetPushRefusal) => {
        reminders.splice(reminders.indexOf(next), 1)
        decide("reminder", "skipped", reason)
      }
      if (deps.now() - next.at > REMINDER_TTL_MS) {
        reminders.splice(reminders.indexOf(next), 1)
        continue
      }
      const conversationId = deps.conversationId()
      const refused = refusal("reminder", await deps.readState(), conversationId)
      if (refused === "busy") {
        decide("reminder", "deferred", refused)
        return false
      }
      if (refused || conversationId === null) {
        // Do not disturb and a switched-off source drop it: the moment is what
        // a reminder is for.
        drop(refused ?? "no-pet")
        continue
      }
      const text = await composeReminder(next.name)
      if (text === null) {
        drop("pii")
        continue
      }
      const sent = await give("reminder", conversationId, text, { kind: "reminder" })
      if (sent.outcome === "accepted") {
        reminders.splice(reminders.indexOf(next), 1)
        return true
      }
      if (sent.outcome === "busy" || sent.outcome === "unavailable") return false
      // Turned down for itself: the ones behind it still get their moment.
      next.refusals += 1
      if (sent.outcome !== "refused" || next.refusals >= REMINDER_REFUSALS) {
        reminders.splice(reminders.indexOf(next), 1)
      }
    }
    return false
  }

  const greet = async (state: PetState): Promise<Look> => {
    const now = deps.now()
    const slot = greetingSlotAt(now)
    // It greets somebody who turned up in this part of the day, not one last
    // seen just before it began.
    if (!slot || lastActivityAt === null || greetingSlotAt(lastActivityAt) !== slot)
      return "nothing"
    if (unanswered.has("greeting") || ledgerToday(state.pushLedger, now).greeted.includes(slot)) {
      return "nothing"
    }
    const conversationId = deps.conversationId()
    if (refusal("greeting", state, conversationId) || conversationId === null) return "nothing"
    const text = await composeGreeting(slot, greetingAgenda(slot, await deps.agenda(), now))
    const sent = await give("greeting", conversationId, text, {
      kind: slot === "morning" ? "greeting-morning" : "greeting-evening",
    })
    if (sent.outcome === "accepted") {
      const greeted = (current: PetState): PetState => ({
        ...current,
        pushLedger: ledgerAfterPush(current.pushLedger, { kind: "greeting", slot }, now),
      })
      await account({
        source: "greeting",
        about: `greeting:${slot}:${localDayKey(now)}`,
        replied: sent.replied,
        told: greeted,
        givenUp: greeted,
      })
    }
    return "over"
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

  /** Search one topic, once a day whatever comes of it. */
  const research = async (
    topic: PetWatchTopic,
    conversationId: string
  ): Promise<HeldBrief | null> => {
    const now = deps.now()
    const searched = () => deps.updateState((current) => afterResearch(current, topic.id, now))
    const skip = (reason: PetPushRefusal) => {
      decide("brief", "skipped", reason)
      return null
    }
    if (!hasNoLeakingPii(topic.topic)) {
      await searched()
      return skip("pii")
    }
    let found: PetNewsItem[]
    try {
      found = await deps.search(topic.topic, topic.lastResearchedAt)
    } catch (error) {
      log.warn("pet brief search failed", {
        error: error instanceof Error ? error.name : "unknown",
      })
      return null
    } finally {
      // A missing search provider would otherwise fail every minute.
      await searched()
    }
    const unseen = unseenPages(topic, found).slice(0, NEWS_ITEMS)
    if (unseen.length === 0) return skip("no-news")
    const news = await deps.pickNews(conversationId, topic, unseen)
    if (news.length === 0) {
      await deps.updateState((current) => afterTold(current, topic.id, unseen))
      return skip("no-news")
    }
    const text = await composeBrief(topic.topic, news)
    if (text === null) return skip("pii")
    return {
      topicId: topic.id,
      topic: topic.topic,
      text,
      pages: news.map(({ title, url }) => ({ title, url })),
      day: localDayKey(now),
    }
  }

  const brief = async (state: PetState): Promise<Look> => {
    if (unanswered.has("brief")) return "nothing"
    const watched = (held: HeldBrief, current: PetState) =>
      current.watchList.some((topic) => topic.id === held.topicId)
    if (heldBrief && (!watched(heldBrief, state) || heldBrief.day !== localDayKey(deps.now()))) {
      heldBrief = null
    }
    const conversationId = deps.conversationId()
    if (refusal("brief", state, conversationId) || conversationId === null) return "nothing"
    if (!heldBrief) {
      const topic = nextTopic(state)
      if (!topic) return "nothing"
      heldBrief = await research(topic, conversationId)
      if (!heldBrief) return "nothing"
    }
    const held = heldBrief
    const sent = await give(
      "brief",
      conversationId,
      held.text,
      { kind: "brief", topic: held.topic },
      (current) => watched(held, current)
    )
    if (sent.outcome === "accepted") {
      heldBrief = null
      const at = deps.now()
      await account({
        source: "brief",
        about: `brief:${held.topicId}`,
        replied: sent.replied,
        told: (current) => {
          const next = afterTold(current, held.topicId, held.pages)
          return { ...next, pushLedger: ledgerAfterPush(next.pushLedger, { kind: "brief" }, at) }
        },
        // The pages stay unseen: tomorrow's search may find them again.
        givenUp: (current) => current,
        again: () => (heldBrief ??= held),
      })
    }
    return "over"
  }

  const offer = async (state: PetState): Promise<Look> => {
    if (state.watchList.length >= WATCH_LIST_LIMIT || unanswered.has("offer")) return "nothing"
    const conversationId = deps.conversationId()
    if (refusal("offer", state, conversationId) || conversationId === null) return "nothing"
    const open = (current: PetState, topic: string) => topicStandingIn(current, topic) === "open"
    if (
      !heldOffer ||
      heldOffer.conversationId !== conversationId ||
      !open(state, heldOffer.topic)
    ) {
      heldOffer = null
      const topic = await deps.findTopic(conversationId, state)
      const text = topic === null ? null : await composeOffer(topic)
      if (topic === null || text === null) {
        // Looked and found nothing: that costs a model call, so not again soon.
        const at = deps.now()
        await deps.updateState((current) => ({
          ...current,
          pushLedger: { ...current.pushLedger, lastOfferAt: at },
        }))
        return "nothing"
      }
      heldOffer = { conversationId, topic, text }
    }
    const held = heldOffer
    const sent = await give(
      "offer",
      conversationId,
      held.text,
      { kind: "offer", topic: held.topic },
      (current) => open(current, held.topic)
    )
    if (sent.outcome === "accepted") {
      const at = deps.now()
      const offered = (current: PetState): PetState => ({
        ...current,
        pushLedger: ledgerAfterPush(current.pushLedger, { kind: "offer" }, at),
      })
      heldOffer = null
      await account({
        source: "offer",
        about: `offer:${held.topic}`,
        replied: sent.replied,
        told: offered,
        givenUp: offered,
        again: () => (heldOffer ??= held),
      })
    }
    return "over"
  }

  const guarded =
    <T>(run: () => Promise<T>, fallback: T) =>
    () =>
      run().catch((error: unknown) => {
        log.warn("pet push failed", { error: messageOf(error) })
        return fallback
      })

  // Reminders have a lane of their own: a slow search must not hold one up.
  let reminding: Promise<boolean> = Promise.resolve(false)
  const giveReminders = () => (reminding = reminding.then(guarded(remind, false)))

  const look = async (reminded: Promise<boolean>) => {
    if (await reminded) return
    if (stopped || !present()) return
    const state = await deps.readState()
    if ((await greet(state)) === "over") return
    if ((await brief(state)) === "over") return
    await offer(state)
  }

  let looking: Promise<void> = Promise.resolve()
  let waiting: Promise<void> | null = null
  /**
   * One look at a time, so two causes never push twice, and at most one behind
   * it: whatever happened during a look, the next one sees all of it.
   */
  const tick = (): Promise<void> => {
    const reminded = giveReminders()
    if (waiting) return waiting
    const next = looking.then(() => {
      waiting = null
      return guarded(() => look(reminded), undefined)()
    })
    waiting = next
    looking = next
    return next
  }

  return {
    activity() {
      // Somebody who was here at 16:59 and again at 17:00 only now turns up in
      // the evening, so a new part of the day looks as well.
      const now = deps.now()
      const fresh = !present() || greetingSlotAt(lastActivityAt!) !== greetingSlotAt(now)
      lastActivityAt = now
      if (fresh) void tick()
    },
    tick,
    async taskDue(taskId, options = {}) {
      const now = deps.now()
      if (reminders.some((waitingOne) => waitingOne.taskId === taskId)) return
      const last = remindedAt.get(taskId)
      if (options.catchUp && last !== undefined && now - last < REMINDER_TTL_MS) return
      let name: string | null
      try {
        name = await deps.dueTask(taskId)
      } catch (error) {
        log.warn("pet could not read the task that is due", { error: messageOf(error) })
        return
      }
      if (name === null || stopped) return
      remindedAt.set(taskId, now)
      reminders.push({ taskId, name, at: now, refusals: 0 })
      await giveReminders()
    },
    stop() {
      stopped = true
      reminders.length = 0
    },
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
