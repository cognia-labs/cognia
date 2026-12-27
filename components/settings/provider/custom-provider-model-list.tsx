"use client"

import { useRef, useState, type ComponentProps } from "react"
import { Settings2, X } from "lucide-react"
import { useTranslations } from "next-intl"
import { defaultRangeExtractor, observeElementRect, useVirtualizer } from "@tanstack/react-virtual"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import type { ProviderModelDiscoveryEntry } from "@cognia/provider-types"
import type { CustomModelMetadata } from "@cognia/provider-types/provider"

/** A closed row and the space under it. */
const ROW_HEIGHT = 54
/** Stands in for the list's height until the browser has laid it out. */
const LIST_HEIGHT = 320

/**
 * The models of a custom provider while its dialog is open: which one is the
 * default, what is known about each, and a way to take one out. A gateway can
 * list thousands, so only the rows in view exist.
 */
export function CustomProviderModelList({
  models,
  defaultModel,
  metadata,
  onSetDefault,
  onRemove,
  onMetadataChange,
}: {
  models: readonly ProviderModelDiscoveryEntry[]
  defaultModel: string
  metadata: Record<string, CustomModelMetadata>
  onSetDefault: (modelId: string) => void
  onRemove: (modelId: string) => void
  onMetadataChange: (modelId: string, updates: Partial<CustomModelMetadata>) => void
}) {
  const t = useTranslations("providers")
  const [openId, setOpenId] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const focusedId = useRef<string | null>(null)
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: models.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => models[index].id,
    estimateSize: () => ROW_HEIGHT,
    overscan: 6,
    observeElementRect: (instance, report) =>
      observeElementRect(instance, (rect) =>
        report(rect.height > 0 ? rect : { ...rect, height: LIST_HEIGHT })
      ),
    // Scrolling must not take away the row the user is typing in.
    rangeExtractor: (range) => {
      const focused = models.findIndex(({ id }) => id === focusedId.current)
      const indexes = defaultRangeExtractor(range)
      return focused < 0 || indexes.includes(focused)
        ? indexes
        : [...indexes, focused].sort((a, b) => a - b)
    },
  })

  return (
    <div
      ref={scrollRef}
      className="max-h-80 overflow-y-auto overscroll-contain"
      data-testid="custom-provider-models"
    >
      <ul className="relative" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map(({ index, key, start }) => {
          const model = models[index]
          const name = model.name ?? model.id
          const isDefault = model.id === defaultModel
          const isOpen = model.id === openId
          const known = metadata[model.id]
          const price = (field: "promptPer1M" | "completionPer1M") => ({
            step: "0.01",
            placeholder: "0.00",
            value: known?.pricing?.[field] || model.pricing?.[field] || "",
            onNumber: (value: number | undefined) =>
              onMetadataChange(model.id, { pricing: { ...known?.pricing, [field]: value } }),
          })
          return (
            <li
              key={key}
              ref={virtualizer.measureElement}
              data-index={index}
              aria-setsize={models.length}
              aria-posinset={index + 1}
              className="absolute inset-x-0 top-0 pb-2"
              style={{ transform: `translateY(${start}px)` }}
              onFocus={() => (focusedId.current = model.id)}
            >
              <div className="rounded-md border p-2">
                <div className="flex items-center justify-between gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={isDefault ? "default" : "secondary"}
                    className="h-auto min-w-0 shrink justify-start whitespace-normal px-2 py-1 text-left wrap-anywhere"
                    aria-pressed={isDefault}
                    onClick={() => onSetDefault(model.id)}
                  >
                    {name}
                    {isDefault && <span className="ml-1 text-xs">({t("default")})</span>}
                  </Button>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6"
                      onClick={() => setOpenId(isOpen ? null : model.id)}
                      title={t("modelSettings")}
                      aria-label={t("modelSettingsFor", { model: name })}
                      aria-expanded={isOpen}
                    >
                      <Settings2 className="h-3 w-3" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6 hover:text-destructive"
                      onClick={() => onRemove(model.id)}
                      aria-label={t("removeModel", { name })}
                    >
                      <X className="h-3 w-3" />
                    </Button>
                  </div>
                </div>
                {isOpen && (
                  <div className="mt-2 grid grid-cols-1 gap-2 border-t pt-2 sm:grid-cols-2">
                    <NumberField
                      label={t("contextLength")}
                      placeholder="128000"
                      value={known?.contextLength || model.contextLength || ""}
                      onNumber={(contextLength) => onMetadataChange(model.id, { contextLength })}
                    />
                    <NumberField
                      label={t("maxOutputTokens")}
                      placeholder="4096"
                      value={known?.maxOutputTokens || model.maxOutputTokens || ""}
                      onNumber={(maxOutputTokens) =>
                        onMetadataChange(model.id, { maxOutputTokens })
                      }
                    />
                    <NumberField label={t("inputPricing")} {...price("promptPer1M")} />
                    <NumberField label={t("outputPricing")} {...price("completionPer1M")} />
                  </div>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function NumberField({
  label,
  onNumber,
  ...input
}: {
  label: string
  onNumber: (value: number | undefined) => void
} & Pick<ComponentProps<"input">, "placeholder" | "step" | "value">) {
  return (
    <Label className="block space-y-1 text-xs">
      <span className="block">{label}</span>
      <Input
        type="number"
        className="h-7 text-xs"
        {...input}
        onChange={({ target }) =>
          onNumber(
            target.value
              ? input.step
                ? parseFloat(target.value)
                : parseInt(target.value)
              : undefined
          )
        }
      />
    </Label>
  )
}
