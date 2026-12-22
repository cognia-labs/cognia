import {
  defineSyncDriver,
  syncCursorInvalid,
  syncRateLimited,
  type PluginContext,
} from "@cognia/plugin-sdk"

import { FeishuApiError } from "./api"
import { calendarAccessCode, calendarConnection, connectedCalendarClient } from "./connection"

export type CalendarSyncHost = {
  auth: PluginContext["auth"]
  sync: PluginContext["sync"]
  storage: Pick<PluginContext["storage"], "get" | "set">
  integrations: Pick<
    PluginContext["integrations"],
    | "authenticatedRequest"
    | "publishEvent"
    | "listAccounts"
    | "listSubscriptions"
    | "checkAccountHealth"
  >
}

type PendingDelivery = { previous?: string; target?: string; nonce?: string }

interface SyncState {
  version: 2
  fingerprints: Record<string, string>
  pending?: Record<string, PendingDelivery>
}

/** One event's move to a new fingerprint. `kind` is absent when nobody is told. */
interface Transition {
  eventId: string
  event: Record<string, unknown>
  kind?: "created" | "updated" | "deleted"
  previous?: string
  fingerprint: string
}

/**
 * Events settled by one pair of checkpoint writes. A tombstone run can cover a
 * whole calendar, and its write-ahead entries share the 5 MB plugin quota.
 */
const SETTLE_BATCH_SIZE = 500

