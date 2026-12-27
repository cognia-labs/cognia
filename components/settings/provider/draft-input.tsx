"use client"

import type { ComponentProps } from "react"

import { Input } from "@/components/ui/input"
import { useDraftField } from "@/hooks/settings/use-draft-field"

export interface DraftInputProps extends Omit<
  ComponentProps<typeof Input>,
  "value" | "defaultValue" | "onChange" | "onBlur" | "onKeyDown"
> {
  /** The stored value. */
  value: string
  onCommit: (value: string) => void
  /** What the field belongs to. A draft never crosses over to another one. */
  identity: string
}

/** A text field for a stored setting: see {@link useDraftField} for when it saves. */
export function DraftInput({ value, onCommit, identity, ...props }: DraftInputProps) {
  const field = useDraftField(value, onCommit, { identity })
  return (
    <Input
      {...props}
      value={field.value}
      onChange={(event) => field.onChange(event.target.value)}
      onBlur={field.onBlur}
      onKeyDown={field.onKeyDown}
    />
  )
}
