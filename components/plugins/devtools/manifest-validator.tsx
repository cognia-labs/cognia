"use client"

/**
 * Offline manifest validator — lets a plugin author point at a
 * `plugin.json` (or the folder containing it), or paste its contents, and
 * see the host's schema verdict without installing anything. Runs the exact
 * same `validatePluginManifest` the manager runs at install + load time, so
 * the verdict here is faithful to what an install would accept.
 *
 * Surfaces errors and warnings grouped by severity, plus a preview of
 * the declared permissions (the dimension authors most often get wrong).
 * Picking a file needs the desktop shell (the native dialog and the manifest
 * read); pasting works everywhere, so the browser build can still validate.
 */

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import {
  CheckCircle2Icon,
  FileJson2Icon,
  FileSearchIcon,
  Loader2Icon,
  XCircleIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { canUseTauriInvoke } from "@/lib/native/utils"
import { validatePluginManifest } from "@/lib/plugin/core/validation"
import { previewLocalManifest } from "@/lib/plugin/local/install-from-directory"
import { cn } from "@/lib/utils"
import { CapabilityChips } from "@/components/plugins/_shared/capability-chips"
import type { PluginManifest, PluginPermission } from "@cognia/plugin-contract/types/plugin/index"

interface ValidatorState {
  status: "idle" | "validating" | "done"
  valid: boolean
  errors: string[]
  warnings: string[]
  permissions: PluginPermission[]
  capabilities: string[]
  readError: string | null
}

const INITIAL: ValidatorState = {
  status: "idle",
  valid: false,
  errors: [],
  warnings: [],
  permissions: [],
  capabilities: [],
  readError: null,
}

/**
 * The string entries of a manifest list. A pasted manifest is arbitrary JSON,
 * and an object in `permissions` is something the validator reports, not
 * something to render as a chip.
 */
function stringEntries(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : []
}

/** The verdict for one manifest value, whichever way it was read. */
function verdict(manifest: unknown): ValidatorState {
  const result = validatePluginManifest(manifest)
  const fields = (manifest && typeof manifest === "object" ? manifest : {}) as Record<
    string,
    unknown
  >
  return {
    status: "done",
    valid: result.valid,
    errors: result.errors,
    warnings: result.warnings,
    permissions: stringEntries(fields.permissions) as PluginPermission[],
    capabilities: stringEntries(fields.capabilities),
    readError: null,
  }
}

export function ManifestValidator({ className }: { className?: string }) {
  const t = useTranslations("plugins.devtools.validator")
  const [state, setState] = useState<ValidatorState>(INITIAL)
  const [pasted, setPasted] = useState("")
  const canPick = canUseTauriInvoke()

  const validatePasted = useCallback(() => {
    let parsed: unknown
    try {
      parsed = JSON.parse(pasted)
    } catch (err) {
      setState({
        ...INITIAL,
        status: "done",
        readError: t("parseError", {
          message: err instanceof Error ? err.message : String(err),
        }),
      })
      return
    }
    setState(verdict(parsed))
  }, [pasted, t])

  const pickAndValidate = useCallback(async () => {
    if (!canUseTauriInvoke()) return
    try {
      const dialog = await import("@tauri-apps/plugin-dialog")
      const picked = await dialog.open({
        multiple: false,
        directory: false,
        title: t("pickButton"),
        filters: [{ name: "plugin.json", extensions: ["json"] }],
      })
      // Allow picking either a plugin.json file or, if the user cancels
      // the file filter and picks a directory in a later iteration, the
      // native command resolves <dir>/plugin.json itself.
      if (typeof picked !== "string") return
      setState((prev) => ({ ...prev, status: "validating", readError: null }))

      let manifest: PluginManifest
      try {
        manifest = await previewLocalManifest(picked)
      } catch (err) {
        setState({
          ...INITIAL,
          status: "done",
          readError: t("readError", {
            message: err instanceof Error ? err.message : String(err),
          }),
        })
        return
      }

      setState(verdict(manifest))
    } catch (err) {
      setState({
        ...INITIAL,
        status: "done",
        readError: t("readError", {
          message: err instanceof Error ? err.message : String(err),
        }),
      })
    }
  }, [t])

  return (
    <Card
      className={cn(
        "@container gap-0 overflow-hidden border-border/70 py-0 shadow-sm transition-[border-color,box-shadow] duration-200 hover:border-foreground/20 hover:shadow-md",
        className
      )}
      data-testid="manifest-validator"
    >
      <div className="flex h-full flex-col gap-4 p-4">
        <div className="flex min-w-0 items-start gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-transparent bg-muted/70">
            <FileJson2Icon className="size-4 text-muted-foreground" aria-hidden="true" />
          </div>
          <div className="min-w-0 space-y-1">
            <h3 className="text-sm font-semibold tracking-tight">{t("title")}</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">{t("description")}</p>
          </div>
        </div>

        <div className="space-y-1.5">
          <Button
            className="w-full justify-center @md:w-auto"
            size="sm"
            variant="outline"
            onClick={() => void pickAndValidate()}
            disabled={!canPick || state.status === "validating"}
            data-testid="manifest-validator-pick"
          >
            {state.status === "validating" ? (
              <Loader2Icon className="mr-2 size-4 animate-spin" aria-hidden="true" />
            ) : (
              <FileSearchIcon className="mr-2 size-4" aria-hidden="true" />
            )}
            {state.status === "validating" ? t("validating") : t("pickButton")}
          </Button>
          {!canPick && (
            <p
              className="text-xs text-muted-foreground"
              data-testid="manifest-validator-pick-desktop-only"
            >
              {t("pickDesktopOnly")}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="manifest-validator-paste" className="text-xs">
            {t("pasteLabel")}
          </Label>
          <Textarea
            id="manifest-validator-paste"
            value={pasted}
            onChange={(event) => setPasted(event.target.value)}
            rows={8}
            spellCheck={false}
            className="max-h-80 font-mono text-xs"
            data-testid="manifest-validator-paste"
          />
          <Button
            className="w-full justify-center @md:w-auto"
            size="sm"
            onClick={validatePasted}
            disabled={pasted.trim().length === 0}
            data-testid="manifest-validator-validate-pasted"
          >
            {t("validatePasted")}
          </Button>
        </div>

        {state.readError && (
          <p
            className="text-xs text-destructive"
            role="alert"
            data-testid="manifest-validator-read-error"
          >
            {state.readError}
          </p>
        )}

        {state.status === "done" && !state.readError && (
          <div className="space-y-3 border-t pt-3" data-testid="manifest-validator-result">
            <div className="flex items-center gap-2 text-sm">
              {state.valid ? (
                <>
                  <CheckCircle2Icon className="size-4 text-emerald-600" aria-hidden="true" />
                  <span>{t("valid")}</span>
                </>
              ) : (
                <>
                  <XCircleIcon className="size-4 text-destructive" aria-hidden="true" />
                  <span>{t("invalid", { count: state.errors.length })}</span>
                </>
              )}
            </div>

            {state.errors.length > 0 && (
              <div className="space-y-1">
                <p className="text-xs font-semibold text-destructive">{t("errorsHeading")}</p>
                <ul className="space-y-0.5">
                  {state.errors.map((err, i) => (
                    <li key={i} className="text-xs text-destructive font-mono break-all">
                      {err}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {state.warnings.length > 0 && (
              <div className="space-y-1">
                <p className="text-xs font-semibold text-amber-600">{t("warningsHeading")}</p>
                <ul className="space-y-0.5">
                  {state.warnings.map((warn, i) => (
                    <li key={i} className="text-xs text-muted-foreground font-mono break-all">
                      {warn}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="space-y-1">
              <p className="text-xs font-semibold">{t("permissionsHeading")}</p>
              {state.permissions.length > 0 ? (
                <div className="flex flex-wrap gap-1">
                  {state.permissions.map((perm) => (
                    <Badge key={perm} variant="outline" className="text-xs font-mono">
                      {perm}
                    </Badge>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">{t("noPermissions")}</p>
              )}
            </div>

            {state.capabilities.length > 0 && (
              <CapabilityChips capabilities={state.capabilities} limit={6} />
            )}
          </div>
        )}
      </div>
    </Card>
  )
}
