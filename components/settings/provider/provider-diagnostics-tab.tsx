"use client"

import { useMemo, useRef, useState } from "react"
import { ChevronDown, Clock3, TriangleAlert } from "lucide-react"
import { useTranslations } from "next-intl"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { downloadFile } from "@/lib/files/download"
import { useProviderDiagnosticsData } from "@/hooks/provider/use-provider-diagnostics-data"
import {
  buildDiagnosticMatrix,
  collectFilterOptions,
  filterDiagnosticSamples,
  selectDiagnosticTrend,
  type ProviderDiagnosticFilters,
  type ProviderDiagnosticScenario,
} from "@/lib/provider-diagnostics/analysis"
import {
  refreshProviderBalanceSources,
  resolveProviderBalanceSource,
  resolveSandboxBalanceSource,
  selectPrimaryBalanceSource,
  type ResolvedProviderBalanceSource,
} from "@/lib/provider-diagnostics/balance"
import {
  configuredAddress,
  mayReceiveCredential,
  providerRowOf,
  requestAddress,
  type ProviderDiagnosticCredentialId,
} from "@/lib/provider-diagnostics/connection"
import {
  applyProviderEndpoint,
  compareProviderEndpointsFree,
  collectProviderEndpointCandidates,
  extractCcswitchProviderEndpoints,
  normalizeEndpoint,
  rollbackProviderEndpoint,
} from "@/lib/provider-diagnostics/endpoints"
import { ProviderDiagnosticError } from "@/lib/provider-diagnostics/error"
import {
  cancelProviderDiagnosticJob,
  cancelProviderDiagnosticTarget,
  startProviderDiagnosticJob,
  type ResolvedProviderDiagnosticTarget,
} from "@/lib/provider-diagnostics/service"
import {
  cancelRemoteProviderDiagnosticJob,
  startRemoteProviderDiagnosticJob,
} from "@/lib/provider-diagnostics/remote-client"
import {
  clearProviderDiagnosticHistory,
  exportProviderDiagnosticHistory,
} from "@/lib/provider-diagnostics/store"
import { resolveProviderDiagnosticTargets } from "@/lib/provider-diagnostics/targets"
import {
  clearProviderBalanceToken,
  migrateProviderBalanceToken,
} from "@/lib/provider-diagnostics/sandbox"
import { getSubscriptionProvider } from "@/lib/subscription/core/provider-registry"
import { useCcswitchProviders } from "@/lib/ccswitch/hooks"
import { isTauri } from "@/lib/tauri"
import { useSettingsStore } from "@/stores/settings"
import {
  DEFAULT_PROVIDER_DIAGNOSTICS_PREFERENCES,
  type ProviderDiagnosticCapability,
  type ProviderDiagnosticMode,
  type ProviderDiagnosticsPreferences,
} from "@cognia/provider-types"

import { SettingsStack } from "@/components/settings/common/settings-block"
import { BalanceSection, type BalanceScriptDraft } from "./diagnostics/balance-section"
import { EndpointDiffDialog } from "./diagnostics/endpoint-diff-dialog"
import { EndpointsSection } from "./diagnostics/endpoints-section"
import { HistorySection } from "./diagnostics/history-section"
import { MatrixSection } from "./diagnostics/matrix-section"
import { ProgressSection } from "./diagnostics/progress-section"
import { RunComposer } from "./diagnostics/run-composer"
import { RunConfirmDialog } from "./diagnostics/run-confirm-dialog"
import { SummarySection, type SummaryConnectionTest } from "./diagnostics/summary-section"
import type { ManagedModel } from "./managed-models"
import { useEmbeddingModels } from "./use-managed-models"

interface ProviderDiagnosticsTabProps {
  providerId: string
  providerName: string
  models: readonly ManagedModel[]
  defaultModel?: string
  /** Last connection test — the source of the row / header Connected-or-Error status. */
  connectionTest?: SummaryConnectionTest | null
}

/** Precise mode repeats each target four times to get a usable median. */
const PRECISE_REPEATS = 4

/**
 * One run from review to result. The dialog describes it, the job executes it
 * and the progress shows it, so later changes in the composer touch none of them.
 */
interface DiagnosticRun {
  capability: ProviderDiagnosticCapability
  mode: ProviderDiagnosticMode
  modelId: string
  concurrency: number
  timeoutMs: number
  targets: ResolvedProviderDiagnosticTarget[]
}

