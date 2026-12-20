"use client"

/**
 * The Prompt Center slot comparison (ADR-0236), drawn by the slot editor
 * through the `prompt-evaluation` port.
 *
 * Opening the dialog freezes the versions the editor passed (shipped,
 * published, the editor's text): what is scored is the text at that moment,
 * whatever is typed afterwards. The person picks an existing dataset and a
 * model; cases that lack a required template variable are left out, and the
 * dialog says how many. The default build scores the versions in one run of
 * the eval run system (it shows in the Eval run bar and survives closing the
 * dialog); a build with Eval Lab creates a Lab project and opens it, where
 * the judge and budget are confirmed before anything runs.
 */

import { useMemo, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useFormatter, useTranslations } from "next-intl"
import { Loader2Icon } from "lucide-react"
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
  DialogTrigger,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Progress } from "@/components/ui/progress"
import { useEvalRunConfiguration } from "@/hooks/eval/use-run-config-options"
import { isEvalLabEnabled } from "@/lib/ai/eval/feature-flags"
import {
  buildPromptComparisonProject,
  freezePromptVersions,
  promptComparisonTargets,
  promptVariableCoverage,
  type FrozenPromptVersion,
  type PromptSlotVersion,
} from "@/lib/ai/eval/prompt-evaluation"
import { listDatasetSummaries, type EvalDatasetSummary } from "@/lib/ai/eval/service"
import { collectModelOptions } from "@/lib/ai/model-options"
import { listCases } from "@/lib/db/eval-datasets"
import { saveEvalProject } from "@/lib/db/eval-lab"
import { useEvalSettingsView } from "@/lib/eval/settings"
import { useEvalRunStore } from "@/stores/eval/eval-run-store"
import type { EvalCase, EvalReport } from "@cognia/plugin-contract/types/eval/eval"
import type { PromptEvaluationLauncherProps } from "@/types/modules/ports/prompt-evaluation"

const MODEL_KEY_SEPARATOR = "\u0000"

function modelKey(providerId: string, modelId: string): string {
  return `${providerId}${MODEL_KEY_SEPARATOR}${modelId}`
}

