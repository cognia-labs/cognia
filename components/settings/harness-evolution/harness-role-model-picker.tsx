"use client"

/**
 * Controlled provider + model picker for one Harness Evolution role. An empty
 * selection means "the agent's own model". Built on the shared
 * `ProviderModelList` (the same rows the default-model and goal-judge pickers
 * draw), so the option universe is identical everywhere. A stored model no
 * configured provider offers is flagged instead of failing at run start.
 */

import { useTranslations } from "next-intl"
import { CpuIcon } from "lucide-react"
import { ProviderModelPickerField } from "@/components/settings/common/provider-model-picker-field"
import type { HarnessRole, HarnessRoleModel } from "@/types/harness/evolution"

export interface HarnessRoleModelPickerProps {
  role: HarnessRole
  value: HarnessRoleModel | undefined
  onChange: (next: HarnessRoleModel | undefined) => void
}

export function HarnessRoleModelPicker({ role, value, onChange }: HarnessRoleModelPickerProps) {
  const t = useTranslations("harnessEvolution.settings")

  return (
    <ProviderModelPickerField
      model={value?.model}
      provider={value?.providerId}
      title={t(`role.${role}`)}
      emptySelectionLabel={t("agentModel")}
      searchPlaceholder={t("searchModels")}
      emptyListLabel={t("noModels")}
      invalidLabel={t("invalidModel")}
      icon={<CpuIcon className="size-3.5 shrink-0" aria-hidden />}
      align="end"
      triggerClassName="sm:w-[240px]"
      panelTestId={`harness-role-model-panel-${role}`}
      triggerTestId={`harness-role-model-${role}`}
      invalidTestId={`harness-role-model-invalid-${role}`}
      onSelectModel={(providerId, modelId) => onChange({ providerId, model: modelId })}
      onClearModel={() => onChange(undefined)}
    />
  )
}
