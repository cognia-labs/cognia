"use client"

/**
 * The recorder's single mount point.
 *
 * Mounted at the app root rather than inside the Skills panel, because three of
 * the four entry points — the command palette, the `skills.record` shortcut, and
 * the plugin's `/record-skill` — fire on *any* route. A panel-scoped mount would
 * leave them dead everywhere except `/skills`.
 *
 * It renders `null` until the store says otherwise, so the cost on every other
 * route is one selector per render.
 *
 * It also owns the things that must happen once per app lifetime: startup
 * recovery (reconciling with a native session that outlived a reload), writing
 * review changes to the database, and the `skills.record` shortcut registration.
 */

import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"
import { useShallow } from "zustand/react/shallow"

import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { Button } from "@/components/ui/button"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { isTauri } from "@/lib/tauri"
import type { buildUtilityLlmClient as BuildUtilityLlmClientFn } from "@/lib/ai/generation/utility-client"
import { buildManualSkillDraft } from "@/lib/skills/recording/manual-template"
import {
  adoptManualDraft,
  closeRecorder,
  confirmTrialAndEnable,
  discardRecording,
  generate,
  keepReviewSaved,
  pauseRecording,
  recoverOnStartup,
  resumeRecording,
  runPreflight,
  saveSkill,
  startControlledTrial,
  startRecording,
  stopRecording,
  undoLastStep,
  type PreparedGeneration,
} from "@/lib/skills/recording/controller"
import {
  stageForPhase,
  toolsNeedConfirmation,
  viewableStages,
} from "@/lib/skills/recording/state-machine"
import {
  scopeForSelection,
  scopeSummary,
  type CaptureScope,
  type CaptureTarget,
} from "@/lib/skills/recording/types"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { useSkillsStore } from "@/stores/skills"
import { openRecorder, useRecorderStore } from "@/stores/skills/recorder-store"
import { useAppShortcut } from "@/hooks/shortcuts/use-app-shortcut"
import {
  useRecorderAvailable,
  useRecorderBlockers,
  useRecorderInterrupt,
  useRecorderPhase,
  useRecorderSheetOpen,
  useRecorderStage,
} from "@/hooks/skills/use-skill-recorder"

import { RecorderInterruptBanner } from "./recorder-interrupt-banner"
import { RecorderStageHeader } from "./recorder-stage-header"
import { StageGenerate } from "./stage-generate"
import { StageRecording } from "./stage-recording"
import { StageReview } from "./stage-review"
import { StageSave } from "./stage-save"
import { StageSetup } from "./stage-setup"

