"use client"

// A masked input for a `secret: true` config value. Revealing what was typed
// goes through the secret-reveal gate (Settings → Security), hiding it never
// does. Shared by the settings form's credentials card and by the schema
// renderer wherever a secret field appears outside it (the pre-install step).

import { useState } from "react"
import { useTranslations } from "next-intl"
import { EyeIcon, EyeOffIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useSecretReveal } from "@/hooks/use-secret-reveal"

export interface SecretInputProps {
  id: string
  value: string
  onChange: (next: string) => void
  a11y?: { "aria-invalid"?: boolean; "aria-describedby"?: string }
  disabled?: boolean
  placeholder?: string
}

export function SecretInput({ id, value, onChange, a11y, disabled, placeholder }: SecretInputProps) {
  const t = useTranslations("plugins.configForm")
  const [revealed, setRevealed] = useState(false)
  const reveal = useSecretReveal()
  return (
    <div className="flex items-center gap-1.5">
      <Input
        id={id}
        type={revealed ? "text" : "password"}
        autoComplete="off"
        spellCheck={false}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        data-testid={`config-secret-${id}`}
        {...a11y}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-8 shrink-0 pointer-coarse:size-9"
        aria-label={revealed ? t("secretHide") : t("secretShow")}
        onClick={() => {
          if (revealed) setRevealed(false)
          else void reveal(() => setRevealed(true))
        }}
        data-testid={`config-secret-toggle-${id}`}
      >
        {revealed ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
      </Button>
    </div>
  )
}
