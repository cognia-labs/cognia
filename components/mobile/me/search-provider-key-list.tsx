"use client"

/**
 * Mobile entry for the per-search-provider API keys (Exa / Tavily / Brave / …).
 *
 * In paired mode the sidecar holds these keys on the desktop, so the keys are
 * intentionally not surfaced on the phone. In standalone (BYOK) mode there is no
 * desktop: the in-renderer search (`lib/search/search-service`) reads the keys
 * straight from local Dexie via `AppSettings.searchProviders`, so the user must
 * be able to enter them here. Writes reuse the existing settings-store actions
 * (`setSearchProviderApiKey` / `setSearchProviderEnabled` /
 * `setSearchProviderSettings`) which persist to Dexie with no sidecar push — the
 * same BYOK-safe path the `/me/providers` model-key page uses.
 */

import { useState } from "react"
import { EyeIcon, EyeOffIcon, ExternalLinkIcon, Loader2Icon } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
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
import {
  DEFAULT_SEARCH_PROVIDER_SETTINGS,
  GOOGLE_AI_DEFAULT_MODEL,
  GOOGLE_AI_GROUNDING_MODELS,
  SEARCH_PROVIDERS,
  getProviderConfigIssues,
  isProviderConfigured,
  validateApiKey,
  validateSearchEndpoint,
  type SearchProviderType,
} from "@cognia/web-search/types"
import {
  testProviderKeyPool,
  type ProviderKeyTestResult,
} from "@cognia/web-search/search-service"
import {
  getEffectiveSearchCapabilities,
  resolveEngine,
} from "@cognia/web-search/search-type-router"
import { useSettingsStore } from "@/stores/settings"
import { useSecretReveal } from "@/hooks/use-secret-reveal"
import { useSensitiveScreen } from "@/hooks/use-sensitive-screen"
import { ApiKeyPoolInput } from "@/components/settings/search/_shared/api-key-pool-input"

const PROVIDER_IDS = Object.keys(SEARCH_PROVIDERS) as SearchProviderType[]

