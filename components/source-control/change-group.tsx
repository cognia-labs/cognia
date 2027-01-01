"use client"

/**
 * A collapsible group header (Merge / Staged / Changes, or a named list) with
 * its count and hover-reveal group-level actions (e.g. stage-all /
 * unstage-all / discard-all).
 */

import { useTranslations } from "next-intl"
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { HOVER_REVEAL_GROUP_BASE_CLASS } from "@/lib/ui/hover-reveal"
import { cn } from "@/lib/utils"
import type { GitStatusGroup } from "@cognia/plugin-contract/types/git/index"

export interface GroupAction {
  key: string
  label: string
  icon: React.ReactNode
  onClick: () => void
  destructive?: boolean
  disabled?: boolean
}

interface ChangeGroupProps {
  /** What it is, or the id of one that has a `label` of its own. */
  group: GitStatusGroup | `list:${string}` | `plugin:${string}`
  label?: string
  count: number
  expanded: boolean
  onToggle: () => void
  actions?: GroupAction[]
  /** Drawn after the actions: a menu with what is rarely needed. */
  menu?: React.ReactNode
  children: React.ReactNode
  density?: "compact" | "touch"
}

export function ChangeGroup({
  group,
  label,
  count,
  expanded,
  onToggle,
  actions = [],
  menu,
  children,
  density = "compact",
}: ChangeGroupProps) {
  const t = useTranslations("sourceControl")
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon

  return (
    <section data-testid={`change-group-${group}`}>
      <div
        className={cn(
          "group/header flex h-7 items-center gap-1",
          density === "touch" && "h-auto min-h-11"
        )}
      >
        <Button
          type="button"
          variant="ghost"
          onClick={onToggle}
          aria-expanded={expanded}
          className={cn(
            "h-6 min-w-0 flex-1 justify-start gap-1.5 rounded-md px-2 py-0 text-xs text-muted-foreground has-[>svg]:px-2 hover:bg-transparent hover:text-foreground dark:hover:bg-transparent",
            density === "touch" && "min-h-11"
          )}
          data-testid={`group-toggle-${group}`}
        >
          <Chevron className="size-3.5 shrink-0" />
          <span className="truncate" title={label}>
            {label ?? t(`groups.${group as GitStatusGroup}`)}
          </span>
          <span className="text-[11px] font-normal tabular-nums opacity-80">{count}</span>
        </Button>
        <span
          className={cn(
            "flex shrink-0 items-center",
            HOVER_REVEAL_GROUP_BASE_CLASS,
            "group-hover/header:opacity-100",
            density === "touch" && "opacity-100"
          )}
        >
          {actions.map((action) => (
            <Button
              key={action.key}
              variant="ghost"
              size="icon"
              className={cn(
                "size-6",
                density === "touch" && "size-11",
                action.destructive && "text-destructive"
              )}
              aria-label={action.label}
              title={action.label}
              onClick={action.onClick}
              disabled={action.disabled}
              data-testid={`group-action-${group}-${action.key}`}
            >
              {action.icon}
            </Button>
          ))}
          {menu}
        </span>
      </div>
      {expanded && <div className="flex flex-col">{children}</div>}
    </section>
  )
}
