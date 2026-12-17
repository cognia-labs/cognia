/**
 * The desktop host's half of an Artifact App (ADR-0261 §5, §6): its OS entry
 * and its window. Rust owns both (`crates/cognia-desktop-entries`,
 * `crates/cognia-artifact-apps`); the main window asks for them here.
 *
 * Every call carries the Install's `operationGeneration`: the host refuses a
 * request older than the newest it has seen for that Install, so a late
 * "create" can never resurrect an entry a newer "remove" took away.
 */
import { invoke, type InvokeArgs } from "@tauri-apps/api/core"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { isTauri } from "@/lib/platform/detect"
import { isUnregisteredCommandError } from "@/lib/tauri/command-error"
import { artifactAppEntryCommands, hasArtifactAppEntryCommands } from "./flag"

export interface CreateEntryInput {
  installId: string
  displayName: string
  /** The icon as PNG, at most 1024×1024. */
  iconPng: Uint8Array
  operationGeneration: number
}

export interface EntryStatus {
  /** A receipt exists for this Install. */
  known: boolean
  /** The entry is on disk where the receipt says, and is ours. */
  present: boolean
  /** The entry may launch: it is not marked for removal. */
  launchable: boolean
}

/**
 * What the operations need from the host; tests pass a fake.
 *
 * Only `createEntry` makes something. The other three clean up or report, and
 * on a desktop build that does not register their commands (every build
 * today, see `flag.ts`) they answer as if nothing exists: no build has ever
 * created an entry or opened an app window, so there is nothing to remove or
 * close. That keeps an Install, half-made by an earlier build, removable.
 */
export interface ArtifactAppNative {
  /**
   * Create or replace the OS entry and verify it. Rejects when the build has
   * no native side: an Install must never be recorded as having an entry it
   * does not have.
   */
  createEntry(input: CreateEntryInput): Promise<void>
  /**
   * Mark the entry unlaunchable at once, then remove it. Idempotent. Resolves
   * without doing anything when the build has no native side.
   */
  removeEntry(installId: string, operationGeneration: number): Promise<void>
  /**
   * What the host knows about the entry, for repair. Unknown and absent when
   * the build has no native side.
   */
  entryStatus(installId: string): Promise<EntryStatus>
  /**
   * Close the app's window and end its run lease, if it runs. Resolves
   * without doing anything when the build has no native side.
   */
  closeWindow(installId: string): Promise<void>
}

/** What the host knows about an entry no build could have made. */
const NO_ENTRY: EntryStatus = { known: false, present: false, launchable: false }

function toBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

/**
 * Invoke a command that only removes, closes or reports, answering `absent`
 * when this desktop build does not register it (`isUnregisteredCommandError`
 * reads Tauri's exact rejection). Any other rejection, a refusal from a build
 * that does have the command included, propagates.
 */
async function invokeCleanup<T>(command: string, args: InvokeArgs, absent: T): Promise<T> {
  try {
    return await invoke<T>(command, args)
  } catch (error) {
    if (isUnregisteredCommandError(error, command, getCurrentWindow().label)) return absent
    throw error
  }
}

export const desktopArtifactAppNative: ArtifactAppNative = {
  async createEntry(input) {
    if (!hasArtifactAppEntryCommands()) throw new Error("artifact_app_unavailable")
    await invoke(artifactAppEntryCommands.create, {
      request: {
        installId: input.installId,
        displayName: input.displayName,
        iconPngBase64: toBase64(input.iconPng),
        operationGeneration: input.operationGeneration,
      },
    })
  },
  async removeEntry(installId, operationGeneration) {
    await invokeCleanup<void>(
      artifactAppEntryCommands.remove,
      { request: { installId, operationGeneration } },
      undefined
    )
  },
  entryStatus(installId) {
    return invokeCleanup<EntryStatus>(
      artifactAppEntryCommands.status,
      { installId },
      { ...NO_ENTRY }
    )
  },
  async closeWindow(installId) {
    await invokeCleanup<void>(artifactAppEntryCommands.close, { installId }, undefined)
  },
}

/**
 * Off the desktop there is no OS entry and no app window, so there is nothing
 * to create, remove or close. Installs are only ever made on the desktop
 * (`flag.ts`); this lets a web or phone client still remove a record it holds.
 */
export const absentArtifactAppNative: ArtifactAppNative = {
  async createEntry() {
    throw new Error("artifact app entries exist only on the desktop")
  },
  async removeEntry() {},
  async entryStatus() {
    return { ...NO_ENTRY }
  },
  async closeWindow() {},
}

/** The host side for wherever this code runs. */
export function hostArtifactAppNative(): ArtifactAppNative {
  return isTauri() ? desktopArtifactAppNative : absentArtifactAppNative
}
