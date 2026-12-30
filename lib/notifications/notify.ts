// The single notification pipe (ADR-0042). Every subsystem funnels here.
// DI-style (mirrors `team-notifier`) so the orchestration is unit-testable
// without Dexie / sonner / Tauri. The host wires real deps once in
// `lib/notifications/runtime.ts`.

import type { ScheduledDeliveryAttempt } from "@/lib/db/scheduled-delivery"
import { nanoid } from "nanoid"
import type {
  NotificationInput,
  NotificationRecord,
  NotificationChannel,
  NotificationPreferences,
} from "@/types/notifications"
import { resolveChannels, type RoutingDecision } from "./routing"
import { hasProjectPrefs } from "./preferences"
import { coalesceSince, decideCoalesce, buildBumpPatch } from "./dedup"
import { selectAutoWake } from "./snooze"
import { cachedNotificationScopeKey } from "./scope"
import { shouldPlayNotificationSound } from "./sound"
import { mergePersonalSinkContexts, type PersonalSinkContext } from "@/lib/execution/personal-sink"
import type { ImDeliverOutcome } from "./im-deliver"

/** Host call sites establish provenance separately from public notification input. */
export interface NotifyHostOptions {
  schedulerDelivery?: ScheduledDeliveryAttempt
  personalContext: PersonalSinkContext
}

/** Why a channel was left out of one emit. */
export type NotifySkipReason =
  /** Quiet hours hold interruptive channels back. */
  | "quiet-hours"
  /** The person's own settings: a muted source or workspace, a level gate. */
  | "preferences"
  /** The row this repeats is snoozed, and activity does not wake it. */
  | "snoozed"
  /** This very event was handled before (`operationKey`). */
  | "already-sent"
  /** The fact was out of date before it was sent. */
  | "expired"
  /** This host has no such channel. */
  | "unavailable"
  /** The system does not let the app notify. */
  | "os-permission"
  | Extract<ImDeliverOutcome, { status: "skipped" }>["reason"]

/** What one channel did with one emit. */
export type NotifyChannelOutcome =
  | { status: "delivered" }
  /**
   * In the durable outbound queue under `jobId`: it leaves from there, and may
   * yet fail.
   */
  | { status: "queued"; jobId: string }
  | { status: "skipped"; reason: NotifySkipReason }
  | { status: "failed"; error?: string }

export interface NotifyReceipt {
  /** The center record (the existing one on a bump); empty when none was written. */
  id: string
  /** Every channel that was asked for or routed to. */
  channels: Partial<Record<NotificationChannel, NotifyChannelOutcome>>
}

export interface NotifyDbPort {
  findByDedupeKey(dedupeKey: string, sinceMs: number): Promise<NotificationRecord | undefined>
  findByOperationKey?(operationKey: string): Promise<NotificationRecord | undefined>
  listByGroupKey?(groupKey: string): Promise<NotificationRecord[]>
  putNotification(rec: NotificationRecord): Promise<void>
  patchNotification(id: string, patch: Partial<NotificationRecord>): Promise<void>
  /** Resolves the ids it deleted. */
  pruneNotifications(opts: { now: number; maxAgeMs: number; maxItems: number }): Promise<string[]>
  /**
   * Throws once the database partition this port writes to is no longer the
   * active one (an account or runtime-target switch, or a lock). Checked
   * before every channel and before the reactive store hears of the record,
   * so a notification persisted under one account is never shown, pushed or
   * badged under the next. Absent on ports bound to no partition.
   */
  assertCurrent?(): void
}

export type OsPermission = NotificationPermission | "unsupported"

