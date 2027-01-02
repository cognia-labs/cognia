"use client"

import { useCallback, useMemo } from "react"
import { AudioWaveformIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import { SettingsBlock } from "@/components/settings/common/settings-block"
import { ModelField } from "@/components/shared/model-field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { speechSettingsView, useSpeechSettingsView } from "@/lib/speech/settings"
import { DEFAULT_LIVE_VOICE_SETTINGS, type LiveVoiceSettings } from "@cognia/agent-config-types"
import {
  IMPLEMENTED_LIVE_VOICE_PROVIDERS,
  isOpenAILiveModel,
  LIVE_VOICE_PROVIDER_DESCRIPTORS,
  OPENAI_LIVE_MODELS,
  resolveDefaultLiveModel,
  resolveDefaultLiveVoice,
} from "@/lib/voice/live/adapter-registry"
import { readDesktopTaskModel, withDesktopTaskModel } from "@/lib/voice/live/desktop-model"
import { isLiveVoiceProviderEnabled } from "@/lib/voice/live/feature-flags"
import { isTauri } from "@/lib/platform/detect"
import type {
  LiveVoiceDeployment,
  LiveVoiceProviderId,
  LiveVoiceRegion,
} from "@/lib/voice/live/types"
import { ApiKeyInput } from "./api-key-input"

/**
 * One deployment per provider per region, with a derived id.
 *
 * The data model allows several deployments of the same provider, but nothing
 * in the product distinguishes them yet — surfacing a generic add/remove list
 * would be a CRUD screen for a difference the user cannot act on. A stable
 * derived id also means toggling a provider off and on again restores the
 * settings they had rather than orphaning a row.
 */
function deploymentId(provider: LiveVoiceProviderId, region: LiveVoiceRegion): string {
  return `${provider}-${region}`
}

export function LiveVoiceCard() {
  const t = useTranslations("settings.speech.live")
  const settings = useSpeechSettingsView((s) => s)
  const save = speechSettingsView.update

  const liveVoice: LiveVoiceSettings = useMemo(
    () => ({ ...DEFAULT_LIVE_VOICE_SETTINGS, ...(settings?.liveVoice ?? {}) }),
    [settings?.liveVoice]
  )

  const patch = useCallback(
    (changes: Partial<LiveVoiceSettings>) => void save({ liveVoice: { ...liveVoice, ...changes } }),
    [liveVoice, save]
  )

  // Only providers that have an adapter AND pass their rollout switch AND serve
  // the selected region. Anything else would be a control that cannot connect.
  const available = useMemo(
    () =>
      IMPLEMENTED_LIVE_VOICE_PROVIDERS.filter((provider) => {
        const descriptor = LIVE_VOICE_PROVIDER_DESCRIPTORS[provider]
        return (
          isLiveVoiceProviderEnabled(provider) &&
          descriptor.regions.includes(liveVoice.region) &&
          (descriptor.transport === "browser" || isTauri())
        )
      }),
    [liveVoice.region]
  )

  const deploymentFor = useCallback(
    (provider: LiveVoiceProviderId): LiveVoiceDeployment | undefined =>
      liveVoice.deployments.find((item) => item.id === deploymentId(provider, liveVoice.region)),
    [liveVoice.deployments, liveVoice.region]
  )

  const upsertDeployment = useCallback(
    (provider: LiveVoiceProviderId, changes: Partial<LiveVoiceDeployment>) => {
      const id = deploymentId(provider, liveVoice.region)
      const existing = liveVoice.deployments.find((item) => item.id === id)
      const next: LiveVoiceDeployment = {
        id,
        provider,
        region: liveVoice.region,
        enabled: false,
        ...existing,
        ...changes,
      }
      patch({
        deployments: existing
          ? liveVoice.deployments.map((item) => (item.id === id ? next : item))
          : [...liveVoice.deployments, next],
      })
    },
    [liveVoice.deployments, liveVoice.region, patch]
  )

  const desktopModel = readDesktopTaskModel(liveVoice)
  const enabledDeployments = available.filter((provider) => deploymentFor(provider)?.enabled)

  return (
    <SettingsBlock
      icon={<AudioWaveformIcon />}
      title={t("title")}
      description={t("description")}
      headingLevel={2}
      contentClassName="space-y-4"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-1">
          <Label htmlFor="live-voice-enabled">{t("enabled")}</Label>
          <p className="text-xs text-muted-foreground">{t("enabledHint")}</p>
        </div>
        <Switch
          aria-label={t("enabled")}
          checked={liveVoice.enabled}
          id="live-voice-enabled"
          onCheckedChange={(checked) => patch({ enabled: checked })}
        />
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label>{t("region")}</Label>
          <Select
            value={liveVoice.region}
            onValueChange={(value) => patch({ region: value as LiveVoiceRegion })}
          >
            <SelectTrigger aria-label={t("region")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="global">{t("regionGlobal")}</SelectItem>
              {isTauri() && <SelectItem value="cn">{t("regionCn")}</SelectItem>}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">{t("regionHint")}</p>
        </div>

        <div className="space-y-2">
          <Label>{t("preferred")}</Label>
          <Select
            disabled={enabledDeployments.length === 0}
            value={liveVoice.preferredDeploymentId ?? ""}
            onValueChange={(value) => patch({ preferredDeploymentId: value })}
          >
            <SelectTrigger aria-label={t("preferred")}>
              <SelectValue placeholder={t("preferredPlaceholder")} />
            </SelectTrigger>
            <SelectContent>
              {enabledDeployments.map((provider) => (
                <SelectItem key={provider} value={deploymentId(provider, liveVoice.region)}>
                  {t(`providers.${provider}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">{t("preferredHint")}</p>
        </div>
      </div>

      <div className="space-y-3">
        <Label>{t("providersTitle")}</Label>
        {available.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("noProviders")}</p>
        ) : (
          available.map((provider) => {
            const deployment = deploymentFor(provider)
            const descriptor = LIVE_VOICE_PROVIDER_DESCRIPTORS[provider]
            const liveModels = provider === "openai" && isTauri()
            return (
              <Surface
                className="space-y-3 rounded-lg border border-transparent bg-muted/50 p-3"
                key={provider}
              >
                <div className="flex items-center justify-between gap-4">
                  <Label htmlFor={`live-voice-${provider}`}>{t(`providers.${provider}`)}</Label>
                  <Switch
                    aria-label={t(`providers.${provider}`)}
                    checked={deployment?.enabled ?? false}
                    id={`live-voice-${provider}`}
                    onCheckedChange={(checked) => upsertDeployment(provider, { enabled: checked })}
                  />
                </div>

                {deployment?.enabled && (
                  <div className="space-y-3">
                    <ApiKeyInput
                      label={t(`credential.${descriptor.credential.kind}`)}
                      provider={descriptor.credential.keyringId}
                    />
                    {descriptor.fields.includes("workspaceId") && (
                      <div className="space-y-2">
                        <Label htmlFor={`live-voice-${provider}-workspace-id`}>
                          {t("workspaceId")}
                        </Label>
                        <Input
                          id={`live-voice-${provider}-workspace-id`}
                          onBlur={(event) =>
                            upsertDeployment(provider, {
                              workspaceId: event.target.value.trim() || undefined,
                            })
                          }
                          onChange={(event) =>
                            upsertDeployment(provider, {
                              workspaceId: event.target.value.trim()
                                ? event.target.value
                                : undefined,
                            })
                          }
                          placeholder={t("workspaceIdPlaceholder")}
                          value={deployment.workspaceId ?? ""}
                        />
                      </div>
                    )}
                    {descriptor.fields.includes("appId") && (
                      <div className="space-y-2">
                        <Label htmlFor={`live-voice-${provider}-app-id`}>{t("appId")}</Label>
                        <Input
                          id={`live-voice-${provider}-app-id`}
                          onBlur={(event) =>
                            upsertDeployment(provider, {
                              appId: event.target.value.trim() || undefined,
                            })
                          }
                          onChange={(event) =>
                            upsertDeployment(provider, {
                              appId: event.target.value.trim() ? event.target.value : undefined,
                            })
                          }
                          placeholder={t("appIdPlaceholder")}
                          value={deployment.appId ?? ""}
                        />
                      </div>
                    )}
                    <div className="grid gap-3 sm:grid-cols-2">
                      {descriptor.fields.includes("model") && (
                        <div className="space-y-2">
                          <Label htmlFor={`live-voice-${provider}-model`}>{t("model")}</Label>
                          <Input
                            id={`live-voice-${provider}-model`}
                            onBlur={(event) =>
                              upsertDeployment(provider, {
                                model: event.target.value.trim() || undefined,
                              })
                            }
                            onChange={(event) =>
                              upsertDeployment(provider, {
                                model: event.target.value.trim() ? event.target.value : undefined,
                              })
                            }
                            list={liveModels ? `live-voice-${provider}-models` : undefined}
                            placeholder={resolveDefaultLiveModel(provider, deployment.voice)}
                            value={deployment.model ?? ""}
                          />
                          {liveModels && (
                            <datalist id={`live-voice-${provider}-models`}>
                              {[resolveDefaultLiveModel(provider), ...OPENAI_LIVE_MODELS].map(
                                (model) => (
                                  <option key={model} value={model} />
                                )
                              )}
                            </datalist>
                          )}
                        </div>
                      )}
                      {descriptor.fields.includes("voice") && (
                        <div className="space-y-2">
                          <Label htmlFor={`live-voice-${provider}-voice`}>{t("voice")}</Label>
                          <Input
                            id={`live-voice-${provider}-voice`}
                            onBlur={(event) =>
                              upsertDeployment(provider, {
                                voice: event.target.value.trim() || undefined,
                              })
                            }
                            onChange={(event) =>
                              upsertDeployment(provider, {
                                voice: event.target.value.trim() ? event.target.value : undefined,
                              })
                            }
                            placeholder={
                              resolveDefaultLiveVoice(provider, deployment.model) ??
                              t("voiceDefault")
                            }
                            value={deployment.voice ?? ""}
                          />
                        </div>
                      )}
                    </div>
                    {provider === "openai" &&
                      (liveModels || isOpenAILiveModel(deployment.model ?? "")) && (
                        <p className="text-xs text-muted-foreground">{t("continuousHint")}</p>
                      )}
                  </div>
                )}
              </Surface>
            )
          })
        )}
      </div>

      <div className="flex items-center justify-between gap-4">
        <div className="space-y-1">
          <Label htmlFor="live-voice-fallback">{t("fallback")}</Label>
          <p className="text-xs text-muted-foreground">{t("fallbackHint")}</p>
        </div>
        <Switch
          aria-label={t("fallback")}
          checked={liveVoice.fallbackEnabled}
          id="live-voice-fallback"
          onCheckedChange={(checked) => patch({ fallbackEnabled: checked })}
        />
      </div>

      {isTauri() && (
        <div className="space-y-2">
          <Label htmlFor="live-voice-desktop-model">{t("desktopModel")}</Label>
          <ModelField
            emptyLabel={t("desktopModelSame")}
            id="live-voice-desktop-model"
            label={t("desktopModel")}
            model={desktopModel?.modelId}
            onChange={(choice) => void save({ liveVoice: withDesktopTaskModel(liveVoice, choice) })}
            provider={desktopModel?.providerId}
            testId="live-voice-desktop-model"
          />
          <p className="text-xs text-muted-foreground">{t("desktopModelHint")}</p>
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor="live-voice-instructions">{t("instructions")}</Label>
        <Textarea
          id="live-voice-instructions"
          onChange={(event) => patch({ instructions: event.target.value })}
          placeholder={t("instructionsPlaceholder")}
          value={liveVoice.instructions ?? ""}
        />
        <p className="text-xs text-muted-foreground">{t("privacy")}</p>
      </div>
    </SettingsBlock>
  )
}
