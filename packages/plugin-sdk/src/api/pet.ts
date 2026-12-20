/**
 * Plugin SDK — `pet` capability surface (`@cognia/plugin-sdk/api/pet`).
 *
 * The types around `ctx.pet` (ADR-0273): whether the pet is there, its public
 * view, and the change event `onEvent` delivers. The ctx.pet implementation
 * itself stays host-side.
 */

export type {
  PluginPetAvailability,
  PluginPetEvent,
  PluginPetUnavailableReason,
  PluginPetView,
} from "@cognia/plugin-contract/lib/plugin/api/pet-api-contract"

export type { PluginPetAPI } from "@cognia/plugin-contract/lib/plugin/api/pet-api"
