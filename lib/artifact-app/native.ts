/**
 * The desktop host's half of an Artifact App (ADR-0261 §5, §6): its OS entry
 * and its window. Rust owns both (`crates/cognia-desktop-entries`,
 * `crates/cognia-artifact-apps`); the main window asks for them here.
 *
 * Every call carries the Install's `operationGeneration`: the host refuses a
 * request older than the newest it has seen for that Install, so a late
 * "create" can never resurrect an entry a newer "remove" took away.
 */
import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/platform/detect"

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

/** What the operations need from the host; tests pass a fake. */
export interface ArtifactAppNative {
  /** Create or replace the OS entry and verify it. */
  createEntry(input: CreateEntryInput): Promise<void>
  /** Mark the entry unlaunchable at once, then remove it. Idempotent. */
  removeEntry(installId: string, operationGeneration: number): Promise<void>
  /** What the host knows about the entry, for repair. */
  entryStatus(installId: string): Promise<EntryStatus>
  /** Close the app's window and end its run lease, if it runs. */
  closeWindow(installId: string): Promise<void>
}

function toBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

export const desktopArtifactAppNative: ArtifactAppNative = {
  async createEntry(input) {
    await invoke("artifact_app_entry_create", {
      request: {
        installId: input.installId,
        displayName: input.displayName,
        iconPngBase64: toBase64(input.iconPng),
        operationGeneration: input.operationGeneration,
      },
    })
  },
  async removeEntry(installId, operationGeneration) {
    await invoke("artifact_app_entry_remove", { request: { installId, operationGeneration } })
  },
  entryStatus(installId) {
    return invoke<EntryStatus>("artifact_app_entry_status", { installId })
  },
  async closeWindow(installId) {
    await invoke("artifact_app_window_close", { installId })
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
    return { known: false, present: false, launchable: false }
  },
  async closeWindow() {},
}

/** The host side for wherever this code runs. */
export function hostArtifactAppNative(): ArtifactAppNative {
  return isTauri() ? desktopArtifactAppNative : absentArtifactAppNative
}
