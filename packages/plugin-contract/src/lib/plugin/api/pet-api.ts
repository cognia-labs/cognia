/**
 * The plugin contract's share of `lib/plugin/api/pet-api.ts`, which re-exports these.
 */
import type {
  PluginPetAvailability,
  PluginPetDelivery,
  PluginPetDeliveryResult,
  PluginPetEvent,
  PluginPetView,
} from "./pet-api-contract"

export interface PluginPetAPI {
  /** Whether the pet is there right now, and if not, why. */
  getAvailability(): Promise<PluginPetAvailability>
  /**
   * The pet's public state, or `null` where the pet does not run (another
   * window, a host without the pet) or before it has published once.
   */
  getView(): Promise<PluginPetView | null>
  /** Called with the new view whenever it changes. Returns a disposer. */
  onEvent(cb: (event: PluginPetEvent) => void): () => void
  /**
   * Leave a message in the pet's conversation, shown word for word under this
   * plugin's name. Never rejects for a refusal: the answer says why it was not
   * delivered.
   */
  deliver(message: PluginPetDelivery): Promise<PluginPetDeliveryResult>
}
