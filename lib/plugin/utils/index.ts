/**
 * Plugin Utils - Utility exports
 */

export {
  pluginLearningEngine,
  getPluginRecommendations,
  type InstalledPluginCapabilities,
  type PluginRecommendation,
  type PluginRecommendationBasis,
  type PluginRecommendationCandidate,
  type PluginRecommendationInput,
} from "./analytics"

export {
  PluginI18nLoader,
  getPluginI18nLoader,
  resetPluginI18nLoader,
  type PluginLocale,
  type I18nConfig,
  type TranslationOptions,
  type PluginI18nLoaderAPI,
} from "./i18n-loader"

export {
  healthcheckScaffold,
  type ScaffoldHealthIssue,
  type ScaffoldHealthReport,
} from "./scaffold-healthcheck"
