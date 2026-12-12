import { useEffect, useState } from "react"
import { act } from "@testing-library/react"
import { registerPluginI18n, unregisterPluginI18n } from "@cognia/plugin-sdk/api/i18n"
import manifestJson from "../../plugin.json"
import { PLUGIN_ID } from "../env"

const locales = manifestJson.i18n.locales as Record<string, Record<string, string>>

/** The English text of a plugin message key, as the views render it. */
export const en = (key: string): string => locales.en[key] ?? key

export function registerMeetingsI18n(): void {
  registerPluginI18n({
    pluginId: PLUGIN_ID,
    messages: Object.fromEntries(
      Object.entries(locales).map(([locale, dict]) => [
        locale,
        Object.fromEntries(Object.entries(dict).map(([k, v]) => [`plugin.${PLUGIN_ID}.${k}`, v])),
      ])
    ),
  })
}

export function unregisterMeetingsI18n(): void {
  unregisterPluginI18n(PLUGIN_ID)
}

const liveQueryRefreshers = new Set<() => void>()

/** Re-runs every mounted `useLiveQuery`, as a Dexie write would. */
export function notifyLiveQueries(): void {
  act(() => {
    for (const fn of liveQueryRefreshers) fn()
  })
}

/**
 * `@cognia/plugin-ui` with a `useLiveQuery` that runs its querier on mount,
 * on dependency changes and on `notifyLiveQueries()`. Use it as
 * `jest.mock("@cognia/plugin-ui", () => jest.requireActual(...).pluginUiWithLiveQuery())`.
 */
export function pluginUiWithLiveQuery(): Record<string, unknown> {
  const actual = jest.requireActual<Record<string, unknown>>("@cognia/plugin-ui")
  return {
    ...actual,
    useLiveQuery<T, D>(querier: () => Promise<T> | T, deps: unknown[] = [], initial?: D) {
      const [value, setValue] = useState<T | D | undefined>(initial)
      const [tick, setTick] = useState(0)
      useEffect(() => {
        const bump = () => setTick((n) => n + 1)
        liveQueryRefreshers.add(bump)
        return () => {
          liveQueryRefreshers.delete(bump)
        }
      }, [])
      useEffect(() => {
        let alive = true
        void Promise.resolve(querier()).then((res) => {
          if (alive) setValue(res)
        })
        return () => {
          alive = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [...deps, tick])
      return value
    },
  }
}
