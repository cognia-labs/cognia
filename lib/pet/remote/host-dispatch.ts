// Host-side arms for remote pet care (ADR-0219).
//
// A paired phone cares for the DESKTOP pet. Its `pet_*` calls reach the
// companion server, ride the generic desktop-writes bridge
// (`crates/cognia-companion-rpc/src/rpc/data_sync.rs`) to this renderer, and are
// delegated here by `lib/companion/desktop-write-source.ts`, the same way the
// `perf_*` family is. Everything that changes the pet goes through the code
// the desktop's own UI uses: the access gate for care actions, the shop for
// purchases and decor, `renamePet`, the single-flight hatch and
// `respondAsPet`. So XP, coins and cooldowns move once, in the one controller
// that owns them, and a phone is told what actually happened rather than what
// it asked for.
//
// Two hosts install the desktop-write source, and the bridge prefers a
// connected headless Node backend. The brain has no pet, so every write here answers
// `headless-host` there instead of pretending to run.

import type { AppSettings } from "@cognia/agent-config-types"
import type {
  PetActivityRow,
  PetProfile,
  PetSettings,
} from "@cognia/plugin-contract/types/pet/index"
import { normalizeCoins } from "@cognia/plugin-contract/types/pet/index"
import type { Platform } from "@/lib/platform/detect"
import { detectPlatform } from "@/lib/platform/detect"
import {
  checkInteractionAccepted,
  requestPetInteraction,
  type PetAccessDeps,
} from "@/lib/pet/access/gate"
import type { WindowRole } from "@/lib/platform/window-role"
import { emitPetEvent } from "@/lib/pet/events/pet-event-bus"
import {
  INTERACTION_COOLDOWN_MS,
  normalizeInteractionGate,
  remainingCooldownMs,
} from "@/lib/pet/interaction/gate"
import { getPetItem } from "@/lib/pet/economy/item-catalog"
import { consumeItem, purchaseItem } from "@/lib/pet/economy/shop"
import { enqueuePetWork, whenPetEventsSettled } from "@/lib/pet/runtime/pet-controller"
import { isPetControllerPresent } from "@/lib/pet/runtime/controller-presence"
import { hatchPetOnce, type HatchPetOutcome } from "@/lib/pet/runtime/hatch"
import { isValidPetName, renamePet } from "@/lib/pet/runtime/rename-pet"
import { computePetView } from "@/lib/pet/runtime/pet-view"
import { respondAsPet, type PetChatResult } from "@/lib/pet/chat/respond"
import { getPetBinding, getPetProfile } from "@/lib/db/pet"
import { clearPetConversation } from "@/lib/db/pet-conversation"
import { getDb } from "@/lib/db/schema"
import {
  assertPetScopeCurrent,
  bumpPetConversationGeneration,
  capturePetScope,
  isPetConversationScopeCurrent,
  type PetScopeToken,
} from "@/lib/pet/runtime/pet-scope"
import { usePetStore } from "@/stores/pet/pet-store"
import { petSettingsView } from "@/lib/pet/settings"
import { PET_REMOTE_COMMANDS, isPetRemoteCommand } from "./commands"
import {
  getPetChatIntentStore,
  getPetIdempotencyLedger,
  type PetChatIntentStore,
  type PetIdempotencyLedger,
} from "./idempotency"
import {
  buildPetRemoteSnapshot,
  readHostPetSettings,
  resolveHostPetAvailability,
  type PetHostSnapshotDeps,
} from "./host-snapshot"
import {
  encodeChatPageToken,
  parseCallerDeviceId,
  parseIdempotencyKey,
  parsePetActRequest,
  parsePetApplyRequest,
  parsePetChatListRequest,
  parsePetChatSendRequest,
  parsePetPurchaseRequest,
  parsePetRenameRequest,
  refused,
  toRemoteRefusal,
  type PetActResult,
  type PetApplyResult,
  type PetChatClearResult,
  type PetChatListResult,
  type PetChatSendResult,
  type PetHatchResult,
  type PetPurchaseResult,
  type PetRemoteRefused,
  type PetRemoteSnapshot,
  type PetRenameResult,
} from "./types"