export interface CalendarSyncResult {
  accountId: string
  calendarId: string
  mode: "full" | "incremental"
  pages: number
  published: number
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Feishu calendar synchronization cancelled")
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

async function hash(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

async function digest(value: unknown): Promise<string> {
  return hash(canonical(value))
}

/** Fingerprints remain plugin-owned; Host cursors and generations survive retries. */
export function createCalendarSync(host: CalendarSyncHost, lifecycleSignal?: AbortSignal) {
  /**
   * One transport per account/calendar, shared by every caller that asks while
   * it runs. The transport follows only the plugin lifecycle and its own
   * controller: a caller that leaves stops waiting without cancelling the
   * others, and the transport is cancelled once no caller is left.
   */
  const running = new Map<
    string,
    {
      promise: Promise<CalendarSyncResult>
      settled: Promise<void>
      controller: AbortController
      callers: number
    }
  >()
  const registrations = new Map<string, { dispose(): void }>()
  const withLifecycle = (signal?: AbortSignal) =>
    lifecycleSignal
      ? signal
        ? AbortSignal.any([lifecycleSignal, signal])
        : lifecycleSignal
      : signal
  lifecycleSignal?.addEventListener(
    "abort",
    () => {
      for (const registration of registrations.values()) registration.dispose()
      registrations.clear()
    },
    { once: true }
  )

  async function scan(
    integrationAccountId: string,
    calendarId: string,
    signal?: AbortSignal
  ): Promise<CalendarSyncResult> {
    checkAbort(signal)
    if (!integrationAccountId || !calendarId)
      throw new Error("An account and calendar are required")
    const storageKey = `calendar-sync:${JSON.stringify([integrationAccountId, calendarId])}`
    const targetKey = `calendar:${await hash(JSON.stringify([integrationAccountId, calendarId]))}`
    const connection = await calendarConnection(host, integrationAccountId)
    checkAbort(signal)
    let published = 0
    let failure: unknown
    const state = async (): Promise<SyncState> => {
      const stored = await host.storage.get<SyncState>(storageKey)
      if (!stored || stored.version !== 2) return { version: 2, fingerprints: {} }
      if (!stored.fingerprints || typeof stored.fingerprints !== "object")
        throw new Error("Unsupported Feishu calendar sync checkpoint")
      return stored
    }
    // ctx.storage logs and swallows some browser write failures (quota), so a
    // write-ahead entry or fingerprint counts only once it reads back.
    const save = async (value: SyncState, abort: AbortSignal) => {
      abort.throwIfAborted()
      await host.storage.set(storageKey, value)
      const stored = await host.storage.get<SyncState>(storageKey)
      // Compare the JSON form: storage drops undefined fields.
      if (canonical(stored) !== canonical(JSON.parse(JSON.stringify(value)))) {
        throw Object.assign(new Error("Feishu calendar checkpoint could not be saved"), {
          name: "CalendarCheckpointUnavailable",
        })
      }
      abort.throwIfAborted()
    }
    const deliveryId = async (
      { eventId, kind, previous, fingerprint }: Transition,
      nonce: string | undefined
    ) => {
      const identity = [integrationAccountId, calendarId, eventId, kind!, previous ?? ""]
      if (kind !== "deleted") identity.push(fingerprint)
      if (nonce) identity.push(nonce)
      return `feishu-calendar:${await digest(identity)}`
    }
    const publish = async (transition: Transition, id: string, abort: AbortSignal) => {
      abort.throwIfAborted()
      const { eventId, event, kind } = transition
      const timestamp = new Date().toISOString()
      const { inserted } = await host.integrations.publishEvent({
        schemaVersion: 1,
        id,
        pluginId: "feishu-calendar",
        integrationId: "feishu-calendar",
        accountId: integrationAccountId,
        deliveryId: id,
        eventType: `calendar.event.${kind}`,
        resource: { kind: "calendar", id: calendarId },
        occurredAt: timestamp,
        receivedAt: timestamp,
        payload: {
          calendarId,
          threadKey: JSON.stringify([calendarId, eventId]),
          event,
          title: typeof event.summary === "string" ? event.summary : eventId,
          change: kind,
        },
      })
      abort.throwIfAborted()
      if (inserted) published += 1
    }
    /**
     * Publish and settle one batch with two checkpoint writes, whatever its size:
     * every delivery is written ahead, then all fingerprints settle together. A
     * crash in between replays the batch under the stored nonces, which the Host
     * deduplicates. Returns the settled checkpoint.
     */
    const settleBatch = async (
      current: SyncState,
      transitions: Transition[],
      abort: AbortSignal
    ): Promise<SyncState> => {
      const before = new Map(Object.entries(current.pending ?? {}))
      const pending = new Map(before)
      const fingerprints = new Map(Object.entries(current.fingerprints))
      // `fromEntries` defines own properties, so an id such as "__proto__" is data.
      const snapshot = (): SyncState => ({
        version: 2,
        fingerprints: Object.fromEntries(fingerprints),
        ...(pending.size ? { pending: Object.fromEntries(pending) } : {}),
      })
      for (const { eventId, kind, previous, fingerprint } of transitions) {
        if (!kind) continue
        // A nonce belongs to one unsettled transition. A later A -> B or a
        // changed target during recovery must not reuse an accepted delivery.
        // Older v2 entries had neither target nor nonce. Keep their original
        // delivery hash on replay, then persist the target for subsequent retries.
        const target = kind === "deleted" ? "deleted" : fingerprint
        const prior = before.get(eventId)
        const nonce =
          prior && (prior.target === undefined || prior.target === target)
            ? prior.nonce
            : crypto.randomUUID()
        pending.set(eventId, { previous, target, nonce })
      }
      // Write ahead without event content. Fingerprints stay at the last settled
      // value until the publications they describe were accepted.
      if (transitions.some(({ kind }) => kind)) await save(snapshot(), abort)
      const settle = ({ eventId, fingerprint }: Transition) => {
        fingerprints.set(eventId, fingerprint)
        pending.delete(eventId)
      }
      for (const [index, transition] of transitions.entries()) {
        if (transition.kind) {
          const nonce = pending.get(transition.eventId)!.nonce
          try {
            await publish(transition, await deliveryId(transition, nonce), abort)
          } catch (error) {
            // Keep what was accepted. Only this delivery is in doubt: the rest
            // were never sent, so they return to the entries they had before.
            if (!abort.aborted) {
              for (const { eventId } of transitions.slice(index + 1)) {
                const prior = before.get(eventId)
                if (prior) pending.set(eventId, prior)
                else pending.delete(eventId)
              }
              await save(snapshot(), abort)
            }
            throw error
          }
        }
        settle(transition)
      }
      const settled = snapshot()
      await save(settled, abort)
      return settled
    }
    const settleAll = async (
      current: SyncState,
      transitions: Transition[],
      abort: AbortSignal
    ): Promise<SyncState> => {
      for (let start = 0; start < transitions.length; start += SETTLE_BATCH_SIZE)
        current = await settleBatch(
          current,
          transitions.slice(start, start + SETTLE_BATCH_SIZE),
          abort
        )
      return current
    }
    const isPending = (current: SyncState, eventId: string) =>
      Object.hasOwn(current.pending ?? {}, eventId)
    const previousFingerprint = (current: SyncState, eventId: string) =>
      isPending(current, eventId)
        ? current.pending![eventId].previous
        : Object.hasOwn(current.fingerprints, eventId)
          ? current.fingerprints[eventId]
          : undefined
    const changeOf = async (
      current: SyncState,
      eventId: string,
      event: Record<string, unknown>
    ): Promise<Transition | undefined> => {
      const fingerprint = await digest(event)
      const previous = previousFingerprint(current, eventId)
      // Pending entries must republish even if the remote returned to the
      // previous fingerprint: a different value may already have been accepted.
      if (previous === fingerprint && !isPending(current, eventId)) return
      const kind = previous && !previous.startsWith("deleted:") ? "updated" : "created"
      return { eventId, event, kind, previous, fingerprint }
    }
    const deletionOf = async (
      current: SyncState,
      eventId: string,
      event: Record<string, unknown>,
      incremental = false
    ): Promise<Transition | undefined> => {
      const previous = previousFingerprint(current, eventId)
      const pending = isPending(current, eventId)
      if (previous?.startsWith("deleted:") && !pending) return
      const fingerprint = previous?.startsWith("deleted:")
        ? previous
        : `deleted:${previous ?? (await digest(event))}`
      const kind = previous || incremental || pending ? "deleted" : undefined
      return { eventId, event, kind, previous, fingerprint }
    }
    const tombstones = async (current: SyncState, eventIds: Iterable<string>) => {
      const transitions: Transition[] = []
      for (const eventId of eventIds) {
        const deletion = await deletionOf(current, eventId, {
          event_id: eventId,
          status: "cancelled",
        })
        if (deletion) transitions.push(deletion)
      }
      return transitions
    }
    const driver = defineSyncDriver<Record<string, unknown>>({
      itemId: (item) => {
        if (typeof item.event_id !== "string" || !item.event_id)
          throw new Error("Feishu sync event is missing event_id")
        return item.event_id
      },
      async fetchPage({ mode, cursor, page, signal: abort }) {
        // An accepted publication may have outlived its fingerprint write.
        // Incremental pages cannot repair a transition that reverted or vanished.
        const recovering = await state()
        if (mode === "incremental" && Object.keys(recovering.pending ?? {}).length)
          syncCursorInvalid()
        try {
          const client = await connectedCalendarClient(host, integrationAccountId, abort)
          const result = await client.listEvents(calendarId, {
            anchorTime: "0",
            syncToken: mode === "incremental" ? cursor : undefined,
            pageToken: page,
            pageSize: 500,
          })
          if (result.has_more && !result.page_token) throw new Error("Missing Feishu page token")
          return {
            items: result.items,
            ...(result.has_more ? { nextPage: result.page_token } : { cursor: result.sync_token }),
          }
        } catch (error) {
          failure = error
          if (error instanceof FeishuApiError) {
            if (error.code === 190008) syncCursorInvalid()
            if (error.status === 429 || error.code === 99991400) {
              const seconds = Number(error.retryAfter)
              const date = Date.parse(error.retryAfter ?? "")
              syncRateLimited(
                Number.isFinite(seconds) && error.retryAfter
                  ? seconds * 1000
                  : Number.isFinite(date)
                    ? Math.max(0, date - Date.now())
                    : 30_000
              )
            }
          }
          throw error
        }
      },
      async applyPage({ items, deleted }, { mode, signal: abort }) {
        const current = await state()
        const transitions: Transition[] = []
        for (const event of items) {
          const eventId = event.event_id as string
          const transition =
            event.status === "cancelled"
              ? await deletionOf(current, eventId, event, mode === "incremental")
              : await changeOf(current, eventId, event)
          if (transition) transitions.push(transition)
        }
        const settled = await settleAll(current, transitions, abort)
        const known = deleted.filter(
          (eventId) => Object.hasOwn(settled.fingerprints, eventId) || isPending(settled, eventId)
        )
        await settleAll(settled, await tombstones(settled, known), abort)
      },
      async listKnownIds() {
        const current = await state()
        const live = Object.entries(current.fingerprints)
          .filter(([, fingerprint]) => !fingerprint.startsWith("deleted:"))
          .map(([id]) => id)
        return [...new Set([...live, ...Object.keys(current.pending ?? {})])]
      },
      async tombstone(ids, { signal: abort }) {
        const current = await state()
        await settleAll(current, await tombstones(current, ids), abort)
      },
      async complete({ signal: abort }) {
        try {
          const health = await host.integrations.checkAccountHealth(integrationAccountId)
          if (health.health !== "healthy")
            throw Object.assign(new Error("Calendar read access is unavailable"), {
              name:
                health.code === "consumer-grant-required"
                  ? "ConsumerGrantRequired"
                  : "CalendarConnectionUnavailable",
            })
          const latest = await calendarConnection(host, integrationAccountId)
          if (latest.ref !== connection.ref || latest.revision !== connection.revision)
            throw Object.assign(new Error("Calendar connection revision changed"), {
              name: "ConnectionRevisionChanged",
            })
          abort.throwIfAborted()
        } catch (error) {
          failure = error
          throw error
        }
      },
    })
    // One live registration per account/calendar. Re-registering retains the Host
    // checkpoint, and permits polling to recover after a grant purge/reapproval.
    registrations.get(targetKey)?.dispose()
    registrations.set(
      targetKey,
      host.sync.register(targetKey, driver, { connectionRef: connection.ref })
    )
    const outcome = await host.sync.run(targetKey, { signal })
    if (outcome.status !== "completed" || outcome.truncated) {
      checkAbort(signal)
      if (outcome.status === "cancelled" && !failure) {
        // Not our caller: the Host ended the run (a revoked grant, a
        // disconnect or a purge). Report why, so the account shows it.
        const health = await host.integrations.checkAccountHealth(integrationAccountId)
        if (health.health !== "healthy")
          failure = Object.assign(new Error("Calendar read access is unavailable"), {
            name:
              health.code === "consumer-grant-required"
                ? "ConsumerGrantRequired"
                : "CalendarConnectionUnavailable",
          })
      }
      const code = calendarAccessCode(failure)
      if (code)
        throw Object.assign(new Error(code), {
          name: failure instanceof Error ? failure.name : "CalendarConnectionUnavailable",
        })
      if (outcome.errorCode === "terminal-cursor-missing")
        throw new Error("Feishu calendar response is missing a terminal sync token")
      if (outcome.errorCode === "page-cursor-repeated")
        throw new Error("Missing or repeated Feishu page token")
      throw new Error(
        outcome.status === "cancelled"
          ? "Feishu calendar synchronization cancelled"
          : `Feishu calendar synchronization failed: ${outcome.errorCode ?? outcome.status}`
      )
    }
    return {
      accountId: integrationAccountId,
      calendarId,
      mode: outcome.mode,
      pages: outcome.pages,
      published,
    }
  }

  /** Wait for `promise` unless `signal` aborts first; never cancels `promise`. */
  function untilAborted<T>(
    promise: Promise<T>,
    signal: AbortSignal | undefined,
    onLeave?: () => void
  ) {
    return new Promise<T>((resolve, reject) => {
      const leave = () => {
        onLeave?.()
        reject(new Error("Feishu calendar synchronization cancelled"))
      }
      if (signal?.aborted) return leave()
      signal?.addEventListener("abort", leave, { once: true })
      promise.then(
        (value) => {
          signal?.removeEventListener("abort", leave)
          resolve(value)
        },
        (error: unknown) => {
          signal?.removeEventListener("abort", leave)
          reject(error)
        }
      )
    })
  }

  function syncCalendar(
    integrationAccountId: string,
    calendarId: string,
    signal?: AbortSignal
  ): Promise<CalendarSyncResult> {
    try {
      checkAbort(withLifecycle(signal))
    } catch (error) {
      return Promise.reject(error)
    }
    const key = JSON.stringify([integrationAccountId, calendarId])
    const existing = running.get(key)
    // Every caller of this transport left and it is winding down: wait for it
    // to settle, then start a fresh one rather than joining a cancelled run.
    if (existing?.controller.signal.aborted)
      return untilAborted(existing.settled, signal).then(() =>
        syncCalendar(integrationAccountId, calendarId, signal)
      )
    let shared = existing
    if (!shared) {
      const controller = new AbortController()
      const promise = scan(integrationAccountId, calendarId, withLifecycle(controller.signal))
      const entry = {
        promise,
        settled: promise.then(
          () => undefined,
          () => undefined
        ),
        controller,
        callers: 0,
      }
      void entry.settled.then(() => {
        if (running.get(key) === entry) running.delete(key)
      })
      running.set(key, entry)
      shared = entry
    }
    const joined = shared
    joined.callers += 1
    return untilAborted(joined.promise, signal, () => {
      joined.callers -= 1
      if (joined.callers === 0) joined.controller.abort()
    })
  }

  async function syncSubscriptions(signal?: AbortSignal) {
    signal = withLifecycle(signal)
    checkAbort(signal)
    const accounts = await host.integrations.listAccounts("feishu-calendar")
    const results: CalendarSyncResult[] = []
    const errors: string[] = []
    for (const account of accounts.filter((a) => a.enabled)) {
      checkAbort(signal)
      const subscriptions = await host.integrations.listSubscriptions(account.id)
      const calendars = new Set(
        subscriptions
          .filter((s) => s.enabled && s.resourceKind === "calendar" && s.resourceId)
          .map((s) => s.resourceId!)
      )
      if (
        subscriptions.some(
          (s) => s.enabled && !s.resourceId && (!s.resourceKind || s.resourceKind === "calendar")
        )
      ) {
        const seen = new Set<string>()
        let cursor: string | undefined
        try {
          const client = await connectedCalendarClient(host, account.id, signal)
          do {
            checkAbort(signal)
            if (seen.size > 1000) throw new Error("Calendar discovery page limit exceeded")
            const page = await client.listCalendars({ cursor, limit: 500 })
            page.calendar_list.forEach((calendar) => calendars.add(calendar.calendar_id))
            cursor = page.has_more ? page.page_token : undefined
            if (cursor && seen.has(cursor))
              throw new Error("Repeated calendar discovery page token")
            if (cursor) seen.add(cursor)
          } while (cursor)
        } catch (error) {
          checkAbort(signal)
          if (calendarAccessCode(error)) await host.integrations.checkAccountHealth(account.id)
          // Report the partial failure and still read the calendars this
          // account names explicitly (and any discovered before the failure):
          // they do not depend on the listing. An account-wide access failure
          // stops at the first calendar below.
          errors.push(
            `Calendar discovery failed for account ${account.id}: ${calendarAccessCode(error) ?? "calendar-unavailable"}`
          )
        }
      }
      for (const calendarId of calendars) {
        try {
          results.push(await syncCalendar(account.id, calendarId, signal))
        } catch (error) {
          checkAbort(signal)
          // Account/calendar ids are operational metadata; payloads and provider
          // error bodies stay out of scheduled-task logs.
          if (calendarAccessCode(error)) await host.integrations.checkAccountHealth(account.id)
          errors.push(
            `Calendar synchronization failed for account ${account.id}, calendar ${calendarId}: ${calendarAccessCode(error) ?? "calendar-unavailable"}`
          )
          if (calendarAccessCode(error)) break
        }
      }
    }
    return { results, errors }
  }

  return { syncCalendar, syncSubscriptions }
}
