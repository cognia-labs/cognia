"use client"

// The pre-install gate.
//
// Shaped after `plugin-pre-install-dialog.tsx` on purpose — the same stage
// vocabulary, so a user who has installed a Cognia plugin recognises this — but
// it is a separate implementation, because none of the underlying facts are
// shared: Pi packages have no manifest, no permission set and no signature.
//
// What it must show before the user commits, because afterwards none of it is
// cheap to undo:
//
//   - the exact command, or the exact file, that Cognia is about to touch;
//   - that a settings-edit is *weaker* than the CLI path, not merely different
//     (it records intent but downloads nothing);
//   - what this package adds to the always-on context budget;
//   - whether it collides with something already installed — Pi will never say;
//   - that a project-scope write lands in a version-controlled file.

import { useTranslations } from "next-intl"
import { AlertTriangleIcon, TerminalIcon } from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { piBudgetDelta } from "@/lib/pi-packages/budget"
import { matchPiCatalog, piOverlapsForCandidate } from "@/lib/pi-packages/conflicts"
import { piPackageIdentity } from "@/lib/pi-packages/identity"
import type { PiStackPresetId } from "@/lib/pi-packages/catalog"
import type { PiMutationPlan } from "@/lib/pi-packages/mutate"
import type { PiPackageScope, PiPackageSource } from "@/lib/pi-packages/types"
import { piPackageShortName } from "./pi-context-budget"

export interface PiInstallRequest {
  spec: string
  scope: PiPackageScope
}

export interface PiInstallItem extends PiInstallRequest {
  plan: PiMutationPlan
}

export interface PiInstallDialogProps {
  items: readonly PiInstallItem[]
  preset?: PiStackPresetId
  /** Packages Pi autoloads, for the delta and overlap checks. */
  installed: readonly PiPackageSource[]
  userPath: string | null
  /** Absolute path of the project settings file, when a workspace is open. */
  projectPath: string | null
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
}

export function PiInstallDialog({
  items,
  preset,
  installed,
  userPath,
  projectPath,
  busy,
  onConfirm,
  onCancel,
}: PiInstallDialogProps) {
  const t = useTranslations("plugins.agentPackages")

  if (!items.length) return null

  const first = items[0]
  const name = preset ? t(`presets.${preset}`) : piPackageShortName(first.spec)
  const settingsOnly = first.plan.strategy === "settings-edit"
  const target = first.scope === "project" ? projectPath : userPath
  const previous = [...installed]
  const reviews = items.map((request) => {
    const delta = piBudgetDelta(request.spec, previous)
    const overlaps = piOverlapsForCandidate(request.spec, previous)
    const catalogEntry = matchPiCatalog([request.spec]).known.find(
      (entry) => piPackageIdentity(entry.spec) === piPackageIdentity(request.spec)
    )
    previous.push(request.spec)
    return { request, delta, overlaps, catalogEntry }
  })
  const warn = reviews.some(
    ({ overlaps, catalogEntry }) => overlaps.length > 0 || catalogEntry?.tier === "avoid"
  )

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onCancel()}>
      <DialogContent
        className="flex max-h-[85dvh] flex-col sm:max-w-lg"
        showCloseButton={!busy}
        data-testid="pi-install-dialog"
      >
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">
            {preset
              ? t("presets.reviewTitle", { name })
              : settingsOnly
                ? t("install.recordTitle", { name })
                : t("install.title", { name })}
          </DialogTitle>
          <DialogDescription className="break-all font-mono text-xs">
            {preset ? t("presets.willInstall", { count: items.length }) : first.spec}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-y-auto text-sm">
          <div className="flex items-center gap-2">
            <Label className="text-muted-foreground text-xs">{t("install.scopeLabel")}</Label>
            <Badge variant="outline">{t(`scope.${first.scope}`)}</Badge>
          </div>
          {settingsOnly && (
            <Alert data-testid="pi-install-degraded">
              <AlertTriangleIcon className="size-4" />
              <AlertDescription>
                <span className="font-medium">{t("cli.missingTitle")}</span> {t("cli.missingBody")}
                {target && (
                  <div className="break-all">
                    {t("install.fallbackLabel")} <code>{target}</code>
                  </div>
                )}
              </AlertDescription>
            </Alert>
          )}
          {reviews.map(({ request, delta, overlaps, catalogEntry }) => (
            <div key={request.spec} className="space-y-3 border-b pb-3 last:border-b-0">
              {preset && <p className="break-all font-mono text-xs">{request.spec}</p>}
              {request.plan.strategy === "pi-cli" && request.plan.command && (
                <div>
                  <Label className="text-muted-foreground text-xs">
                    {t("install.commandLabel")}
                  </Label>
                  <pre className="bg-muted mt-1 flex items-start gap-2 rounded-md p-2 font-mono text-xs">
                    <TerminalIcon className="size-3.5 shrink-0" />
                    <code className="min-w-0 whitespace-pre-wrap wrap-anywhere">
                      {request.plan.command}
                    </code>
                  </pre>
                </div>
              )}

              <div>
                <Label className="text-muted-foreground text-xs">{t("budget.title")}</Label>
                <p className="mt-1 text-xs">
                  {delta.staticTokens === 0 && delta.toolCount === 0
                    ? t("budget.deltaNone")
                    : t("budget.delta", { tokens: delta.staticTokens, tools: delta.toolCount })}
                  {delta.spawnsContexts ? ` ${t("budget.deltaSpawns")}` : ""}
                </p>
              </div>

              {overlaps.length > 0 && (
                <Alert variant="destructive" data-testid="pi-install-overlap">
                  <AlertTriangleIcon className="size-4" />
                  <AlertDescription className="space-y-1">
                    <span className="font-medium">{t("install.overlapWarning")}</span>
                    <ul className="space-y-0.5">
                      {overlaps.map((conflict) => (
                        <li key={conflict.group}>
                          {t("overlaps.conflict", {
                            count: conflict.entries.length,
                            group: t(`overlaps.group.${conflict.group}`),
                          })}
                        </li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}

              {catalogEntry?.tier === "avoid" && (
                <Alert variant="destructive" data-testid="pi-install-avoid">
                  <AlertTriangleIcon className="size-4" />
                  <AlertDescription>
                    <span className="font-medium">{t("install.avoidWarning")}</span>{" "}
                    {t(`catalog.${catalogEntry.id}.risk`)}
                  </AlertDescription>
                </Alert>
              )}
            </div>
          ))}
          {first.scope === "project" && projectPath && (
            <Alert className="wrap-anywhere" data-testid="pi-install-project-warning">
              <AlertTriangleIcon className="size-4" />
              <AlertDescription>
                <span className="font-medium">{t("scope.confirmProjectTitle")}</span>{" "}
                {t("scope.confirmProjectBody", { path: projectPath })}
              </AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            {t("install.cancel")}
          </Button>
          <Button
            type="button"
            variant={warn ? "destructive" : "default"}
            onClick={onConfirm}
            disabled={busy}
            data-testid="pi-install-confirm"
          >
            {busy
              ? settingsOnly
                ? t("actions.saving")
                : t("actions.installing")
              : settingsOnly
                ? t("install.record")
                : t("install.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
