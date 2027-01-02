// The one writer for `AppSettings.petSettings`, and the follower that keeps
// every pet window's copy of it fresh.
//
// A settings patch replaces the whole nested pet record. Saving a resting
// spot from an old copy could undo a newer tray toggle or size change.
//
//  - The main window re-reads the owning account's persisted record under a
//    Web Lock and applies the updater, never a caller's snapshot. Secondary
//    windows delegate narrow desktop patches to that owner and await its ack.
//    A captured database and active-scope guard fence account switches.
//  - The owner broadcasts an allowlisted presentation snapshot. Secondary
//    followers replace only their pet presentation fields without opening the
//    account database or receiving account keys or user text.
//    Owner epochs and revisions reject stale replies.
//
// Writers elsewhere in the app (`saveSettings` callers that never touch
// `petSettings`) are unaffected: a patch without the key never replaces it.

import { getSettings, saveSettings } from "@/lib/db/settings"
import { petSettingsView } from "./settings"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
  type PetSettings,
} from "@cognia/plugin-contract/types/pet/index"
import { z } from "zod"
import { getWindowRole } from "@/lib/platform/window-role"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { getPetWindowPosition, type PetPositionSample } from "@/lib/tauri/pet-window"

// Secondary windows have no account cipher. Project the display preferences
// only; everything else stays in the main window.
const presentationSchema = z.object({
  enabled: z.boolean(),
  motion: z.enum(["auto", "full", "reduced"]),
  skinId: z.enum(["svg", "live2d", "sprite-v2", "media"]).optional(),
  activeLive2dModelId: z.string().max(200).optional(),
  activeSpritePackId: z.string().max(200).optional(),
  activeMediaPackId: z.string().max(200).optional(),
  lowPower: z.boolean().optional(),
  gazeFollowing: z.boolean().optional(),
  desktopPet: z
    .object({
      enabled: z.boolean().default(DEFAULT_PET_DESKTOP_OVERLAY.enabled),
      clickThrough: z.boolean().default(DEFAULT_PET_DESKTOP_OVERLAY.clickThrough),
      size: z.number().min(64).max(512).default(DEFAULT_PET_DESKTOP_OVERLAY.size),
      position: z
        .object({ x: z.number(), y: z.number(), space: z.literal("desktop").optional() })
        .nullable()
        .optional(),
    })
    .optional(),
})
let presentationRevision = 0
let ownerAccountScope = "",
  ownerScopeToken = ""
function scopeToken(scope: string) {
  if (ownerAccountScope !== scope) {
    ownerAccountScope = scope
    ownerScopeToken = crypto.randomUUID()
  }
  return ownerScopeToken
}
let secondaryPresentation:
  | {
      settings: PetSettings
      owner: string
      scope: string
      revision: number
      applyLocal: (next: PetSettings) => void
    }
  | undefined
const pendingDesktopRequests = new Set<() => void>()
const preferencePatchSchema = z
  .object({ enabled: z.boolean().optional(), clickThrough: z.boolean().optional() })
  .strict()
  .refine((value) => Object.keys(value).length > 0)
const desktopPatchSchema = z.union([
  preferencePatchSchema,
  z
    .object({
      position: z.object({ x: z.int(), y: z.int(), positionGeneration: z.int().nonnegative() }),
    })
    .strict(),
])
function presentationMessage(
  settings: PetSettings,
  revision = ++presentationRevision,
  accountScope = DEFAULT_DEPS.accountScope()
) {
  const parsed = presentationSchema.safeParse(settings)
  return parsed.success
    ? {
        presentation: parsed.data,
        presentationRevision: revision,
        presentationScope: scopeToken(accountScope),
      }
    : {}
}

/** BroadcastChannel name shared by every pet window. */
export const PET_SETTINGS_CHANNEL = "cognia-pet-settings"

/** Web Lock name that serializes pet-settings writes across windows. */
export const PET_SETTINGS_LOCK = "cognia-pet-settings-write"

