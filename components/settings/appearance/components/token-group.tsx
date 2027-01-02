"use client"

// One collapsible cluster of colours in the palette editor. The clusters come
// from `theme-token-catalog.ts`, so a token added there cannot go missing here.

import { ChevronRightIcon, RotateCcwIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { DEFAULT_GROUP_OPEN, THEME_TOKEN_GROUPS, type ThemeTokenGroupKey } from "@/lib/appearance"
import { shortColorNotation } from "@/lib/appearance/contrast"
import { type ContrastAudit, isFlaggedPair } from "@/lib/appearance/contrast-audit"
import type { ResolvedThemeColors, ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"
import { ColorTokenRow } from "./color-token-row"

export const TOKEN_GROUPS: ReadonlyArray<{
  key: ThemeTokenGroupKey
  tokens: readonly (keyof ThemeColors)[]
}> = THEME_TOKEN_GROUPS

export { DEFAULT_GROUP_OPEN }

/** Unreadable pairs that involve one of these tokens. A pair across two groups counts in both. */
export function countGroupFailures(
  audit: ContrastAudit,
  tokens: readonly (keyof ThemeColors)[]
): number {
  const keys = new Set(tokens)
  return audit.failures.filter(({ pair }) => keys.has(pair[0]) || keys.has(pair[1])).length
}

export interface TokenGroupProps {
  groupKey: ThemeTokenGroupKey
  label: string
  tokens: readonly (keyof ThemeColors)[]
  open: boolean
  onOpenChange: (next: boolean) => void
  /** The colours set by hand. Only these can be put back. */
  changed: Partial<ThemeColors>
  /** The whole palette, derived colours filled in. */
  colors: ResolvedThemeColors
  audit: ContrastAudit
  tokenLabel: (key: keyof ThemeColors) => string
  /** `undefined` puts a colour back to what the palette gives it. */
  onChange: (key: keyof ThemeColors, next: string | undefined) => void
}

export function TokenGroup({
  groupKey,
  label,
  tokens,
  open,
  onOpenChange,
  changed,
  colors,
  audit,
  tokenLabel,
  onChange,
}: TokenGroupProps) {
  const t = useTranslations("settings.appearance.palettes.editor")
  const failures = countGroupFailures(audit, tokens)
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className="border-t"
      data-token-group={groupKey}
    >
      <CollapsibleTrigger
        className="group flex h-9 w-full items-center gap-2 rounded-sm text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11"
        data-testid={`token-group-${groupKey}-trigger`}
      >
        <ChevronRightIcon
          className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90"
          aria-hidden
        />
        {label}
        <span className="text-xs text-muted-foreground tabular-nums">{tokens.length}</span>
        {failures > 0 ? (
          <Badge
            variant="outline"
            className="ml-auto text-warning"
            data-testid={`token-group-${groupKey}-failures`}
          >
            {t("unreadable", { count: failures })}
          </Badge>
        ) : null}
      </CollapsibleTrigger>
      <CollapsibleContent
        className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,270px),1fr))] gap-x-7 pb-3 pl-5"
        data-testid={`token-group-${groupKey}-content`}
      >
        {tokens.map((key) => (
          <div key={key} className="flex min-w-0 items-center gap-1">
            <ColorTokenRow
              tokenKey={key}
              label={tokenLabel(key)}
              value={changed[key] ?? shortColorNotation(colors[key])}
              flagged={isFlaggedPair(audit, key)}
              onChange={(next) => onChange(key, next)}
              className="flex-1"
            />
            {changed[key] !== undefined ? (
              <Button
                size="icon-xs"
                variant="ghost"
                onClick={() => onChange(key, undefined)}
                aria-label={t("putBack", { label: tokenLabel(key) })}
                title={t("putBack", { label: tokenLabel(key) })}
                data-testid={`token-reset-${key}`}
              >
                <RotateCcwIcon />
              </Button>
            ) : null}
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  )
}
