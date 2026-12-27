"use client"

import { lazy, Suspense, useId } from "react"
import { useTranslations } from "next-intl"
import { isTauri } from "@/lib/tauri"
import { toast } from "sonner"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { Spinner } from "@/components/ui/spinner"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  normalizeDictationHotwords,
  updateDictationSettings,
  useSpeechSettingsView,
  type DictationSettings,
} from "@/lib/speech/settings"

// Keep provider catalogs off the default browser dictation path.
const ProviderPicker = lazy(async () => {
  const [{ ModelField }, { dictationGroup }, { dictationDestination, hasDictationConsent }] =
    await Promise.all([
      import("@/components/shared/model-field"),
      import("@/components/shared/transcription-models"),
      import("@/lib/speech/dictation-upload"),
    ])
  const live = isTauri()
  const adapt = (group: Parameters<typeof dictationGroup>[0]) => dictationGroup(group, live)
  return {
    default: function Picker({
      prefs,
      update,
    }: {
      prefs: DictationSettings
      update: (patch: DictationSettings) => void
    }) {
      const t = useTranslations("settings.speech.stt")
      const settings = useSpeechSettingsView((s) => s)
      const destination = dictationDestination(settings)
      const available = destination && (!destination.live || live)
      const unavailable = prefs.providerId && prefs.modelId && !available
      return (
        <>
          <ModelField
            label={t("model")}
            provider={prefs.providerId}
            model={prefs.modelId}
            adaptProviderGroup={adapt}
            emptyLabel={t("modelNone")}
            onChange={(choice) =>
              update({
                providerId: choice?.providerId,
                modelId: choice?.modelId,
                allowUpload: false,
              })
            }
          />
          <p className="text-xs text-muted-foreground">
            {unavailable
              ? t("providerUnavailable")
              : destination?.live
                ? t("liveProviderHint")
                : t("providerHint")}
            {destination && (
              <span className="block break-all">
                {t("uploadDestination", { origin: destination.origin })}
              </span>
            )}
          </p>
          <Label className="flex items-center justify-between gap-3">
            {t("allowUpload")}
            <Switch
              aria-label={t("allowUpload")}
              disabled={!available}
              checked={Boolean(available && hasDictationConsent(settings, destination))}
              onCheckedChange={(allowUpload) =>
                update({
                  allowUpload,
                  uploadBinding: allowUpload ? destination?.binding : undefined,
                })
              }
            />
          </Label>
        </>
      )
    },
  }
})

/** Identical choices in the Speech section and the composer's microphone menu. */
export function DictationSettingsFields() {
  const t = useTranslations("settings.speech.stt")
  const id = useId()
  const prefs = useSpeechSettingsView((s) => s?.dictation) ?? {}
  const source = prefs.source ?? "browser"
  const vocabulary = normalizeDictationHotwords(prefs.hotwords).join("\n")
  const update = (patch: DictationSettings) => {
    void updateDictationSettings(patch).catch(() => toast.error(t("saveFailed")))
  }
  return (
    <div className="space-y-3 text-sm">
      <div className="space-y-1.5">
        <Label htmlFor={id + "source"}>{t("source")}</Label>
        <Select
          value={source}
          onValueChange={(value) =>
            update({ source: value as DictationSettings["source"], allowUpload: false })
          }
        >
          <SelectTrigger id={id + "source"} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="browser">{t("browser")}</SelectItem>
            <SelectItem value="local">{t("local")}</SelectItem>
            <SelectItem value="provider">{t("provider")}</SelectItem>
          </SelectContent>
        </Select>
        {source !== "provider" && (
          <p className="text-xs text-muted-foreground">
            {source === "browser" ? t("browserHint") : t("localHint")}
          </p>
        )}
      </div>
      {source === "provider" && (
        <Suspense fallback={<Spinner />}>
          <ProviderPicker prefs={prefs} update={update} />
        </Suspense>
      )}
      <div className="space-y-1.5 border-t pt-3">
        <Label className="flex items-center justify-between gap-3">
          {t("autoFormat")}
          <Switch
            aria-label={t("autoFormat")}
            checked={prefs.autoFormat === true}
            onCheckedChange={(autoFormat) => update({ autoFormat })}
          />
        </Label>
        <p className="text-xs text-muted-foreground">{t("formatHint")}</p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={id + "style"}>{t("style")}</Label>
        <Select
          value={prefs.style ?? "auto"}
          onValueChange={(value) => update({ style: value as DictationSettings["style"] })}
        >
          <SelectTrigger id={id + "style"} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">{t("auto")}</SelectItem>
            <SelectItem value="paragraphs">{t("paragraphs")}</SelectItem>
            <SelectItem value="list">{t("list")}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={id + "terms"}>{t("vocabulary")}</Label>
        <Textarea
          id={id + "terms"}
          key={vocabulary}
          defaultValue={vocabulary}
          rows={2}
          maxLength={3250}
          className="max-h-32 min-h-14 text-sm"
          placeholder={t("termsPlaceholder")}
          onBlur={(event) => {
            const hotwords = normalizeDictationHotwords(
              event.currentTarget.value.split(/[\n,，、]/u)
            )
            event.currentTarget.value = hotwords.join("\n")
            if (event.currentTarget.value !== vocabulary) update({ hotwords })
          }}
        />
        <p className="text-xs text-muted-foreground">{t("termsHint")}</p>
      </div>
    </div>
  )
}