/** Wire message. Versioned so a future shape change can be ignored safely. */
export interface PetSettingsChangedMessage {
  v: 1
  kind: "pet-settings-changed"
  /** Realm that wrote, so it does not reload its own write. */
  from: string
  presentation?: z.infer<typeof presentationSchema>
  presentationRevision?: number
  presentationScope?: string
}

/** Produces the next record from the latest persisted one. */
export type PetSettingsUpdater = (latest: PetSettings) => PetSettings | Promise<PetSettings>

/** Injectable side effects, for tests and for callers outside React. */
export interface PetSettingsSyncDeps {
  accountScope(): string
  readPersisted: () => Promise<PetSettings>
  write: (next: PetSettings) => Promise<void>
  withLock: <T>(task: () => Promise<T>) => Promise<T>
  openChannel: (
    name: string
  ) => Pick<
    BroadcastChannel,
    "postMessage" | "close" | "addEventListener" | "removeEventListener"
  > | null
  /** Replace this window's in-memory `petSettings` slice. */
  applyLocal: (next: PetSettings) => void
}

// One id per JavaScript realm (one per webview), never persisted.
const REALM_ID = `pet-settings-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`

/** Serializes writes inside this realm when the Web Lock API is missing. */
let localQueue: Promise<unknown> = Promise.resolve()

function defaultWithLock<T>(task: () => Promise<T>): Promise<T> {
  const locks =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { locks?: LockManager }).locks
      : undefined
  if (locks && typeof locks.request === "function") {
    return locks.request(PET_SETTINGS_LOCK, { mode: "exclusive" }, task) as Promise<T>
  }
  const next = localQueue.catch(() => undefined).then(task)
  localQueue = next
  return next
}

function defaultOpenChannel(name: string): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null
  try {
    return new BroadcastChannel(name)
  } catch {
    return null
  }
}

const DEFAULT_DEPS: PetSettingsSyncDeps = {
  accountScope: () => getDb().name,
  readPersisted: async () => (await getSettings()).petSettings ?? DEFAULT_PET_SETTINGS,
  write: async (next) => {
    await petSettingsView.update({ petSettings: next })
  },
  withLock: defaultWithLock,
  openChannel: defaultOpenChannel,
  applyLocal: (next) => petSettingsView.applyLocal({ petSettings: next }),
}

function resolveDeps(deps: Partial<PetSettingsSyncDeps> | undefined): PetSettingsSyncDeps {
  return deps ? { ...DEFAULT_DEPS, ...deps } : DEFAULT_DEPS
}

function scopedOwnerDeps(d: PetSettingsSyncDeps, db = getDb()): PetSettingsSyncDeps {
  const database = captureDatabaseScope()
  const assertActive = () => {
    database.assertActive()
    if (getDb() !== db) throw new Error("Pet account changed")
  }
  const scope = { db, assertActive }
  return {
    ...d,
    readPersisted: async () => (await getSettings(scope)).petSettings ?? DEFAULT_PET_SETTINGS,
    write: async (next) => {
      const saved = await saveSettings({ petSettings: next }, { scope })
      assertActive()
      DEFAULT_DEPS.applyLocal(saved.petSettings ?? DEFAULT_PET_SETTINGS)
    },
  }
}

function isChangedMessage(data: unknown): data is PetSettingsChangedMessage {
  if (!data || typeof data !== "object") return false
  const m = data as Partial<PetSettingsChangedMessage>
  return m.v === 1 && m.kind === "pet-settings-changed" && typeof m.from === "string"
}

/**
 * Apply `updater` to the latest persisted pet settings and save the result.
 * Returns the record that is now persisted. An updater that returns its input
 * unchanged writes nothing and broadcasts nothing.
 */
export async function updatePetSettings(
  updater: PetSettingsUpdater,
  deps?: Partial<PetSettingsSyncDeps>
): Promise<PetSettings> {
  const role = getWindowRole()
  if (!deps && role === "overlay")
    throw new Error("Pet preferences must be saved by the main window")
  const base = resolveDeps(deps)
  const d = !deps ? scopedOwnerDeps(base) : base
  return d.withLock(async () => {
    const latest = await d.readPersisted()
    const updated = await updater(latest)
    if (updated !== latest) {
      await d.write(updated)
      notifySettingsPeers(d)
    }
    return updated
  })
}

