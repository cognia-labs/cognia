/**
 * Plugin SDK — `composer-decoration` capability surface.
 */

export { defineComposerDecoration } from "../define/define-composer-decoration"

export {
  applyPluginComposerDecorations,
  BUILTIN_COMPOSER_DECORATIONS,
  contributionToComposerDecoration,
  getComposerDecoration,
  isSafeDecorationAssetSrc,
  listComposerDecorations,
  resolveComposerDecorationId,
  revertPluginComposerDecorations,
  subscribeComposerDecorations,
} from "@cognia/plugin-contract/lib/appearance/composer-decoration-registry"

export type {
  ApplyPluginComposerDecorationsArgs,
  ApplyPluginComposerDecorationsResult,
  DecorationAssetResolver,
} from "@cognia/plugin-contract/lib/appearance/composer-decoration-registry"

export type { PluginComposerDecorationContribution } from "@cognia/plugin-contract/types/plugin/plugin"
export type { ComposerDecorationDef } from "@cognia/plugin-contract/types/appearance/seasonal"
