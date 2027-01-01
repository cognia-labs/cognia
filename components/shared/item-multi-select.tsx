"use client"

import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"

export interface ItemMultiSelectProps {
  label: string
  helpText?: string
  /** An item with an `unavailable` note shows it, and can only be deselected. */
  items: Array<{ id: string; name: string; description?: string; unavailable?: string }>
  selectedIds: string[]
  onChange: (ids: string[]) => void
  allowEmpty?: boolean
  emptyHint?: string
  /** Optional overrides when a surface supplies its own i18n labels. */
  labels?: {
    noneDefined?: string
    reorder?: string
    moveUp?: (name: string) => string
    moveDown?: (name: string) => string
  }
}

/**
 * Compact multi-select with optional ordering: clicking adds to the end of
 * the selection (preserving order); clicking again removes.
 */
export function ItemMultiSelect({
  label,
  helpText,
  items,
  selectedIds,
  onChange,
  allowEmpty,
  emptyHint,
  labels,
}: ItemMultiSelectProps) {
  const tMS = useTranslations("settings.characters.multiselect")

  const toggle = (id: string) => {
    if (selectedIds.includes(id)) {
      onChange(selectedIds.filter((x) => x !== id))
    } else {
      onChange([...selectedIds, id])
    }
  }

  const move = (id: string, dir: -1 | 1) => {
    const idx = selectedIds.indexOf(id)
    if (idx < 0) return
    const target = idx + dir
    if (target < 0 || target >= selectedIds.length) return
    const next = [...selectedIds]
    ;[next[idx], next[target]] = [next[target], next[idx]]
    onChange(next)
  }

  const noneDefinedText = labels?.noneDefined ?? tMS("noneDefined")
  const reorderText = labels?.reorder ?? tMS("reorder")

  return (
    <div className="space-y-1">
      <Label className="text-xs">{label}</Label>
      {helpText && <p className="text-[11px] text-muted-foreground">{helpText}</p>}
      {selectedIds.length === 0 && allowEmpty && emptyHint && (
        <p className="text-[11px] italic text-muted-foreground">{emptyHint}</p>
      )}
      <div className="flex flex-wrap gap-1.5">
        {items.length === 0 ? (
          <p className="text-[11px] italic text-muted-foreground">{noneDefinedText}</p>
        ) : (
          items.map((it) => {
            const active = selectedIds.includes(it.id)
            const order = active ? selectedIds.indexOf(it.id) + 1 : null
            return (
              <Button
                key={it.id}
                type="button"
                variant="outline"
                size="sm"
                disabled={Boolean(it.unavailable) && !active}
                onClick={() => toggle(it.id)}
                className={
                  "h-auto gap-1 rounded-pill px-2 py-0.5 text-xs font-normal " +
                  (active
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border bg-muted/30 text-muted-foreground hover:bg-muted")
                }
                title={it.description}
              >
                {order !== null && (
                  <span className="font-mono text-[10px] text-muted-foreground">#{order}</span>
                )}
                {it.name}
                {it.unavailable && (
                  <span className="text-[10px] text-muted-foreground">({it.unavailable})</span>
                )}
              </Button>
            )
          })
        )}
      </div>
      {selectedIds.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <span className="text-[11px] text-muted-foreground">{reorderText}</span>
          {selectedIds.map((id) => {
            const it = items.find((x) => x.id === id)
            if (!it) return null
            return (
              <span
                key={id}
                className="inline-flex items-center gap-0.5 rounded border bg-background px-1 text-[11px]"
              >
                {it.name}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => move(id, -1)}
                  className="size-5 text-muted-foreground hover:text-foreground"
                  aria-label={
                    labels?.moveUp ? labels.moveUp(it.name) : tMS("moveUp", { name: it.name })
                  }
                >
                  ↑
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => move(id, 1)}
                  className="size-5 text-muted-foreground hover:text-foreground"
                  aria-label={
                    labels?.moveDown ? labels.moveDown(it.name) : tMS("moveDown", { name: it.name })
                  }
                >
                  ↓
                </Button>
              </span>
            )
          })}
        </div>
      )}
    </div>
  )
}