export function SearchProviderKeyList() {
  const t = useTranslations("mobile.webSearch")
  const tSearch = useTranslations("searchSettings")
  const tProvider = useTranslations("mobile.me.searchProviders")

  const providers = useSettingsStore((s) => s.settings?.searchProviders)
  const setSearchProviderApiKey = useSettingsStore((s) => s.setSearchProviderApiKey)
  const setSearchProviderEnabled = useSettingsStore((s) => s.setSearchProviderEnabled)
  const setSearchProviderSettings = useSettingsStore((s) => s.setSearchProviderSettings)

  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [testing, setTesting] = useState<Record<string, boolean>>({})
  const [testResult, setTestResult] = useState<
    Record<string, { status: "success" | "error"; keyResults?: ProviderKeyTestResult[] } | null>
  >({})

  const handleTest = async (id: SearchProviderType) => {
    const current = providers?.[id] ?? DEFAULT_SEARCH_PROVIDER_SETTINGS[id]
    if (!isProviderConfigured(id, current)) return
    setTesting((prev) => ({ ...prev, [id]: true }))
    setTestResult((prev) => ({ ...prev, [id]: null }))
    try {
      const results = await testProviderKeyPool(id, {
        ...DEFAULT_SEARCH_PROVIDER_SETTINGS[id],
        ...current,
      })
      setTestResult((prev) => ({
        ...prev,
        [id]: {
          status: results.some((row) => row.ok) ? "success" : "error",
          keyResults: results,
        },
      }))
    } catch {
      setTestResult((prev) => ({ ...prev, [id]: { status: "error" } }))
    } finally {
      setTesting((prev) => ({ ...prev, [id]: false }))
    }
  }

  // Settings → Security → "Require biometrics to reveal secrets".

  const revealSecret = useSecretReveal()
  // Keys are typed, pasted and revealed here: keep the list out of
  // screenshots and the app switcher (phone app only).
  useSensitiveScreen()

  return (
    <section className="flex flex-col gap-2" data-testid="me-section-search-keys">
      <div className="flex flex-col gap-0.5 px-1">
        <h2 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          {t("providersTitle")}
        </h2>
        <p className="text-[11px] text-muted-foreground/80">{t("providersDescription")}</p>
      </div>

      <ul className="flex flex-col gap-2">
        {PROVIDER_IDS.map((id) => {
          const config = SEARCH_PROVIDERS[id]
          const settings = providers?.[id] ?? DEFAULT_SEARCH_PROVIDER_SETTINGS[id]
          if (config.lifecycle.status === "retired") {
            return (
              <li
                key={id}
                className="flex flex-col gap-2 rounded-xl border border-transparent bg-muted/60 p-3 text-muted-foreground"
                data-testid={`search-key-row-${id}`}
              >
                <span className="text-sm font-medium">{config.name}</span>
                <p className="text-[11px]">
                  {tProvider("retired", { date: config.lifecycle.retiredOn })}
                </p>
              </li>
            )
          }
          const show = revealed[id] ?? false
          const hasKey = Boolean(settings.apiKey)
          const isActive = settings.enabled && isProviderConfigured(id, settings)
          const invalidKey =
            config.auth !== "endpoint" && hasKey && !validateApiKey(id, settings.apiKey)
          const issues = getProviderConfigIssues(id, settings)
          const capabilities = getEffectiveSearchCapabilities(id)
          const engine = resolveEngine(id, settings, {})
          const canEnable = isProviderConfigured(id, settings)
          const endpoint =
            config.auth === "endpoint" ? validateSearchEndpoint(settings.baseUrl) : undefined

          return (
            <li
              key={id}
              className="flex flex-col gap-2 rounded-xl border border-transparent bg-card shadow-(--card-shadow) p-3"
              data-testid={`search-key-row-${id}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-sm font-medium">{config.name}</span>
                <Switch
                  checked={settings.enabled}
                  disabled={!settings.enabled && !canEnable}
                  onCheckedChange={(v) => void setSearchProviderEnabled(id, v)}
                  aria-label={t("enableProviderAria", { name: config.name })}
                  data-testid={`search-key-enabled-${id}`}
                />
              </div>

              {config.lifecycle.status === "legacy" && (
                <p className="text-[11px] text-amber-600">
                  {tProvider("legacy", { date: config.lifecycle.endDate })}
                </p>
              )}

              {config.auth === "endpoint" ? (
                <>
                  <Input
                    type="url"
                    value={settings.baseUrl ?? ""}
                    placeholder={tProvider("endpointPlaceholder")}
                    onChange={(e) =>
                      void setSearchProviderSettings(id, { baseUrl: e.target.value })
                    }
                    aria-label={tProvider("endpointAria", { name: config.name })}
                    aria-invalid={Boolean(settings.baseUrl && endpoint && !endpoint.ok)}
                    aria-describedby={
                      endpoint && !endpoint.ok ? `search-endpoint-error-${id}` : undefined
                    }
                    autoComplete="off"
                    data-testid={`search-endpoint-input-${id}`}
                  />
                  {endpoint && !endpoint.ok && (
                    <p
                      id={`search-endpoint-error-${id}`}
                      className="text-[11px] text-amber-600"
                      role="status"
                    >
                      {tProvider(`endpointIssues.${endpoint.issue}`)}
                    </p>
                  )}
                  {endpoint?.ok && endpoint.isPrivate && (
                    <label className="flex items-center justify-between gap-2 text-[11px]">
                      {tProvider("allowPrivateEndpoint")}
                      <Switch
                        checked={settings.allowPrivateEndpoint === true}
                        onCheckedChange={(value) =>
                          void setSearchProviderSettings(id, { allowPrivateEndpoint: value })
                        }
                        aria-label={tProvider("allowPrivateEndpoint")}
                        data-testid={`search-endpoint-private-${id}`}
                      />
                    </label>
                  )}
                </>
              ) : (
                <div className="relative">
                  <Input
                    type={show ? "text" : "password"}
                    value={settings.apiKey ?? ""}
                    placeholder={config.apiKeyPlaceholder}
                    onChange={(e) => void setSearchProviderApiKey(id, e.target.value)}
                    aria-label={t("providerKeyAria", { name: config.name })}
                    autoComplete="new-password"
                    data-lpignore="true"
                    className="pr-10"
                    data-testid={`search-key-input-${id}`}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="absolute right-0 top-0 h-full"
                    onClick={() =>
                      show
                        ? setRevealed((r) => ({ ...r, [id]: false }))
                        : void revealSecret(() => setRevealed((r) => ({ ...r, [id]: true })))
                    }
                    aria-label={t("revealKeyAria", { name: config.name })}
                    data-testid={`search-key-reveal-${id}`}
                  >
                    {show ? (
                      <EyeOffIcon className="size-4" aria-hidden="true" />
                    ) : (
                      <EyeIcon className="size-4" aria-hidden="true" />
                    )}
                  </Button>
                </div>
              )}

              {config.auth !== "endpoint" && (hasKey || (settings.apiKeys?.length ?? 0) > 0) && (
                <ApiKeyPoolInput
                  keys={settings.apiKeys ?? []}
                  onChange={(apiKeys) => void setSearchProviderSettings(id, { apiKeys })}
                  rotationEnabled={settings.apiKeyRotationEnabled ?? false}
                  onRotationEnabledChange={(apiKeyRotationEnabled) =>
                    void setSearchProviderSettings(id, { apiKeyRotationEnabled })
                  }
                  strategy={settings.apiKeyRotationStrategy ?? "round-robin"}
                  onStrategyChange={(apiKeyRotationStrategy) =>
                    void setSearchProviderSettings(id, { apiKeyRotationStrategy })
                  }
                  placeholder={config.apiKeyPlaceholder}
                  idPrefix={`mobile-${id}-backup-key`}
                />
              )}

              {config.auth === "api-key+cx" && (
                <Input
                  type="text"
                  value={settings.cx ?? ""}
                  placeholder={tSearch("googleCxPlaceholder")}
                  onChange={(e) => void setSearchProviderSettings(id, { cx: e.target.value })}
                  aria-label={tSearch("googleCx")}
                  autoComplete="off"
                  data-testid="search-key-google-cx"
                />
              )}

              {capabilities && capabilities.engines.length > 0 && (
                <div className="flex flex-col gap-1">
                  <Label htmlFor={`mobile-${id}-engine`} className="text-[11px] text-muted-foreground">
                    {tSearch("engine")}
                  </Label>
                  <Select
                    value={engine}
                    onValueChange={(value) => void setSearchProviderSettings(id, { engine: value })}
                  >
                    <SelectTrigger
                      id={`mobile-${id}-engine`}
                      aria-label={tSearch("engine")}
                      data-testid={`search-engine-select-${id}`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {capabilities.engines.map((item) => (
                        <SelectItem key={item.id} value={item.id}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              {capabilities?.freeFormEngines && (
                <div className="flex flex-col gap-1">
                  <Label htmlFor={`mobile-${id}-engine`} className="text-[11px] text-muted-foreground">
                    {tSearch("engine")}
                  </Label>
                  <Input
                    id={`mobile-${id}-engine`}
                    type="text"
                    value={settings.engine ?? ""}
                    placeholder={tSearch("enginePlaceholder")}
                    aria-invalid={issues.includes("unsupported-engine")}
                    onChange={(e) =>
                      void setSearchProviderSettings(id, { engine: e.target.value })
                    }
                    autoComplete="off"
                    data-testid={`search-engine-input-${id}`}
                  />
                  {issues.includes("unsupported-engine") && (
                    <p role="status" className="text-[11px] text-destructive">
                      {tSearch("invalidEngine")}
                    </p>
                  )}
                </div>
              )}

              {id === "google-ai" && (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="mobile-google-ai-model" className="text-[11px] text-muted-foreground">
                    {tSearch("groundingModel")}
                  </Label>
                  <Select
                    value={settings.model || GOOGLE_AI_DEFAULT_MODEL}
                    onValueChange={(model) => void setSearchProviderSettings(id, { model })}
                  >
                    <SelectTrigger
                      id="mobile-google-ai-model"
                      aria-label={tSearch("groundingModel")}
                      data-testid="search-model-select-google-ai"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {settings.model &&
                        !issues.includes("unsupported-model") &&
                        !(GOOGLE_AI_GROUNDING_MODELS as readonly string[]).includes(
                          settings.model
                        ) && (
                          <SelectItem value={settings.model}>{settings.model}</SelectItem>
                        )}
                      {GOOGLE_AI_GROUNDING_MODELS.map((model) => (
                        <SelectItem key={model} value={model}>
                          {model}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {issues.includes("unsupported-model") && (
                    <p role="status" className="text-[11px] text-destructive">
                      {tSearch("invalidModel")}
                    </p>
                  )}
                </div>
              )}

              {invalidKey && (
                <p className="text-[11px] text-amber-600" data-testid={`search-key-invalid-${id}`}>
                  {tSearch("invalidKeyFormat")}
                </p>
              )}

              <div className="flex items-center justify-between gap-2">
                <a
                  href={config.docsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                >
                  {config.auth === "endpoint" ? tProvider("endpointDocs") : tSearch("getApiKey")}{" "}
                  {config.name}
                  <ExternalLinkIcon className="size-3" aria-hidden="true" />
                </a>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-[11px]"
                    disabled={!canEnable || testing[id]}
                    onClick={() => void handleTest(id)}
                    data-testid={`search-key-test-${id}`}
                  >
                    {testing[id] && <Loader2Icon className="mr-1 size-3 animate-spin" />}
                    {tSearch("testConnection")}
                  </Button>
                  {isActive && (
                    <span className="text-[10px] font-medium text-primary">
                      {tSearch("active")}
                    </span>
                  )}
                </div>
              </div>
              {testResult[id] && (
                <div
                  role="status"
                  aria-live="polite"
                  className="space-y-0.5 text-[11px]"
                  data-testid={`search-key-test-result-${id}`}
                >
                  <p
                    className={
                      testResult[id].status === "success"
                        ? "text-green-600"
                        : "text-destructive"
                    }
                  >
                    {tSearch(
                      testResult[id].status === "success"
                        ? "connectionSuccess"
                        : "connectionFailed"
                    )}
                  </p>
                  {testResult[id].keyResults && testResult[id].keyResults.length > 1 && (
                    <div className="space-y-0.5">
                      {testResult[id].keyResults.map((row) => (
                        <p
                          key={row.index}
                          className={row.ok ? "text-green-600" : "text-destructive"}
                        >
                          {row.index === 0
                            ? tSearch("keyPrimary")
                            : tSearch("keyBackup", { n: row.index })}{" "}
                          …{row.keyHint}
                        </p>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
