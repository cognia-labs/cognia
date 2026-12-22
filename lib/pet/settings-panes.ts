// Settings → Pet and the links that open it (ADR-0273 §13). The section is a
// list of panes; a link names one in the `petPane` param, and every surface
// that opens the pet's settings (the figure's menu, the agent's `pet_show`,
// the title bar, ⌘K, the glance, the phone's Me tab) builds its link here.
// Pure and dependency-free so a wire protocol or a leaf module can import it.
//
// On a phone the section lives at `/me/pet`, which gives it a definite height
// (`lib/shell/full-viewport-routes.ts`), so the same pane param rides there.

/** The Settings section id the pet's UI module contributes. */
export const PET_SETTINGS_SECTION = "pet" as const

/** The query param naming the pane to open. */
export const PET_PANE_PARAM = "petPane" as const

/** The phone's home for the section. */
export const PET_PHONE_ROUTE = "/me/pet" as const

/**
 * The section's panes, in display order: the pet itself (its agent and its
 * conversation, where a first pick happens), how it looks, its figure's
 * window, what it says on its own, who may leave it a message, and do not disturb.
 */
export const PET_SETTINGS_PANES = [
  "pet",
  "appearance",
  "windows",
  "pushes",
  "deliveries",
  "dnd",
] as const

export type PetSettingsPane = (typeof PET_SETTINGS_PANES)[number]

/** The pane a link without (or with an unknown) `petPane` opens: the pet itself. */
export const DEFAULT_PET_SETTINGS_PANE: PetSettingsPane = "pet"

const PANE_SET: ReadonlySet<string> = new Set(PET_SETTINGS_PANES)

export function isPetSettingsPane(value: unknown): value is PetSettingsPane {
  return typeof value === "string" && PANE_SET.has(value)
}

/** The pane a `petPane` value names, falling back to the default. */
export function petSettingsPaneFromParam(value: string | null | undefined): PetSettingsPane {
  return isPetSettingsPane(value) ? value : DEFAULT_PET_SETTINGS_PANE
}

export interface PetSettingsHrefOptions {
  /** Build the phone's `/me/pet` link instead of the desktop Settings URL. */
  phone?: boolean
}

/** The link to Settings → Pet, optionally on one pane. */
export function petSettingsHref(
  pane?: PetSettingsPane,
  options: PetSettingsHrefOptions = {}
): string {
  const params = options.phone
    ? new URLSearchParams()
    : new URLSearchParams({ section: PET_SETTINGS_SECTION })
  if (pane && pane !== DEFAULT_PET_SETTINGS_PANE) params.set(PET_PANE_PARAM, pane)
  const query = params.toString()
  if (options.phone) return query ? `${PET_PHONE_ROUTE}?${query}` : PET_PHONE_ROUTE
  return `/settings?${query}`
}

/** The window event that asks the main window's shell to open the section. */
export const PET_SETTINGS_REQUEST_EVENT = "cognia:pet-settings:request"

export interface PetSettingsRequestDetail {
  pane?: PetSettingsPane
}

/**
 * Ask the shell to open Settings → Pet. For callers that cannot hold the
 * router (the agent's tool runner, a command handler). Returns false where
 * there is no window to ask.
 */
export function requestPetSettings(detail: PetSettingsRequestDetail = {}): boolean {
  if (typeof window === "undefined") return false
  window.dispatchEvent(new CustomEvent(PET_SETTINGS_REQUEST_EVENT, { detail }))
  return true
}

/** Subscribe the shell. Returns the unsubscribe. */
export function onPetSettingsRequest(
  handler: (detail: PetSettingsRequestDetail) => void
): () => void {
  if (typeof window === "undefined") return () => {}
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail
    const pane =
      detail && typeof detail === "object" ? (detail as { pane?: unknown }).pane : undefined
    handler(isPetSettingsPane(pane) ? { pane } : {})
  }
  window.addEventListener(PET_SETTINGS_REQUEST_EVENT, listener)
  return () => window.removeEventListener(PET_SETTINGS_REQUEST_EVENT, listener)
}
