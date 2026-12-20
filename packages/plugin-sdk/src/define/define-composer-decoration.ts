/**
 * Plugin SDK helper for declarative composer decorations (`composer-decoration`
 * capability): corner frost/art, top-rim snowdrift/cap, local particles, and
 * subtle focus glow rendered safely by the host on `ComposerFusedWrapper`.
 */

import type { PluginComposerDecorationContribution } from "@cognia/plugin-contract/types/plugin/index"

export function defineComposerDecoration(
  decoration: PluginComposerDecorationContribution
): PluginComposerDecorationContribution {
  return decoration
}
