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

/** A message a plugin leaves in the pet's conversation. */
export interface PluginPetDelivery {
  /** Shown word for word, as plain text; what goes past 4,000 characters is cut. */
  text: string
  title?: string
  /** An http or https address the message links to; any other is left out. */
  link?: string
}

/**
 * Why a message was not delivered. It is not kept for later.
 *
 * - `missing-capability`: the manifest does not declare the `pet` capability.
 * - `pet-unavailable`: there is no pet here, or it is switched off.
 * - `empty`: there is no text.
 * - `stopped`: the person takes no more messages from this plugin.
 * - `dnd`, `quiet`: do not disturb runs, or it is the pet's quiet hours.
 * - `cap`: this plugin already delivered three messages today.
 * - `failed`: it could not be saved. It does not count toward the three.
 */
export type PluginPetDeliveryRefusal =
  | "missing-capability"
  | "pet-unavailable"
  | "empty"
  | "stopped"
  | "dnd"
  | "quiet"
  | "cap"
  | "failed"

/**
 * `queued` says the pet is in the middle of a turn: the message is left once
 * that ends, unless the person stops the plugin, asks for quiet or changes the
 * pet first.
 */
export type PluginPetDeliveryResult =
  { delivered: true; queued?: true } | { delivered: false; reason: PluginPetDeliveryRefusal }
