"use client"

import { useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { Card } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Loader2Icon } from "lucide-react"
import { countTwinChunksByTwin } from "@/lib/db/twin-chunks"
import { listTwinSourcesByTwin } from "@/lib/db/twin-sources"
import { getTwinProfile } from "@/lib/db/twin-profile"
import { observeTwinRuntimeSettings, saveTwinRuntimeSettings } from "@/lib/db/twin-runtime-settings"
import { usePlatform } from "@/hooks/use-platform"
import {
  DEFAULT_TWIN_RUNTIME_SETTINGS,
  type TwinRuntimeSettings,
} from "@cognia/plugin-contract/types/twin/index"
import { TwinOverviewCard } from "./twin-overview-card"
import { TwinCronCard } from "./twin-cron-card"
import { TwinInjectLogCard } from "./twin-inject-log-card"
import { TwinSettingsPluginSlot } from "./twin-plugin-slots"
import { isTwinDistillConfigComplete } from "@/lib/twin/worker-runtime"

/** Every twin embeds and is searched with the retrieval settings. */
const RETRIEVAL_SETTINGS_HREF = "/settings?section=retrieval"

// Distill LLM providers wired through `createLlmClient` (lib/twin/distill/llm.ts).
const DISTILL_LLM_PROVIDERS = ["anthropic", "openai", "google", "mistral", "cohere"] as const

export function TwinSettingsTab({ twinId }: { twinId: string }) {
  const t = useTranslations("twin.settings")
  const sourceCount = useLiveQuery(
    async () => (await listTwinSourcesByTwin(twinId)).length,
    [twinId],
    0
  )
  const chunkCount = useLiveQuery(() => countTwinChunksByTwin(twinId), [twinId], 0)
  const profile = useLiveQuery(() => getTwinProfile(twinId), [twinId], undefined)

  return (
    <div className="flex flex-col gap-3">
      <h2 className="text-lg font-medium">{t("title")}</h2>
      <Card className="grid gap-3 p-4 @sm/twin:grid-cols-2 @md/twin:grid-cols-3 @lg/twin:grid-cols-4">
        <Stat label={t("statsTwinId")} value={twinId} mono />
        <Stat label={t("statsSources")} value={String(sourceCount)} />
        <Stat label={t("statsChunks")} value={String(chunkCount)} />
        <Stat label={t("statsStyleSamples")} value={String(profile?.styleSamples.length ?? 0)} />
        <Stat label={t("statsPlaybooks")} value={String(profile?.playbooks.length ?? 0)} />
        <Stat label={t("statsEntities")} value={String(profile?.entities.length ?? 0)} />
        <Stat
          label={t("statsVoiceSummary")}
          value={profile?.voiceSummary?.slice(0, 80) || t("voiceEmpty")}
        />
        <Stat
          label={t("statsProfileUpdated")}
          value={profile?.updatedAt ? new Date(profile.updatedAt).toLocaleString() : t("never")}
        />
      </Card>
      <TwinOverviewCard twinId={twinId} />
      <TwinCronCard twinId={twinId} />
      <Card className="p-4">
        <h3 className="mb-2 text-sm font-medium">{t("ragDefaultsTitle")}</h3>
        <p className="text-muted-foreground text-xs">{t("ragDefaultsBody")}</p>
      </Card>
      <RuntimeConfigCard />
      <TwinInjectLogCard twinId={twinId} />
      <TwinSettingsPluginSlot twinId={twinId} />
    </div>
  )
}

