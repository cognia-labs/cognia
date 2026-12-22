// User-facing pet preferences (ADR-0273). Persisted as `AppSettings.petSettings`
// and written only through `lib/pet/settings-sync.ts`.

/** Motion preference: follow the OS, or force on/off regardless. */
export type PetMotionPreference = "auto" | "full" | "reduced"

/** Kept structural so this leaf package has no dependency on app-local types. */
export type PetSkinId = "svg" | "live2d" | "sprite-v2" | "media"

/** The coordinate space of a saved pet-figure position (see `position`). */
export type PetPositionSpace = "desktop"

/**
 * The pet figure's transparent always-on-top window (Tauri only). The window's
 * screen position is the single source of truth here: the window-state plugin
 * denylists the "pet" window so this field owns it.
 */
export interface PetDesktopOverlaySettings {
  /**
   * Whether the pet figure's window is open. Opening it is a summon, so every
   * summon path sets {@link PetSettings.enabled} too.
   */
  enabled: boolean
  /** Whether the figure ignores cursor events (click-through). Off by default. */
  clickThrough: boolean
  /** Render box size in px for the figure. */
  size: number
  /**
   * Persisted top-left of the figure's window, or null to center on first open.
   * In desktop units when `space` is `"desktop"`: points on macOS, physical
   * pixels elsewhere. The native open ignores a position without `space`.
   */
  position?: { x: number; y: number; space?: PetPositionSpace } | null
  /**
   * Whether the figure stays on screen over full-screen apps. Off by default:
   * a full-screen app hides it. macOS decides this through the figure panel's
   * collection behavior, Windows by watching for a full-screen app. Linux has
   * no full-screen detection, so there the figure shows over everything and
   * Settings marks the switch unavailable.
   */
  showOverFullscreen?: boolean
}

/** The pet card's window (Tauri only). */
export interface PetCardSettings {
  /** Keep the card above other windows and on every Space. Off by default. */
  pinned: boolean
  /**
   * Where the card last came to rest (top-left, desktop units), used when it
   * opens with the figure turned off. Null until it has been placed.
   */
  lastPosition: { x: number; y: number; space?: PetPositionSpace } | null
  /**
   * The card's one-time offer to set a shortcut for it has been answered
   * (taken or declined), so it is not offered again.
   */
  shortcutOffered: boolean
}

/** The sources of the pet's own messages, and when it keeps quiet. */
export interface PetPushSettings {
  /** Good morning and good evening, at the first activity of that part of the day. */
  greeting: boolean
  /** News on the topics of the watch list, and offers to watch a new one. */
  brief: boolean
  /** A scheduled task that has come due. */
  reminder: boolean
  /** Only reminders push between these times ("HH:mm", local, may wrap midnight). */
  quietHours: { enabled: boolean; start: string; end: string }
}

export interface PetSettings {
  /**
   * Master switch — when false the pet runtime never mounts. Summoning the
   * figure (shortcut, tray, ⌘K, the figure switch, the agent's `pet_show`)
   * turns it back on; hiding the figure never turns it off.
   * Desktop app only: web and mobile never host the pet, whatever this says.
   */
  enabled: boolean
  /** Override `prefers-reduced-motion`. */
  motion: PetMotionPreference
  /**
   * Which skin renders the pet when its Character has no skin of its own.
   * `"svg"` is the built-in vector mascot, `"live2d"` an imported Live2D model,
   * `"sprite-v2"` a validated Codex-compatible atlas and `"media"` a media
   * pack. Defaults to `"svg"`.
   */
  skinId?: PetSkinId
  /** Id of the globally-active Live2D model (a `petModels` row). */
  activeLive2dModelId?: string
  /** Id of the active validated Codex-compatible sprite pack. */
  activeSpritePackId?: string
  /** Locally installed transparent video / frame-animation pack. */
  activeMediaPackId?: string
  /** The pet figure's window (Tauri only). */
  desktopPet?: PetDesktopOverlaySettings
  /** The pet card's window (Tauri only). */
  card?: PetCardSettings
  /** What the pet may say on its own (ADR-0273 §9). */
  push?: PetPushSettings
  /** Low-power mode: caps the Live2D ticker at 30 fps and disables canvas antialiasing. */
  lowPower?: boolean
  /** Follow the cursor with the pet's gaze. Defaults to true. */
  gazeFollowing?: boolean
}

export const DEFAULT_PET_DESKTOP_OVERLAY: PetDesktopOverlaySettings = {
  enabled: true,
  clickThrough: false,
  size: 256,
  position: null,
  showOverFullscreen: false,
}

export const DEFAULT_PET_CARD: PetCardSettings = {
  pinned: false,
  lastPosition: null,
  shortcutOffered: false,
}

export const DEFAULT_PET_PUSH: PetPushSettings = {
  greeting: true,
  brief: true,
  reminder: true,
  quietHours: { enabled: true, start: "23:00", end: "08:00" },
}

export const DEFAULT_PET_SETTINGS: PetSettings = {
  enabled: true,
  motion: "auto",
  skinId: "svg",
  lowPower: false,
  gazeFollowing: true,
}