const withDefaults = (
  stored: Partial<ProviderDiagnosticsPreferences> | undefined
): ProviderDiagnosticsPreferences => ({ ...DEFAULT_PROVIDER_DIAGNOSTICS_PREFERENCES, ...stored })

const repeatsOf = (run: DiagnosticRun | null) => (run?.mode === "precise" ? PRECISE_REPEATS : 1)

const DEFAULT_FILTERS: ProviderDiagnosticFilters = {
  status: "all",
  modelId: "all",
  capability: "all",
  credentialFingerprint: "all",
  endpoint: "all",
  range: "7d",
}

/**
 * Provider Diagnostics — orchestrator.
 *
 * Owns run configuration, the spend gate and every mutation; the seven visible
 * blocks are presentational components under `./diagnostics/`, the data reads
 * live in `useProviderDiagnosticsData`, and the ranking maths lives in
 * `lib/provider-diagnostics/analysis`. This file used to be all four at once,
 * at 1.6k lines.
 */
export function ProviderDiagnosticsTab({
  providerId,
  providerName,
  models,
  defaultModel,
  connectionTest,
}: ProviderDiagnosticsTabProps) {
  const t = useTranslations("providers.diagnostics")
  const settings = useSettingsStore((state) => state.settings)
  const saveSettings = useSettingsStore((state) => state.save)
  const preferences = withDefaults(settings?.providerDiagnostics)
  const savePreferences = (
    edit: (current: ProviderDiagnosticsPreferences) => Partial<ProviderDiagnosticsPreferences>
  ) =>
    saveSettings(({ providerDiagnostics }) => {
      const current = withDefaults(providerDiagnostics)
      return { providerDiagnostics: { ...current, ...edit(current) } }
    })
  const providerRows = {
    providerSettings: settings?.providerSettings,
    customProviders: settings?.customProviders,
  }
  const row = providerRowOf(providerId, providerRows)
  const baseUrl = configuredAddress(providerId, row) ?? ""
  const shippedAddress = configuredAddress(providerId, undefined)
  const { data: ccswitchProviders = [] } = useCcswitchProviders(
    isTauri(),
    false,
    settings?.ccswitchSync?.manualDataDir
  )

  const {
    pairedClient,
    measuredSamples,
    latestSample,
    jobs,
    balances,
    legacyBalanceProjection,
    endpointChanges,
    refreshStates,
    remoteStatus,
    remoteHistory,
    stale,
    currentTime,
    refreshRemoteStatus,
  } = useProviderDiagnosticsData(providerId)

  /* ── Run configuration ─────────────────────────────────────────────────── */
  const [mode, setMode] = useState<ProviderDiagnosticMode>("quick")
  const [capability, setCapability] = useState<ProviderDiagnosticCapability>("probe")
  const embeddingModels = useEmbeddingModels(providerId, row)
  const [chatModelId, setChatModelId] = useState(
    defaultModel ?? models.find(({ origin }) => origin !== "public")?.id ?? ""
  )
  const [pickedEmbeddingModelId, setEmbeddingModelId] = useState<string>()
  // The list grows while the catalogs load, so its first is read at each use.
  // A model of unknown kind is for the user to pick.
  const modelFor = (selected: ProviderDiagnosticCapability) =>
    selected === "embedding"
      ? (pickedEmbeddingModelId ?? embeddingModels.find(({ known }) => known)?.id ?? "")
      : chatModelId
  const modelId = modelFor(capability)
  const [credentialId, setCredentialId] = useState<ProviderDiagnosticCredentialId>("chat")
  const [selectedEndpoint, setSelectedEndpoint] = useState<string | null>(null)
  const [concurrency, setConcurrency] = useState(preferences.concurrency)
  const [timeoutMs, setTimeoutMs] = useState(preferences.textTimeoutMs)
  const [reviewedRun, setReviewedRun] = useState<DiagnosticRun | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const reviewRequest = useRef(0)
  const [activeRun, setActiveRun] = useState<{ run: DiagnosticRun; jobId?: string } | null>(null)
  // From the confirmation until the job settles, however it does.
  const [runInFlight, setRunInFlight] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)

  /* ── Endpoint workspace ────────────────────────────────────────────────── */
  const [customEndpoint, setCustomEndpoint] = useState("")
  const [endpointError, setEndpointError] = useState<string | null>(null)
  const [pendingEndpoint, setPendingEndpoint] = useState<string | null>(null)
  const [endpointComparing, setEndpointComparing] = useState(false)
  const [endpointComparisons, setEndpointComparisons] = useState<
    Awaited<ReturnType<typeof compareProviderEndpointsFree>>
  >([])

  /* ── Result filters ────────────────────────────────────────────────────── */
  const [filters, setFilters] = useState<ProviderDiagnosticFilters>(DEFAULT_FILTERS)
  const [scenario, setScenario] = useState<ProviderDiagnosticScenario>("interactive")

  /* ── Derived views ─────────────────────────────────────────────────────── */
  const activeJobId = activeRun?.jobId
  const activeJob = activeJobId ? jobs.find((job) => job.id === activeJobId) : undefined
  // A paired client learns from the desktop when its job ends. Here the job's
  // own promise says so; its record can be missing or stay behind.
  const jobRunning =
    runInFlight ||
    (pairedClient && (activeJob?.status === "queued" || activeJob?.status === "running"))

  const visibleSamples = useMemo(
    () => filterDiagnosticSamples(measuredSamples, filters, currentTime),
    [measuredSamples, filters, currentTime]
  )
  const matrixRows = useMemo(
    () => buildDiagnosticMatrix(visibleSamples, scenario),
    [visibleSamples, scenario]
  )
  const filterOptions = useMemo(() => collectFilterOptions(measuredSamples), [measuredSamples])
  const trend = useMemo(() => selectDiagnosticTrend(visibleSamples), [visibleSamples])

  const reviewedTargets = reviewedRun?.targets ?? []
  const requestCount = reviewedTargets.length * repeatsOf(reviewedRun)
  const estimatedCost = reviewedTargets.reduce(
    (total, target) => total + (target.estimatedMaxCostUsd ?? 0) * repeatsOf(reviewedRun),
    0
  )
  const unknownCost = reviewedTargets.some(
    (target) => target.billable && target.estimatedMaxCostUsd === undefined
  )
  const activeTargets = activeRun?.run.targets ?? []
  const activeSampleCount = activeTargets.length * repeatsOf(activeRun?.run ?? null)
  const completedCount = activeJob?.completedCount ?? 0
  const progress = Math.min(100, (completedCount / Math.max(1, activeSampleCount)) * 100)

  const directBalanceSource = resolveProviderBalanceSource({
    providerId,
    providerKey: providerId,
    baseUrl,
    token: row?.apiKey,
    credentialId: "primary",
    label: t("balance.apiKeySource"),
    primary: true,
  })
  const localBalanceSources = selectPrimaryBalanceSource(
    [
      directBalanceSource,
      ...legacyBalanceProjection.sources,
      ...preferences.balanceScriptSources
        .filter((source) => source.providerId === providerId)
        .map(resolveSandboxBalanceSource),
    ],
    preferences.primaryBalanceSourceByProvider[providerId]
  )
  const balanceSources: ResolvedProviderBalanceSource[] = pairedClient
    ? ((remoteStatus?.balanceSources ?? []).map((source) => ({
        ...source,
        credentialFingerprint: `credential:${source.providerId}:remote-projection`,
      })) as ResolvedProviderBalanceSource[])
    : localBalanceSources
  const allBalanceSnapshots = (
    pairedClient
      ? [...balances]
      : [
          // A reading of the key that was saved here before is not this key's balance.
          ...balances.filter(
            (snapshot) =>
              snapshot.sourceId !== directBalanceSource.id ||
              snapshot.credentialFingerprint === directBalanceSource.credentialFingerprint
          ),
          ...legacyBalanceProjection.snapshots,
        ]
  ).sort((a, b) => b.fetchedAt - a.fetchedAt)

  const endpointCandidates = collectProviderEndpointCandidates({
    providerId,
    current: baseUrl,
    catalog: shippedAddress ? [shippedAddress] : [],
    user: customEndpoint ? [customEndpoint] : [],
    ccswitch: extractCcswitchProviderEndpoints(providerId, ccswitchProviders),
  })
  const usableCandidates = endpointCandidates.filter(({ url }) =>
    mayReceiveCredential(providerId, providerRows, url)
  )
  const needsOwnKey = new Set(
    endpointCandidates
      .filter((candidate) => !usableCandidates.includes(candidate))
      .map(({ url }) => url)
  )

  // The saved key is a choice of its own only where a chat may use another one.
  const chatMayUseAnother =
    row?.apiKeyRotationEnabled ||
    Boolean(getSubscriptionProvider(providerId, settings?.customProviders))
  const credentialIds: ProviderDiagnosticCredentialId[] = [
    "chat",
    ...(row?.apiKey?.trim() && chatMayUseAnother ? (["saved"] as const) : []),
    ...(row?.apiKeys ?? []).flatMap((key, index) => (key.trim() ? [`pool:${index}` as const] : [])),
  ]
  // A choice that was removed since is the default again, as the picker shows.
  const chosenCredential = credentialIds.includes(credentialId) ? credentialId : "chat"
  const chosenEndpoint = usableCandidates.some(({ url }) => url === selectedEndpoint)
    ? selectedEndpoint
    : null

  function describeError(error: unknown): string {
    if (error instanceof ProviderDiagnosticError) {
      return t(`error.code.${error.code}`, error.values)
    }
    return error instanceof Error ? error.message : String(error)
  }

  /* ── Mutations ─────────────────────────────────────────────────────────── */

  /** Resolve a run and ask for confirmation. A later call replaces an unfinished one. */
  async function reviewRun(
    selected: ProviderDiagnosticCapability,
    endpoints: string[] | undefined
  ): Promise<void> {
    if (!settings) return
    const request = ++reviewRequest.current
    setRunError(null)
    const modelId = modelFor(selected)
    const run = { capability: selected, mode, modelId, concurrency, timeoutMs }
    try {
      const targets: ResolvedProviderDiagnosticTarget[] = pairedClient
        ? [
            // The desktop resolves its own credentials and endpoint; a paired
            // client only names the shape of the run it wants performed.
            {
              id: `${providerId}:${selected}:${modelId || "probe"}:paired-desktop`,
              providerId,
              ...(selected === "probe" ? {} : { modelId }),
              credentialId: "desktop-selected",
              credentialFingerprint: `credential:${providerId}:desktop-selected`,
              endpoint: "",
              capability: selected,
              credentials: {},
              billable: selected !== "probe",
            },
          ]
        : await resolveProviderDiagnosticTargets({
            providerId,
            modelIds: selected === "probe" ? [] : [modelId],
            capability: selected,
            credentialIds: [chosenCredential],
            endpoints,
            appSettings: settings,
          })
      if (request !== reviewRequest.current) return
      setReviewedRun({ ...run, targets })
      setConfirmOpen(true)
    } catch (error) {
      if (request === reviewRequest.current) setRunError(describeError(error))
    }
  }

  async function compareEndpointsFree(): Promise<void> {
    if (!settings || pairedClient) return
    setEndpointComparing(true)
    setEndpointError(null)
    try {
      const targets = await resolveProviderDiagnosticTargets({
        providerId,
        modelIds: [],
        capability: "probe",
        endpoints: endpointCandidates.map((candidate) => candidate.url),
        appSettings: settings,
      })
      const results = await compareProviderEndpointsFree(
        targets.map((target) => ({ ...target, capability: "probe" as const }))
      )
      setEndpointComparisons(
        endpointCandidates.flatMap(({ url }) => {
          const asked = requestAddress(providerId, url)
          const result = results.find(({ endpoint }) => endpoint === asked)
          return result ? [{ ...result, endpoint: url }] : []
        })
      )
    } catch (error) {
      setEndpointError(describeError(error))
    } finally {
      setEndpointComparing(false)
    }
  }

  async function preparePaidEndpointComparison(): Promise<void> {
    if (pairedClient) return
    setCapability("text-generation")
    await reviewRun(
      "text-generation",
      usableCandidates.map((candidate) => candidate.url)
    )
  }

  async function runConfirmed(run: DiagnosticRun): Promise<void> {
    setConfirmOpen(false)
    setRunError(null)
    setActiveRun({ run })
    setRunInFlight(true)
    try {
      if (pairedClient) await startOnDesktop(run)
      else await runHere(run)
    } catch (error) {
      setRunError(describeError(error))
    } finally {
      setRunInFlight(false)
    }
  }

  async function startOnDesktop(run: DiagnosticRun): Promise<void> {
    const result = await startRemoteProviderDiagnosticJob({
      targets: run.targets.map((target) => ({
        providerId,
        ...(target.modelId ? { modelId: target.modelId } : {}),
        capability: target.capability,
      })),
      mode: run.mode,
      costConfirmed: true,
      confirmedRequestLimit: requestCount,
      confirmedMaxEstimatedCostUsd: unknownCost ? preferences.maxEstimatedCostUsd : estimatedCost,
    })
    setActiveRun({ run, jobId: result.jobId })
    // The job is running whether or not this answer arrives; the next poll asks again.
    await refreshRemoteStatus().catch(() => undefined)
  }

  async function runHere(run: DiagnosticRun): Promise<void> {
    const { capability, concurrency, timeoutMs } = run
    const jobId = crypto.randomUUID()
    setActiveRun({ run, jobId })
    // Persist the tuning the user just confirmed before running, so a crash
    // mid-job doesn't lose it and the next run starts from the same settings.
    await savePreferences(() => ({
      concurrency,
      ...(capability === "text-generation" && { textTimeoutMs: timeoutMs }),
      ...(capability === "embedding" && { embeddingTimeoutMs: timeoutMs }),
      ...(capability === "probe" && { probeTimeoutMs: timeoutMs }),
    }))
    await startProviderDiagnosticJob({
      jobId,
      providerId,
      mode: run.mode,
      capability,
      targets: run.targets,
      unknownCostConfirmed: unknownCost,
      preferences: {
        ...preferences,
        concurrency,
        textTimeoutMs: timeoutMs,
        embeddingTimeoutMs: timeoutMs,
        probeTimeoutMs: timeoutMs,
      },
    })
  }

  async function refreshBalance(source: ResolvedProviderBalanceSource): Promise<void> {
    if (pairedClient) {
      await refreshRemoteStatus()
      return
    }
    const [snapshot] = await refreshProviderBalanceSources([source])
    if (snapshot && !snapshot.failure) {
      const { resumeProviderBalanceRefresh } = await import("@/lib/provider-diagnostics/refresh")
      await resumeProviderBalanceRefresh(source)
    }
  }

  async function setPrimaryBalance(sourceId: string): Promise<void> {
    if (pairedClient) return
    await savePreferences(({ primaryBalanceSourceByProvider }) => ({
      primaryBalanceSourceByProvider: {
        ...primaryBalanceSourceByProvider,
        [providerId]: sourceId,
      },
    }))
  }

  async function setLowBalanceThreshold(
    sourceId: string,
    unit: string,
    value: number | undefined
  ): Promise<void> {
    if (pairedClient) return
    await savePreferences(({ lowBalanceThresholdsBySource: { [sourceId]: _old, ...others } }) => ({
      lowBalanceThresholdsBySource:
        value === undefined ? others : { ...others, [sourceId]: { unit, value } },
    }))
  }

  async function saveSandboxBalanceSource(draft: BalanceScriptDraft): Promise<void> {
    if (pairedClient) return
    if (!draft.label.trim() || !draft.origin.trim() || !draft.code.trim() || !draft.token) {
      throw new Error(t("balance.scriptRequired"))
    }
    const id = `sandbox:${providerId}:${crypto.randomUUID()}`
    // The token goes to the keyring; settings only ever holds the reference.
    const credentialRef = await migrateProviderBalanceToken(id, draft.token)
    const grants = draft.grantDomain.trim()
      ? [
          {
            domain: draft.grantDomain.trim(),
            allowHttp: draft.allowHttp,
            allowPrivate: draft.allowPrivate,
          },
        ]
      : []
    await savePreferences(({ balanceScriptSources }) => ({
      balanceScriptSources: [
        ...balanceScriptSources,
        {
          id,
          providerId,
          label: draft.label.trim(),
          script: draft.code,
          sameOrigin: draft.origin.trim(),
          credentialRef,
          grants,
          enabled: true,
        },
      ],
    }))
  }

  async function removeSandboxBalanceSource(sourceId: string): Promise<void> {
    if (pairedClient) return
    await clearProviderBalanceToken(sourceId)
    await savePreferences(({ balanceScriptSources }) => ({
      balanceScriptSources: balanceScriptSources.filter((source) => source.id !== sourceId),
    }))
  }

  async function applyEndpoint(endpoint: string): Promise<void> {
    if (pairedClient) return
    setEndpointError(null)
    try {
      await applyProviderEndpoint({ providerId, endpoint, expectedCurrentEndpoint: baseUrl })
    } catch (error) {
      setEndpointError(describeError(error))
    }
  }

  async function rollbackEndpoint(changeId: string): Promise<void> {
    setEndpointError(null)
    try {
      await rollbackProviderEndpoint(changeId)
    } catch (error) {
      setEndpointError(describeError(error))
    }
  }

  async function cancelActiveJob(): Promise<void> {
    if (!activeJobId) return
    if (!pairedClient) {
      cancelProviderDiagnosticJob(activeJobId)
      return
    }
    try {
      await cancelRemoteProviderDiagnosticJob(activeJobId)
      await refreshRemoteStatus()
    } catch (error) {
      setRunError(describeError(error))
    }
  }

  async function exportHistory(): Promise<void> {
    const content = pairedClient
      ? JSON.stringify(
          {
            capturedAt: remoteHistory?.capturedAt,
            desktopRevision: remoteHistory?.desktopRevision,
            stale: remoteHistory?.stale ?? true,
            samples: remoteHistory?.samples ?? [],
          },
          null,
          2
        )
      : await exportProviderDiagnosticHistory({ providerId, format: "json" })
    downloadFile(`provider-diagnostics-${providerId}.json`, content, "application/json")
  }

  return (
    <div className="@container/diagnostics">
      {(stale || runError) && (
        <div className="mb-5 space-y-3">
          {stale && (
            <Alert>
              <Clock3 className="h-4 w-4" />
              <AlertTitle>{t("stale.title")}</AlertTitle>
              <AlertDescription>{t("stale.description")}</AlertDescription>
            </Alert>
          )}
          {runError && (
            <Alert variant="destructive">
              <TriangleAlert className="h-4 w-4" />
              <AlertTitle>{t("error.title")}</AlertTitle>
              <AlertDescription>{runError}</AlertDescription>
            </Alert>
          )}
        </div>
      )}

      <SettingsStack>
        <Collapsible className="rounded-md border p-3 text-xs">
          <CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 text-left font-medium">
            {t("maintenance.title")}
            <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <p className="mt-2 text-muted-foreground">{t("maintenance.description")}</p>
            {!refreshStates?.length ? (
              <p className="mt-2">{t("maintenance.unknown")}</p>
            ) : (
              <ul className="mt-2 space-y-2">
                {refreshStates.map((state) => (
                  <li key={state.sourceId}>
                    <code>{state.sourceId}</code>
                    {" · "}
                    {t(`maintenance.status.${state.status}`)}
                    {state.lastOutcome && (
                      <span>
                        {" · "}
                        {t(`maintenance.outcome.${state.lastOutcome}`)}
                      </span>
                    )}
                    <p className="text-muted-foreground">
                      {t("maintenance.times", {
                        attempt: state.lastAttemptAt
                          ? new Date(state.lastAttemptAt).toLocaleString()
                          : t("maintenance.never"),
                        success: state.lastSuccessAt
                          ? new Date(state.lastSuccessAt).toLocaleString()
                          : t("maintenance.never"),
                        next:
                          state.status === "paused-auth"
                            ? t("maintenance.manualRetry")
                            : new Date(state.nextDueAt).toLocaleString(),
                        failures: state.consecutiveFailures,
                      })}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </CollapsibleContent>
        </Collapsible>
        <SummarySection
          providerName={providerName}
          latestSample={latestSample}
          connectionTest={connectionTest}
        />

        <RunComposer
          providerId={providerId}
          providerName={providerName}
          mode={mode}
          onModeChange={setMode}
          capability={capability}
          onCapabilityChange={setCapability}
          modelId={modelId}
          onModelIdChange={capability === "embedding" ? setEmbeddingModelId : setChatModelId}
          models={capability === "embedding" ? embeddingModels : models}
          credentialId={chosenCredential}
          onCredentialIdChange={setCredentialId}
          credentialIds={credentialIds}
          endpoint={chosenEndpoint}
          onEndpointChange={setSelectedEndpoint}
          endpointCandidates={usableCandidates}
          resolvedByHost={pairedClient}
          concurrency={concurrency}
          onConcurrencyChange={setConcurrency}
          timeoutMs={timeoutMs}
          onTimeoutMsChange={setTimeoutMs}
          remotePaidEnabled={preferences.remotePaidDiagnosticsEnabled}
          onRemotePaidEnabledChange={(checked) =>
            void savePreferences(() => ({ remotePaidDiagnosticsEnabled: checked }))
          }
          onReviewRun={() =>
            void reviewRun(capability, chosenEndpoint === null ? undefined : [chosenEndpoint])
          }
          running={jobRunning}
          runDisabled={capability !== "probe" && !modelId}
        />

        {jobRunning && (
          <ProgressSection
            percent={progress}
            completedCount={completedCount}
            sampleCount={activeSampleCount}
            pendingTargets={activeTargets}
            cancelDisabled={!activeJobId}
            cancelTargetDisabled={pairedClient}
            onCancelAll={() => void cancelActiveJob()}
            onCancelTarget={(targetId) =>
              activeJobId && cancelProviderDiagnosticTarget(activeJobId, targetId)
            }
          />
        )}

        <MatrixSection
          rows={matrixRows}
          scenario={scenario}
          onScenarioChange={setScenario}
          filters={filters}
          onFiltersChange={setFilters}
          options={filterOptions}
        />

        <BalanceSection
          sources={balanceSources}
          snapshots={allBalanceSnapshots}
          thresholds={preferences.lowBalanceThresholdsBySource}
          defaultOrigin={baseUrl}
          readOnly={pairedClient}
          onRefresh={(source) => void refreshBalance(source)}
          onMakePrimary={(sourceId) => void setPrimaryBalance(sourceId)}
          onThresholdChange={(sourceId, unit, value) =>
            void setLowBalanceThreshold(sourceId, unit, value)
          }
          onRemoveSource={(sourceId) => void removeSandboxBalanceSource(sourceId)}
          onSaveScript={saveSandboxBalanceSource}
        />

        <EndpointsSection
          candidates={endpointCandidates}
          comparisons={endpointComparisons}
          needsOwnKey={needsOwnKey}
          currentEndpoint={normalizeEndpoint(baseUrl) ?? ""}
          customEndpoint={customEndpoint}
          onCustomEndpointChange={setCustomEndpoint}
          onAddCustomEndpoint={() => setCustomEndpoint(customEndpoint.trim())}
          onCompareFree={() => void compareEndpointsFree()}
          onComparePaid={() => void preparePaidEndpointComparison()}
          comparing={endpointComparing}
          comparePaidDisabled={!chatModelId || usableCandidates.length < 2}
          error={endpointError}
          onRequestApply={setPendingEndpoint}
          rollbacks={endpointChanges.filter((change) => !change.rolledBackAt)}
          onRollback={(changeId) => void rollbackEndpoint(changeId)}
          readOnly={pairedClient}
        />

        <HistorySection
          samples={visibleSamples}
          trend={trend}
          onExport={() => void exportHistory()}
          onClear={() => void clearProviderDiagnosticHistory({ providerId })}
          clearDisabled={pairedClient}
        />
      </SettingsStack>

      <RunConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        targets={reviewedTargets}
        requestCount={requestCount}
        estimatedCostUsd={estimatedCost}
        unknownCost={unknownCost}
        free={!reviewedTargets.some((target) => target.billable)}
        limits={{
          maxOutputTokens: preferences.maxOutputTokens,
          maxRequestsPerJob: preferences.maxRequestsPerJob,
          maxEstimatedCostUsd: preferences.maxEstimatedCostUsd,
        }}
        onConfirm={() => {
          // The closing dialog can still be clicked.
          if (reviewedRun && confirmOpen) void runConfirmed(reviewedRun)
        }}
      />
      <EndpointDiffDialog
        pendingEndpoint={pendingEndpoint}
        currentEndpoint={baseUrl}
        onCancel={() => setPendingEndpoint(null)}
        onConfirm={(endpoint) => {
          void applyEndpoint(endpoint)
          setPendingEndpoint(null)
        }}
      />
    </div>
  )
}

export default ProviderDiagnosticsTab
