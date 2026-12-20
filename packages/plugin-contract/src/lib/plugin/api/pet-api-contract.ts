// The dependency-free half of the plugin pet API (ctx.pet): the availability
// vocabulary and the public view a plugin reads (ADR-0273).
//
// `pet-api.ts` declares ctx.pet over these; the plugin SDK publishes them as
// `@cognia/plugin-sdk/api/pet` so authors can type a subscriber without
// importing host code. Nothing here may import the settings store, Dexie or a
// topic.

/**
 * Why the pet cannot be reached right now. `missing-capability` is this
 * plugin's own manifest; the rest describe the host.
 */
export type PluginPetUnavailableReason =
  "missing-capability" | "disabled" | "unsupported-host" | "secondary-window"

/** Whether the pet is there right now. */
export type PluginPetAvailability =
  { available: true } | { available: false; reason: PluginPetUnavailableReason }

/** The pet's public state. Carries no conversation text and no appearance data. */
export interface PluginPetView {
  /** The person has the pet switched on. */
  enabled: boolean
  /** The pet figure is on the desktop. */
  figureVisible: boolean
  /** Do not disturb covers this moment. */
  doNotDisturb: boolean
}

/** Sent to `onEvent` subscribers whenever the view changes. */
export interface PluginPetEvent {
  kind: "changed"
  view: PluginPetView
  /** Epoch ms. */
  at: number
}
