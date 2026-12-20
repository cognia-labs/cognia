"use client"

import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"

export interface AppearanceToggleRowProps {
  label: string
  hint: string
  checked: boolean
  onChange: (next: boolean) => void
  testId: string
}

/** Labeled switch row shared across appearance wallpaper & lock-screen cards. */
export function AppearanceToggleRow({
  label,
  hint,
  checked,
  onChange,
  testId,
}: AppearanceToggleRowProps) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 space-y-0.5">
        <Label className="text-[11px]">{label}</Label>
        <p className="text-[11px] text-muted-foreground">{hint}</p>
      </div>
      <Switch
        checked={checked}
        onCheckedChange={onChange}
        aria-label={label}
        data-testid={testId}
      />
    </div>
  )
}
