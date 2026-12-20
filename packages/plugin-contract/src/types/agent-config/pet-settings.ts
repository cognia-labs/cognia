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
}

export const DEFAULT_PET_SETTINGS: PetSettings = {
  enabled: true,
  motion: "auto",
  skinId: "svg",
  lowPower: false,
  gazeFollowing: true,
}
