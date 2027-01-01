"use client"

/**
 * A single changed-file row: type icon, name, folder and status letter, with a
 * right-click context menu. Click selects the file (opens its diff).
 *
 * The inline actions float over the end of the path while the row is hovered,
 * so a resting row spends no width on buttons nobody is reaching for. Where
 * there is no hover (a finger) they have a place of their own.
 */

import type { KeyboardEvent, ReactNode } from "react"
import { useTranslations } from "next-intl"
import { FolderGitIcon, MinusIcon, PlusIcon, Undo2Icon } from "lucide-react"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { Button } from "@/components/ui/button"
import { FileTypeIcon } from "@/components/shared/file-type-icon"
import { HOVER_REVEAL_GROUP_CLASS } from "@/lib/ui/hover-reveal"
import { cn } from "@/lib/utils"
import type { GitFileChange } from "@cognia/plugin-contract/types/git/index"
import { splitPath, statusDecoration } from "./status-decoration"

export interface ChangeItemProps {
  change: GitFileChange
  selected: boolean
  /** Left out for a row that has nothing to show. */
  onSelect?: () => void
  onStage?: () => void
  onUnstage?: () => void
  onDiscard?: () => void
  onCopyPath?: () => void
  onViewHistory?: () => void
  onViewBlame?: () => void
  onRestore?: () => void
  /** Untracked files only: append the path to the repo-root .gitignore. */
  onAddToGitignore?: () => void
  /** Put the file into a named list, into a new one, or out of all of them. */
  listChoice?: ListChoice
  /** A few words after the folder. */
  detail?: string
  /** Drawn after the row's own actions. */
  menu?: ReactNode
  density?: "compact" | "touch"
}

export interface ListChoice {
  lists: readonly { id: string; name: string }[]
  /** The list it is in. */
  current: string | null
  onMove: (listId: string | null) => void
  onMoveToNew: () => void
}

/** The radio value of being in no list: an id is never empty. */
const NO_LIST = ""