/** The deletion transaction has already changed the settings and bindings together. */
export async function removePetSkinAsset(
  remove: () => Promise<void>,
  scope: { assertActive(): void },
  deps?: Partial<PetSettingsSyncDeps>
): Promise<void> {
  if (getWindowRole() === "overlay") throw new Error("Pet assets belong to the main window")
  const d = deps ? resolveDeps(deps) : scopedOwnerDeps(DEFAULT_DEPS)
  await d.withLock(async () => {
    scope.assertActive()
    await remove()
    scope.assertActive()
    const latest = await d.readPersisted()
    scope.assertActive()
    d.applyLocal(latest)
    notifySettingsPeers(d)
  })
}

function notifySettingsPeers(d: PetSettingsSyncDeps) {
  // The desktop owner publishes from its committed settings view, including restores.
  if (getWindowRole() === "main") return
  const channel = d.openChannel(PET_SETTINGS_CHANNEL)
  if (channel) {
    const message: PetSettingsChangedMessage = {
      v: 1,
      kind: "pet-settings-changed",
      from: REALM_ID,
    }
    try {
      channel.postMessage(message)
    } finally {
      channel.close()
    }
  }
}

/**
 * Patch the nested desktop-overlay record on the latest persisted settings.
 * The figure's position, size and click-through fields are written
 * from different windows, so the merge must happen against the fresh record,
 * never against a component's props.
 */
export function updateDesktopPetSettings(
  patch: (
    latest: NonNullable<PetSettings["desktopPet"]>,
    pet: PetSettings
  ) => Partial<NonNullable<PetSettings["desktopPet"]>>,
  defaults: NonNullable<PetSettings["desktopPet"]>,
  deps?: Partial<PetSettingsSyncDeps>
): Promise<PetSettings> {
  const role = getWindowRole()
  if (!deps && role === "overlay") {
    const current = secondaryPresentation
    if (!current) return Promise.reject(new Error("Pet presentation is not ready"))
    const parsed = preferencePatchSchema.safeParse(
      patch(current.settings.desktopPet ?? defaults, current.settings)
    )
    if (!parsed.success) return Promise.reject(new Error("Unsupported desktop pet patch"))
    return requestDesktopPatch(parsed.data, current).then(({ settings }) => settings)
  }
  return updatePetSettings((latest) => {
    const desktop = latest.desktopPet ?? defaults
    return { ...latest, desktopPet: { ...desktop, ...patch(desktop, latest) } }
  }, deps)
}

/** Check the native resting point under the same lock as reset. A move can be
 * superseded after native acknowledgement but before the owner gets its message. */
export async function savePetRestingPosition(
  position: PetPositionSample,
  deps?: Partial<PetSettingsSyncDeps>
): Promise<boolean> {
  if (!deps && getWindowRole() === "overlay") {
    const current = secondaryPresentation
    if (!current) throw new Error("Pet presentation is not ready")
    return (await requestDesktopPatch({ position }, current)).applied
  }
  return (await commitDesktopPatch({ position }, deps)).applied
}

async function commitDesktopPatch(
  patch: z.infer<typeof desktopPatchSchema>,
  deps?: Partial<PetSettingsSyncDeps>
) {
  let applied = false
  const settings = await updatePetSettings(async (latest) => {
    const desktop = latest.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY
    if ("position" in patch) {
      const { x, y, positionGeneration } = patch.position
      const current = await getPetWindowPosition()
      if (
        !current ||
        current.x !== x ||
        current.y !== y ||
        current.positionGeneration !== positionGeneration
      )
        return latest
      applied = true
      return {
        ...latest,
        desktopPet: { ...desktop, position: { x, y, space: "desktop" as const } },
      }
    }
    applied = true
    return { ...latest, desktopPet: { ...desktop, ...patch } }
  }, deps)
  return { settings, applied }
}

