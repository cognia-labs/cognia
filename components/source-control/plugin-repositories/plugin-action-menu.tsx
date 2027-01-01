"use client"

/** The actions a plugin offers on one repository, group or file. */

import { useTranslations } from "next-intl"
import { MoreHorizontalIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Spinner } from "@/components/ui/spinner"
import { cn } from "@/lib/utils"
import type { PluginScmAction } from "@cognia/plugin-contract/lib/plugin/api/source-control-api"

interface PluginActionMenuProps {
  /** What it is about, for the button's name. */
  label: string
  actions: readonly PluginScmAction[]
  onRun: (action: PluginScmAction) => void
  busy?: boolean
  touch?: boolean
  testId: string
}

export function PluginActionMenu({
  label,
  actions,
  onRun,
  busy = false,
  touch = false,
  testId,
}: PluginActionMenuProps) {
  const t = useTranslations("sourceControl.pluginRepositories")
  if (actions.length === 0) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className={cn("size-6 shrink-0", touch && "size-11")}
          aria-label={t("actionsFor", { name: label })}
          disabled={busy}
          // The row under it opens on a click.
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          data-testid={testId}
        >
          {busy ? <Spinner className="size-3.5" /> : <MoreHorizontalIcon className="size-3.5" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
        {actions.map((action) => (
          <DropdownMenuItem
            key={action.id}
            variant={action.destructive ? "destructive" : "default"}
            className={cn(touch && "min-h-11")}
            onSelect={() => onRun(action)}
            data-testid={`${testId}-${action.id}`}
          >
            {action.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