export function ChangeItem({
  change,
  selected,
  onSelect,
  onStage,
  onUnstage,
  onDiscard,
  onCopyPath,
  onViewHistory,
  onViewBlame,
  onRestore,
  onAddToGitignore,
  listChoice,
  detail,
  menu,
  density = "compact",
}: ChangeItemProps) {
  const t = useTranslations("sourceControl")
  const deco = statusDecoration(change.status)
  const { dir, name } = splitPath(change.path)
  // Renames carry the pre-rename path; surface it as "old → new".
  const origName = change.origPath ? splitPath(change.origPath).name : null
  const touch = density === "touch"
  const actionClass = cn("size-6", touch && "size-11")

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          {...(onSelect
            ? {
                role: "button",
                tabIndex: 0,
                onClick: onSelect,
                onKeyDown: (e: KeyboardEvent) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault()
                    onSelect()
                  }
                },
              }
            : {})}
          data-testid={`change-item-${change.path}`}
          className={cn(
            "group relative flex h-7 items-center gap-2 rounded-md px-2 text-[13px] transition-colors",
            touch && "h-auto min-h-11 py-1",
            "hover:bg-accent",
            onSelect && "cursor-pointer",
            selected &&
              "bg-accent before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-primary"
          )}
        >
          {change.submodule ? (
            <FolderGitIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <FileTypeIcon path={change.path} className="size-4 shrink-0" />
          )}
          <span
            className="flex min-w-0 flex-1 items-baseline gap-1.5"
            title={change.origPath ? `${change.origPath} → ${change.path}` : change.path}
          >
            {/* The name is what a row is found by: the folder gives way first. */}
            <span
              className={cn(
                "min-w-0 truncate",
                change.status === "deleted" && "text-muted-foreground line-through"
              )}
            >
              {origName && (
                <span className="text-muted-foreground" data-testid={`orig-${change.path}`}>
                  {origName}
                  {" → "}
                </span>
              )}
              {name}
            </span>
            {dir && (
              <span className="min-w-0 shrink-[100] truncate text-[11px] text-muted-foreground">
                {dir}
              </span>
            )}
            {detail && (
              <span className="min-w-0 shrink-[10] truncate text-[11px] text-muted-foreground">
                {detail}
              </span>
            )}
            {change.submodule && (
              <span
                className="min-w-0 shrink-[10] truncate text-[11px] text-muted-foreground"
                data-testid={`submodule-label-${change.path}`}
              >
                {/* Committed in two different places, so never one word for both. */}
                {[
                  change.submodule.commitChanged ? t("submodules.row.commit") : null,
                  change.submodule.modified || change.submodule.untracked
                    ? t("submodules.row.edited")
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
          </span>

          <span
            className={cn(
              "flex shrink-0 items-center",
              HOVER_REVEAL_GROUP_CLASS,
              touch
                ? "opacity-100"
                : "pointer-fine:absolute pointer-fine:right-7 pointer-fine:rounded-md pointer-fine:bg-accent"
            )}
          >
            {onStage && (
              <Button
                variant="ghost"
                size="icon"
                className={actionClass}
                aria-label={t("actions.stage")}
                title={t("actions.stage")}
                onClick={(e) => {
                  e.stopPropagation()
                  onStage()
                }}
                data-testid={`stage-${change.path}`}
              >
                <PlusIcon className="size-3.5" />
              </Button>
            )}
            {onUnstage && (
              <Button
                variant="ghost"
                size="icon"
                className={actionClass}
                aria-label={t("actions.unstage")}
                title={t("actions.unstage")}
                onClick={(e) => {
                  e.stopPropagation()
                  onUnstage()
                }}
                data-testid={`unstage-${change.path}`}
              >
                <MinusIcon className="size-3.5" />
              </Button>
            )}
            {onDiscard && (
              <Button
                variant="ghost"
                size="icon"
                className={actionClass}
                aria-label={t("actions.discard")}
                title={t("actions.discard")}
                onClick={(e) => {
                  e.stopPropagation()
                  onDiscard()
                }}
                data-testid={`discard-${change.path}`}
              >
                <Undo2Icon className="size-3.5" />
              </Button>
            )}
            {menu}
          </span>

          <span
            className={cn(
              "w-4 shrink-0 text-center font-mono text-[11px] font-medium",
              deco.colorClass
            )}
            title={t(`status.${deco.labelKey}`)}
            aria-label={t(`status.${deco.labelKey}`)}
          >
            {deco.letter}
          </span>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52">
        {onSelect && (
          <ContextMenuItem onSelect={onSelect}>{t("actions.openChanges")}</ContextMenuItem>
        )}
        {onStage && <ContextMenuItem onSelect={onStage}>{t("actions.stage")}</ContextMenuItem>}
        {onUnstage && (
          <ContextMenuItem onSelect={onUnstage}>{t("actions.unstage")}</ContextMenuItem>
        )}
        {onDiscard && (
          <ContextMenuItem onSelect={onDiscard} className="text-destructive">
            {t("actions.discard")}
          </ContextMenuItem>
        )}
        {onRestore && (
          <ContextMenuItem
            // preventDefault: opening an overlay from a closing menu races
            // Radix focus restore (sticky body[pointer-events:none]).
            onSelect={(e) => {
              e.preventDefault()
              onRestore()
            }}
            className="text-destructive"
            data-testid={`restore-${change.path}`}
          >
            {t("actions.restore")}
          </ContextMenuItem>
        )}
        {onAddToGitignore && change.status === "untracked" && (
          <ContextMenuItem onSelect={onAddToGitignore} data-testid={`gitignore-${change.path}`}>
            {t("actions.addToGitignore")}
          </ContextMenuItem>
        )}
        {listChoice && (
          <ContextMenuSub>
            <ContextMenuSubTrigger data-testid={`list-menu-${change.path}`}>
              {t("lists.moveTo")}
            </ContextMenuSubTrigger>
            <ContextMenuSubContent className="max-w-64">
              {listChoice.lists.length > 0 && (
                <>
                  <ContextMenuRadioGroup
                    value={listChoice.current ?? NO_LIST}
                    onValueChange={(id) => listChoice.onMove(id === NO_LIST ? null : id)}
                  >
                    <ContextMenuRadioItem value={NO_LIST}>{t("lists.none")}</ContextMenuRadioItem>
                    {listChoice.lists.map((list) => (
                      <ContextMenuRadioItem key={list.id} value={list.id}>
                        <span className="truncate">{list.name}</span>
                      </ContextMenuRadioItem>
                    ))}
                  </ContextMenuRadioGroup>
                  <ContextMenuSeparator />
                </>
              )}
              <ContextMenuItem
                onSelect={(e) => {
                  e.preventDefault()
                  listChoice.onMoveToNew()
                }}
                data-testid={`list-new-${change.path}`}
              >
                {t("lists.new")}
              </ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
        )}
        <ContextMenuSeparator />
        {onCopyPath && (
          <ContextMenuItem onSelect={onCopyPath}>{t("actions.copyPath")}</ContextMenuItem>
        )}
        {onViewHistory && (
          <ContextMenuItem
            onSelect={(e) => {
              e.preventDefault()
              onViewHistory()
            }}
          >
            {t("actions.viewHistory")}
          </ContextMenuItem>
        )}
        {onViewBlame && (
          <ContextMenuItem
            onSelect={(e) => {
              e.preventDefault()
              onViewBlame()
            }}
            data-testid={`blame-${change.path}`}
          >
            {t("actions.viewBlame")}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}
