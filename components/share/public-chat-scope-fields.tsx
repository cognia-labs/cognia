"use client"

import { useTranslations } from "next-intl"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import type { PublicChatShareScope } from "@/lib/share/chat-export"

export const INITIAL_PUBLIC_CHAT_SHARE_SCOPE: Required<PublicChatShareScope> = {
  includeReasoning: false,
  includeToolDetails: false,
  includeMetadata: false,
  includeSessionConfig: false,
}

interface Props {
  value: Required<PublicChatShareScope>
  onChange: (next: Required<PublicChatShareScope>) => void
  /** Hide session-config/metadata switches for formats that omit them (for example, plain text or jsonl-chat). */
  showMetadataOptions?: boolean
  showDetailOptions?: boolean
}

export function PublicChatScopeFields({
  value,
  onChange,
  showMetadataOptions = true,
  showDetailOptions = true,
}: Props) {
  const t = useTranslations("share.publicScope")
  if (!showMetadataOptions && !showDetailOptions) return null

  const toggle = (key: keyof Required<PublicChatShareScope>, checked: boolean) => {
    onChange({ ...value, [key]: checked })
  }

  return (
    <div className="space-y-2 rounded-md border p-3" data-testid="public-chat-scope-fields">
      <div className="space-y-0.5">
        <Label className="text-xs">{t("title")}</Label>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
      </div>
      {showDetailOptions ? (
        <>
          <label className="flex items-center justify-between gap-2 text-sm">
            <span>{t("includeReasoning")}</span>
            <Switch
              checked={value.includeReasoning}
              onCheckedChange={(checked) => toggle("includeReasoning", checked)}
            />
          </label>
          <label className="flex items-center justify-between gap-2 text-sm">
            <span>{t("includeToolDetails")}</span>
            <Switch
              checked={value.includeToolDetails}
              onCheckedChange={(checked) => toggle("includeToolDetails", checked)}
            />
          </label>
        </>
      ) : null}
      {showMetadataOptions ? (
        <>
          <label className="flex items-center justify-between gap-2 text-sm">
            <span>{t("includeMetadata")}</span>
            <Switch
              checked={value.includeMetadata}
              onCheckedChange={(checked) => toggle("includeMetadata", checked)}
            />
          </label>
          <label className="flex items-center justify-between gap-2 text-sm">
            <span>{t("includeSessionConfig")}</span>
            <Switch
              checked={value.includeSessionConfig}
              onCheckedChange={(checked) => toggle("includeSessionConfig", checked)}
            />
          </label>
        </>
      ) : null}
    </div>
  )
}
