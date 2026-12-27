/**
 * The tier aliases Cognia keeps for the user (`fast`, `balanced`, …), filled
 * from the providers that can run on this host.
 *
 * Alias routing in `resolveSendOptions` needs `modelMappings`, and a new user
 * has none. They are created on first load, then follow the user's providers
 * until the user edits them. See `refreshDefaultMappings`.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import { tierRankingInput } from "@cognia/provider-routing/build-preview-engine"
import {
  generateDefaultMappings,
  refreshDefaultMappings,
} from "@cognia/provider-routing/default-mappings"

import { aliasesFollowHost } from "@/lib/ai/routing/alias-authority"

type TierSettings = Pick<
  AppSettings,
  "modelMappings" | "providerSettings" | "customProviders" | "defaultProvider" | "mobileRuntimeMode"
>

/**
 * The mappings to store, or the stored array itself when nothing changes. A
 * paired client keeps its Host's.
 */
export function currentTierMappings(settings: TierSettings): AppSettings["modelMappings"] {
  const stored = settings.modelMappings
  if (aliasesFollowHost(settings)) return stored
  const input = tierRankingInput(settings)
  if (stored?.length) return refreshDefaultMappings(stored, input)
  const created = generateDefaultMappings(input)
  return created.length > 0 ? created : stored
}