function requestDesktopPatch(
  patch: z.infer<typeof desktopPatchSchema>,
  owner: NonNullable<typeof secondaryPresentation>
): Promise<{ settings: PetSettings; applied: boolean }> {
  const channel = defaultOpenChannel(PET_SETTINGS_CHANNEL)
  if (!channel) return Promise.reject(new Error("Pet settings channel unavailable"))
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const finish = (error?: Error, settings?: PetSettings, applied = false) => {
      clearTimeout(timer)
      channel.removeEventListener("message", receive)
      channel.close()
      pendingDesktopRequests.delete(cancel)
      if (error) reject(error)
      else resolve({ settings: settings!, applied })
    }
    const receive = (event: MessageEvent) => {
      const value = event.data
      if (
        value?.v !== 1 ||
        value.kind !== "pet-desktop-result" ||
        value.requestId !== requestId ||
        value.from !== owner.owner
      )
        return
      const current = secondaryPresentation
      if (!current || current.owner !== owner.owner || current.scope !== owner.scope) {
        finish(new Error("Pet presentation changed before the update completed"))
        return
      }
      const parsed = presentationSchema.safeParse(value.presentation)
      if (value.error || value.presentationScope !== owner.scope || !parsed.success)
        finish(new Error("Main window rejected the pet settings update"))
      else {
        if (!Number.isSafeInteger(value.presentationRevision)) {
          finish(new Error("Invalid pet presentation revision"))
          return
        }
        if (value.presentationRevision <= current.revision) {
          finish(undefined, current.settings, value.applied)
          return
        }
        const settings = { ...DEFAULT_PET_SETTINGS, ...parsed.data }
        secondaryPresentation = { ...current, settings, revision: value.presentationRevision }
        current.applyLocal(settings)
        finish(undefined, settings, value.applied)
      }
    }
    const timer = setTimeout(() => finish(new Error("Main window did not save pet settings")), 5000)
    const cancel = () => finish(new Error("Pet settings follower was disposed"))
    pendingDesktopRequests.add(cancel)
    channel.addEventListener("message", receive)
    channel.postMessage({
      v: 1,
      kind: "pet-desktop-patch",
      requestId,
      from: REALM_ID,
      owner: owner.owner,
      scope: owner.scope,
      patch,
    })
  })
}

/**
 * Reload the owning window's settings on a change broadcast and publish
 * the figure's presentation from the main desktop window.
 * Returns a disposer. A no-op where BroadcastChannel does not exist.
 */
