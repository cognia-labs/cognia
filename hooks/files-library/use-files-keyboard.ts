"use client"

/**
 * Wire the Files list's keyboard commands (`resolveFilesKey`) to the page
 * (ADR-0223). The handler goes on the list container, so the keys act only
 * while focus is inside the list — never while typing a search or a name.
 * Arrow keys move focus between items (`data-files-key`) and select the one
 * they land on; Shift extends from the anchor. A key for something the items
 * do not take says so instead, as their menu does.
 */

import { useCallback, type KeyboardEvent } from "react"
import { flushSync } from "react-dom"

import type { FilesActions } from "@/hooks/files-library/use-files-actions"
import { isEditableTarget, resolveFilesKey } from "@/lib/files-library/keyboard"
import {
  capabilitiesFor,
  heldBackOf,
  relocateHeldBack,
  type FilesHeldBack,
  type FilesOps,
} from "@/lib/files-library/ops"
import type { FilesEntry } from "@/lib/files-library/types"
import { useFilesLibraryStore } from "@/stores/files-library"

import type { FilesSelection } from "./use-files-selection"

/** The attribute every item card and row carries. */
export const FILES_ITEM_KEY_ATTR = "data-files-key"

function focusedKey(target: EventTarget | null): string | null {
  if (!target || typeof (target as Element).closest !== "function") return null
  return (
    (target as Element).closest(`[${FILES_ITEM_KEY_ATTR}]`)?.getAttribute(FILES_ITEM_KEY_ATTR) ??
    null
  )
}

export function useFilesKeyboard({
  entries,
  selection,
  trash,
  actions,
  ops,
  onHeldBack,
  ensureRendered,
}: {
  entries: readonly FilesEntry[] | undefined
  selection: FilesSelection
  trash: boolean
  actions: Pick<FilesActions, "trash" | "preview">
  ops: Pick<FilesOps, "capabilities" | "capabilitiesOf">
  /** A key asked for something held back for these items. */
  onHeldBack: (heldBack: FilesHeldBack) => void
  /** Mounts paged-out items synchronously so focus and selection never split. */
  ensureRendered?: (key: string) => void
}) {
  const { order, selected, anchorId, handleClick, selectAll, clear } = selection

  return useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      const store = useFilesLibraryStore.getState()
      const command = resolveFilesKey(
        {
          key: event.key,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
          editable: isEditableTarget(event.target),
        },
        {
          order,
          selected,
          current: focusedKey(event.target) ?? anchorId,
          previewOpen: store.selectedKey !== null,
        }
      )
      if (command.type === "none") return
      event.preventDefault()
      const byKey = (key: string) => entries?.find((entry) => entry.key === key)

      switch (command.type) {
        case "select-all":
          selectAll()
          break
        case "delete": {
          const chosen = command.keys.map(byKey).filter((entry) => entry !== undefined)
          const allowed = capabilitiesFor(ops, { entries: chosen })
          const heldBack = heldBackOf(trash ? allowed.deleteForever : allowed.write)
          if (heldBack) onHeldBack(heldBack)
          else if (trash) store.openDeleteForever(command.keys)
          else {
            void actions.trash(chosen)
            clear()
          }
          break
        }
        case "rename": {
          const entry = byKey(command.key)
          if (trash || !entry) break
          const heldBack = relocateHeldBack(capabilitiesFor(ops, { entries: [entry] }))
          if (heldBack) onHeldBack(heldBack)
          else store.openRename(command.key)
          break
        }
        case "move": {
          const container = event.currentTarget
          const selector = `[${FILES_ITEM_KEY_ATTR}="${CSS.escape(command.key)}"]`
          let node = container.querySelector<HTMLElement>(selector)
          if (!node && ensureRendered) {
            flushSync(() => {
              ensureRendered(command.key)
            })
            node = container.querySelector<HTMLElement>(selector)
          }
          if (!node) break
          handleClick(command.key, { ctrlKey: false, metaKey: false, shiftKey: command.extend })
          const entry = byKey(command.key)
          if (entry && !command.extend) actions.preview(entry)
          node.focus()
          node.scrollIntoView?.({ block: "nearest" })
          break
        }
        case "clear-selection":
          clear()
          break
        case "close-preview":
          store.select(null)
          break
      }
    },
    [
      order,
      selected,
      anchorId,
      handleClick,
      selectAll,
      clear,
      entries,
      trash,
      actions,
      ops,
      onHeldBack,
      ensureRendered,
    ]
  )
}
