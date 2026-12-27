"use client"

/**
 * A comma-separated text box over a parameter that is stored as a list.
 *
 * The text is what the person typed; the list is what it means. The list is
 * written on every change, so saving with the keyboard or selecting another
 * node loses nothing. The text is put back in order only once the person has
 * finished with the box: rebuilding it from the list on each keystroke would
 * remove the comma, or the space, that was just typed.
 */

import { useState, type ComponentProps } from "react"

import { Input } from "@/components/ui/input"

/** The strings of a stored list parameter; anything else reads as empty. */
export function readStringList(params: Record<string, unknown>, key: string): string[] {
  const value = params[key]
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : []
}

function parseList(text: string, separator: RegExp): string[] {
  return text
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean)
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

/**
 * The text of a list box, for an editor that is not a plain `Input`.
 * `settle` puts the text in order; call it when the person is done.
 */
export function useListText(
  value: readonly string[],
  onChange: (next: string[]) => void,
  separator: RegExp = /,/
) {
  const [typed, setTyped] = useState<string | null>(null)
  // Text that no longer means the stored list belongs to an older value: an
  // undo, or another node shown in the same form.
  const current = typed !== null && sameList(parseList(typed, separator), value)
  return {
    text: current ? typed : value.join(", "),
    setText: (text: string) => {
      const next = parseList(text, separator)
      setTyped(text)
      if (!sameList(next, value)) onChange(next)
    },
    settle: () => setTyped(null),
  }
}

export interface ListFieldProps extends Omit<
  ComponentProps<typeof Input>,
  "value" | "defaultValue" | "onChange" | "type"
> {
  value: readonly string[]
  /** Called when the list itself changes, not for a comma or space alone. */
  onChange: (next: string[]) => void
}

export function ListField({ value, onChange, onBlur, onKeyDown, ...props }: ListFieldProps) {
  const { text, setText, settle } = useListText(value, onChange)
  return (
    <Input
      {...props}
      value={text}
      onChange={(event) => setText(event.target.value)}
      onBlur={(event) => {
        settle()
        onBlur?.(event)
      }}
      onKeyDown={(event) => {
        // Enter that picks an IME candidate is still typing.
        if (event.key === "Enter" && !event.nativeEvent.isComposing) settle()
        onKeyDown?.(event)
      }}
    />
  )
}