function RuntimeConfigCard() {
  const t = useTranslations("twin.settings")
  const live = useLiveQuery(() => observeTwinRuntimeSettings(), [], DEFAULT_TWIN_RUNTIME_SETTINGS)
  // Local form state defaults to the live value. The `dirtyRef` guard prevents
  // pending edits from being clobbered by a `live` update fired by an
  // unrelated tab; once the user saves, we clear the dirty flag and let
  // `live` resume driving the form.
  const [settings, setSettings] = useState<TwinRuntimeSettings>(live)
  // Raw textarea text for extraNameHints — kept separate from the parsed
  // array so in-progress separators ("Alice, ") aren't normalized away on
  // every keystroke by a join/split round-trip.
  const [nameHintsText, setNameHintsText] = useState(live.extraNameHints.join(", "))
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const dirtyRef = useRef(false)

  // Distillation runs in the desktop app; ingest runs everywhere.
  const platform = usePlatform()
  const workerConfigurationIncomplete =
    platform === "tauri" && settings.workerEnabled && !isTwinDistillConfigComplete(settings)
  // Sync the form whenever Dexie reports new settings AND the user hasn't
  // started editing locally. Side-effects only — no setState during render.
  useEffect(() => {
    if (dirtyRef.current) return
    setSettings(live)
    setNameHintsText(live.extraNameHints.join(", "))
  }, [live])

  const updateField = (next: TwinRuntimeSettings) => {
    dirtyRef.current = true
    setSettings(next)
  }

  const persistSettings = async (): Promise<boolean> => {
    setSaving(true)
    try {
      await saveTwinRuntimeSettings(settings)
      dirtyRef.current = false
      setSavedAt(Date.now())
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      toast.error(t("saveFailed", { message }))
      return false
    } finally {
      setSaving(false)
    }
  }

  const distillFields: FieldDef[] = [
    {
      label: t("provider"),
      kind: "select",
      value: settings.llm.provider,
      options: DISTILL_LLM_PROVIDERS,
      onChange: (v) =>
        updateField({
          ...settings,
          llm: { ...settings.llm, provider: v as TwinRuntimeSettings["llm"]["provider"] },
        }),
    },
    {
      label: t("model"),
      kind: "input",
      value: settings.llm.model,
      onChange: (v) => updateField({ ...settings, llm: { ...settings.llm, model: v } }),
    },
    {
      label: t("baseURL"),
      kind: "input",
      value: settings.llm.baseURL ?? "",
      onChange: (v) => updateField({ ...settings, llm: { ...settings.llm, baseURL: v } }),
    },
    {
      label: t("apiKey"),
      kind: "secret",
      value: settings.llm.apiKey,
      onChange: (v) => updateField({ ...settings, llm: { ...settings.llm, apiKey: v } }),
    },
  ]

  return (
    <Card className="flex flex-col gap-4 p-4">
      <header className="flex flex-col gap-1 @sm/twin:flex-row @sm/twin:items-center @sm/twin:justify-between">
        <h3 className="text-sm font-medium">{t("runtimeTitle")}</h3>
        {savedAt ? (
          <span className="text-muted-foreground text-xs">
            {t("savedAt", { when: new Date(savedAt).toLocaleTimeString() })}
          </span>
        ) : null}
      </header>

      <div className="flex items-center gap-3">
        <Switch
          id="twin-worker-enabled"
          checked={settings.workerEnabled}
          disabled={platform !== "tauri"}
          onCheckedChange={(v) => updateField({ ...settings, workerEnabled: v })}
        />
        <Label htmlFor="twin-worker-enabled" className="text-sm">
          {t("workerToggleLabel")}
        </Label>
      </div>
      {platform !== "tauri" ? (
        <p className="text-muted-foreground text-xs">{t("workerDesktopOnly")}</p>
      ) : null}

      <div className="flex flex-col gap-1">
        <Label htmlFor="twin-extra-name-hints">{t("extraNameHintsLabel")}</Label>
        <Textarea
          id="twin-extra-name-hints"
          data-testid="twin-settings-extra-name-hints"
          value={nameHintsText}
          placeholder={t("extraNameHintsPlaceholder")}
          rows={2}
          onChange={(e) => {
            setNameHintsText(e.target.value)
            updateField({
              ...settings,
              extraNameHints: e.target.value
                .split(/[,\n]/)
                .map((s) => s.trim())
                .filter(Boolean),
            })
          }}
        />
        <span className="text-muted-foreground text-xs">{t("extraNameHintsHelp")}</span>
      </div>

      <FieldGroup legend={t("distillLlm")} fields={distillFields} />

      <p className="text-muted-foreground text-xs" data-testid="twin-settings-retrieval-note">
        {t("retrievalSettingsNote")}{" "}
        <Link href={RETRIEVAL_SETTINGS_HREF} className="text-foreground font-medium underline">
          {t("openRetrievalSettings")}
        </Link>
      </p>

      <div className="flex flex-col gap-2 @xs/twin:flex-row @xs/twin:items-center @xs/twin:justify-end">
        {workerConfigurationIncomplete ? (
          <p className="text-destructive text-xs">{t("workerConfigurationIncomplete")}</p>
        ) : null}
        <Button
          onClick={() => void persistSettings()}
          disabled={saving || workerConfigurationIncomplete}
        >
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
    </Card>
  )
}

interface FieldDef {
  label: string
  kind: "input" | "secret" | "select"
  value: string
  options?: readonly string[]
  onChange: (v: string) => void
}

function FieldGroup({ legend, fields }: { legend: string; fields: FieldDef[] }) {
  return (
    <fieldset className="border-border flex min-w-0 flex-col gap-3 rounded border p-3">
      <legend className="text-muted-foreground px-1 text-xs uppercase tracking-wide">
        {legend}
      </legend>
      {fields.map((field) => (
        <div key={field.label} className="flex flex-col gap-1">
          <Label>{field.label}</Label>
          {field.kind === "select" && field.options ? (
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger aria-label={field.label} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {field.options.map((opt) => (
                  <SelectItem key={opt} value={opt}>
                    {opt}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Input
              type={field.kind === "secret" ? "password" : "text"}
              value={field.value}
              onChange={(e) => field.onChange(e.target.value)}
            />
          )}
        </div>
      ))}
    </fieldset>
  )
}

function Stat({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-muted-foreground text-xs uppercase tracking-wide">{label}</span>
      <span className={mono ? "font-mono text-sm break-all" : "text-sm"}>{value}</span>
    </div>
  )
}
