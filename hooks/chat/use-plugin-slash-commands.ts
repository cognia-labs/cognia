"use client"

/**
 * Reactive source of plugin-contributed slash commands for the chat composer's
 * `/` picker. The unified registry (`lib/slash-commands/registry.ts`) holds
 * every plugin command, but the composer historically only read
 * `BUILTIN_SLASH_COMMANDS` + custom `.md` — so plugin commands were registered
 * yet never surfaced in chat. This hook bridges that gap.
 *
 * The registry is a bare Map, so we subscribe via `useSyncExternalStore` to its
 * version counter and re-derive the projected `SlashCommand[]` only when the
 * registry actually changes (a plugin enabling/disabling adds/removes commands).
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useLocale } from "next-intl"

import { capturePluginRuntimeOwner } from "@/lib/plugin/security/account-runtime-gate"
import type { SlashCommand, SlashContext } from "@/lib/slash-commands/builtin"
import {
  getPluginSlashCommands,
  type PluginCommandDescriptor,
  type PluginSlashCommand,
  type PluginSlashContext,
} from "@/lib/slash-commands/plugin-commands"
import { getSlashCommandsVersion, subscribeSlashCommands } from "@/lib/slash-commands/registry"
import { localizedManifestText } from "@/lib/plugin/i18n/manifest-text"
import { translatePluginMessage } from "@/lib/plugin/api/i18n-api"
import { getPluginI18nSnapshot, subscribeToPluginI18n } from "@/lib/i18n/plugin-i18n-registry"

/** An active override wins over the cold manifest and its literal description. */
export function describePluginCommand(
  def: PluginCommandDescriptor,
  locale: string
): string | undefined {
  if (!def.descriptionKey || !def.pluginId) return undefined
  const text = translatePluginMessage(def.pluginId, locale, def.descriptionKey)
  return text && text !== def.descriptionKey
    ? text
    : localizedManifestText(def, def.descriptionKey, locale)
}

export function usePluginSlashCommands(): PluginSlashCommand[] {
  const version = useSyncExternalStore(
    subscribeSlashCommands,
    getSlashCommandsVersion,
    // Server snapshot: the registry is empty during SSR/static export.
    getSlashCommandsVersion
  )
  const locale = useLocale()
  // A plugin's locale bundle can register after its commands, so the
  // descriptions re-resolve when it does.
  const i18nVersion = useSyncExternalStore(
    subscribeToPluginI18n,
    getPluginI18nSnapshot,
    getPluginI18nSnapshot
  )
  // `version` / `i18nVersion` are change signals: they aren't read inside,
  // but re-deriving the projection when either registry mutates is the point.
  return useMemo(
    () => getPluginSlashCommands((def) => describePluginCommand(def, locale)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [version, i18nVersion, locale]
  )
}

/** One command run owned by this composer and its session. */
export function usePluginSlashCommandExecution(sessionId: string | null) {
  const current = useRef<AbortController | null>(null)
  const [progress, setProgress] = useState<{
    sessionId: string | null
    command: string
    value?: number
    message?: string
  } | null>(null)

  const cancel = useCallback(() => {
    const controller = current.current
    current.current = null
    controller?.abort()
    setProgress(null)
  }, [])

  useEffect(() => {
    return () => {
      const controller = current.current
      current.current = null
      controller?.abort()
      setProgress(null)
    }
  }, [sessionId])

  const run = useCallback(
    async (command: SlashCommand, context: SlashContext) => {
      if (current.current || !command.handler) return false
      const owner = capturePluginRuntimeOwner()
      const controller = new AbortController()
      const signal = AbortSignal.any([
        controller.signal,
        owner.signal,
        ...(context.signal ? [context.signal] : []),
      ])
      current.current = controller
      const isCurrent = () => current.current === controller && !signal.aborted
      setProgress({ sessionId, command: command.name })
      let onAbort: () => void
      const cancelled = new Promise<false>((resolve) => {
        onAbort = () => resolve(false)
        signal.addEventListener("abort", onAbort, { once: true })
      })
      try {
        const execution = Promise.resolve().then(async () => {
          if (!isCurrent()) return false
          const invocation: PluginSlashContext = {
            ...context,
            signal,
            onUnavailable: () => controller.abort(),
            reportProgress: (value, message) => {
              if (!isCurrent() || !Number.isFinite(value)) return
              setProgress({
                sessionId,
                command: command.name,
                value: Math.min(1, Math.max(0, value)),
                message,
              })
            },
            pushSystemMessage: (message) => {
              if (isCurrent()) context.pushSystemMessage(message)
            },
          }
          await command.handler!(invocation)
          return isCurrent()
        })
        // Release the input even if a third-party handler ignores cancellation.
        // Promise.race still observes any eventual rejection from that handler.
        return await Promise.race([execution, cancelled])
      } finally {
        owner.dispose()
        signal.removeEventListener("abort", onAbort!)
        if (current.current === controller) {
          current.current = null
          setProgress(null)
        }
      }
    },
    [sessionId]
  )

  return {
    progress: progress?.sessionId === sessionId ? progress : null,
    run,
    cancel,
  }
}
