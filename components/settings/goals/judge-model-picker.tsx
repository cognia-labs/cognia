"use client"

// Controlled provider+model picker for the goal judge (Settings, Goals,
// Defaults).
//
// A CONTROLLED input: it reads and writes the caller's draft (`judgeModel` +
// `judgeProvider`) rather than persisting to settings itself. An empty
// selection inherits the chat model (the historical default). It replaced two
// free-text inputs so a typo can no longer silently downgrade the judge to the
// default provider. A stored value no configured provider offers is flagged
// inline instead.
//
// The list body is `ProviderModelList`, shared with the default-model picker
// and the routing alias combobox. Same option universe, same rows, one copy.

import { useTranslations } from "next-intl"
import { ScaleIcon } from "lucide-react"

import { ProviderModelPickerField } from "@/components/settings/common/provider-model-picker-field"

export interface JudgeModelSelection {
  model?: string
  provider?: string
}

interface Props {
  model?: string
  provider?: string
  onChange: (next: JudgeModelSelection) => void
}

export function JudgeModelPicker({ model, provider, onChange }: Props) {
  const t = useTranslations("goal")

  return (
    <ProviderModelPickerField
      model={model}
      provider={provider}
      title={t("judge.model")}
      emptySelectionLabel={t("judge.useChatModel")}
      searchPlaceholder={t("judge.searchPlaceholder")}
      emptyListLabel={t("judge.noModels")}
      invalidLabel={t("judge.invalidModel")}
      icon={<ScaleIcon className="size-3.5 shrink-0" />}
      align="start"
      panelTestId="goal-judge-model-panel"
      triggerTestId="goal-judge-model-picker"
      invalidTestId="goal-judge-model-invalid"
      onSelectModel={(providerId, modelId) => onChange({ model: modelId, provider: providerId })}
      onClearModel={() => onChange({ model: undefined, provider: undefined })}
    />
  )
}
