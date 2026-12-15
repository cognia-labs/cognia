"use client"

/**
 * BuiltinHooksCard — toggles for the product-bundled built-in hooks
 * (`lib/ai/agent/execution/hooks/builtin-hooks.ts`). The desktop Rust runtime + the CLI
 * merge these UNDER the user's own hooks; the enable/disable state lives in
 * `builtinHookOverrides` (id → bool) inside `~/.claude/settings.json`, so it is
 * always user-scoped regardless of the per-event editor's scope tab.
 *
 * Each toggle saves one field, `builtinHookOverrides.<id>`, against the value
 * this card read (ADR-0040, D15): a save never rewrites the hooks the editor
 * holds, and a value changed elsewhere since the read is refused, so the card
 * reloads instead of overwriting it. Until a read succeeds the toggles are
 * locked: an override written without one could not say what it replaces.
 */

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { ChevronDownIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { HookDiagnostic } from "@cognia/hooks-kernel"
import { Card } from "@/components/ui/card"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Switch } from "@/components/ui/switch"
import { Label } from "@/components/ui/label"
import { toast } from "@/components/ui/sonner"
import { cn } from "@/lib/utils"
import {
  isClaudeSettingsBusy,
  isClaudeSettingsConflict,
  patchClaudeSettings,
  readClaudeEffectiveSettings,
} from "@/lib/ai/agent/execution/claude-settings"
import {
  BUILTIN_HOOKS,
  isBuiltinHookEnabled,
  type BuiltinHookOverrides,
} from "@/lib/ai/agent/execution/hooks/builtin-hooks"
import { createLogger } from "@cognia/logging"

const log = createLogger("settings.hooks.builtin")

/** The overrides a settings read carries as a top-level key. */
function overridesOf(settings: unknown): BuiltinHookOverrides {
  const raw = (settings as { builtinHookOverrides?: unknown } | null)?.builtinHookOverrides
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  return Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean")
  )
}

type LoadState = { kind: "loading" } | { kind: "ready" } | { kind: "failed"; detail: string }

export function BuiltinHooksCard({ cwd }: { cwd?: string }) {
  const t = useTranslations("settings.hooks.builtin")
  const tHooks = useTranslations("settings.hooks")
  const [load, setLoad] = useState<LoadState>({ kind: "loading" })
  const [overrides, setOverrides] = useState<BuiltinHookOverrides>({})
  const [unavailable, setUnavailable] = useState<HookDiagnostic[]>([])
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const [nonce, setNonce] = useState(0)

  const enabledCount = BUILTIN_HOOKS.filter((def) => isBuiltinHookEnabled(def, overrides)).length

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const loaded = await readClaudeEffectiveSettings(cwd, { hookDiagnostics: true })
        if (cancelled) return
        setOverrides(overridesOf(loaded.user))
        setUnavailable(loaded.hookDiagnostics.filter((item) => item.code === "builtin-unavailable"))
        setLoad({ kind: "ready" })
      } catch (e) {
        if (cancelled) return
        log.error("load_failed", { error: String(e) })
        setLoad({ kind: "failed", detail: String(e) })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [nonce, cwd])

  const reload = useCallback(() => {
    setLoad({ kind: "loading" })
    setNonce((n) => n + 1)
  }, [])

  const toggle = useCallback(
    async (id: string, enabled: boolean) => {
      if (busy || load.kind !== "ready") return
      setBusy(true)
      try {
        const result = await patchClaudeSettings({
          scope: "user",
          patches: [
            {
              field: { kind: "builtinHookOverride", id },
              expected: overrides[id] ?? null,
              value: enabled,
            },
          ],
        })
        setOverrides(overridesOf(result.settings))
        reload()
        toast.success(t("saved"))
      } catch (e) {
        log.error("save_failed", { id, error: String(e) })
        if (isClaudeSettingsConflict(e)) {
          toast.error(tHooks("conflict"))
          reload()
        } else if (isClaudeSettingsBusy(e)) {
          toast.error(tHooks("busy"))
        } else {
          toast.error(t("saveError", { detail: String(e) }))
        }
      } finally {
        setBusy(false)
      }
    },
    [busy, load.kind, overrides, reload, t, tHooks]
  )

  return (
    <Card
      className="p-3"
      data-testid="builtin-hooks-card"
      data-loaded={load.kind === "ready" ? "true" : "false"}
    >
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            className="h-auto w-full justify-between gap-2 whitespace-normal p-0 text-left font-normal hover:bg-transparent"
            data-testid="builtin-hooks-toggle"
          >
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-medium">{t("title")}</h3>
                <Badge
                  variant="secondary"
                  className="text-[10px]"
                  aria-label={t("summaryAria", {
                    enabled: enabledCount,
                    total: BUILTIN_HOOKS.length,
                  })}
                >
                  {enabledCount}/{BUILTIN_HOOKS.length}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">{t("description")}</p>
            </div>
            <ChevronDownIcon
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform duration-200",
                open && "rotate-180"
              )}
              aria-hidden
            />
          </Button>
        </CollapsibleTrigger>
        {unavailable.map((item) => (
          <p key={item.origin} role="alert" className="mt-2 text-xs text-destructive">
            {t("unavailable", { name: item.origin, detail: item.detail ?? "" })}
          </p>
        ))}
        <CollapsibleContent>
          <div className="space-y-2 pt-3">
            {load.kind === "failed" ? (
              <div
                className="flex items-center justify-between gap-2 text-xs text-destructive"
                role="alert"
                data-testid="builtin-hooks-load-error"
              >
                <span>{t("loadError", { detail: load.detail })}</span>
                <Button type="button" variant="outline" size="sm" onClick={reload}>
                  {tHooks("reload")}
                </Button>
              </div>
            ) : null}
            {BUILTIN_HOOKS.map((def) => {
              const enabled = isBuiltinHookEnabled(def, overrides)
              return (
                <div
                  key={def.id}
                  className="flex items-start justify-between gap-3"
                  data-testid={`builtin-hook-${def.id}`}
                >
                  <div className="space-y-0.5">
                    <Label htmlFor={`builtin-${def.id}`} className="text-xs font-medium">
                      {t(`items.${def.id}.label`)}
                    </Label>
                    <p className="text-[11px] text-muted-foreground">{t(`items.${def.id}.desc`)}</p>
                  </div>
                  <Switch
                    id={`builtin-${def.id}`}
                    checked={enabled}
                    disabled={busy || load.kind !== "ready"}
                    onCheckedChange={(v) => void toggle(def.id, v)}
                    aria-label={enabled ? t("on") : t("off")}
                    data-testid={`builtin-hook-switch-${def.id}`}
                  />
                </div>
              )
            })}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  )
}

export default BuiltinHooksCard