export function startPetSettingsFollower(deps?: Partial<PetSettingsSyncDeps>): () => void {
  const d = resolveDeps(deps)
  const channel = d.openChannel(PET_SETTINGS_CHANNEL)
  if (!channel) return () => {}
  let disposed = false
  const role = getWindowRole()
  const project = (settings: PetSettings, revision: number, scope: string) =>
    channel.postMessage({
      v: 1,
      kind: "pet-settings-changed",
      from: REALM_ID,
      ...presentationMessage(settings, revision, scope),
    })
  const stopWatching =
    role === "main"
      ? petSettingsView.subscribe((current, previous) => {
          if (!current || current.petSettings === previous?.petSettings) return
          project(
            current.petSettings ?? DEFAULT_PET_SETTINGS,
            ++presentationRevision,
            d.accountScope()
          )
        })
      : undefined
  const publish = async () => {
    const revision = ++presentationRevision
    const scope = d.accountScope()
    const settings = await d.readPersisted()
    if (!disposed && d.accountScope() === scope) project(settings, revision, scope)
  }
  // Coalesce a burst of writes (a slider drag) into one trailing read.
  let reading: Promise<void> | null = null
  let again = false
  const refresh = () => {
    if (reading) {
      again = true
      return
    }
    reading = (async () => {
      do {
        again = false
        try {
          const fresh = await d.readPersisted()
          if (!disposed) d.applyLocal(fresh)
        } catch (err) {
          console.warn("pet settings follower: could not re-read settings", err)
        }
      } while (again && !disposed)
      reading = null
    })()
  }
  const onMessage = (event: MessageEvent) => {
    if (disposed || event.data?.from === REALM_ID) return
    if (role === "main" && event.data?.v === 1 && event.data?.kind === "pet-desktop-patch") {
      const message = event.data,
        parsed = desktopPatchSchema.safeParse(message.patch),
        scope = d.accountScope()
      if (
        message.owner !== REALM_ID ||
        typeof message.requestId !== "string" ||
        message.requestId.length > 128
      )
        return
      const reply = (value: Record<string, unknown>) => {
        if (!disposed)
          channel.postMessage({
            v: 1,
            kind: "pet-desktop-result",
            requestId: message.requestId,
            from: REALM_ID,
            ...value,
          })
      }
      if (!parsed.success || message.scope !== scopeToken(scope)) {
        reply({ error: true })
        return
      }
      const current = () => {
        if (disposed || d.accountScope() !== scope) throw new Error("Pet account changed")
      }
      const ownerDeps = deps ? d : scopedOwnerDeps(d)
      void commitDesktopPatch(parsed.data, {
        ...ownerDeps,
        write: async (next) => {
          current()
          await ownerDeps.write(next)
        },
      })
        .then(({ settings, applied }) => {
          current()
          reply({ ...presentationMessage(settings, undefined, scope), applied })
        })
        .catch(() => reply({ error: true }))
      return
    }
    if (
      role === "main" &&
      event.data?.v === 1 &&
      event.data?.kind === "pet-settings-request" &&
      typeof event.data.from === "string"
    ) {
      void publish().catch(() => {})
      return
    }
    if (isChangedMessage(event.data)) refresh()
  }
  channel.addEventListener("message", onMessage as EventListener)
  if (role === "main") void publish().catch(() => {})
  return () => {
    disposed = true
    stopWatching?.()
    channel.removeEventListener("message", onMessage as EventListener)
    channel.close()
  }
}

/** The figure receives presentation data even when its route runs without a Tauri label. */
export function followPetPresentation(
  applyLocal: (next: PetSettings) => void,
  openChannel: PetSettingsSyncDeps["openChannel"] = defaultOpenChannel
): () => void {
  const channel = openChannel(PET_SETTINGS_CHANNEL)
  if (!channel) return () => {}
  const retiredRealms = new Set<string>()
  let mainRealm: string | undefined
  let latestRevision = 0
  const onMessage = ({ data }: MessageEvent) => {
    if (!isChangedMessage(data) || data.from === REALM_ID || retiredRealms.has(data.from)) return
    const { presentationRevision: revision, presentationScope: scope } = data
    if (revision === undefined || !Number.isSafeInteger(revision) || revision < 1) return
    const parsed = presentationSchema.safeParse(data.presentation)
    if (!parsed.success) return
    if (mainRealm !== data.from) {
      if (mainRealm) retiredRealms.add(mainRealm)
      mainRealm = data.from
      latestRevision = 0
    }
    if (revision <= latestRevision) return
    if (
      secondaryPresentation?.owner === data.from &&
      secondaryPresentation.scope === scope &&
      revision <= secondaryPresentation.revision
    )
      return
    latestRevision = revision
    const settings = { ...DEFAULT_PET_SETTINGS, ...parsed.data }
    secondaryPresentation =
      typeof scope === "string"
        ? { settings, owner: data.from, scope, revision, applyLocal }
        : undefined
    applyLocal(settings)
  }
  channel.addEventListener("message", onMessage as EventListener)
  channel.postMessage({ v: 1, kind: "pet-settings-request", from: REALM_ID })
  return () => {
    channel.removeEventListener("message", onMessage as EventListener)
    channel.close()
    secondaryPresentation = undefined
    for (const cancel of [...pendingDesktopRequests]) cancel()
  }
}

/** Test seam: this realm's writer id. */
export function petSettingsRealmIdForTest(): string {
  return REALM_ID
}
