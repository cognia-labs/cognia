"use client"

import { Play, SlidersHorizontal } from "lucide-react"
import { useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { ClampedNumberInput } from "@/components/settings/common/clamped-number-input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Spinner } from "@/components/ui/spinner"
import { SettingsBlock } from "@/components/settings/common/settings-block"
import { ProviderModelField } from "@/components/settings/provider/provider-model-field"
import type { PickableModel } from "@/components/settings/provider/managed-models"
import type { ProviderDiagnosticCredentialId } from "@/lib/provider-diagnostics/connection"
import type {
  ProviderDiagnosticCapability,
  ProviderDiagnosticMode,
  ProviderEndpointCandidate,
} from "@cognia/provider-types"

export interface RunComposerProps {
  providerId: string
  providerName: string
  mode: ProviderDiagnosticMode
  onModeChange: (mode: ProviderDiagnosticMode) => void
  capability: ProviderDiagnosticCapability
  onCapabilityChange: (capability: ProviderDiagnosticCapability) => void
  modelId: string
  onModelIdChange: (modelId: string) => void
  /** What the capability can be tested with, the switched-off ones too. */
  models: readonly PickableModel[]
  credentialId: ProviderDiagnosticCredentialId
  onCredentialIdChange: (credentialId: ProviderDiagnosticCredentialId) => void
  /** What the provider can be tested with; `chat` is always one of them. */
  credentialIds: ProviderDiagnosticCredentialId[]
  /** `null` is the address the chosen credential belongs to. */
  endpoint: string | null
  onEndpointChange: (endpoint: string | null) => void
  /** Other addresses the credential may be sent to. */
  endpointCandidates: ProviderEndpointCandidate[]
  /**
   * A paired client picks neither: the desktop resolves its own credential and
   * endpoint. A line saying so replaces the pickers.
   */
  resolvedByHost?: boolean
  concurrency: number
  onConcurrencyChange: (concurrency: number) => void
  timeoutMs: number
  onTimeoutMsChange: (timeoutMs: number) => void
  remotePaidEnabled: boolean
  onRemotePaidEnabledChange: (enabled: boolean) => void
  onReviewRun: () => void
  /** A job is in flight — the button spins and refuses to queue another. */
  running: boolean
  /** A run other than a probe has no model yet. */
  runDisabled: boolean
}

/** Stands for `null` in the endpoint picker, whose values must be text. */
const CHAT_ENDPOINT = "chat"
const MIN_CONCURRENCY = 1
const MAX_CONCURRENCY = 5
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 120_000

/**
 * The "what should we run" form. Every paid run goes through the confirmation
 * dialog the parent owns — this component only ever *proposes* a run
 * (`onReviewRun`), it never starts one.
 */
export function RunComposer({
  providerId,
  providerName,
  mode,
  onModeChange,
  capability,
  onCapabilityChange,
  modelId,
  onModelIdChange,
  models,
  credentialId,
  onCredentialIdChange,
  credentialIds,
  endpoint,
  onEndpointChange,
  endpointCandidates,
  resolvedByHost = false,
  concurrency,
  onConcurrencyChange,
  timeoutMs,
  onTimeoutMsChange,
  remotePaidEnabled,
  onRemotePaidEnabledChange,
  onReviewRun,
  running,
  runDisabled,
}: RunComposerProps) {
  const t = useTranslations("providers.diagnostics")

  return (
    <SettingsBlock
      collapsible
      icon={<SlidersHorizontal />}
      title={t("composer.title")}
      description={t("composer.description")}
    >
      <div className="space-y-4" data-testid="diagnostics-run-composer">
        <div className="grid gap-3 @md/diagnostics:grid-cols-2">
          <div className="space-y-1.5">
            <Label>{t("composer.mode")}</Label>
            <Select
              value={mode}
              onValueChange={(value) => onModeChange(value as ProviderDiagnosticMode)}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="quick">{t("composer.quick")}</SelectItem>
                <SelectItem value="precise">{t("composer.precise")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>{t("composer.capability")}</Label>
            <Select
              value={capability}
              onValueChange={(value) => onCapabilityChange(value as ProviderDiagnosticCapability)}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="probe">{t("composer.probe")}</SelectItem>
                <SelectItem value="text-generation">{t("composer.text")}</SelectItem>
                <SelectItem value="embedding">{t("composer.embedding")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* A probe sends no prompt, so it has no model to pick. */}
        {capability !== "probe" && (
          <div className="space-y-1.5">
            <Label htmlFor="diagnostics-model">{t("composer.model")}</Label>
            <ProviderModelField
              id="diagnostics-model"
              providerId={providerId}
              providerName={providerName}
              models={models}
              model={modelId}
              label={t("composer.model")}
              emptyLabel={t("composer.selectModel")}
              onChange={onModelIdChange}
            />
            {models.every(({ origin }) => origin === "public") ? (
              <p className="text-xs text-muted-foreground" data-testid="diagnostics-no-models">
                {t(capability === "embedding" ? "composer.noEmbeddingModels" : "composer.noModels")}
              </p>
            ) : null}
          </div>
        )}

        <div className="grid gap-3 @md/diagnostics:grid-cols-2">
          <div className="space-y-1.5">
            <Label>{t("composer.credential")}</Label>
            {resolvedByHost ? (
              <p
                className="text-xs text-muted-foreground"
                data-testid="diagnostics-credential-host"
              >
                {t("composer.credentialResolvedByHost")}
              </p>
            ) : (
              <Select
                value={credentialId}
                onValueChange={(value) =>
                  onCredentialIdChange(value as ProviderDiagnosticCredentialId)
                }
              >
                <SelectTrigger aria-label={t("composer.credential")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {credentialIds.map((id) => (
                    <SelectItem key={id} value={id}>
                      {id === "chat"
                        ? t("composer.chatCredential")
                        : id === "saved"
                          ? t("composer.savedCredential")
                          : t("composer.poolCredential", {
                              index: Number(id.slice("pool:".length)) + 1,
                            })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
          <div className="space-y-1.5">
            <Label>{t("composer.endpoint")}</Label>
            {resolvedByHost ? (
              <p className="text-xs text-muted-foreground" data-testid="diagnostics-endpoint-host">
                {t("composer.endpointResolvedByHost")}
              </p>
            ) : (
              <Select
                value={endpoint ?? CHAT_ENDPOINT}
                onValueChange={(value) => onEndpointChange(value === CHAT_ENDPOINT ? null : value)}
              >
                <SelectTrigger aria-label={t("composer.endpoint")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={CHAT_ENDPOINT}>{t("composer.chatEndpoint")}</SelectItem>
                  {endpointCandidates.map((candidate) => (
                    <SelectItem key={candidate.id} value={candidate.url}>
                      {candidate.label ?? candidate.url}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
        </div>

        <div className="grid gap-3 @md/diagnostics:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="diagnostics-concurrency">{t("composer.concurrency")}</Label>
            <ClampedNumberInput
              id="diagnostics-concurrency"
              integer
              min={MIN_CONCURRENCY}
              max={MAX_CONCURRENCY}
              value={concurrency}
              onCommit={onConcurrencyChange}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="diagnostics-timeout">{t("composer.timeout")}</Label>
            <ClampedNumberInput
              id="diagnostics-timeout"
              integer
              min={MIN_TIMEOUT_MS}
              max={MAX_TIMEOUT_MS}
              step={1_000}
              value={timeoutMs}
              onCommit={onTimeoutMsChange}
            />
          </div>
        </div>

        <div className="rounded-lg border border-transparent bg-muted/60 p-3 text-xs text-muted-foreground">
          {t("composer.preview", {
            requests: mode === "precise" ? 4 : 1,
            concurrency,
            timeout: Math.round(timeoutMs / 1_000),
          })}
        </div>

        <Surface className="flex items-center justify-between gap-3 rounded-lg border border-transparent bg-muted/50 p-3">
          <div className="min-w-0">
            <Label htmlFor="remote-paid-diagnostics">{t("composer.remotePaid")}</Label>
            <p className="text-xs text-muted-foreground">{t("composer.remotePaidDescription")}</p>
          </div>
          <Switch
            id="remote-paid-diagnostics"
            checked={remotePaidEnabled}
            onCheckedChange={onRemotePaidEnabledChange}
          />
        </Surface>

        <Button className="w-full gap-2" onClick={onReviewRun} disabled={runDisabled || running}>
          {running ? <Spinner className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          {t("composer.reviewRun")}
        </Button>
      </div>
    </SettingsBlock>
  )
}