export interface NotifyDeps {
  /** Host-local projection after coalescing; IM retains the original for its own audience gate. */
  projectLocal?: (record: NotificationRecord) => Promise<NotificationRecord>
  now: () => number
  loadPrefs: () => NotificationPreferences | Promise<NotificationPreferences>
  db: NotifyDbPort
  /** In-app toast fan-out (sonner). */
  toast?: (rec: NotificationRecord) => void | Promise<void>
  /** OS notification fan-out (Tauri / Capacitor). */
  osNotify?: (opts: {
    title: string
    body?: string
    href?: string
    silent?: boolean
  }) => void | Promise<void>
  /** Mobile push fan-out. */
  push?: (rec: NotificationRecord) => void | Promise<void>
  /**
   * IM proactive-push fan-out (control-plane notifications). Routes the record
   * to a bound IM conversation (resolved from `record.sourceRef`), gated on the
   * per-conversation opt-in + PII. Wired in `runtime.ts` to
   * `lib/notifications/im-deliver`.
   */
  imDeliver?: (
    rec: NotificationRecord,
    schedulerDelivery?: ScheduledDeliveryAttempt
  ) => Promise<ImDeliverOutcome>
  /** Gate OS delivery on permission (defaults to allowed). */
  checkOsPermission?: () => OsPermission | Promise<OsPermission>
  /** Reactive store hook — called after persist so the badge/panel update. */
  onRecord?: (rec: NotificationRecord, decision: RoutingDecision) => void
  /**
   * Rows retention just deleted, so the reactive store drops them too. Without
   * it the in-memory feed outgrows the cap for the rest of the session.
   */
  onPruned?: (ids: readonly string[]) => void
  /** IANA tz for DND evaluation (defaults to the host's local zone). */
  tz?: string
  /** Override id generation (tests). */
  newId?: () => string
  /**
   * Which workspace a session belongs to, for stamping the record's source
   * label. Injected rather than imported so `notify` keeps no Dexie
   * dependency; absent (or throwing) simply leaves the label off, which is
   * strictly better than losing the notification.
   */
  resolveSessionWorkspace?: (sessionId: string) => Promise<string | null | undefined>
}

async function runSafely(
  db: NotifyDbPort,
  channel: NotificationChannel,
  fn: () => void | NotifyChannelOutcome | Promise<void | NotifyChannelOutcome>
): Promise<NotifyChannelOutcome> {
  try {
    return (await fn()) ?? { status: "delivered" }
  } catch (err) {
    db.assertCurrent?.()
    // A failing channel must never break the others or the persist.
    console.warn(`notify: ${channel} channel failed`, err)
    return { status: "failed", error: err instanceof Error ? err.message : String(err) }
  }
}

function imChannelOutcome(outcome: ImDeliverOutcome): NotifyChannelOutcome {
  if (outcome.status === "pushed") return { status: "queued", jobId: outcome.jobId }
  if (outcome.status === "skipped") return { status: "skipped", reason: outcome.reason }
  return { status: "failed", ...(outcome.error ? { error: outcome.error } : {}) }
}

/**
 * Whether anything the bumped row shows still comes from an earlier occurrence.
 * Only then must a check of who may read it cover the earlier sources too; a
 * row whose content is this occurrence's alone answers for this one alone, or a
 * recurring task would carry (and re-read) every run it ever had.
 */
function keepsEarlierContent(existing: NotificationRecord, input: NotificationInput): boolean {
  const kept = (now: unknown, before: unknown) => now === undefined && before !== undefined
  return (
    kept(input.href, existing.href) ||
    kept(input.icon, existing.icon) ||
    kept(input.meta, existing.meta) ||
    kept(input.actions, existing.actions)
  )
}

const dbKeyLocks = new WeakMap<NotifyDbPort, Map<string, Promise<void>>>()
const dbOperationIds = new WeakMap<NotifyDbPort, Map<string, string>>()

function getOperationMap(db: NotifyDbPort): Map<string, string> {
  let map = dbOperationIds.get(db)
  if (!map) {
    map = new Map<string, string>()
    dbOperationIds.set(db, map)
  }
  return map
}

async function withSingleDbKeyLock<T>(
  db: NotifyDbPort,
  key: string,
  fn: () => Promise<T>
): Promise<T> {
  let locks = dbKeyLocks.get(db)
  if (!locks) {
    locks = new Map<string, Promise<void>>()
    dbKeyLocks.set(db, locks)
  }
  const prev = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => gate)
  locks.set(key, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(key) === tail) locks.delete(key)
  }
}

