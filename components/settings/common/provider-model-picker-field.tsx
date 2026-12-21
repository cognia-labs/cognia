"use client"

import { useMemo, useState, type ReactNode } from "react"
import { ChevronsUpDownIcon } from "lucide-react"
import { collectOptions, groupByProvider } from "@cognia/provider-routing/model-option-source"
import { ProviderModelList } from "@/components/settings/provider/provider-model-list"
import { ResponsivePicker } from "@/components/shared/responsive-picker"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { useSettingsStore } from "@/stores/settings"

export interface ProviderModelPickerFieldProps {
  model?: string
  provider?: string
  title: string
  emptySelectionLabel: string
  searchPlaceholder: string
  emptyListLabel: string
  invalidLabel: string
  icon: ReactNode
  align?: "start" | "end" | "center"
  triggerClassName?: string
  panelTestId: string
  triggerTestId: string
  invalidTestId: string
  onSelectModel: (providerId: string, modelId: string) => void
  onClearModel: () => void
}

/**
 * Shared controlled provider+model picker built on `ProviderModelList` +
 * `ResponsivePicker`. Flags stale stored models that no configured provider
 * currently offers instead of silently downgrading at runtime.
 */
export function ProviderModelPickerField({
  model,
  provider,
  title,
  emptySelectionLabel,
  searchPlaceholder,
  emptyListLabel,
  invalidLabel,
  icon,
  align = "start",
  triggerClassName,
  panelTestId,
  triggerTestId,
  invalidTestId,
  onSelectModel,
  onClearModel,
}: ProviderModelPickerFieldProps) {
  const providerSettings = useSettingsStore((s) => s.settings?.providerSettings)
  const customProviders = useSettingsStore((s) => s.settings?.customProviders)
  const [open, setOpen] = useState(false)

  const options = useMemo(
    () => collectOptions(providerSettings, customProviders),
    [providerSettings, customProviders]
  )
  const groups = useMemo(() => groupByProvider(options), [options])

  const invalid = Boolean(
    model && !options.some((o) => o.modelId === model && (!provider || o.providerId === provider))
  )

  return (
    <div className="space-y-1">
      <ResponsivePicker
        open={open}
        onOpenChange={setOpen}
        title={title}
        align={align}
        side="bottom"
        contentClassName="w-[340px]"
        testId={panelTestId}
        trigger={
          <Button
            variant="outline"
            className={cn(
              "w-full justify-between gap-2 font-mono text-xs",
              triggerClassName,
              invalid && "border-destructive/60"
            )}
            aria-label={title}
            data-testid={triggerTestId}
          >
            <span className="flex items-center gap-2 truncate">
              {icon}
              <span className="truncate">{model ? model : emptySelectionLabel}</span>
            </span>
            <ChevronsUpDownIcon className="size-3 shrink-0 opacity-50" aria-hidden />
          </Button>
        }
      >
        <ProviderModelList
          groups={groups}
          {...(provider === undefined ? {} : { activeProviderId: provider })}
          {...(model === undefined ? {} : { activeModelId: model })}
          searchPlaceholder={searchPlaceholder}
          emptyLabel={emptyListLabel}
          onSelect={(providerId, modelId) => {
            setOpen(false)
            onSelectModel(providerId, modelId)
          }}
          footer={{
            label: emptySelectionLabel,
            value: "__inherit__",
            disabled: !model,
            onSelect: () => {
              setOpen(false)
              onClearModel()
            },
          }}
        />
      </ResponsivePicker>
      {invalid ? (
        <p className="text-[10px] text-destructive" data-testid={invalidTestId}>
          {invalidLabel}
        </p>
      ) : null}
    </div>
  )
}
