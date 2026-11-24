"use client"

/**
 * Settings → 检索 (ADR-0115 §12.2): the one embedding model, vector store,
 * reranker and query expansion every retrieval domain shares — workspace
 * knowledge, knowledge bases, Digital Twins and memory — and the one budget a
 * turn's automatic retrieval of workspace knowledge and knowledge bases takes
 * (D7, D21).
 *
 * Nothing here is required: without an embedding model every source is still
 * indexed and searched by keyword. Saving a change of model or vector store
 * queues a rebuild of every index from its stored originals
 * (`saveRetrievalSettings`), so the page says so when it happens. Keys go to
 * the keyring, never into the settings row.
 */

import { useEffect, useRef, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  DatabaseIcon,
  GaugeIcon,
  Loader2Icon,
  ListOrderedIcon,
  SearchIcon,
  SparklesIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { ClampedNumberInput } from "@/components/settings/common/clamped-number-input"
import {
  ModelOverrideFields,
  useUtilityProviderOptions,
} from "@/components/settings/common/model-override-fields"
import {
  SettingsBlock,
  SettingsField,
  SettingsStack,
} from "@/components/settings/common/settings-block"
import { usePlatform } from "@/hooks/use-platform"
import {
  RAG_EMBEDDING_PROVIDERS,
  embeddingProviderRequiresApiKey,
  embeddingProviderRequiresBaseURL,
  type RagEmbeddingProvider,
} from "@cognia/provider-embedding/embedding-catalog"
import { isRetrievalEmbeddingReady } from "@/lib/retrieval/embedding-readiness"
import { observeRetrievalSettings, saveRetrievalSettings } from "@/lib/retrieval/settings-store"
import {
  DEFAULT_RETRIEVAL_SETTINGS,
  RETRIEVAL_BUDGET_BOUNDS,
  type RetrievalBudgetSettings,
  type RetrievalModelChoice,
  type RetrievalSettings,
  type VectorBackend,
} from "@/types/retrieval/settings"
import { VectorBackendFields, VectorBackendReadiness } from "./vector-backend-fields"

const VECTOR_BACKENDS: readonly VectorBackend[] = [
  "native",
  "qdrant",
  "pinecone",
  "weaviate",
  "milvus",
  "chroma",
]

/** A pick without a provider is no pick: the key-free path runs instead. */
function choiceAfter(
  current: RetrievalModelChoice | undefined,
  patch: Partial<RetrievalModelChoice>
): RetrievalModelChoice | undefined {
  const next = { ...current, ...patch }
  if (!next.providerOverride) return undefined
  return next.model ? next : { providerOverride: next.providerOverride }
}

export function RetrievalSettingsSection() {
  const t = useTranslations("retrieval.settings")
  const platform = usePlatform()
  const desktop = platform === "tauri"
  const providers = useUtilityProviderOptions()
  const live = useLiveQuery(() => observeRetrievalSettings(), [], undefined)

  // The form follows the live row until the user edits it; a save hands
  // control back to the row.
  const [settings, setSettings] = useState<RetrievalSettings>(live ?? DEFAULT_RETRIEVAL_SETTINGS)
  const dirtyRef = useRef(false)
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  useEffect(() => {
    if (!live || dirtyRef.current) return
    setSettings(live)
  }, [live])

  const update = (next: RetrievalSettings) => {
    dirtyRef.current = true
    setSettings(next)
  }

  const persistSettings = async (): Promise<boolean> => {
    setSaving(true)
    try {
      const { reindexQueued } = await saveRetrievalSettings(settings)
      dirtyRef.current = false
      setSavedAt(Date.now())
      if (reindexQueued) toast.success(t("reindexQueued"))
      return true
    } catch (error) {
      toast.error(
        t("saveFailed", { message: error instanceof Error ? error.message : String(error) })
      )
      return false
    } finally {
      setSaving(false)
    }
  }

  const embedding = settings.embedding
  const vectorReady = isRetrievalEmbeddingReady(embedding)
  const patchEmbedding = (patch: Partial<RetrievalSettings["embedding"]>) =>
    update({ ...settings, embedding: { ...embedding, ...patch } })
  const patchStorage = (patch: Partial<RetrievalSettings["storage"]>) =>
    update({ ...settings, storage: { ...settings.storage, ...patch } })

  return (
    <div className="flex min-w-0 flex-col gap-5" data-testid="retrieval-settings-section">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 space-y-1">
          <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight">
            <SearchIcon className="size-4 text-muted-foreground" />
            {t("title")}
          </h2>
          <p className="text-xs text-pretty text-muted-foreground">{t("description")}</p>
        </div>
        <Badge
          variant={vectorReady ? "secondary" : "outline"}
          data-testid="retrieval-index-mode"
          data-mode={vectorReady ? "vector" : "keyword"}
        >
          {vectorReady
            ? t("statusVector", {
                provider: embedding.provider,
                model: embedding.model,
                backend: t(`vectorStore.backendDisplay.${settings.storage.vectorBackend}`),
              })
            : t("statusKeyword")}
        </Badge>
      </div>

      <SettingsStack>
        <SettingsBlock
          icon={<SparklesIcon />}
          title={t("embedding.title")}
          description={t("embedding.description")}
          headingLevel={3}
        >
          <div className="grid gap-3 @md/settings-stack:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor="retrieval-embedding-provider">{t("embedding.provider")}</Label>
              <Select
                value={embedding.provider}
                onValueChange={(provider) =>
                  patchEmbedding({ provider: provider as RagEmbeddingProvider })
                }
              >
                <SelectTrigger
                  id="retrieval-embedding-provider"
                  aria-label={t("embedding.provider")}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {RAG_EMBEDDING_PROVIDERS.map((provider) => (
                    <SelectItem key={provider} value={provider}>
                      {provider}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="retrieval-embedding-model">{t("embedding.model")}</Label>
              <Input
                id="retrieval-embedding-model"
                value={embedding.model}
                onChange={(event) => patchEmbedding({ model: event.target.value })}
              />
            </div>
            {embeddingProviderRequiresBaseURL(embedding.provider) ? (
              <div className="flex flex-col gap-1">
                <Label htmlFor="retrieval-embedding-base-url">{t("embedding.baseURL")}</Label>
                <Input
                  id="retrieval-embedding-base-url"
                  value={embedding.baseURL ?? ""}
                  onChange={(event) => patchEmbedding({ baseURL: event.target.value || undefined })}
                />
              </div>
            ) : null}
            {embeddingProviderRequiresApiKey(embedding.provider) ? (
              <div className="flex flex-col gap-1">
                <Label htmlFor="retrieval-embedding-api-key">{t("embedding.apiKey")}</Label>
                <Input
                  id="retrieval-embedding-api-key"
                  type="password"
                  value={embedding.apiKey}
                  onChange={(event) => patchEmbedding({ apiKey: event.target.value })}
                />
              </div>
            ) : null}
          </div>
          {!vectorReady ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t("embedding.keywordOnlyHint")}
            </p>
          ) : null}
        </SettingsBlock>

        <SettingsBlock
          icon={<DatabaseIcon />}
          title={t("vectorStore.title")}
          description={t("vectorStore.description")}
          headingLevel={3}
        >
          {desktop ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="retrieval-vector-backend">{t("vectorStore.backend")}</Label>
                <Select
                  value={settings.storage.vectorBackend}
                  onValueChange={(next) => patchStorage({ vectorBackend: next as VectorBackend })}
                >
                  <SelectTrigger
                    id="retrieval-vector-backend"
                    aria-label={t("vectorStore.backend")}
                    className="w-full @md/settings-stack:w-[16rem]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {VECTOR_BACKENDS.map((backend) => (
                      <SelectItem key={backend} value={backend}>
                        {t(`vectorStore.backendDisplay.${backend}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <VectorBackendFields storage={settings.storage} onPatch={patchStorage} />
              <VectorBackendReadiness
                settings={settings}
                saving={saving}
                persistSettings={persistSettings}
              />
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t("vectorStore.desktopOnly")}</p>
          )}
        </SettingsBlock>

        <SettingsBlock
          icon={<GaugeIcon />}
          title={t("budget.title")}
          description={t("budget.description")}
          headingLevel={3}
        >
          {(Object.keys(RETRIEVAL_BUDGET_BOUNDS) as Array<keyof RetrievalBudgetSettings>).map(
            (field) => {
              const [min, max] = RETRIEVAL_BUDGET_BOUNDS[field]
              const id = `retrieval-budget-${field}`
              return (
                <SettingsField
                  key={field}
                  label={t(`budget.${field}`)}
                  description={t(`budget.${field}Hint`, { min, max })}
                  htmlFor={id}
                >
                  <ClampedNumberInput
                    id={id}
                    data-testid={id}
                    aria-label={t(`budget.${field}`)}
                    value={settings.budget[field]}
                    min={min}
                    max={max}
                    integer
                    commitWhileTyping={false}
                    onCommit={(value) =>
                      update({ ...settings, budget: { ...settings.budget, [field]: value } })
                    }
                    className="w-full @md/settings-stack:w-[10rem]"
                  />
                </SettingsField>
              )
            }
          )}
        </SettingsBlock>

        <SettingsBlock
          icon={<ListOrderedIcon />}
          title={t("rerank.title")}
          description={t("rerank.description")}
          headingLevel={3}
        >
          <SettingsField label={t("rerank.enabled")} htmlFor="retrieval-rerank-enabled">
            <Switch
              id="retrieval-rerank-enabled"
              checked={settings.reranker.enabled}
              onCheckedChange={(enabled) =>
                update({ ...settings, reranker: { ...settings.reranker, enabled } })
              }
            />
          </SettingsField>
          {settings.reranker.enabled ? (
            <ModelOverrideFields
              value={settings.reranker.model}
              providers={providers}
              onChange={(patch) => {
                const model = choiceAfter(settings.reranker.model, patch)
                update({ ...settings, reranker: { enabled: true, ...(model ? { model } : {}) } })
              }}
              labels={{
                provider: t("rerank.provider"),
                model: t("rerank.model"),
                useDefault: t("rerank.none"),
              }}
            />
          ) : null}
        </SettingsBlock>

        <SettingsBlock
          icon={<SearchIcon />}
          title={t("expansion.title")}
          description={t("expansion.description")}
          headingLevel={3}
        >
          <SettingsField label={t("expansion.enabled")} htmlFor="retrieval-expansion-enabled">
            <Switch
              id="retrieval-expansion-enabled"
              checked={settings.queryExpansion.enabled}
              onCheckedChange={(enabled) =>
                update({ ...settings, queryExpansion: { ...settings.queryExpansion, enabled } })
              }
            />
          </SettingsField>
          {settings.queryExpansion.enabled ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="retrieval-expansion-strategy">{t("expansion.strategy")}</Label>
                <Select
                  value={settings.queryExpansion.strategy}
                  onValueChange={(strategy) =>
                    update({
                      ...settings,
                      queryExpansion: {
                        ...settings.queryExpansion,
                        strategy: strategy as RetrievalSettings["queryExpansion"]["strategy"],
                      },
                    })
                  }
                >
                  <SelectTrigger
                    id="retrieval-expansion-strategy"
                    aria-label={t("expansion.strategy")}
                    className="w-full @md/settings-stack:w-[16rem]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="hyde">{t("expansion.strategyHyde")}</SelectItem>
                    <SelectItem value="stepback">{t("expansion.strategyStepback")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <ModelOverrideFields
                value={settings.queryExpansion.model}
                providers={providers}
                onChange={(patch) => {
                  const model = choiceAfter(settings.queryExpansion.model, patch)
                  const { model: _previous, ...rest } = settings.queryExpansion
                  update({
                    ...settings,
                    queryExpansion: { ...rest, ...(model ? { model } : {}) },
                  })
                }}
                labels={{
                  provider: t("expansion.provider"),
                  model: t("expansion.model"),
                  useDefault: t("expansion.none"),
                }}
              />
            </div>
          ) : null}
        </SettingsBlock>
      </SettingsStack>

      <div className="flex flex-wrap items-center justify-end gap-3">
        {savedAt ? (
          <span className="text-xs text-muted-foreground" role="status">
            {t("savedAt", { when: new Date(savedAt).toLocaleTimeString() })}
          </span>
        ) : null}
        <Button onClick={() => void persistSettings()} disabled={saving}>
          {saving ? (
            <>
              <Loader2Icon className="mr-1.5 size-3.5 animate-spin" aria-hidden />
              {t("saving")}
            </>
          ) : (
            t("save")
          )}
        </Button>
      </div>
    </div>
  )
}

export default RetrievalSettingsSection
