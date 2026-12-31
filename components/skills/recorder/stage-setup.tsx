"use client"

/**
 * Stage 1 — what to record, and whether this machine can.
 *
 * Three things happen here that are easy to get wrong:
 *
 * - **Scope is a first-class choice, not an advanced option.** "Whole desktop"
 *   is the most capable and the most invasive; showing all three side by side
 *   with what each means is the difference between an informed choice and a
 *   default nobody read.
 * - **A scoped choice needs a target, and the target list is real.** Window and
 *   application scope carry identity fields the native side requires; offering
 *   the radio without the picker made both of them fail to deserialize and
 *   quietly leave "desktop" as the only working option.
 * - **Blockers explain and offer an action.** A preflight that says "permission
 *   denied" and stops has told the user nothing they can use.
 */

import { useTranslations } from "next-intl"
import { AlertTriangle, MonitorSmartphone, AppWindow, Layers } from "lucide-react"

import { CaptureTargetList } from "@/components/automation/capture-target-list"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Switch } from "@/components/ui/switch"
import { Spinner } from "@/components/ui/spinner"
import { cn } from "@/lib/utils"
import {
  blockerCode,
  blockerDetail,
  type CaptureScope,
  type CaptureTarget,
} from "@/lib/skills/recording/types"
import {
  useRecorderError,
  useRecorderOptions,
  useRecorderPhase,
  useRecorderPreflight,
} from "@/hooks/skills/use-skill-recorder"
import { useRecorderStore } from "@/stores/skills/recorder-store"
import { UnfinishedRecordings } from "./unfinished-recordings"

type ScopeKind = CaptureScope["kind"]

const SCOPE_ICONS = {
  window: AppWindow,
  application: Layers,
  desktop: MonitorSmartphone,
} as const

interface Props {
  scopeKind: ScopeKind
  onScopeKindChange: (kind: ScopeKind) => void
  target: CaptureTarget | null
  onTargetChange: (target: CaptureTarget | null) => void
  onRetryPreflight: () => void
}

export function StageSetup({
  scopeKind,
  onScopeKindChange,
  target,
  onTargetChange,
  onRetryPreflight,
}: Props) {
  const t = useTranslations("skills.recorder")
  const phase = useRecorderPhase()
  const preflight = useRecorderPreflight()
  const error = useRecorderError()
  const options = useRecorderOptions()
  const setOptions = useRecorderStore((state) => state.setOptions)

  const checking = phase === "preflight" || phase === "starting"

  return (
    <div className="space-y-6">
      <UnfinishedRecordings disabled={phase !== "setup"} />

      <section className="space-y-2">
        <Label className="text-sm font-medium">{t("setup.scope")}</Label>
        <RadioGroup
          value={scopeKind}
          onValueChange={(value) => onScopeKindChange(value as ScopeKind)}
          className="grid border-y"
          aria-label={t("setup.scope")}
        >
          {(["window", "application", "desktop"] as const).map((kind) => {
            const Icon = SCOPE_ICONS[kind]
            const selected = scopeKind === kind
            return (
              <Label
                key={kind}
                className={cn(
                  "flex cursor-pointer items-start gap-3 border-b p-3 text-left transition-colors last:border-b-0",
                  selected ? "bg-accent/40" : "hover:bg-accent/20"
                )}
              >
                <RadioGroupItem value={kind} className="mt-0.5" />
                <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="space-y-0.5">
                  <span className="block text-sm">
                    {t(
                      kind === "window"
                        ? "setup.scopeWindow"
                        : kind === "application"
                          ? "setup.scopeApplication"
                          : "setup.scopeDesktop"
                    )}
                  </span>
                  {kind === "desktop" ? (
                    <span className="block text-xs text-muted-foreground">
                      {t("setup.scopeDesktopHint")}
                    </span>
                  ) : null}
                </span>
              </Label>
            )
          })}
        </RadioGroup>
        <p className="text-xs text-muted-foreground">{t("setup.scopeHint")}</p>
      </section>

      {scopeKind !== "desktop" ? (
        // Listed on demand rather than with the Sheet: the list is a live
        // snapshot of the user's desktop, and an earlier one would be stale by
        // the time they pick from it.
        <CaptureTargetList
          label={t(scopeKind === "window" ? "setup.targetWindow" : "setup.targetApplication")}
          hint={t(
            scopeKind === "window" ? "setup.targetWindowHint" : "setup.targetApplicationHint"
          )}
          byApplication={scopeKind === "application"}
          target={target}
          onTargetChange={onTargetChange}
        />
      ) : null}

      <section className="space-y-3">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-0.5">
            <Label htmlFor="recorder-screenshots" className="text-sm">
              {t("setup.attachScreenshots")}
            </Label>
            <p className="text-xs text-muted-foreground">{t("setup.attachScreenshotsHint")}</p>
          </div>
          <Switch
            id="recorder-screenshots"
            checked={options.captureScreenshots}
            onCheckedChange={(captureScreenshots) => setOptions({ captureScreenshots })}
          />
        </div>
      </section>

      {checking ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          {t("preflight.checking")}
        </p>
      ) : null}

      {preflight && !preflight.ready ? (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" aria-hidden />
          <AlertTitle>{t("preflight.blocker.unknown")}</AlertTitle>
          <AlertDescription className="space-y-2">
            <ul className="list-disc space-y-1 pl-4">
              {preflight.blockers.map((blocker) => (
                <li key={blocker}>
                  {t(`preflight.blocker.${blockerCode(blocker)}`, {
                    detail: blockerDetail(blocker) ?? "",
                  })}
                </li>
              ))}
            </ul>
            <Button size="sm" variant="outline" onClick={onRetryPreflight}>
              {t("preflight.retry")}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {preflight?.ready && !checking ? (
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {t("preflight.ready")}
        </p>
      ) : null}

      {preflight?.ready && !preflight.ocrAvailable ? (
        <p className="text-xs text-muted-foreground">{t("preflight.ocrUnavailable")}</p>
      ) : null}

      {error && !preflight ? (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" aria-hidden />
          <AlertDescription className="space-y-1">
            <p>
              {t(`preflight.blocker.${blockerCode(error.code)}`, { detail: error.detail ?? "" })}
            </p>
            {error.detail ? <p className="text-xs break-words">{error.detail}</p> : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <p className="text-xs text-muted-foreground">{t("setup.consentNote")}</p>
    </div>
  )
}
