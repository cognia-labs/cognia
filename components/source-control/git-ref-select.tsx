"use client"

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { GitRef } from "@cognia/plugin-contract/types/git/index"

interface GitRefSelectProps {
  refs: GitRef[]
  value: string | null
  onValueChange: (value: string) => void
  placeholder: string
  ariaLabel: string
  testId: string
  className?: string
}

/** Resolve a stable, unique value for a ref (fullName when duplicate short names exist). */
export function gitRefItemValue(ref: GitRef, duplicateNames: ReadonlySet<string>): string {
  if (duplicateNames.has(ref.name)) {
    return ref.fullName ?? `${ref.kind}:${ref.name}`
  }
  return ref.name
}

/** Read-only repository-ref picker. Selecting a value never mutates Git state. */
export function GitRefSelect({
  refs,
  value,
  onValueChange,
  placeholder,
  ariaLabel,
  testId,
  className,
}: GitRefSelectProps) {
  const counts = new Map<string, number>()
  for (const ref of refs) {
    counts.set(ref.name, (counts.get(ref.name) ?? 0) + 1)
  }
  const duplicateNames = new Set<string>()
  for (const [name, count] of counts) {
    if (count > 1) duplicateNames.add(name)
  }

  return (
    <Select value={value ?? undefined} onValueChange={onValueChange}>
      <SelectTrigger className={className} aria-label={ariaLabel} data-testid={testId}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {refs.map((ref) => {
          const itemValue = gitRefItemValue(ref, duplicateNames)
          const itemKey = ref.fullName ?? `${ref.kind}:${ref.name}`
          const isDuplicate = duplicateNames.has(ref.name)
          return (
            <SelectItem key={itemKey} value={itemValue} data-testid={`${testId}-${itemValue}`}>
              <span className="flex items-center gap-1.5">
                <span>{ref.name}</span>
                {isDuplicate ? (
                  <span className="text-[10px] text-muted-foreground">({ref.kind})</span>
                ) : null}
              </span>
            </SelectItem>
          )
        })}
      </SelectContent>
    </Select>
  )
}
