// Per-model Live2D customization dialog: a Transform tab (scale/offset with a
// live re-fit) and a Motion-mapping tab (state → motion/expression overrides
// with per-row Test buttons), above a live preview canvas. The dialog owns a
// DRAFT (transform + overrides) so edits preview immediately but persist only
// on Save through `updatePetModelCustomization`; the production pet picks the
// saved values up via the reactive model row.

"use client"

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
} from "react"
import { useTranslations } from "next-intl"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription } from "@/components/ui/empty"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldTitle,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  getPetModelEntries,
  updatePetModelCustomization,
  type PetModelRow,
} from "@/lib/db/pet-models"
import { extractMotionGroupCounts } from "@/lib/pet/live2d/manifest"
import { readBlobText } from "@/lib/pet/live2d/read-blob-text"
import { STATE_KEYS, type MappingRow } from "@/lib/pet/live2d/state-keys"
import { normalizeTransform } from "@/lib/pet/live2d/transform"
import { getPetSkinRuntime, type PetRuntimeLease } from "@/lib/pet/skin-runtime"
import { generateBones } from "@/lib/pet/bones/generate"
import { usePetReducedMotion } from "@/hooks/pet/use-pet-reduced-motion"
import { useCubismCoreAvailable } from "@/hooks/pet/use-active-live2d-model"
import {
  DEFAULT_LIVE2D_TRANSFORM,
  type Live2dMotionOverrides,
  type Live2dParameterMapping,
  type Live2dParameterRole,
  type Live2dTransform,
  type PetMotionPreference,
  type PetOneShot,
  type PetVisualState,
} from "@cognia/plugin-contract/types/pet/index"
import { PetModelMotionEditor } from "./pet-model-motion-editor"
import { PetModelTransformEditor } from "./pet-model-transform-editor"

const Live2dCanvas = lazy(() => import("@/components/pet/skins/live2d/live2d-canvas"))

/** Deterministic bones for the preview — the canvas renders the Live2D model,
 * so only the prop SHAPE matters, but keep it honest with a real generation. */
const PREVIEW_BONES = generateBones("pet-model-config-preview")

const PREVIEW_SIZE = 220

const PARAMETER_ROLES: Live2dParameterRole[] = [
  "headX",
  "headY",
  "headZ",
  "eyeX",
  "eyeY",
  "bodyX",
  "bodyY",
  "mouthOpen",
]

export interface PetModelConfigDialogProps {
  /**
   * The model being edited. The draft seeds from this row at MOUNT — callers
   * must remount per editing session (the manager keys the dialog by model id
   * and unmounts it on close), which keeps the draft logic effect-free.
   */
  model: PetModelRow
  motion?: PetMotionPreference
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function PetModelConfigDialog({
  model,
  motion = "auto",
  open,
  onOpenChange,
}: PetModelConfigDialogProps) {
  const reducedMotion = usePetReducedMotion(motion)
  const t = useTranslations("settings.pet.live2d.config")
  const tStates = useTranslations("settings.pet.live2d.stateLabels")
  const tErr = useTranslations("settings.pet.live2d.errors")
  const coreReady = useCubismCoreAvailable()

  const [transform, setTransform] = useState<Live2dTransform>(() =>
    normalizeTransform(model.transform)
  )
  const [overrides, setOverrides] = useState<Live2dMotionOverrides>(
    () => model.motionOverrides ?? {}
  )
  const [parameterMapping, setParameterMapping] = useState<Live2dParameterMapping>(
    () => model.parameterMapping ?? {}
  )
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [previewState, setPreviewState] = useState<PetVisualState>("idle")
  const [trial, setTrial] = useState<MappingRow | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const runtime = getPetSkinRuntime()
  const leaseOwner = useId()
  const [lease, setLease] = useState<PetRuntimeLease | null>(null)
  const previewMode = useSyncExternalStore(
    runtime.subscribe,
    () => lease?.mode(),
    () => undefined
  )
  useEffect(() => {
    if (!open) return
    const next = runtime.acquireLease(leaseOwner, "configuration", `live2d:${model.id}`)
    let active = true
    queueMicrotask(() => {
      if (active) setLease(next)
    })
    return () => {
      active = false
      next.release()
    }
  }, [leaseOwner, model.id, open, runtime])

  // A model that fails to load reports a typed code through the canvas's
  // `onError`; surface it instead of leaving an empty preview surface. Clear it
  // the render the dialog (re)opens so a fixed/replaced model gets a fresh
  // attempt — React's "adjust state during render" pattern (no effect cascade).
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setPreviewError(null)
  }

