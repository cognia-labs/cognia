"use client"

// Swatch, name, value: one colour, on one line.
//
// The value field takes any colour CSS understands and keeps the author's
// notation, because the shipped defaults are `oklch()` and two carry alpha. The
// native picker speaks only 6-digit hex, so it shows the nearest one.

import { useTranslations } from "next-intl"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { isColorParsable, toHexApprox } from "@/lib/appearance/contrast"
import { cn } from "@/lib/utils"

export interface ColorTokenRowProps {
  /** Stable key, used for the field id. */
  tokenKey: string
  label: string
  value: string
  onChange: (next: string) => void
  /** Part of a text and background pair that does not read well. */
  flagged?: boolean
  className?: string
}

export function ColorTokenRow({
  tokenKey,
  label,
  value,
  onChange,
  flagged = false,
  className,
}: ColorTokenRowProps) {
  const t = useTranslations("settings.appearance.palettes.editor")
  const valid = isColorParsable(value)
  // `color-mix()` and the like are legitimate CSS that culori cannot resolve.
  // They stay editable; the picker then shows a neutral grey, not a guess.
  const swatch = (valid ? toHexApprox(value) : null) ?? "#888888"
  return (
    <div className={cn("flex h-8 min-w-0 items-center gap-2.5 pointer-coarse:h-11", className)}>
      <Input
        type="color"
        value={swatch}
        onChange={(e) => onChange(e.target.value)}
        aria-label={t("pickColor", { label })}
        data-testid={`color-token-${tokenKey}-swatch`}
        className="size-5.5 shrink-0 cursor-pointer overflow-hidden rounded-sm border-0 p-0 ring-1 ring-border [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0"
      />
      <Label
        htmlFor={`color-token-${tokenKey}`}
        className="min-w-0 flex-1 truncate text-[13px] font-normal"
      >
        {label}
      </Label>
      {flagged ? (
        <span className="shrink-0 text-[11px] text-warning" data-testid={`audit-chip-${tokenKey}`}>
          {t("hardToRead")}
        </span>
      ) : null}
      <Input
        id={`color-token-${tokenKey}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={t("colorValue", { label })}
        aria-invalid={!valid}
        spellCheck={false}
        data-testid={`color-token-${tokenKey}-hex`}
        className="h-7 w-30 shrink-0 bg-transparent px-1.5 text-right font-mono text-xs text-muted-foreground hover:bg-muted focus:text-foreground aria-invalid:text-destructive"
      />
    </div>
  )
}
