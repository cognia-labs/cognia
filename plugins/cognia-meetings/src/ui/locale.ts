/**
 * Detect active UI locale dynamically from document/navigator so AI prompts and exports
 * match the user's language instead of hardcoding zh-CN.
 */
export function detectPluginLocale(): "en" | "zh-CN" {
  const docLang =
    typeof document !== "undefined" ? (document.documentElement?.lang?.trim() ?? "") : ""
  const navLang = typeof navigator !== "undefined" ? (navigator.language?.trim() ?? "") : ""
  const candidate = (docLang || navLang).toLowerCase()
  if (candidate.startsWith("zh")) return "zh-CN"
  return "en"
}
