"use client"

/**
 * The split send control beside Stop while a turn runs (audit F05).
 *
 * The main half sends with the person's default intent and says which one it
 * is; the ▾ half opens the other ways to send this message: steer the running
 * turn, queue it as its own next turn, or stop the turn and send now. Enter
 * takes the main half's intent and ⌥/Alt+Enter the other (the composer's key
 * handler), and the menu names both keys. When the running turn is known to
 * take no live input, Steer stays in the menu, disabled, with the reason, and
 * the main half queues.
 *
 * On a touch shell the ▾ is its own 44px target and the main half shows the
 * intent's icon only; the label stays its accessible name.
 */

import { useTranslations } from "next-intl"
import { ChevronDownIcon, CornerDownRightIcon, ListEndIcon, SquareIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Spinner } from "@/components/ui/spinner"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { composerSendKeys, formatKeyCombo } from "@/lib/chat/composer-send-keys"
import type { FollowUpChoice, FollowUpIntent } from "@/lib/chat/follow-up-intent"
import { usesAppleModifierGlyphs } from "@/lib/platform/os"
import { cn } from "@/lib/utils"

import type { FollowUpButtonState } from "./send-button-mode"

export interface FollowUpSendButtonProps {
  state: FollowUpButtonState
  choice: FollowUpChoice
  onSend: (intent: FollowUpIntent) => void
  /** Stop the running turn and send now; the item is left out when absent. */
  onStopAndSend?: () => void
  /** Accessible name while busy: preparing attachments, or sending. */
  busyLabel: string
  /** The cluster's shape (size and corners), shared with Stop. */
  buttonClass: string
  isMobile: boolean
  /**
   * Whether Enter sends (`composerBehavior.sendOnEnter`), for the keys each
   * menu item names. The paired-device composer always sends on Enter.
   */
  sendOnEnter: boolean
}

const INTENT_ICON = { steer: CornerDownRightIcon, queue: ListEndIcon } as const

export function FollowUpSendButton({
  state,
  choice,
  onSend,
  onStopAndSend,
  busyLabel,
  buttonClass,
  isMobile,
  sendOnEnter,
}: FollowUpSendButtonProps) {
  const t = useTranslations("chat.composer.followUp")
  const appleGlyphs = usesAppleModifierGlyphs()
  const sendKeys = composerSendKeys({ sendOnEnter, appleGlyphs }).send
  const primaryKeys = formatKeyCombo(sendKeys)
  const alternateKeys = formatKeyCombo([appleGlyphs ? "⌥" : "Alt", ...sendKeys])
  const keysOf = (intent: FollowUpIntent): string | null =>
    intent === choice.primary ? primaryKeys : intent === choice.alternate ? alternateKeys : null

  const label = (intent: FollowUpIntent) => (intent === "steer" ? t("steerLabel") : t("queueLabel"))
  const PrimaryIcon = INTENT_ICON[choice.primary]
  const steerBlocked = choice.steerBlock !== null

  return (
    <ButtonGroup aria-label={t("groupAria")} data-testid="composer-follow-up-group">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label={state.busy ? busyLabel : label(choice.primary)}
            className={cn(
              buttonClass,
              // The intent is spelled out on a pointer shell; a phone keeps the
              // round button and shows the icon.
              !isMobile && "w-auto gap-1.5 px-3 text-xs",
              "rounded-e-none"
            )}
            data-testid="composer-send-follow-up"
            data-intent={choice.primary}
            disabled={state.disabled}
            onClick={() => onSend(choice.primary)}
            size="icon"
            type="button"
            variant="secondary"
          >
            {state.busy ? (
              <Spinner className="size-4" />
            ) : (
              <PrimaryIcon aria-hidden className="size-4" />
            )}
            {!isMobile && !state.busy ? (
              <span>{choice.primary === "steer" ? t("steer") : t("queue")}</span>
            ) : null}
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          {choice.primary === "steer" ? t("steerHint") : t("queueHint")}
          <span className="ms-1.5 opacity-70">{primaryKeys}</span>
        </TooltipContent>
      </Tooltip>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={t("menuAria")}
            className={cn(
              buttonClass,
              // Narrow on a pointer shell; a full 44px target on touch.
              isMobile ? "touch-target" : "w-6 px-0",
              "rounded-s-none border-s border-background/40"
            )}
            data-testid="composer-follow-up-menu"
            disabled={state.busy}
            size="icon"
            type="button"
            variant="secondary"
          >
            <ChevronDownIcon aria-hidden className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" side="top" className="w-72">
          <DropdownMenuItem
            data-testid="composer-follow-up-steer"
            disabled={steerBlocked || state.disabled}
            onSelect={() => onSend("steer")}
            className="items-start"
          >
            <CornerDownRightIcon aria-hidden className="mt-0.5" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span>{t("steerLabel")}</span>
              <span className="text-xs text-muted-foreground">
                {choice.steerBlock ? t(`blocked.${choice.steerBlock}`) : t("steerHint")}
              </span>
            </span>
            {!steerBlocked && keysOf("steer") ? (
              <DropdownMenuShortcut>{keysOf("steer")}</DropdownMenuShortcut>
            ) : null}
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="composer-follow-up-queue"
            disabled={state.disabled}
            onSelect={() => onSend("queue")}
            className="items-start"
          >
            <ListEndIcon aria-hidden className="mt-0.5" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span>{t("queueLabel")}</span>
              <span className="text-xs text-muted-foreground">{t("queueHint")}</span>
            </span>
            {keysOf("queue") ? (
              <DropdownMenuShortcut>{keysOf("queue")}</DropdownMenuShortcut>
            ) : null}
          </DropdownMenuItem>
          {onStopAndSend ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-testid="composer-follow-up-stop-send"
                disabled={state.disabled}
                onSelect={() => onStopAndSend()}
                className="items-start"
              >
                <SquareIcon aria-hidden className="mt-0.5" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span>{t("stopAndSend")}</span>
                  <span className="text-xs text-muted-foreground">{t("stopAndSendHint")}</span>
                </span>
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  )
}
