import enTools from "@/i18n/messages/en/cliUiTools.json"
import zhTools from "@/i18n/messages/zh-CN/cliUiTools.json"
import enContext from "@/i18n/messages/en/cliUiContext.json"
import zhContext from "@/i18n/messages/zh-CN/cliUiContext.json"
import enHostState from "@/i18n/messages/en/cliHostState.json"
import zhHostState from "@/i18n/messages/zh-CN/cliHostState.json"
import enHooks from "@/i18n/messages/en/cliUiHooks.json"
import zhHooks from "@/i18n/messages/zh-CN/cliUiHooks.json"
import enDiagnostics from "@/i18n/messages/en/cliUiDiagnostics.json"
import zhDiagnostics from "@/i18n/messages/zh-CN/cliUiDiagnostics.json"
import React, { createContext, useContext, useMemo } from "react"
import { createMessageResolver } from "@/lib/headless/i18n"
import enCommon from "@/i18n/messages/en/cliUiCommon.json"
import zhCommon from "@/i18n/messages/zh-CN/cliUiCommon.json"
import enApproval from "@/i18n/messages/en/cliUiApproval.json"
import zhApproval from "@/i18n/messages/zh-CN/cliUiApproval.json"
import enCommands from "@/i18n/messages/en/cliUiCommands.json"
import zhCommands from "@/i18n/messages/zh-CN/cliUiCommands.json"
import enExtensions from "@/i18n/messages/en/cliUiExtensions.json"
import zhExtensions from "@/i18n/messages/zh-CN/cliUiExtensions.json"
import enSkillMarket from "@/i18n/messages/en/cliUiSkillMarket.json"
import zhSkillMarket from "@/i18n/messages/zh-CN/cliUiSkillMarket.json"
import enDiff from "@/i18n/messages/en/cliUiDiff.json"
import zhDiff from "@/i18n/messages/zh-CN/cliUiDiff.json"
import enStartup from "@/i18n/messages/en/cliUiStartup.json"
import zhStartup from "@/i18n/messages/zh-CN/cliUiStartup.json"

import enRewind from "@/i18n/messages/en/cliUiRewind.json"
import zhRewind from "@/i18n/messages/zh-CN/cliUiRewind.json"
import enSettings from "@/i18n/messages/en/cliUiSettings.json"
import zhSettings from "@/i18n/messages/zh-CN/cliUiSettings.json"
import enEffects from "@/i18n/messages/en/cliUiEffects.json"
import zhEffects from "@/i18n/messages/zh-CN/cliUiEffects.json"
import enSessionSearch from "@/i18n/messages/en/cliUiSessionSearch.json"
import zhSessionSearch from "@/i18n/messages/zh-CN/cliUiSessionSearch.json"
import enReplay from "@/i18n/messages/en/cliUiReplay.json"
import zhReplay from "@/i18n/messages/zh-CN/cliUiReplay.json"
import enWorkflow from "@/i18n/messages/en/cliUiWorkflow.json"
import zhWorkflow from "@/i18n/messages/zh-CN/cliUiWorkflow.json"

export type CliLocale = "en" | "zh-CN"
const LocaleContext = createContext<CliLocale>("en")
const messages = {
  en: {
    cliUiCommon: enCommon,
    cliUiApproval: enApproval,
    cliUiCommands: enCommands,
    cliUiDiff: enDiff,
    cliUiExtensions: enExtensions,
    cliUiSkillMarket: enSkillMarket,
    cliUiStartup: enStartup,
    cliUiSettings: enSettings,
    cliUiHooks: enHooks,
    cliUiContext: enContext,
    cliUiDiagnostics: enDiagnostics,
    cliUiTools: enTools,
    cliUiRewind: enRewind,
    cliUiEffects: enEffects,
    cliUiSessionSearch: enSessionSearch,
    cliUiReplay: enReplay,
    cliUiWorkflow: enWorkflow,
    cliHostState: enHostState,
  },
  "zh-CN": {
    cliUiCommon: zhCommon,
    cliUiApproval: zhApproval,
    cliUiCommands: zhCommands,
    cliUiDiff: zhDiff,
    cliUiExtensions: zhExtensions,
    cliUiSkillMarket: zhSkillMarket,
    cliUiStartup: zhStartup,
    cliUiSettings: zhSettings,
    cliUiHooks: zhHooks,
    cliUiContext: zhContext,
    cliUiDiagnostics: zhDiagnostics,
    cliUiTools: zhTools,
    cliUiRewind: zhRewind,
    cliUiEffects: zhEffects,
    cliUiSessionSearch: zhSessionSearch,
    cliUiReplay: zhReplay,
    cliUiWorkflow: zhWorkflow,
    cliHostState: zhHostState,
  },
}

/** Reuse the headless resolver and split catalogs without bundling desktop messages. */
export function createCliTranslator(locale: CliLocale | undefined, namespace: string) {
  const resolve = createMessageResolver(messages[locale ?? "en"])
  return (key: string, params?: Record<string, string | number>): string =>
    resolve(`${namespace}.${key}`, params)
}

export function CliI18nProvider({
  locale = "en",
  children,
}: {
  locale?: CliLocale
  children: React.ReactNode
}) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>
}

export function useCliLocale(): CliLocale {
  return useContext(LocaleContext)
}

export function useCliTranslations(namespace: string) {
  const locale = useCliLocale()
  return useMemo(() => createCliTranslator(locale, namespace), [locale, namespace])
}
