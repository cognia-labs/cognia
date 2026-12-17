"use client"

/**
 * A welcome notice's action (ADR-0270, amendment A1/A2), in the two forms the
 * welcome draws it:
 *
 * - `WelcomeNoticeActionMenu` wraps a trigger — the strip's button or the
 *   model chip. A `run` action fires on click; a `choices` action opens a menu
 *   of its choices, each with its icon, title and one line of description.
 * - `WelcomeNoticeChoiceCards` lays a `choices` action out as cards under the
 *   notice's title, for a notice placed on the starter row.
 *
 * The notice is data from its source; nothing here knows what it is about.
 */

import type { ReactElement } from "react"
import { Slot } from "radix-ui"

import { Surface } from "@/components/surface/surface"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { WelcomeNotice, WelcomeNoticeAction } from "@/lib/chat/welcome-notice"
import { cn } from "@/lib/utils"

export interface WelcomeNoticeActionMenuProps {
  action: WelcomeNoticeAction
  /** The control that triggers the action; it receives the click or the menu's trigger props. */
  children: ReactElement
  align?: "start" | "center" | "end"
  side?: "top" | "bottom"
}

export function WelcomeNoticeActionMenu({
  action,
  children,
  align = "end",
  side = "bottom",
}: WelcomeNoticeActionMenuProps) {
  if (action.kind === "run") {
    return <Slot.Root onClick={action.onSelect}>{children}</Slot.Root>
  }
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        side={side}
        className="w-80 p-1.5"
        data-testid="welcome-notice-choices"
      >
        <DropdownMenuLabel className="px-2 pb-1 text-xs font-medium text-muted-foreground">
          {action.heading}
        </DropdownMenuLabel>
        {action.choices.map(({ id, icon: Icon, title, description, onSelect }) => (
          <DropdownMenuItem
            key={id}
            onSelect={onSelect}
            className="items-start gap-2.5 rounded-md px-2 py-2"
            data-testid={`welcome-notice-choice-${id}`}
          >
            <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium text-foreground">{title}</span>
              <span className="text-xs text-pretty text-muted-foreground">{description}</span>
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export interface WelcomeNoticeChoiceCardsProps {
  notice: WelcomeNotice
  className?: string
}

/**
 * The starter row's form: the notice's title as the row's heading and its
 * choices as cards. Draws nothing for a notice without a `choices` action.
 */
export function WelcomeNoticeChoiceCards({ notice, className }: WelcomeNoticeChoiceCardsProps) {
  const action = notice.action
  if (action?.kind !== "choices") return null
  return (
    <section
      className={cn("@container w-full", className)}
      aria-label={notice.title}
      data-testid="welcome-notice-cards"
    >
      <h3 className="mb-2 text-center text-xs font-medium text-muted-foreground">{notice.title}</h3>
      {/* One column per choice on a wide row (two on a shell without
          subscriptions, three with), stacked on a narrow one. */}
      <div className="grid grid-cols-1 gap-2 @lg:auto-cols-fr @lg:grid-flow-col @lg:grid-cols-none">
        {action.choices.map(({ id, icon: Icon, title, description, onSelect }) => (
          <Surface key={id} asChild layer="raised" radius="panel" elevation={0}>
            <button
              type="button"
              onClick={onSelect}
              className={cn(
                "grid grid-cols-[1rem_1fr] items-start gap-x-2.5 gap-y-0.5 border border-border/70 px-3 py-2.5 text-left",
                "transition-colors duration-150 hover:border-border hover:bg-accent/30",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              )}
              data-testid={`welcome-notice-card-${id}`}
            >
              <Icon className="mt-0.5 size-4 text-muted-foreground" aria-hidden />
              <span className="text-sm font-medium text-foreground">{title}</span>
              <span className="col-start-2 text-xs text-pretty text-muted-foreground">
                {description}
              </span>
            </button>
          </Surface>
        ))}
      </div>
    </section>
  )
}