/**
 * How long the host waits on soul generation and on a chat reply before
 * answering `pending`. Under the desktop-writes bridge's 30 s timeout
 * (`desktop_writes_bridge::DEFAULT_TIMEOUT`) with room for the round trip, so
 * a slow model produces an honest "still working" instead of a transport
 * error for work that is in fact going to land.
 */
export const PET_REMOTE_SLOW_WORK_WINDOW_MS = 25_000

export interface PetHostDispatchDeps {
  now?: () => number
  platform?: Platform
  /** Which window this is; defaults to the live webview label. */
  role?: WindowRole
  /** Extra access-gate collaborators (the burst limiter, in tests). */
  accessDeps?: Pick<PetAccessDeps, "rateLimiter" | "decrementInventory">
  ledger?: PetIdempotencyLedger
  chatIntents?: PetChatIntentStore
  getProfile?: () => Promise<PetProfile | undefined>
  getPetSettings?: () => PetSettings
  getAppSettings?: () => AppSettings | null | undefined
  isControllerPresent?: () => boolean
  requestInteraction?: typeof requestPetInteraction
  checkAccepted?: typeof checkInteractionAccepted
  emit?: typeof emitPetEvent
  /** Run after any in-flight controller work (`enqueuePetWork`). */
  serialize?: <T>(fn: () => Promise<T>) => Promise<T>
  /** Resolve once the controller has processed everything emitted so far. */
  settle?: () => Promise<void>
  findActivity?: (kind: string, ts: number) => Promise<PetActivityRow | undefined>
  purchase?: typeof purchaseItem
  consume?: typeof consumeItem
  rename?: typeof renamePet
  hatch?: (appSettings: AppSettings | null | undefined) => Promise<HatchPetOutcome>
  respond?: typeof respondAsPet
  resolveActiveCharacterId?: () => Promise<string | null>
  listChatPage?: (offset: number, limit: number) => Promise<PetChatListResult["items"]>
  clearChat?: () => Promise<void>
  enqueueOneShot?: (shot: NonNullable<Extract<PetChatResult, { status: "ok" }>["emotion"]>) => void
  slowWorkWindowMs?: number
}

function readAppSettings(): AppSettings | null | undefined {
  return petSettingsView.get()
}

async function findActivityAt(kind: string, ts: number): Promise<PetActivityRow | undefined> {
  return getDb()
    .petActivityLog.where("ts")
    .equals(ts)
    .filter((row) => row.kind === kind)
    .first()
}

async function resolveHostActiveCharacterId(): Promise<string | null> {
  // The character the desktop pet is bound to right now: the one the open
  // conversation runs as, exactly what `useActiveCharacterId` resolves for the
  // console. Lazy so the chat store is only reached by a chat turn.
  const [{ useChatStore }, { getSession }] = await Promise.all([
    import("@/stores/chat/chat-store"),
    import("@/lib/db/sessions"),
  ])
  const sessionId = useChatStore.getState().activeSessionId
  if (!sessionId) return null
  return (await getSession(sessionId))?.characterId ?? null
}

async function listChatPage(offset: number, limit: number): Promise<PetChatListResult["items"]> {
  const rows = await getDb()
    .petConversationV2.orderBy("at")
    .reverse()
    .offset(offset)
    .limit(limit)
    .toArray()
  return rows.map((row) => ({ id: row.id, at: row.at, userText: row.userText, reply: row.reply }))
}

type Window<T> = { settled: true; value: T } | { settled: false }

