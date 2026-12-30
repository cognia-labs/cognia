"use client"

import { useEffect, useId, useRef } from "react"
import { useTranslations } from "next-intl"

import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import type { AuthKeyReach } from "@/lib/db/auth-connections"

export interface TokenOwner {
  kind: "self" | "owner"
  organization: string
}

export const SELF_OWNER: TokenOwner = { kind: "self", organization: "" }

/** Undefined while the person has not named the organization yet. */
export function reachOfOwner({ kind, organization }: TokenOwner): AuthKeyReach | undefined {
  if (kind === "self") return { kind }
  const owner = organization.trim()
  return owner ? { kind, owner } : undefined
}

/** GitHub does not say whose repositories a fine-grained token covers, so the person does. */
export function TokenOwnerField({
  value,
  onChange,
  legend,
  hint,
  missing,
  disabled,
}: {
  value: TokenOwner
  onChange: (value: TokenOwner) => void
  legend: string
  hint: string
  /** The organization's name was asked for and is still empty. */
  missing: boolean
  disabled?: boolean
}) {
  const t = useTranslations("integrations.token.owner")
  const id = useId()
  const name = useRef<HTMLInputElement>(null)
  // Not when the field appears: that is while a token is typed, or between two arrow keys.
  useEffect(() => {
    if (missing) name.current?.focus()
  }, [missing])
  return (
    <fieldset disabled={disabled} className="grid min-w-0 gap-2">
      <legend className="mb-2 text-sm font-medium">{legend}</legend>
      <RadioGroup
        value={value.kind}
        disabled={disabled}
        aria-describedby={`${id}-hint`}
        onValueChange={(kind) => onChange({ ...value, kind: kind as TokenOwner["kind"] })}
        className="grid-cols-2 gap-2"
      >
        {(["self", "owner"] as const).map((kind) => (
          <Label
            key={kind}
            htmlFor={`${id}-${kind}`}
            className="flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg border px-3 font-normal transition-colors has-data-[state=checked]:border-foreground/40 has-data-[state=checked]:bg-accent"
          >
            <RadioGroupItem id={`${id}-${kind}`} value={kind} />
            {t(kind === "self" ? "self" : "organization")}
          </Label>
        ))}
      </RadioGroup>
      {value.kind === "owner" && (
        <Input
          ref={name}
          aria-label={t("name")}
          aria-invalid={missing || undefined}
          aria-describedby={missing ? `${id}-missing` : `${id}-hint`}
          placeholder={t("placeholder")}
          spellCheck={false}
          autoCapitalize="none"
          value={value.organization}
          onChange={(event) => onChange({ ...value, organization: event.target.value })}
        />
      )}
      {missing && (
        <p id={`${id}-missing`} role="alert" className="text-xs text-destructive">
          {t("missing")}
        </p>
      )}
      <p id={`${id}-hint`} className="text-xs leading-relaxed text-muted-foreground">
        {hint}
      </p>
    </fieldset>
  )
}