async function withDbLocks<T>(
  db: NotifyDbPort,
  keys: readonly string[],
  fn: () => Promise<T>
): Promise<T> {
  const unique = [...new Set(keys)].sort()
  const step = (idx: number): Promise<T> => {
    if (idx >= unique.length) return fn()
    return withSingleDbKeyLock(db, unique[idx], () => step(idx + 1))
  }
  return step(0)
}

/** A session-scoped notification inherits its conversation's workspace. Never throws. */
async function resolveSourceWorkspace(
  input: NotificationInput,
  deps: NotifyDeps
): Promise<string | undefined> {
  if (input.sourceRef?.kind !== "session" || !deps.resolveSessionWorkspace) return undefined
  try {
    return (await deps.resolveSessionWorkspace(input.sourceRef.id)) ?? undefined
  } catch {
    return undefined
  }
}

/** {@link notifyWithReceipt} for a caller that needs only the record id. */
export async function notify(
  input: NotificationInput,
  deps: NotifyDeps,
  host: NotifyHostOptions
): Promise<string> {
  return (await notifyWithReceipt(input, deps, host)).id
}

/**
 * Emit a notification. Persists the durable `center` record (insert or coalesce
 * bump), fans out to the resolved channels, updates the reactive store, and
 * triggers best-effort retention. The receipt says what each channel did.
 */
