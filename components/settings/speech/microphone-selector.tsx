"use client"

import { AudioLinesIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import {
  MicSelector,
  MicSelectorContent,
  MicSelectorEmpty,
  MicSelectorInput,
  MicSelectorItem,
  MicSelectorLabel,
  MicSelectorList,
  MicSelectorRequestAccess,
  MicSelectorTrigger,
  useMicSelectorDevices,
} from "@/components/ai-elements/mic-selector"

interface Props {
  value?: string
  onValueChange: (value: string | undefined) => void
  showPermissionHint?: boolean
}

const DEFAULT = "default"

function Trigger({ value, showPermissionHint }: Pick<Props, "value" | "showPermissionHint">) {
  const t = useTranslations("chat.composer.voice")
  const stt = useTranslations("settings.speech.stt")
  const devices = useMicSelectorDevices()
  const selected = devices.find((device) => device.deviceId === value)
  const hasLabels = devices.some((device) => device.label)
  return (
    <>
      <MicSelectorTrigger
        type="button"
        aria-label={t("selectMicAria")}
        className="h-9 w-full justify-between gap-2 px-3 text-left text-xs"
        size="sm"
      >
        <span className="flex min-w-0 items-center gap-2">
          <AudioLinesIcon className="size-3.5 shrink-0" />
          {!value || value === DEFAULT ? (
            stt("systemDefault")
          ) : selected?.label ? (
            <MicSelectorLabel className="truncate" device={selected} />
          ) : !selected && hasLabels ? (
            t("noMicFound")
          ) : (
            stt("microphone")
          )}
        </span>
      </MicSelectorTrigger>
      {showPermissionHint && !hasLabels && (
        <p className="text-xs text-muted-foreground">{stt("micPermissionHint")}</p>
      )}
    </>
  )
}

/** Both settings surfaces share enumeration, permission and explicit selection. */
export function MicrophoneSelector({ value, onValueChange, showPermissionHint }: Props) {
  const t = useTranslations("chat.composer.voice")
  const stt = useTranslations("settings.speech.stt")
  return (
    <MicSelector
      value={value || DEFAULT}
      onValueChange={(id) => onValueChange(id === DEFAULT ? undefined : id)}
    >
      <Trigger value={value} showPermissionHint={showPermissionHint} />
      {/* cmdk changes its highlighted value on hover. Persist only an explicit item selection. */}
      <MicSelectorContent
        value={undefined}
        onValueChange={undefined}
        defaultValue={value || DEFAULT}
      >
        <MicSelectorInput placeholder={t("selectMicAria")} aria-label={t("selectMicAria")} />
        <MicSelectorList>
          {(devices, permission) => (
            <>
              <MicSelectorEmpty>{t("noMicFound")}</MicSelectorEmpty>
              <MicSelectorItem value={DEFAULT} keywords={[stt("systemDefault")]}>
                {stt("systemDefault")}
              </MicSelectorItem>
              {devices
                .filter((device) => device.deviceId && device.deviceId !== DEFAULT)
                .map((device) => (
                  <MicSelectorItem
                    key={device.deviceId}
                    value={device.deviceId}
                    keywords={[device.label]}
                  >
                    {device.label ? <MicSelectorLabel device={device} /> : stt("microphone")}
                  </MicSelectorItem>
                ))}
              {permission.state === "denied" ? (
                <p className="px-3 py-2 text-xs text-muted-foreground">
                  {t("micPermissionDenied")}
                </p>
              ) : (
                permission.state !== "granted" &&
                devices.every((device) => !device.label) && (
                  <MicSelectorRequestAccess>
                    <AudioLinesIcon className="size-3.5" />
                    {t("grantMicAccess")}
                  </MicSelectorRequestAccess>
                )
              )}
            </>
          )}
        </MicSelectorList>
      </MicSelectorContent>
    </MicSelector>
  )
}