/** Race `work` against the bridge window without leaving a timer behind. */
async function withinWindow<T>(work: Promise<T>, ms: number): Promise<Window<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<Window<T>>((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), ms)
  })
  try {
    return await Promise.race([work.then((value) => ({ settled: true as const, value })), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

interface Resolved {
  now: () => number
  platform: Platform
  role: WindowRole | undefined
  accessDeps: Pick<PetAccessDeps, "rateLimiter" | "decrementInventory">
  useDirectCommit: boolean
  ledger: PetIdempotencyLedger
  chatIntents: PetChatIntentStore
  getProfile: () => Promise<PetProfile | undefined>
  getPetSettings: () => PetSettings
  getAppSettings: () => AppSettings | null | undefined
  isControllerPresent: () => boolean
  requestInteraction: typeof requestPetInteraction
  checkAccepted: typeof checkInteractionAccepted
  emit: typeof emitPetEvent
  serialize: <T>(fn: () => Promise<T>) => Promise<T>
  settle: () => Promise<void>
  findActivity: (kind: string, ts: number) => Promise<PetActivityRow | undefined>
  purchase: typeof purchaseItem
  consume: typeof consumeItem
  rename: typeof renamePet
  hatch: (appSettings: AppSettings | null | undefined) => Promise<HatchPetOutcome>
  respond: typeof respondAsPet
  resolveActiveCharacterId: () => Promise<string | null>
  listChatPage: (offset: number, limit: number) => Promise<PetChatListResult["items"]>
  clearChat: () => Promise<void>
  enqueueOneShot: NonNullable<PetHostDispatchDeps["enqueueOneShot"]>
  slowWorkWindowMs: number
  snapshot: PetHostSnapshotDeps
}

function resolveDeps(deps: PetHostDispatchDeps): Resolved {
  const now = deps.now ?? Date.now
  const platform = deps.platform ?? detectPlatform()
  const getProfile = deps.getProfile ?? getPetProfile
  const getPetSettings = deps.getPetSettings ?? readHostPetSettings
  const isControllerPresent = deps.isControllerPresent ?? isPetControllerPresent
  const ledger = deps.ledger ?? getPetIdempotencyLedger()
  const chatIntents = deps.chatIntents ?? getPetChatIntentStore(ledger)
  const useDirectCommit =
    !deps.requestInteraction &&
    !deps.emit &&
    !deps.getProfile &&
    !deps.findActivity &&
    !deps.accessDeps?.decrementInventory
  return {
    now,
    platform,
    role: deps.role,
    accessDeps: deps.accessDeps ?? {},
    useDirectCommit,
    ledger,
    chatIntents,
    getProfile,
    getPetSettings,
    getAppSettings: deps.getAppSettings ?? readAppSettings,
    isControllerPresent,
    requestInteraction: deps.requestInteraction ?? requestPetInteraction,
    checkAccepted: deps.checkAccepted ?? checkInteractionAccepted,
    emit: deps.emit ?? emitPetEvent,
    serialize: deps.serialize ?? enqueuePetWork,
    settle: deps.settle ?? whenPetEventsSettled,
    findActivity: deps.findActivity ?? findActivityAt,
    purchase: deps.purchase ?? purchaseItem,
    consume: deps.consume ?? consumeItem,
    rename: deps.rename ?? renamePet,
    hatch: deps.hatch ?? ((appSettings) => hatchPetOnce(appSettings)),
    respond: deps.respond ?? respondAsPet,
    resolveActiveCharacterId: deps.resolveActiveCharacterId ?? resolveHostActiveCharacterId,
    listChatPage: deps.listChatPage ?? listChatPage,
    clearChat: deps.clearChat ?? clearPetConversation,
    enqueueOneShot: deps.enqueueOneShot ?? ((shot) => usePetStore.getState().enqueueOneShot(shot)),
    slowWorkWindowMs: deps.slowWorkWindowMs ?? PET_REMOTE_SLOW_WORK_WINDOW_MS,
    snapshot: {
      now,
      platform,
      ...(deps.role ? { role: deps.role } : {}),
      getProfile,
      getPetSettings,
      isControllerPresent,
    },
  }
}

/**
 * Refuse unless the host pet may act at all.
 *
 * `needsController` is for care actions only: they are bus events, and with no
 * controller subscribed an event is dropped silently. Purchases, decor,
 * renames, hatching and chat write through their own paths and do not need it.
 */
function availabilityRefusal(d: Resolved, needsController: boolean): PetRemoteRefused | null {
  const availability = resolveHostPetAvailability({
    ...d.snapshot,
    isControllerPresent: needsController ? d.isControllerPresent : () => true,
  })
  if (availability.available) return null
  switch (availability.reason) {
    case "headless-host":
    case "host-starting":
      return refused({ code: availability.reason })
    default:
      return refused({ code: "unavailable", reason: availability.reason })
  }
}

async function act(
  d: Resolved,
  request: ReturnType<typeof parsePetActRequest>,
  originScope: PetScopeToken
): Promise<PetActResult> {
  const unavailable = availabilityRefusal(d, true)
  if (unavailable) return unavailable
  const { action, itemId } = request

  // Default production path: commit atomically inside the controller's own
  // serialized queue so concurrent care requests cannot both succeed under a
  // frozen clock and unrelated rewards cannot pollute `grantedCoins`.
  if (d.useDirectCommit) {
    const result = await d.requestInteraction({ kind: "user" }, action, itemId ? { itemId } : {}, {
      ...d.accessDeps,
      now: d.now,
      platform: d.platform,
      ...(d.role ? { role: d.role } : {}),
      isEnabled: () => d.getPetSettings().enabled,
      commitDirectly: true,
      scope: originScope,
    })
    if (!result.ok) return refused(toRemoteRefusal(result.refusal))
    return {
      ok: true,
      grantedXp: result.grantedXp,
      grantedCoins: result.grantedCoins,
    }
  }

  // Injected test-double fallback path.
  const before = await d.serialize(async () => {
    assertPetScopeCurrent(originScope)
    return d.getProfile()
  })
  if (!before) return refused({ code: "uninitialized" })
  if (!before.soul) return refused({ code: "not-hatched" })
  const notNow = await d.checkAccepted(action, { getProfile: d.getProfile, now: d.now })
  if (notNow) return refused(toRemoteRefusal(notNow))

  const stamp: { at: number | null } = { at: null }
  const result = await d.requestInteraction({ kind: "user" }, action, itemId ? { itemId } : {}, {
    ...d.accessDeps,
    now: d.now,
    platform: d.platform,
    ...(d.role ? { role: d.role } : {}),
    isEnabled: () => d.getPetSettings().enabled,
    getProfile: d.getProfile,
    emit: (event) => {
      const at = d.now()
      stamp.at = at
      d.emit({ ...event, at })
    },
  })
  if (!result.ok) return refused(toRemoteRefusal(result.refusal))
  const at = stamp.at
  if (at === null) throw new Error("pet interaction was granted but never emitted")

  await d.settle()
  assertPetScopeCurrent(originScope)
  const after = await d.getProfile()
  if (!after) return refused({ code: "uninitialized" })
  if (INTERACTION_COOLDOWN_MS[action] !== undefined) {
    const gate = normalizeInteractionGate(after.interactionGate)
    if (gate.lastAtByKind[action] !== at) {
      if (!after.soul) return refused({ code: "not-hatched" })
      return refused({
        code: "cooling-down",
        kind: action,
        retryAfterMs: remainingCooldownMs(gate, action, d.now()),
      })
    }
  }
  const row = await d.findActivity(action, at)
  return {
    ok: true,
    grantedXp: row ? Math.max(0, row.xp) : Math.max(0, after.xp - before.xp),
    grantedCoins: Math.max(0, normalizeCoins(after.coins) - normalizeCoins(before.coins)),
  }
}

async function purchase(
  d: Resolved,
  request: ReturnType<typeof parsePetPurchaseRequest>,
  originScope: PetScopeToken
): Promise<PetPurchaseResult> {
  const unavailable = availabilityRefusal(d, false)
  if (unavailable) return unavailable
  assertPetScopeCurrent(originScope)
  const outcome =
    d.purchase === purchaseItem
      ? await purchaseItem(request.itemId, request.qty, { scope: originScope, now: d.now })
      : await d.purchase(request.itemId, request.qty)
  if (outcome.ok) return { ok: true, coins: normalizeCoins(outcome.coins) }
  switch (outcome.error) {
    case "unknown-item":
      return refused({ code: "unknown-item", itemId: request.itemId })
    case "insufficient-coins":
      return refused({ code: "insufficient-coins", itemId: request.itemId })
    default:
      return refused({ code: "uninitialized" })
  }
}

async function applyDecor(
  d: Resolved,
  request: ReturnType<typeof parsePetApplyRequest>,
  originScope: PetScopeToken
): Promise<PetApplyResult> {
  const unavailable = availabilityRefusal(d, false)
  if (unavailable) return unavailable
  const item = getPetItem(request.itemId)
  if (!item) return refused({ code: "unknown-item", itemId: request.itemId })
  if (item.consumable) return refused({ code: "not-decor", itemId: request.itemId })
  assertPetScopeCurrent(originScope)
  if (!(await d.getProfile())) return refused({ code: "uninitialized" })
  assertPetScopeCurrent(originScope)
  const outcome =
    d.consume === consumeItem
      ? await consumeItem(request.itemId, { scope: originScope, now: d.now })
      : await d.consume(request.itemId)
  if (outcome.ok) return { ok: true }
  switch (outcome.error) {
    case "unknown-item":
      return refused({ code: "unknown-item", itemId: request.itemId })
    case "not-owned":
      return refused({ code: "item-not-owned", itemId: request.itemId })
    case "not-hatched":
      return refused({ code: "not-hatched" })
    default:
      return refused({ code: "uninitialized" })
  }
}

async function rename(
  d: Resolved,
  request: ReturnType<typeof parsePetRenameRequest>,
  originScope: PetScopeToken
): Promise<PetRenameResult> {
  const unavailable = availabilityRefusal(d, false)
  if (unavailable) return unavailable
  if (!isValidPetName(request.name)) return refused({ code: "invalid-name" })
  // `renamePet` is a read-modify-write of the profile outside the event path,
  // which `enqueuePetWork` exists to serialize against the controller's own.
  // Re-verify the admission scope inside the serialized turn so an account
  // switch or reset while queued never renames another account's pet.
  const outcome = await d.serialize(async () => {
    assertPetScopeCurrent(originScope)
    const current = await d.getProfile()
    assertPetScopeCurrent(originScope)
    if (!current) return refused({ code: "uninitialized" })
    if (!current.soul) return refused({ code: "not-hatched" })
    const renamed =
      d.rename === renamePet
        ? await renamePet(request.name, d.now(), { alreadySerialized: true, scope: originScope })
        : await d.rename(request.name, d.now())
    const name = renamed?.soul?.name
    return name ? ({ ok: true, name } as const) : refused({ code: "invalid-name" })
  })
  return outcome
}

async function hatch(d: Resolved): Promise<PetHatchResult> {
  const unavailable = availabilityRefusal(d, false)
  if (unavailable) return unavailable
  const window = await withinWindow(d.hatch(d.getAppSettings()), d.slowWorkWindowMs)
  if (!window.settled) return { ok: true, state: "pending" }
  switch (window.value.status) {
    case "hatched":
    case "already-hatched":
      return { ok: true, state: window.value.status }
    case "no-profile":
      return refused({ code: "uninitialized" })
    case "failed":
      return refused({ code: "hatch-failed" })
  }
}

async function runChatTurn(
  d: Resolved,
  request: ReturnType<typeof parsePetChatSendRequest>,
  scope: PetScopeToken
): Promise<PetChatSendResult> {
  const unavailable = availabilityRefusal(d, false)
  if (unavailable) return unavailable
  const profile = await d.getProfile()
  if (!profile) return refused({ code: "uninitialized" })
  const at = d.now()
  const activeCharacterId = await d.resolveActiveCharacterId()
  const binding = activeCharacterId ? await getPetBinding(activeCharacterId) : undefined
  if (!isPetConversationScopeCurrent(scope)) {
    return { ok: true, status: "degraded", reason: "empty" }
  }
  // The host's own settings, view and history, behind `respondAsPet`'s PII
  // gate and speak limiter: a paired phone gets exactly the turn the desktop
  // console would have produced, and spends the same budget.
  const result = await d.respond({
    userText: request.text,
    view: computePetView(profile, binding ?? null, at),
    profile,
    appSettings: d.getAppSettings(),
    locale: request.locale,
    activeCharacterId,
    at,
  })
  if (!isPetConversationScopeCurrent(scope)) {
    return { ok: true, status: "degraded", reason: "empty" }
  }
  if (result.status === "ok") {
    if (result.emotion) d.enqueueOneShot(result.emotion)
    return {
      ok: true,
      status: "replied",
      reply: result.reply,
      ...(result.emotion ? { emotion: result.emotion } : {}),
    }
  }
  return { ok: true, status: "degraded", reason: result.reason }
}

async function chatList(
  d: Resolved,
  request: ReturnType<typeof parsePetChatListRequest>
): Promise<PetChatListResult> {
  if (d.platform === "headless") return { items: [] }
  // One extra row says whether an older page exists without a count query.
  const rows = await d.listChatPage(request.offset, request.pageSize + 1)
  const more = rows.length > request.pageSize
  // Newest page first, but each page reads top-to-bottom like the transcript.
  const items = rows.slice(0, request.pageSize).reverse()
  return {
    items,
    ...(more ? { nextPageToken: encodeChatPageToken(request.offset + request.pageSize) } : {}),
  }
}

async function chatClear(d: Resolved, originScope: PetScopeToken): Promise<PetChatClearResult> {
  if (d.platform === "headless") return refused({ code: "headless-host" })
  assertPetScopeCurrent(originScope)
  const dbName = originScope.databaseName
  // Fence in-flight turns and scrub private reply receipts BEFORE awaiting DB
  // clear, even when `clearChat` is overridden by a test double.
  bumpPetConversationGeneration(dbName)
  d.chatIntents.scrubDatabase(dbName)
  await d.clearChat()
  return { ok: true }
}

function scopedCallerKey(scope: PetScopeToken, command: string, callerDeviceId: string): string {
  return `${scope.databaseName}#${scope.databaseEpoch}:${command}:${callerDeviceId}`
}

/**
 * Answer one `pet_*` command. Validation failures throw (the bridge turns them
 * into an RPC error, as for every other arm); everything the pet itself
 * decides comes back as a value, `{ ok: false, refusal }` included.
 */
export async function dispatchPetHostCommand(
  command: string,
  payload: Record<string, unknown>,
  deps: PetHostDispatchDeps = {}
): Promise<unknown> {
  if (!isPetRemoteCommand(command)) throw new Error(`unsupported pet command: ${command}`)
  const callerDeviceId = parseCallerDeviceId(payload)
  const d = resolveDeps(deps)
  const originScope = capturePetScope()

  switch (command) {
    case PET_REMOTE_COMMANDS.get:
      return buildPetRemoteSnapshot(d.snapshot) satisfies Promise<PetRemoteSnapshot>
    case PET_REMOTE_COMMANDS.chatList:
      return chatList(d, parsePetChatListRequest(payload))
    case PET_REMOTE_COMMANDS.act: {
      const request = parsePetActRequest(payload)
      return d.ledger.run(
        scopedCallerKey(originScope, command, callerDeviceId),
        parseIdempotencyKey(payload),
        () => act(d, request, originScope)
      )
    }
    case PET_REMOTE_COMMANDS.itemPurchase: {
      const request = parsePetPurchaseRequest(payload)
      return d.ledger.run(
        scopedCallerKey(originScope, command, callerDeviceId),
        parseIdempotencyKey(payload),
        () => purchase(d, request, originScope)
      )
    }
    case PET_REMOTE_COMMANDS.chatSend: {
      const request = parsePetChatSendRequest(payload)
      const idempotencyKey = parseIdempotencyKey(payload)
      // Pre-check refusal before occupying a chat-intent slot so a headless
      // brain or starting desktop does not leave an entry behind.
      const unavailable = availabilityRefusal(d, false)
      if (unavailable) return unavailable
      return d.chatIntents.runChat(callerDeviceId, idempotencyKey, d.slowWorkWindowMs, (scope) =>
        runChatTurn(d, request, scope)
      )
    }
    case PET_REMOTE_COMMANDS.itemApply:
      return applyDecor(d, parsePetApplyRequest(payload), originScope)
    case PET_REMOTE_COMMANDS.rename:
      return rename(d, parsePetRenameRequest(payload), originScope)
    case PET_REMOTE_COMMANDS.soulGenerate:
      return hatch(d)
    case PET_REMOTE_COMMANDS.chatClear:
      return chatClear(d, originScope)
  }
}
