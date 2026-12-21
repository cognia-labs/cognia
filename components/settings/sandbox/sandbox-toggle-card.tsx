"use client"

import { useId } from "react"

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { saveSettings } from "@/lib/db/settings"
import { useSettingsStore } from "@/stores/settings"

export type SandboxBooleanSettingKey =
  "sandboxDefaultEnabled" | "workspaceConfinementEnabled" | "canvasCodeSandboxEnabled"

export interface SandboxToggleCardProps {
  settingKey: SandboxBooleanSettingKey
  defaultEnabled: boolean
  title: string
  description: string
  label: string
  note: string
  switchTestId: string
}

/**
 * Shared settings card for boolean sandbox switches. Subscribes narrowly to
 * `settings[settingKey]` so unrelated settings changes do not re-render it.
 */
export function SandboxToggleCard({
  settingKey,
  defaultEnabled,
  title,
  description,
  label,
  note,
  switchTestId,
}: SandboxToggleCardProps) {
  const enabled = useSettingsStore((s) => s.settings?.[settingKey] ?? defaultEnabled)
  const switchId = useId()

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex items-center justify-between gap-4">
          <Label htmlFor={switchId} className="text-sm font-medium">
            {label}
          </Label>
          <Switch
            id={switchId}
            checked={enabled}
            onCheckedChange={(checked) => void saveSettings({ [settingKey]: checked })}
            data-testid={switchTestId}
          />
        </div>
        <p className="text-xs text-muted-foreground">{note}</p>
      </CardContent>
    </Card>
  )
}
