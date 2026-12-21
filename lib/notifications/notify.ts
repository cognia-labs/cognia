// The single notification pipe (ADR-0042). Every subsystem funnels here.
// DI-style (mirrors `team-notifier`) so the orchestration is unit-testable
// without Dexie / sonner / Tauri. The host wires real deps once in
// `lib/notifications/runtime.ts`.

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

/** Host call sites establish provenance separately from public notification input. */
export interface NotifyHostOptions {
  personalContext: PersonalSinkContext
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
   * `lib/notifications/im-deliver`. Returning `false` means skipped/not pushed.
   */
  imDeliver?: (rec: NotificationRecord) => boolean | void | Promise<boolean | void>
  /** Gate OS delivery on permission (defaults to allowed). */
  isOsPermitted?: () => boolean | Promise<boolean>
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

async function runSafely(label: string, fn: () => void | Promise<void>): Promise<boolean> {
  try {
    await fn()
    return true
  } catch (err) {
    // A failing channel must never break the others or the persist.
    console.warn(`notify: ${label} channel failed`, err)
    return false
  }
}

async function runSafelyIm(fn: () => boolean | void | Promise<boolean | void>): Promise<boolean> {
  try {
    const res = await fn()
    return res !== false
  } catch (err) {
    console.warn("notify: im channel failed", err)
    return false
  }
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

/**
 * Emit a notification. Persists the durable `center` record (insert or coalesce
 * bump), fans out to the resolved channels, updates the reactive store, and
 * triggers best-effort retention. Returns the record id (existing id on bump).
 */
export async function notify(
  input: NotificationInput,
  deps: NotifyDeps,
  host: NotifyHostOptions
): Promise<string> {
  const now = deps.now()
  // V1/V2 validity deadline: an expired fact is dropped before persistence or fan-out.
  if (input.validUntil !== undefined && input.validUntil <= now) {
    return ""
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
      const personalContext = mergePersonalSinkContexts(
        existing.personalContext,
        host.personalContext
      )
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
    return persistedOutcome.alreadyHandledId
  }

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
        deps.onRecord?.(wokenRecord, { channels: ["center"], suppressedByDnd: false })
      }
    } catch (err) {
      console.warn("notify: group auto-wake failed", err)
    }
  }

  // 3. Fan out (center is already persisted above).
  const delivered: NotificationChannel[] = ["center"]
  for (const channel of decision.channels) {
    if (channel === "center") continue
    // A channel may await (permission bridges, IM delivery); the partition
    // can change in between. The record belongs to the one it was stored in.
    deps.db.assertCurrent?.()
    if (channel === "toast" && deps.toast) {
      if (await runSafely("toast", () => deps.toast!(record))) delivered.push("toast")
    } else if (channel === "os" && deps.osNotify) {
      let permitted = true
      if (deps.isOsPermitted) {
        try {
          permitted = await deps.isOsPermitted()
        } catch (err) {
          console.warn("notify: os permission check failed", err)
          permitted = false
        }
      }
      if (permitted) {
        const silent = !shouldPlayNotificationSound(record, prefs).play
        if (
          await runSafely("os", () =>
            deps.osNotify!({
              title: record.title,
              body: record.body,
              href: record.href,
              ...(silent ? { silent: true } : {}),
            })
          )
        ) {
          delivered.push("os")
        }
      }
    } else if (channel === "push" && deps.push) {
      if (await runSafely("push", () => deps.push!(record))) delivered.push("push")
    } else if (channel === "im" && deps.imDeliver) {
      if (await runSafelyIm(() => deps.imDeliver!(outboundRecord))) delivered.push("im")
    }
  }

  // 4. Record honest `deliveredVia` diagnostics when additional channels succeeded (N06).
  if (
    delivered.length !== record.deliveredVia.length ||
    delivered.some((ch, idx) => record.deliveredVia[idx] !== ch)
  ) {
    record = { ...record, deliveredVia: delivered }
    await deps.db.patchNotification(record.id, { deliveredVia: delivered })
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
      if (ids.length > 0) deps.onPruned?.(ids)
    })
    .catch(() => {})

  return record.id
}
