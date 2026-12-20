"use client"

import { useState } from "react"
import { MicIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { detectSpeechInputMode } from "@/components/ai-elements/speech-input"
import { SettingsBlock } from "@/components/settings/common/settings-block"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { DictationSettingsFields } from "./dictation-settings"
import { MicrophoneSelector } from "./microphone-selector"
import { Badge } from "@/components/ui/badge"
import { speechSettingsView, useSpeechSettingsView } from "@/lib/speech/settings"
import { SPEECH_LANGUAGES, resolveSttLanguage, type SpeechLanguageCode } from "@cognia/tts/speech"
import { loggers } from "@cognia/logging"

/** Recognition and recording preferences shared by the composer and desktop. */
export function SttCard() {
  const t = useTranslations("settings.speech.stt")
  const settings = useSpeechSettingsView((s) => s)
  const save = speechSettingsView.update

  // Unset follows the app language; the picker shows what dictation will use.
  const sttLanguage = resolveSttLanguage(settings?.sttLanguage, settings?.language)
  const selectedMicId = settings?.selectedMicId
  const browser = (settings?.dictation?.source ?? "browser") === "browser"

  const [supported] = useState<boolean | null>(() =>
    typeof window === "undefined" ? null : detectSpeechInputMode() === "speech-recognition"
  )

  return (
    <SettingsBlock
      icon={<MicIcon />}
      title={t("title")}
      description={t("description")}
      badge={
        browser && supported === false ? (
          <Badge variant="destructive" className="text-[10px]">
            {t("notSupported")}
          </Badge>
        ) : undefined
      }
      headingLevel={2}
      contentClassName="space-y-4"
    >
      <DictationSettingsFields />
      <div className="space-y-2">
        <Label className="text-sm">{t("language")}</Label>
        <Select
          value={sttLanguage}
          onValueChange={(value) => {
            loggers.tts.info("settings.sttLanguageChanged", { language: value })
            void save({ sttLanguage: value as SpeechLanguageCode })
          }}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SPEECH_LANGUAGES.map((lang) => (
              <SelectItem key={lang.code} value={lang.code}>
                <span className="mr-2">{lang.flag}</span>
                {lang.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <Label className="text-sm">{t("microphone")}</Label>
        <MicrophoneSelector
          value={selectedMicId}
          showPermissionHint
          onValueChange={(value) => {
            loggers.tts.info("settings.micChanged", { micId: value ?? null })
            void save({ selectedMicId: value })
          }}
        />
        <p className="text-xs text-muted-foreground" data-testid="stt-microphone-scope">
          {browser ? t("microphoneLiveOnly") : t("microphoneDictation")}
        </p>
      </div>
    </SettingsBlock>
  )
}