  // Motion counts per group (sizes the index dropdowns + powers random play).
  useEffect(() => {
    if (!open) return
    let cancelled = false
    void (async () => {
      try {
        const entries = await getPetModelEntries(model.id)
        const settings = entries.find((e) => e.path === model.settingsPath)
        if (!settings) return
        const next = extractMotionGroupCounts(await readBlobText(settings.blob))
        if (!cancelled) setCounts(next)
      } catch {
        // Best-effort — index dropdowns just offer "random" without counts.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, model.id, model.settingsPath])

  const finishPreview = useCallback(() => {
    setTrial((current) => (current === trial ? null : current))
  }, [trial])

  const handleTest = (row: MappingRow) => {
    if (row.kind === "state") setPreviewState(row.id as PetVisualState)
    setTrial(row.kind === "oneShot" || reducedMotion ? { ...row } : null)
  }

  const handleSave = async () => {
    setSaving(true)
    try {
      await updatePetModelCustomization(model.id, {
        transform: normalizeTransform(transform),
        motionOverrides: overrides,
        parameterMapping,
      })
      onOpenChange(false)
    } finally {
      setSaving(false)
    }
  }

  const handleResetAll = () => {
    setTransform({ ...DEFAULT_LIVE2D_TRANSFORM })
    setOverrides({})
    setParameterMapping({})
  }

  const setParameterRoleMode = (
    role: Live2dParameterRole,
    mode: "auto" | "custom" | "disabled"
  ) => {
    setParameterMapping((current) => {
      const next = { ...current }
      if (mode === "auto") delete next[role]
      else next[role] = mode === "disabled" ? null : ""
      return next
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="min-w-0 grid-rows-[auto_auto_minmax(10rem,1fr)_auto] gap-3 overflow-x-hidden p-4 sm:max-w-[min(64rem,calc(100%-2rem))] md:grid-cols-[16rem_minmax(0,1fr)] md:grid-rows-[auto_minmax(11rem,1fr)_auto]">
        <DialogHeader className="min-w-0 pr-5 wrap-anywhere md:col-span-2">
          <DialogTitle>{t("title", { name: model.name })}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>

        {coreReady ? (
          <div className="flex min-w-0 flex-col items-center gap-2 [&_canvas]:max-h-[30dvh] [&_canvas]:max-w-[30dvh] md:[&_canvas]:max-h-[38dvh] md:[&_canvas]:max-w-[38dvh]">
            {previewError ? (
              <Alert variant="destructive" className="max-w-sm">
                <AlertDescription>{tErr(previewError)}</AlertDescription>
              </Alert>
            ) : previewMode === "live" ? (
              <Suspense fallback={<div style={{ width: PREVIEW_SIZE, height: PREVIEW_SIZE }} />}>
                <Live2dCanvas
                  modelId={model.id}
                  bones={PREVIEW_BONES}
                  state={previewState}
                  oneShot={trial?.kind === "oneShot" ? (trial.id as PetOneShot) : null}
                  previewStateOnce={trial?.kind === "state"}
                  onActionEnd={finishPreview}
                  reducedMotion={reducedMotion && !trial}
                  size={PREVIEW_SIZE}
                  transform={transform}
                  motionOverrides={overrides}
                  parameterMappingOverrides={parameterMapping}
                  selection={{ skinId: "live2d", modelId: model.id }}
                  renderMode="live"
                  onError={(code) => setPreviewError(code)}
                />
              </Suspense>
            ) : (
              <div
                data-pet-render-mode="placeholder"
                className="rounded-xl bg-muted/40"
                style={{ width: PREVIEW_SIZE, height: PREVIEW_SIZE }}
              />
            )}
            <Field orientation="horizontal" className="w-auto">
              <FieldTitle>{t("previewState")}</FieldTitle>
              <Select
                value={previewState}
                onValueChange={(nextState) => {
                  setTrial(null)
                  setPreviewState(nextState as PetVisualState)
                }}
              >
                <SelectTrigger
                  id="pet-preview-state"
                  size="sm"
                  aria-label={t("previewState")}
                  className="w-32"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {STATE_KEYS.map((state) => (
                      <SelectItem key={state} value={state}>
                        {tStates(state)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
          </div>
        ) : (
          <Empty className="py-6">
            <EmptyDescription>{t("previewUnavailable")}</EmptyDescription>
          </Empty>
        )}

        <Tabs defaultValue="transform" className="min-h-0 min-w-0">
          <TabsList className="max-w-full shrink-0 justify-start overflow-x-auto">
            <TabsTrigger value="transform">{t("tabTransform")}</TabsTrigger>
            <TabsTrigger value="motion">{t("tabMotion")}</TabsTrigger>
            <TabsTrigger value="parameters">{t("tabParameters")}</TabsTrigger>
          </TabsList>
          <TabsContent value="transform" className="min-h-0 overflow-y-auto p-1">
            <PetModelTransformEditor value={transform} onChange={setTransform} />
          </TabsContent>
          <TabsContent value="motion" className="min-h-0 overflow-y-auto p-1">
            <PetModelMotionEditor
              motionGroups={model.motionGroups}
              expressionIds={model.expressionIds}
              motionGroupCounts={counts}
              value={overrides}
              onChange={setOverrides}
              onTest={handleTest}
            />
          </TabsContent>
          <TabsContent value="parameters" className="min-h-0 overflow-y-auto p-1">
            <FieldGroup>
              <FieldDescription>{t("parameters.description")}</FieldDescription>
              {PARAMETER_ROLES.map((role) => {
                const value = parameterMapping[role]
                const mode =
                  value === null ? "disabled" : typeof value === "string" ? "custom" : "auto"
                const roleLabel = t(`parameters.roles.${role}`)
                return (
                  <Field key={role}>
                    <FieldContent>
                      <FieldTitle id={`pet-parameter-mode-${role}`}>{roleLabel}</FieldTitle>
                      <ToggleGroup
                        type="single"
                        value={mode}
                        variant="outline"
                        size="sm"
                        className="flex-wrap justify-start"
                        aria-labelledby={`pet-parameter-mode-${role}`}
                        onValueChange={(nextMode) =>
                          nextMode &&
                          setParameterRoleMode(role, nextMode as "auto" | "custom" | "disabled")
                        }
                      >
                        <ToggleGroupItem value="auto">{t("parameters.auto")}</ToggleGroupItem>
                        <ToggleGroupItem value="custom">{t("parameters.custom")}</ToggleGroupItem>
                        <ToggleGroupItem value="disabled">
                          {t("parameters.disabled")}
                        </ToggleGroupItem>
                      </ToggleGroup>
                    </FieldContent>
                    {mode === "custom" ? (
                      <Input
                        aria-label={t("parameters.parameterIdFor", { role: roleLabel })}
                        value={typeof value === "string" ? value : ""}
                        placeholder={t("parameters.parameterIdPlaceholder")}
                        onChange={(event) =>
                          setParameterMapping((current) => ({
                            ...current,
                            [role]: event.target.value,
                          }))
                        }
                      />
                    ) : null}
                  </Field>
                )
              })}
            </FieldGroup>
          </TabsContent>
        </Tabs>

        <DialogFooter className="flex-row flex-wrap justify-end gap-2 md:col-span-2">
          <Button variant="outline" size="sm" onClick={handleResetAll}>
            {t("resetAll")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            {t("cancel")}
          </Button>
          <Button size="sm" disabled={saving} onClick={() => void handleSave()}>
            {t("save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