function splitModelKey(key: string): { providerId: string; model: string } {
  const at = key.indexOf(MODEL_KEY_SEPARATOR)
  return { providerId: key.slice(0, at), model: key.slice(at + 1) }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function PromptEvaluationLauncher({
  def,
  title,
  versions,
  trigger,
}: PromptEvaluationLauncherProps) {
  const t = useTranslations("eval.promptEvaluation")
  const tStatus = useTranslations("eval.runsList.status")
  const format = useFormatter()
  const router = useRouter()
  const labEnabled = isEvalLabEnabled()
  const appSettings = useEvalSettingsView((s) => s)
  const { run } = useEvalRunConfiguration()
  const startRun = useEvalRunStore((s) => s.start)
  const reportProgress = useEvalRunStore((s) => s.updateProgress)
  const finishRun = useEvalRunStore((s) => s.finish)
  const cancelRun = useEvalRunStore((s) => s.cancel)
  const activeRun = useEvalRunStore((s) => s.active)

  const [open, setOpen] = useState(false)
  const [datasets, setDatasets] = useState<EvalDatasetSummary[] | null>(null)
  const [datasetId, setDatasetId] = useState("")
  const [cases, setCases] = useState<{ datasetId: string; rows: EvalCase[] } | null>(null)
  const [chosenModel, setChosenModel] = useState("")
  const [frozen, setFrozen] = useState<FrozenPromptVersion[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [results, setResults] = useState<{ datasetId: string; reports: EvalReport[] } | null>(null)

  const unavailable = versions.filter((version) => version.unavailableReason)
  const versionLabel = (keys: readonly PromptSlotVersion[]) =>
    keys.map((key) => t(`version.${key}`)).join(" = ")
  const targetLabel = (keys: readonly PromptSlotVersion[]) => `${title} · ${versionLabel(keys)}`

  const models = useMemo(
    () =>
      collectModelOptions(appSettings?.providerSettings, appSettings?.customProviders).filter(
        (option) => !option.disabled
      ),
    [appSettings?.providerSettings, appSettings?.customProviders]
  )
  const defaultModel = models.find(
    (option) =>
      option.providerId === appSettings?.defaultProvider &&
      option.modelId === appSettings?.defaultModel
  )
  const selectedModel =
    chosenModel ||
    (defaultModel
      ? modelKey(defaultModel.providerId, defaultModel.modelId)
      : models[0]
        ? modelKey(models[0].providerId, models[0].modelId)
        : "")

  const caseRows = cases && cases.datasetId === datasetId ? cases.rows : null
  const coverage = useMemo(
    () => (caseRows ? promptVariableCoverage(def.variables, caseRows) : null),
    [caseRows, def.variables]
  )
  const missingNames = useMemo(
    () => [...new Set((coverage?.missing ?? []).flatMap((item) => item.names))].join(", "),
    [coverage]
  )

  const onOpenChange = (next: boolean) => {
    setOpen(next)
    if (!next) return
    setError(null)
    setResults(null)
    setFrozen(null)
    // Frozen now: later typing in the editor does not change what is scored.
    void freezePromptVersions(
      versions
        .filter((version) => !version.unavailableReason)
        .map(({ key, body }) => ({ key, body }))
    )
      .then(setFrozen)
      .catch((err: unknown) => setError(errorText(err)))
    void listDatasetSummaries()
      .then(setDatasets)
      .catch((err: unknown) => setError(errorText(err)))
  }

  const chooseDataset = (id: string) => {
    setDatasetId(id)
    setResults(null)
    if (!id) return
    void listCases(id)
      .then((rows) => setCases({ datasetId: id, rows }))
      .catch((err: unknown) => setError(errorText(err)))
  }

  const otherRunActive = activeRun !== null && !busy
  const ready =
    !busy &&
    Boolean(datasetId) &&
    Boolean(selectedModel) &&
    (frozen?.length ?? 0) > 0 &&
    (coverage?.coveredCaseIds.length ?? 0) > 0

  const comparison = () => {
    const { providerId, model } = splitModelKey(selectedModel)
    return {
      promptId: def.id,
      variables: def.variables,
      frozen: frozen ?? [],
      providerId,
      model,
      label: targetLabel,
    }
  }

  const runComparison = async () => {
    if (!ready || !coverage) return
    const controller = new AbortController()
    setBusy(true)
    setError(null)
    setResults(null)
    startRun({ datasetId, label: title, controller })
    try {
      const { reports } = await run({
        datasetId,
        config: {
          targets: promptComparisonTargets(comparison()),
          scorerIds: [],
          k: 1,
          subset: { caseIds: coverage.coveredCaseIds },
        },
        signal: controller.signal,
        onProgress: reportProgress,
      })
      setResults({ datasetId, reports })
    } catch (err) {
      setError(errorText(err))
    } finally {
      finishRun()
      setBusy(false)
    }
  }

  const createProject = async () => {
    if (!ready || !coverage) return
    setBusy(true)
    setError(null)
    try {
      const project = await buildPromptComparisonProject({
        ...comparison(),
        name: title,
        datasetId,
        coveredCaseIds: coverage.coveredCaseIds,
        appSettings,
      })
      await saveEvalProject(project)
      setOpen(false)
      router.push(`/eval?project=${encodeURIComponent(project.id)}`)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const progress = busy ? (activeRun?.progress ?? null) : null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent className="sm:max-w-lg" data-testid="prompt-evaluation-launcher">
        <DialogHeader>
          <DialogTitle>{t("title", { title })}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-sm">
          <div className="space-y-1.5">
            <p className="text-xs font-medium">{t("versions")}</p>
            {frozen === null ? (
              <p className="text-muted-foreground text-xs">{t("freezing")}</p>
            ) : (
              <ul className="space-y-1" data-testid="prompt-evaluation-versions">
                {frozen.map((version) => (
                  <li key={version.templateDigest} className="flex items-center gap-2 text-xs">
                    <Badge variant="secondary">{versionLabel(version.versions)}</Badge>
                    <span className="text-muted-foreground font-mono">
                      {version.templateDigest.slice(0, 19)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {unavailable.map((version) => (
              <p key={version.key} className="text-muted-foreground text-xs">
                {t("unavailable", {
                  version: t(`version.${version.key}`),
                  reason: version.unavailableReason ?? "",
                })}
              </p>
            ))}
            {frozen?.length === 1 ? (
              <p className="text-muted-foreground text-xs">{t("singleText")}</p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="prompt-evaluation-dataset">{t("dataset")}</Label>
            {datasets !== null && datasets.length === 0 ? (
              <p className="text-muted-foreground text-xs">{t("noDatasets")}</p>
            ) : (
              <NativeSelect
                id="prompt-evaluation-dataset"
                value={datasetId}
                disabled={busy || datasets === null}
                onChange={(event) => chooseDataset(event.target.value)}
              >
                <NativeSelectOption value="">{t("datasetPlaceholder")}</NativeSelectOption>
                {(datasets ?? []).map((dataset) => (
                  <NativeSelectOption key={dataset.id} value={dataset.id}>
                    {t("datasetOption", { name: dataset.name, count: dataset.caseCount })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
            {datasetId && coverage === null ? (
              <p className="text-muted-foreground text-xs">{t("coverage.loading")}</p>
            ) : null}
            {coverage && caseRows ? (
              <p
                className={
                  coverage.coveredCaseIds.length === 0
                    ? "text-destructive text-xs"
                    : "text-muted-foreground text-xs"
                }
                data-testid="prompt-evaluation-coverage"
              >
                {coverage.missing.length === 0
                  ? t("coverage.all", { total: caseRows.length })
                  : coverage.coveredCaseIds.length === 0
                    ? t("coverage.none", { names: missingNames })
                    : t("coverage.partial", {
                        covered: coverage.coveredCaseIds.length,
                        total: caseRows.length,
                        names: missingNames,
                      })}
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="prompt-evaluation-model">{t("model")}</Label>
            {models.length === 0 ? (
              <p className="text-muted-foreground text-xs">{t("noModels")}</p>
            ) : (
              <NativeSelect
                id="prompt-evaluation-model"
                value={selectedModel}
                disabled={busy}
                onChange={(event) => setChosenModel(event.target.value)}
              >
                {models.map((option) => (
                  <NativeSelectOption
                    key={modelKey(option.providerId, option.modelId)}
                    value={modelKey(option.providerId, option.modelId)}
                  >
                    {t("modelOption", { provider: option.providerName, model: option.modelName })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </div>

          {labEnabled ? <p className="text-muted-foreground text-xs">{t("labHint")}</p> : null}
          {otherRunActive && !labEnabled ? (
            <p className="text-muted-foreground text-xs">{t("otherRunActive")}</p>
          ) : null}

          {progress ? (
            <div className="space-y-1">
              <Progress value={progress.total > 0 ? (progress.done / progress.total) * 100 : 0} />
              <p className="text-muted-foreground text-xs">
                {t("running", { done: progress.done, total: progress.total })}
              </p>
            </div>
          ) : null}

          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{t("error", { message: error })}</AlertDescription>
            </Alert>
          ) : null}

          {results ? (
            <div className="space-y-1.5" data-testid="prompt-evaluation-results">
              <p className="text-xs font-medium">{t("results")}</p>
              <ul className="space-y-1">
                {results.reports.map((report) => (
                  <li key={report.runId} className="text-xs">
                    {report.gradedCaseCount > 0
                      ? t("resultRow", {
                          label: report.targetLabel,
                          rate: format.number(report.passAt1, {
                            style: "percent",
                            maximumFractionDigits: 0,
                          }),
                          status: tStatus(report.status ?? "completed"),
                        })
                      : t("resultRowUngraded", {
                          label: report.targetLabel,
                          status: tStatus(report.status ?? "completed"),
                        })}
                  </li>
                ))}
              </ul>
              <Button asChild size="sm" variant="link" className="h-auto px-0 text-xs">
                <Link href={`/eval?dataset=${encodeURIComponent(results.datasetId)}`}>
                  {t("openInEval")}
                </Link>
              </Button>
            </div>
          ) : null}
        </div>

        <DialogFooter>
          {busy && !labEnabled ? (
            <Button
              variant="outline"
              size="sm"
              disabled={activeRun?.cancelling === true}
              onClick={cancelRun}
            >
              {t("cancel")}
            </Button>
          ) : null}
          {labEnabled ? (
            <Button size="sm" disabled={!ready} onClick={() => void createProject()}>
              {busy ? <Loader2Icon className="size-3.5 animate-spin" /> : null}
              {t("createProject")}
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={!ready || otherRunActive}
              onClick={() => void runComparison()}
            >
              {busy ? <Loader2Icon className="size-3.5 animate-spin" /> : null}
              {t("run")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
