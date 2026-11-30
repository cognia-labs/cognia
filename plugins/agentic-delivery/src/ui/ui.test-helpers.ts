/**
 * What the delivery UI suites share: the plugin's translations registered as
 * the host registers them, and a plain `useLiveQuery` that reads once per
 * dependency change (the fake host's tables are Maps, not Dexie, so Dexie's
 * change tracking has nothing to observe).
 */
import { useEffect, useState } from "react"
import { registerPluginI18n, unregisterPluginI18n } from "@cognia/plugin-sdk/api/i18n"

import manifestJson from "../../plugin.json"
import { PLUGIN_ID } from "../env"

export function registerDeliveryI18n(): () => void {
  const locales = manifestJson.i18n.locales as Record<string, Record<string, string>>
  registerPluginI18n({
    pluginId: PLUGIN_ID,
    messages: Object.fromEntries(
      Object.entries(locales).map(([locale, dict]) => [
        locale,
        Object.fromEntries(
          Object.entries(dict).map(([key, value]) => [`plugin.${PLUGIN_ID}.${key}`, value])
        ),
      ])
    ),
  })
  return () => unregisterPluginI18n(PLUGIN_ID)
}

/** English text for a key, with `{param}` filled. */
export function en(key: string, params: Record<string, string | number> = {}): string {
  const dict = manifestJson.i18n.locales.en as Record<string, string>
  const text = dict[key]
  if (text === undefined) throw new Error(`No English text for ${key}`)
  return text.replace(/\{(\w+)\}/g, (match, name: string) =>
    params[name] !== undefined ? String(params[name]) : match
  )
}

export function usePlainLiveQuery<T, D>(
  querier: () => Promise<T> | T,
  deps: unknown[] = [],
  initial?: D
): T | D | undefined {
  const [value, setValue] = useState<T | D | undefined>(initial)
  useEffect(() => {
    let live = true
    void Promise.resolve(querier()).then((result) => {
      if (live) setValue(result)
    })
    return () => {
      live = false
    }
    // The caller's deps are the hook's deps, as with Dexie's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return value
}
