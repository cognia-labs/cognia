"use client"

/**
 * Single source of truth for resolving the user's app profile: how they
 * appear in this app (`AppSettings.profile`), stored with this local
 * profile's settings.
 *
 * Precedence: custom profile (`AppSettings.profile`) > credential-derived
 * (active Anthropic account's email prefix) > `null` (callers render their
 * own i18n fallback). Centralised here so the AccountCard, the Profile
 * section, and any future surface agree on the same identity.
 *
 * # Three names, three records
 *
 * The app profile's display name is one of three names a person meets, and
 * `displayNameSource` says which record the one shown came from, so a surface
 * can label it. Renaming here changes only `AppSettings.profile.displayName`:
 * the local profile's name (`LocalAccountRecord.displayName`, renamed in the
 * account manager) and the cloud account's name (the identity provider's)
 * stay as they are. When no name was set, the model subscription's email
 * prefix stands in, and the source says so instead of presenting it as a
 * name somebody chose.
 *
 * # Profile switches
 *
 * Switching profiles in place leaves the previous profile's settings in the
 * store until the row of the newly opened database is read back
 * (`stores/settings/follow-stored-settings.ts`). Each settings object is
 * tagged with the database it was published from; while the one in the store
 * belongs to another database, this reports nothing loaded rather than the
 * previous profile's avatar and name, and refuses to write: merging another
 * profile's fields into this profile's row would copy them across.
 *
 * Writes go through `save()` which read-modify-merges the WHOLE `profile`
 * object before handing it to the serialized settings write queue — a
 * partial patch must never drop sibling profile fields (same clobber class
 * that once wiped `customThemes`, see `lib/db/settings.ts:saveSettings`).
 */

import { useCallback, useSyncExternalStore } from "react"

import type { UserProfile } from "@cognia/agent-config-types"
import { activeDatabaseName, onActiveDatabaseChange } from "@/lib/db/schema"
import { useActiveAnthropicCredential } from "@/lib/subscription/anthropic/hooks"
import { useSettingsStore } from "@/stores/settings/settings-store"

/** Which record the resolved display name was read from. */
export type DisplayNameSource = "app-profile" | "subscription-email"

/** Pure precedence: custom display name > email prefix > null. */
export function resolveDisplayName(
  profile: UserProfile | undefined,
  email: string | undefined
): string | null {
  return resolveDisplayNameWithSource(profile, email)?.name ?? null
}

/** {@link resolveDisplayName}, with the record the name came from. */
export function resolveDisplayNameWithSource(
  profile: UserProfile | undefined,
  email: string | undefined
): { name: string; source: DisplayNameSource } | null {
  const custom = profile?.displayName?.trim()
  if (custom) return { name: custom, source: "app-profile" }
  if (email && email.includes("@")) {
    const prefix = email.split("@")[0]
    if (prefix) return { name: prefix, source: "subscription-email" }
  }
  return null
}

/** Pure accessor; empty string is treated as unset. */
export function resolveAvatarUrl(profile: UserProfile | undefined): string | null {
  return profile?.avatarDataUrl ? profile.avatarDataUrl : null
}

/**
 * The database each settings object was published from, by name. Tagged when
 * the store publishes it (the subscription below) and, for an object the
 * subscription never saw, when a hook first reads it.
 */
const settingsSources = new WeakMap<object, string>()

function tagSettings(settings: object | null | undefined): string | null {
  if (!settings) return null
  let source = settingsSources.get(settings)
  if (source === undefined) {
    source = activeDatabaseName()
    settingsSources.set(settings, source)
  }
  return source
}

// Tag at publish time, before any render reads the object: a component that
// first renders after a database switch would otherwise tag the previous
// profile's object with the new name.
if (typeof useSettingsStore.subscribe === "function") {
  tagSettings(useSettingsStore.getState().settings)
  useSettingsStore.subscribe((state) => {
    tagSettings(state.settings)
  })
}

function subscribeDatabaseSwitch(listener: () => void): () => void {
  return onActiveDatabaseChange(() => listener())
}

/** Before hydration nothing has switched, so nothing reads as another profile's. */
function serverDatabaseName(): string | null {
  return null
}

/** Do the store's settings belong to the database open now? */
function settingsBelongToOpenDatabase(
  settings: object | null | undefined,
  openDatabase: string | null
): boolean {
  if (!settings || openDatabase === null) return true
  return tagSettings(settings) === openDatabase
}

export interface UseUserProfileResult {
  /** The stored profile blob (never null — defaults to `{}`). */
  profile: UserProfile
  /** Whether the settings store finished hydrating this profile's settings. */
  loaded: boolean
  /** Custom > credential-derived > null. */
  resolvedDisplayName: string | null
  /** Where `resolvedDisplayName` came from, or `null` when nothing resolved. */
  displayNameSource: DisplayNameSource | null
  /** Custom avatar data URL or null (callers fall back to initials). */
  resolvedAvatarUrl: string | null
  /** Active credential email ("" when signed out). */
  email: string
  /** Whether the credential lookup is still in flight. */
  credentialLoading: boolean
  /**
   * Read-modify-merge patch of the profile blob (bumps `updatedAt`). Does
   * nothing while the store still holds another profile's settings.
   */
  save: (patch: Partial<UserProfile>) => Promise<void>
}

export function useUserProfile(): UseUserProfileResult {
  const settings = useSettingsStore((s) => s.settings)
  const storeLoaded = useSettingsStore((s) => s.loaded)
  const saveSettings = useSettingsStore((s) => s.save)
  const { credential, loading: credentialLoading } = useActiveAnthropicCredential()
  const openDatabase = useSyncExternalStore(
    subscribeDatabaseSwitch,
    activeDatabaseName,
    serverDatabaseName
  )

  const current = settingsBelongToOpenDatabase(settings, openDatabase)
  const profile = (current ? settings?.profile : undefined) ?? {}
  const email = current ? (credential?.email ?? "") : ""
  const resolved = resolveDisplayNameWithSource(profile, email || undefined)

  const save = useCallback(
    async (patch: Partial<UserProfile>) => {
      // Re-read from the store at call time: the closure's `profile` may be
      // stale when two edits race within one render.
      const latest = useSettingsStore.getState().settings
      // An edit made for the profile that was just switched away from has no
      // row to land in: this database belongs to another profile.
      if (!settingsBelongToOpenDatabase(latest, activeDatabaseName())) return
      const base = latest?.profile ?? {}
      await saveSettings({ profile: { ...base, ...patch, updatedAt: Date.now() } })
    },
    [saveSettings]
  )

  return {
    profile,
    loaded: storeLoaded && current,
    resolvedDisplayName: resolved?.name ?? null,
    displayNameSource: resolved?.source ?? null,
    resolvedAvatarUrl: resolveAvatarUrl(profile),
    email,
    credentialLoading,
    save,
  }
}
