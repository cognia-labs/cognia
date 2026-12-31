"use client"

// 3-tab cleanup dialog: Quick / Custom / Deep. Custom always shows a preview
// and deletes exactly the rows it listed; Quick and Deep only touch the
// governed cache and log tables. Categories come from `selectableCategories`
// in `lib/storage`, so users only see buckets that are safe to clear.

import { useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  EyeIcon,
  Loader2Icon,
  SparklesIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { useStorageCleanup } from "@/hooks/storage"
import {
  selectableCategories,
  getCleanupTargetKey,
  getCleanupCategoryAvailability,
} from "@/lib/storage"
import type { CleanupResult, StorageCategory } from "@/lib/storage"
import { createLogger } from "@cognia/logging"
import { SkippedSessionList } from "./category-cleanup"

const log = createLogger("data-cleanup")

interface StorageCleanupDialogProps {
  trigger?: React.ReactNode
  formatBytes: (bytes: number) => string
  onCleanupComplete?: () => void
}

export function StorageCleanupDialog({
  trigger,
  formatBytes,
  onCleanupComplete,
}: StorageCleanupDialogProps) {
  const t = useTranslations("settings.data.cleanup")
  const categoryLabel = useTranslations("settings.data.breakdown.categories")
  const request = useRef(0)
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<StorageCategory[]>([])
  const [previewResult, setPreviewResult] = useState<CleanupResult | null>(null)
  const [cleanupResult, setCleanupResult] = useState<CleanupResult | null>(null)
  const [step, setStep] = useState<"select" | "preview" | "result">("select")

  const { cleanup, preview, quick, deep, targetKey, isRunning } = useStorageCleanup()
  const plan = previewResult?.plan
  const invalidPreview = plan !== undefined && plan.targetKey !== targetKey
  const currentStep = invalidPreview && step === "preview" ? "select" : step
  const currentSelected = invalidPreview ? [] : selected

  const categories = selectableCategories()
    .map((category) => ({ category, availability: getCleanupCategoryAvailability(category) }))
    .filter(({ availability }) => availability !== "protected")

  const toggle = (cat: StorageCategory) => {
    setSelected((prev) => {
      const active = invalidPreview ? [] : prev
      return active.includes(cat) ? active.filter((c) => c !== cat) : [...active, cat]
    })
    if (invalidPreview) {
      setPreviewResult(null)
      setStep("select")
    }
  }

  const onPreview = async () => {
    if (currentSelected.length === 0 || isRunning) return
    const snapshot = [...currentSelected]
    const snapshotTarget = getCleanupTargetKey()
    if (!snapshotTarget) return
    const id = ++request.current
    log.info("cleanup-start", { mode: "preview", categories: snapshot })
    try {
      const result = await preview({
        categories: snapshot,
        targetKey: snapshotTarget,
      })
      log.info("cleanup-done", {
        mode: "preview",
        freedSpace: result.freedSpace,
        deletedItems: result.deletedItems,
        errors: result.errors,
      })
      if (id !== request.current || snapshotTarget !== getCleanupTargetKey()) return
      if (!result.plan) {
        // Nothing was deleted: a preview's counts must not read as a result.
        setCleanupResult({ ...result, deletedItems: 0, freedSpace: 0 })
        setStep("result")
      } else {
        setPreviewResult(result)
        setStep("preview")
      }
    } catch (error) {
      log.error("cleanup-failed", { mode: "preview", error })
      if (id === request.current) {
        setCleanupResult({ deletedItems: 0, freedSpace: 0, details: [], errors: [String(error)] })
        setStep("result")
      }
    }
  }

  const onCleanup = async () => {
    if (!plan || isRunning) return
    if (plan.targetKey !== getCleanupTargetKey()) {
      setPreviewResult(null)
      setSelected([])
      setStep("select")
      return
    }
    const id = ++request.current
    log.info("cleanup-start", { mode: "custom", categories: plan.categories })
    try {
      const result = await cleanup({ plan })
      log.info("cleanup-done", {
        mode: "custom",
        freedSpace: result.freedSpace,
        deletedItems: result.deletedItems,
        errors: result.errors,
      })
      if (id !== request.current) return
      setCleanupResult(result)
      setStep("result")
      onCleanupComplete?.()
    } catch (error) {
      log.error("cleanup-failed", { mode: "custom", error })
      setCleanupResult({ deletedItems: 0, freedSpace: 0, details: [], errors: [String(error)] })
      setStep("result")
    }
  }

  const onQuick = async () => {
    log.info("cleanup-start", { mode: "quick" })
    try {
      const result = await quick()
      log.info("cleanup-done", {
        mode: "quick",
        freedSpace: result.freedSpace,
        deletedItems: result.deletedItems,
        errors: result.errors,
      })
      setCleanupResult(result)
      setStep("result")
      onCleanupComplete?.()
    } catch (error) {
      log.error("cleanup-failed", { mode: "quick", error })
      setCleanupResult({ deletedItems: 0, freedSpace: 0, details: [], errors: [String(error)] })
      setStep("result")
    }
  }

  const onDeep = async () => {
    log.info("cleanup-start", { mode: "deep" })
    try {
      const result = await deep()
      log.info("cleanup-done", {
        mode: "deep",
        freedSpace: result.freedSpace,
        deletedItems: result.deletedItems,
        errors: result.errors,
      })
      setCleanupResult(result)
      setStep("result")
      onCleanupComplete?.()
    } catch (error) {
      log.error("cleanup-failed", { mode: "deep", error })
      setCleanupResult({ deletedItems: 0, freedSpace: 0, details: [], errors: [String(error)] })
      setStep("result")
    }
  }

  const onClose = () => {
    setOpen(false)
    request.current += 1
    setStep("select")
    setPreviewResult(null)
    setCleanupResult(null)
    setSelected([])
  }

  return (
    <Dialog open={open} onOpenChange={(v) => (v ? setOpen(true) : onClose())}>
      <DialogTrigger asChild>
        {trigger ?? (
          <Button size="sm" variant="outline">
            <Trash2Icon className="mr-1.5 size-3.5" />
            {t("button")}
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("desc")}</DialogDescription>
        </DialogHeader>

        {currentStep === "select" && (
          <Tabs defaultValue="quick" className="w-full">
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger value="quick" disabled={isRunning} className="text-xs">
                <ZapIcon className="mr-1 size-3" />
                {t("tabs.quick")}
              </TabsTrigger>
              <TabsTrigger value="custom" disabled={isRunning} className="text-xs">
                <SparklesIcon className="mr-1 size-3" />
                {t("tabs.custom")}
              </TabsTrigger>
              <TabsTrigger value="deep" disabled={isRunning} className="text-xs">
                <Trash2Icon className="mr-1 size-3" />
                {t("tabs.deep")}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="quick" className="space-y-3 pt-3">
              <p className="text-xs text-muted-foreground">{t("quickDesc")}</p>
              <Button onClick={() => void onQuick()} disabled={isRunning} className="w-full">
                {isRunning ? (
                  <Loader2Icon className="mr-2 size-4 animate-spin" />
                ) : (
                  <ZapIcon className="mr-2 size-4" />
                )}
                {t("runQuick")}
              </Button>
            </TabsContent>

            <TabsContent value="custom" className="space-y-3 pt-3">
              <p className="text-xs text-muted-foreground">{t("customDesc")}</p>
              <ScrollArea className="h-48 rounded-md border p-2">
                <div className="space-y-2">
                  {categories.map(({ category, availability }) => {
                    const managed = availability === "host-managed"
                    return (
                      <div key={category} className="flex items-center space-x-2">
                        <Checkbox
                          id={category}
                          checked={currentSelected.includes(category)}
                          disabled={isRunning || managed}
                          onCheckedChange={() => toggle(category)}
                        />
                        <Label htmlFor={category} className="cursor-pointer text-xs font-normal">
                          {categoryLabel(category)}
                          {(managed || availability === "local-only") && (
                            <span className="block text-muted-foreground">
                              {t(managed ? "hostManaged" : "hostManagedLocalOnly")}
                            </span>
                          )}
                        </Label>
                      </div>
                    )
                  })}
                </div>
              </ScrollArea>
              <Button
                onClick={() => void onPreview()}
                disabled={isRunning || currentSelected.length === 0}
                className="w-full"
              >
                {isRunning ? (
                  <Loader2Icon className="mr-2 size-4 animate-spin" />
                ) : (
                  <EyeIcon className="mr-2 size-4" />
                )}
                {t("preview")}
              </Button>
            </TabsContent>

            <TabsContent value="deep" className="space-y-3 pt-3">
              <p className="text-xs text-muted-foreground">{t("deepDesc")}</p>
              <div className="rounded-md border border-yellow-500/50 bg-yellow-500/5 p-2 text-xs">
                <AlertCircleIcon className="mr-1 inline-block size-3 text-yellow-500" />
                {t("deepWarning")}
              </div>
              <Button
                variant="destructive"
                onClick={() => void onDeep()}
                disabled={isRunning}
                className="w-full"
              >
                {isRunning ? (
                  <Loader2Icon className="mr-2 size-4 animate-spin" />
                ) : (
                  <Trash2Icon className="mr-2 size-4" />
                )}
                {t("runDeep")}
              </Button>
            </TabsContent>
          </Tabs>
        )}

        {currentStep === "preview" && previewResult && (
          <div className="space-y-3">
            <div className="text-center">
              <p className="text-2xl font-bold">{formatBytes(previewResult.freedSpace)}</p>
              <p className="text-xs text-muted-foreground">{t("willBeFreed")}</p>
            </div>
            <div className="text-xs text-muted-foreground">
              {t("itemsWillBeDeleted", { count: previewResult.deletedItems })}
            </div>
            <ScrollArea className="h-40 rounded-md border p-2">
              {previewResult.details.map((detail) => (
                <div key={detail.category} className="py-1 text-xs">
                  <div className="flex justify-between gap-2">
                    <span className="font-medium">{categoryLabel(detail.category)}</span>
                    <Badge variant="outline" className="text-[10px]">
                      {detail.deletedItems}
                    </Badge>
                  </div>
                  <p className="text-muted-foreground">
                    {t(`consequences.${detail.category}` as never)}
                  </p>
                </div>
              ))}
            </ScrollArea>
            <DialogFooter>
              <Button
                variant="outline"
                disabled={isRunning}
                onClick={() => {
                  request.current += 1
                  setPreviewResult(null)
                  setStep("select")
                }}
              >
                {t("back")}
              </Button>
              <Button
                onClick={() => void onCleanup()}
                disabled={isRunning || previewResult.deletedItems === 0}
              >
                {isRunning ? (
                  <Loader2Icon className="mr-2 size-4 animate-spin" />
                ) : (
                  <Trash2Icon className="mr-2 size-4" />
                )}
                {t("confirm")}
              </Button>
            </DialogFooter>
          </div>
        )}

        {step === "result" && cleanupResult && (
          <div className="space-y-3">
            <div className="text-center">
              {cleanupResult.errors.length > 0 ? (
                <>
                  <AlertCircleIcon className="mx-auto mb-2 size-12 text-destructive" />
                  <p className="text-lg font-bold" role="alert">
                    {t("failed")}
                  </p>
                </>
              ) : (
                <>
                  <CheckCircle2Icon className="mx-auto mb-2 size-12 text-green-500" />
                  <p className="text-lg font-bold">{t("complete")}</p>
                </>
              )}
            </div>
            <div className="space-y-2 rounded-md border p-3">
              <div className="flex justify-between text-sm">
                <span>{t("freedSpace")}</span>
                <span className="font-medium text-green-600">
                  {formatBytes(cleanupResult.freedSpace)}
                </span>
              </div>
              <div className="flex justify-between text-sm">
                <span>{t("deletedItems")}</span>
                <span className="font-medium">{cleanupResult.deletedItems}</span>
              </div>
            </div>
            {cleanupResult.skippedSessions && !invalidPreview && (
              <div className="space-y-2 text-sm">
                <p className="font-medium">
                  {t("skipped.title", { count: cleanupResult.skippedSessions.length })}
                </p>
                <p className="text-xs text-muted-foreground">{t("skipped.desc")}</p>
                <SkippedSessionList sessions={cleanupResult.skippedSessions} />
              </div>
            )}
            {cleanupResult.errors.length > 0 && (
              <div className="text-xs text-yellow-600">
                {t("errors", { count: cleanupResult.errors.length })}
              </div>
            )}
            <DialogFooter>
              <Button onClick={onClose}>{t("done")}</Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