export function SkillRecorderRoot() {
  const t = useTranslations("skills.recorder")
  const locale = useLocale()
  const available = useRecorderAvailable()
  const open = useRecorderSheetOpen()
  const phase = useRecorderPhase()
  const stage = useRecorderStage()
  const interrupt = useRecorderInterrupt()
  const dispatch = useRecorderStore((state) => state.dispatch)
  const setUi = useRecorderStore((state) => state.setUi)
  const steps = useRecorderStore((state) => state.steps)
  const variables = useRecorderStore((state) => state.inputVariables)
  const options = useRecorderStore((state) => state.options)
  const savedSkillId = useRecorderStore((state) => state.savedSkillId)
  const settings = useSettingsStore((state) => state.settings)

  const blockers = useRecorderBlockers()
  const selectableStages = useRecorderStore(useShallow(viewableStages))
  const confirmToolsFirst = useRecorderStore(toolsNeedConfirmation)
  const { confirm, dialog } = useConfirmDialog()

  const [scopeKind, setScopeKind] = useState<CaptureScope["kind"]>("desktop")
  const [scopeTarget, setScopeTarget] = useState<CaptureTarget | null>(null)
  const [containerWidth, setContainerWidth] = useState(0)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const observerRef = useRef<ResizeObserver | null>(null)
  /** Focus goes back where it came from when the Sheet closes. */
  const openerRef = useRef<Element | null>(null)

  // Defer loading `utility-client` (which pulls `@ai-sdk/*` provider SDKs)
  // until the recorder sheet actually opens.
  const [buildUtilityClient, setBuildUtilityClient] = useState<
    typeof BuildUtilityLlmClientFn | null
  >(null)
  useEffect(() => {
    if (!open || buildUtilityClient) return
    let active = true
    void import("@/lib/ai/generation/utility-client").then((mod) => {
      if (active) setBuildUtilityClient(() => mod.buildUtilityLlmClient)
    })
    return () => {
      active = false
    }
  }, [open, buildUtilityClient])
  const utilityClient = useMemo(
    () =>
      buildUtilityClient
        ? buildUtilityClient({ session: null, appSettings: settings, featureId: "skills.recorder" })
        : null,
    [buildUtilityClient, settings]
  )

  // Reconcile with the native side once. A recording can outlive a renderer
  // reload — the hook and the journal are both native — so the first thing the
  // app does is ask whether one is still running.
  const announceCutOff = useEffectEvent((count: number) => {
    if (count === 0) return
    toast.info(t("recovery.cutOff", { count }), {
      action: { label: t("recovery.openRecorder"), onClick: () => openRecorder("recovery") },
    })
  })
  useEffect(() => {
    if (isTauri()) void recoverOnStartup().then(announceCutOff)
  }, [])

  useEffect(() => keepReviewSaved(), [])

  useEffect(() => {
    if (open) openerRef.current = document.activeElement
  }, [open])

  /**
   * Measure the scroll container, via a ref callback rather than an effect.
   *
   * An effect keyed on `open` runs on the pass that flips it, but Radix mounts
   * the Sheet's content a tick later — so the ref is still null, the observer is
   * never installed, and `containerWidth` stays 0 until the Sheet is closed and
   * reopened. A ref callback fires exactly when the node arrives.
   */
  const measureRef = useCallback((element: HTMLDivElement | null) => {
    contentRef.current = element
    observerRef.current?.disconnect()
    observerRef.current = null
    if (!element || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(([entry]) => {
      setContainerWidth(entry.contentRect.width)
    })
    observer.observe(element)
    observerRef.current = observer
  }, [])

  // Registered here rather than in `use-skill-shortcuts`: that hook is called
  // from the Skills panel and is therefore mount-scoped to /skills, while this
  // chord has to work on any route. `enabled` is what stops a disabled recorder
  // from swallowing the key.
  useAppShortcut(
    "skills.record",
    (event) => {
      event.preventDefault()
      useRecorderStore.getState().dispatch({ type: "OPEN", source: "shortcut" })
    },
    { enabled: available }
  )

  /** `null` until the chosen kind actually has everything the scope needs. */
  const resolvedScope = useMemo(
    () => scopeForSelection(scopeKind, scopeTarget),
    [scopeKind, scopeTarget]
  )

  const close = async (options?: { losingChanges: boolean }) => {
    if (await closeRecorder(options)) {
      if (openerRef.current instanceof HTMLElement) openerRef.current.focus()
      return
    }
    toast.error(t("unsaved.title"), {
      action: {
        label: t("unsaved.closeAnyway"),
        onClick: () => void close({ losingChanges: true }),
      },
    })
  }

  /** The strip and the panel both show what happened; this is for when nothing did. */
  const control = async (command: () => Promise<boolean>) => {
    if (!(await command())) toast.error(t("recording.controlFailed"))
  }

  const discard = async () => {
    const { recordingId } = useRecorderStore.getState()
    if (!recordingId) return
    await discardRecording(recordingId).catch(() => toast.error(t("recovery.deleteFailed")))
  }

  const confirmDiscard = async () => {
    const agreed = await confirm({
      title: t("recovery.confirmTitle"),
      description: t("recovery.confirmBody"),
      confirmLabel: t("recovery.discard"),
      destructive: true,
    })
    if (agreed) await discard()
  }

  const manualTemplate = useCallback(() => {
    const { scope } = useRecorderStore.getState()
    const draft = buildManualSkillDraft({
      views: steps,
      variables,
      category: "custom",
      tags: [],
      strings: {
        whenToUseHeading: t("template.whenToUse"),
        inputsHeading: t("template.inputs"),
        stepsHeading: t("template.steps"),
        verifyHeading: t("template.verify"),
        whenToUseBody: t("template.whenToUseBody", {
          scope: (scope && scopeSummary(scope)) || "none",
        }),
        noInputs: t("template.noInputs"),
        noVerify: t("template.noVerify"),
        secretSuffix: t("template.secretSuffix"),
        defaultName: t("template.defaultName"),
        defaultDescription: t("template.defaultDescription"),
        unnamedStep: t("template.unnamedStep"),
        clickStep: ({ target, gesture, held }) =>
          t("template.click", { target, gesture, held: held ?? "no" }),
        typeStep: ({ target, value, submit }) =>
          t("template.type", { into: target || "no", value, submit: submit ?? "no" }),
        secretStep: ({ target, submit }) =>
          t("template.secret", { target, submit: submit ?? "no" }),
        inPlace: (place, step) => t("template.inPlace", { place, step }),
        keysStep: (chord) => t("template.keys", { chord }),
        scrollStep: (direction) =>
          direction === "down" ? t("template.scrollDown") : t("template.scrollUp"),
      },
    })
    adoptManualDraft(draft, options.localeOverride ?? locale)
  }, [locale, options.localeOverride, steps, t, variables])

  const runGenerate = useCallback(
    (prepared: PreparedGeneration) => {
      void (async () => {
        const client =
          utilityClient ??
          (await import("@/lib/ai/generation/utility-client")).buildUtilityLlmClient({
            session: null,
            appSettings: settings,
            featureId: "skills.recorder",
          })
        await generate(prepared, { client, fallbackName: t("template.defaultName") })
      })()
    },
    [settings, t, utilityClient]
  )

  if (!available && !open) return null

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) void close()
      }}
    >
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-0 p-0 sm:max-w-none"
        style={{ width: "clamp(420px, 64vw, 960px)" }}
        aria-label={t("openAria")}
      >
        <SheetHeader className="border-b px-4 pb-2 pt-4">
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
          <RecorderStageHeader
            current={stage}
            furthest={stageForPhase(phase)}
            selectable={selectableStages}
            onSelect={(next) => dispatch({ type: "SHOW_STAGE", stage: next })}
          />
        </SheetHeader>

        <div ref={measureRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {interrupt ? (
            <RecorderInterruptBanner
              reason={interrupt}
              stepCount={steps.length}
              onReview={() => dispatch({ type: "REVIEW_INTERRUPTED" })}
              onStartOver={() => void discard().then(() => openRecorder("recovery"))}
              onDiscard={() => void confirmDiscard()}
            />
          ) : null}

          {stage === "setup" ? (
            <StageSetup
              scopeKind={scopeKind}
              onScopeKindChange={(kind) => {
                setScopeKind(kind)
                // A kind change invalidates the target: a window handle is not
                // an application, and carrying one across would start a
                // recording aimed at something the user never picked.
                setScopeTarget(null)
              }}
              target={scopeTarget}
              onTargetChange={setScopeTarget}
              // Re-checks permissions only. It must never start a recording —
              // the previous "retry" started one at desktop scope regardless of
              // what the user had selected, widening capture on a button whose
              // label promised a permission re-check.
              onRetryPreflight={() => void runPreflight()}
            />
          ) : null}

          {stage === "recording" && !interrupt ? (
            <StageRecording
              onPause={() => void control(pauseRecording)}
              onResume={() => void control(resumeRecording)}
              onUndo={() => void control(undoLastStep)}
              onFinish={() => void stopRecording()}
              onHide={() => setUi({ sheetOpen: false })}
            />
          ) : null}

          {stage === "review" ? <StageReview containerWidth={containerWidth} /> : null}

          {stage === "generate" ? (
            <StageGenerate
              onGenerate={runGenerate}
              onManualTemplate={manualTemplate}
              hasModel={Boolean(utilityClient)}
            />
          ) : null}

          {stage === "save" ? (
            <StageSave
              onSave={() => {
                const name = useRecorderStore.getState().draft?.name ?? ""
                void saveSkill((index) => t("save.screenshotAlt", { step: index + 1 })).then(
                  (result) => {
                    if (!result) return
                    if (result.skippedScreenshots) {
                      toast.warning(
                        t("save.savedWithSkipped", { name, count: result.skippedScreenshots })
                      )
                    } else {
                      toast.success(t("save.saved", { name }))
                    }
                  }
                )
              }}
              onStartTrial={() => {
                if (savedSkillId) void startControlledTrial(savedSkillId)
              }}
              onConfirmTrial={() => {
                if (savedSkillId) void confirmTrialAndEnable(savedSkillId)
              }}
              onOpenEditor={() => {
                const draft = useRecorderStore.getState().draft
                if (savedSkillId && draft) {
                  useSkillsStore.getState().openSkillInEditor(savedSkillId, draft.content)
                  void close()
                }
              }}
            />
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 border-t px-4 py-3">
          <Button variant="ghost" size="sm" onClick={() => void close()}>
            {t("close")}
          </Button>
          {stage === "setup" ? (
            <div className="flex items-center gap-2">
              {scopeKind !== "desktop" && !resolvedScope ? (
                <span className="text-xs text-muted-foreground">{t("setup.targetRequired")}</span>
              ) : null}
              <Button
                size="sm"
                // No fallback: a scoped choice with no target is not a scope,
                // and starting at desktop scope instead would record more than
                // the user asked for.
                disabled={!resolvedScope || phase !== "setup"}
                onClick={() => {
                  if (resolvedScope) void startRecording(resolvedScope)
                }}
              >
                {t("setup.start")}
              </Button>
            </div>
          ) : null}
          {stage === "review" ? (
            <div className="flex items-center gap-2">
              {blockers.length > 0 ? (
                <span className="text-xs text-destructive">
                  {t("review.blocked", { count: blockers.length })}
                </span>
              ) : null}
              <Button
                size="sm"
                disabled={!selectableStages.includes("generate")}
                onClick={() => dispatch({ type: "SHOW_STAGE", stage: "generate" })}
              >
                {t("review.continue")}
              </Button>
            </div>
          ) : null}
          {stage === "generate" && phase === "draft" ? (
            <div className="flex items-center gap-2">
              {confirmToolsFirst ? (
                <span className="text-xs text-muted-foreground">
                  {t("generate.confirmToolsFirst")}
                </span>
              ) : null}
              <Button
                size="sm"
                disabled={!selectableStages.includes("save")}
                onClick={() => dispatch({ type: "SHOW_STAGE", stage: "save" })}
              >
                {t("generate.continue")}
              </Button>
            </div>
          ) : null}
        </div>
        {dialog}
      </SheetContent>
    </Sheet>
  )
}