export async function notifyWithReceipt(
  input: NotificationInput,
  deps: NotifyDeps,
  host: NotifyHostOptions
): Promise<NotifyReceipt> {
  const now = deps.now()
  const channels: NotifyReceipt["channels"] = {}
  const skipRest = (reason: NotifySkipReason) => {
    for (const channel of input.channels ?? []) {
      channels[channel] ??= { status: "skipped", reason }
    }
  }
  // V1/V2 validity deadline: an expired fact is dropped before persistence or fan-out.
  if (input.validUntil !== undefined && input.validUntil <= now) {
    skipRest("expired")
    return { id: "", channels }
  }

  const prefs = await deps.loadPrefs()
  // Routing needs the workspace only when some workspace carries its own rule
  // (ADR-0204); everyone else keeps resolving it lazily, below, on insert.
  let projectId = input.projectId
  let projectResolved = Boolean(projectId)
  if (!projectResolved && hasProjectPrefs(prefs)) {
    projectId = await resolveSourceWorkspace(input, deps)
    projectResolved = true
  }
  let decision = resolveChannels({ ...input, projectId }, prefs, now, deps.tz)

  const lockKeys: string[] = []
  if (input.operationKey) lockKeys.push(`op:${input.operationKey}`)
  if (input.dedupeKey) lockKeys.push(`dedupe:${input.dedupeKey}`)

  // 1 & 2. Serialize same-key lookup + durable center persist BEFORE external
  // fan-out so concurrent dedupeKey/operationKey calls cannot race
  // and center persistence never depends on fan-out or permission bridges.
  const persistedOutcome = await withDbLocks(deps.db, lockKeys, async () => {
    if (input.operationKey) {
      const opMap = getOperationMap(deps.db)
      const memHit = opMap.get(input.operationKey)
      if (memHit) return { alreadyHandledId: memHit } as const
      const dbHit = await deps.db.findByOperationKey?.(input.operationKey)
      if (dbHit) {
        opMap.set(input.operationKey, dbHit.id)
        return { alreadyHandledId: dbHit.id } as const
      }
    }

    let existing: NotificationRecord | undefined
    if (input.dedupeKey) {
      existing = await deps.db.findByDedupeKey(
        input.dedupeKey,
        coalesceSince(now, input.coalesceWindowMs)
      )
    }
    const action = decideCoalesce(existing, {
      now,
      windowMs: input.coalesceWindowMs,
      backoff: input.coalesceBackoff,
    })

    let outboundRecord: NotificationRecord
    let localRecord: NotificationRecord
    let bumpStillSnoozed = false

    if (action === "bump" && existing) {
      const personalContext = keepsEarlierContent(existing, input)
        ? mergePersonalSinkContexts(existing.personalContext, host.personalContext)
        : { ...host.personalContext }
      // Coalescing joins rows in the feed. Where this occurrence goes is its
      // own: a task that now names another conversation must not push to the one
      // its first run named.
      const routing = {
        sourceRef: input.sourceRef ?? existing.sourceRef,
        groupKey: input.groupKey ?? existing.groupKey,
        actions: input.actions ?? existing.actions,
      }
      const wasSnoozed = existing.snoozedUntil !== undefined && existing.snoozedUntil > now
      bumpStillSnoozed = wasSnoozed && !prefs.snoozeAutoWakeOnActivity
      const patch = buildBumpPatch(
        existing,
        {
          title: input.title,
          body: input.body,
          level: input.level,
          href: input.href,
          icon: input.icon,
          directed: input.directed,
          meta: input.meta,
        },
        now,
        { wakeSnoozed: prefs.snoozeAutoWakeOnActivity }
      )
      outboundRecord = {
        ...existing,
        ...patch,
        ...routing,
        personalContext,
        ...(input.operationKey ? { correlationId: input.operationKey } : {}),
      }
      localRecord = deps.projectLocal ? await deps.projectLocal(outboundRecord) : outboundRecord
      await deps.db.patchNotification(localRecord.id, {
        ...patch,
        personalContext: localRecord.personalContext,
        title: localRecord.title,
        body: localRecord.body,
        href: localRecord.href,
        actions: localRecord.actions,
        icon: localRecord.icon,
        meta: localRecord.meta,
        sourceRef: localRecord.sourceRef,
        groupKey: localRecord.groupKey,
        ...(input.operationKey ? { correlationId: input.operationKey } : {}),
      })
    } else {
      if (!projectResolved) projectId = await resolveSourceWorkspace(input, deps)
      const id = (deps.newId ?? nanoid)()
      const ttlExpiresAt = input.ttlMs ? now + input.ttlMs : undefined
      const expiresAt =
        input.validUntil !== undefined && ttlExpiresAt !== undefined
          ? Math.min(ttlExpiresAt, input.validUntil)
          : (ttlExpiresAt ?? input.validUntil)
      outboundRecord = {
        personalContext: { ...host.personalContext },
        id,
        source: input.source,
        level: input.level,
        title: input.title,
        body: input.body,
        createdAt: now,
        updatedAt: now,
        readState: "unseen",
        dedupeKey: input.dedupeKey,
        groupKey: input.groupKey,
        count: 1,
        href: input.href,
        actions: input.actions,
        sourceRef: input.sourceRef,
        pluginId: input.pluginId,
        projectId,
        icon: input.icon,
        directed: input.directed === true,
        deliveredVia: ["center"],
        expiresAt,
        meta: input.meta,
        logicalKey: input.logicalKey,
        category: input.category,
        presentation: input.presentation,
        correlationId: input.operationKey,
        scopeKey: cachedNotificationScopeKey(
          input.scopeHint?.workspaceId ?? projectId,
          input.scopeHint?.businessProjectId
        ),
      }
      localRecord = deps.projectLocal ? await deps.projectLocal(outboundRecord) : outboundRecord
      await deps.db.putNotification(localRecord)
    }

    if (input.operationKey) {
      const opMap = getOperationMap(deps.db)
      opMap.set(input.operationKey, localRecord.id)
      if (opMap.size > 1024) {
        const oldest = opMap.keys().next().value
        if (oldest !== undefined) opMap.delete(oldest)
      }
    }

    return {
      alreadyHandledId: undefined,
      outboundRecord,
      record: localRecord,
      bumpStillSnoozed,
    } as const
  })

  if (persistedOutcome.alreadyHandledId !== undefined) {
    skipRest("already-sent")
    return { id: persistedOutcome.alreadyHandledId, channels }
  }
  channels.center = { status: "delivered" }

  let { record } = persistedOutcome
  const { outboundRecord, bumpStillSnoozed } = persistedOutcome

  // When a snoozed item receives a coalesced bump while `snoozeAutoWakeOnActivity`
  // is false, keep it quiet in the center rather than firing interruptive channels.
  if (bumpStillSnoozed) {
    decision = { channels: ["center"], suppressedByDnd: false }
  }

  // Wake snoozed siblings sharing the same `groupKey` when enabled.
  if (input.groupKey && prefs.snoozeAutoWakeOnActivity && deps.db.listByGroupKey) {
    try {
      const groupRows = await deps.db.listByGroupKey(input.groupKey)
      const woken = selectAutoWake(groupRows, now, prefs).filter((r) => r.id !== record.id)
      for (const sibling of woken) {
        const wokenRecord: NotificationRecord = { ...sibling, snoozedUntil: undefined }
        await deps.db.patchNotification(sibling.id, { snoozedUntil: undefined })
        deps.db.assertCurrent?.()
        deps.onRecord?.(wokenRecord, { channels: ["center"], suppressedByDnd: false })
      }
    } catch (err) {
      deps.db.assertCurrent?.()
      console.warn("notify: group auto-wake failed", err)
    }
  }

  // 3. Fan out (center is already persisted above).
  for (const channel of decision.channels) {
    if (channel === "center") continue
    // A channel may await (permission bridges, IM delivery); the partition
    // can change in between. The record belongs to the one it was stored in.
    deps.db.assertCurrent?.()
    if (channel === "toast" && deps.toast) {
      channels.toast = await runSafely(deps.db, channel, () => deps.toast!(record))
    } else if (channel === "os" && deps.osNotify) {
      channels.os = await runSafely(deps.db, channel, async () => {
        const permission = deps.checkOsPermission ? await deps.checkOsPermission() : "granted"
        if (permission === "denied") return { status: "skipped", reason: "os-permission" }
        if (permission === "unsupported") return { status: "skipped", reason: "unavailable" }
        if (permission !== "granted") return { status: "failed" }
        deps.db.assertCurrent?.()
        const silent = !shouldPlayNotificationSound(record, prefs).play
        await deps.osNotify!({
          title: record.title,
          body: record.body,
          href: record.href,
          ...(silent ? { silent: true } : {}),
        })
      })
    } else if (channel === "push" && deps.push) {
      channels.push = await runSafely(deps.db, channel, () => deps.push!(record))
    } else if (channel === "im" && deps.imDeliver) {
      channels.im = await runSafely(deps.db, channel, async () =>
        imChannelOutcome(await deps.imDeliver!(outboundRecord, host.schedulerDelivery))
      )
    } else {
      channels[channel] = { status: "skipped", reason: "unavailable" }
    }
  }
  skipRest(bumpStillSnoozed ? "snoozed" : decision.suppressedByDnd ? "quiet-hours" : "preferences")
  const delivered = (["center", ...decision.channels] as NotificationChannel[]).filter(
    (channel, index, all) =>
      all.indexOf(channel) === index &&
      (channels[channel]?.status === "delivered" || channels[channel]?.status === "queued")
  )

  // 4. Record honest `deliveredVia` diagnostics when additional channels succeeded (N06).
  if (
    delivered.length !== record.deliveredVia.length ||
    delivered.some((ch, idx) => record.deliveredVia[idx] !== ch)
  ) {
    record = { ...record, deliveredVia: delivered }
    try {
      await deps.db.patchNotification(record.id, { deliveredVia: delivered })
    } catch {
      deps.db.assertCurrent?.()
      console.warn("notify: deliveredVia update failed after delivery")
    }
  }

  // 5. Reactive store.
  deps.db.assertCurrent?.()
  deps.onRecord?.(record, decision)

  // 6. Best-effort retention (never blocks the caller).
  void deps.db
    .pruneNotifications({
      now,
      maxAgeMs: prefs.retentionMaxAgeMs,
      maxItems: prefs.retentionMaxItems,
    })
    .then((ids) => {
      if (ids.length === 0) return
      deps.db.assertCurrent?.()
      deps.onPruned?.(ids)
    })
    .catch(() => {})

  return { id: record.id, channels }
}
