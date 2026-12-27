/**
 * Selection toolbar action ordering, slot partitioning, and plugin eligibility checks.
 */

import type {
  PluginSelectionActionSpec,
  PluginSelectionContentType,
  PluginSelectionOrigin,
} from "@cognia/plugin-contract/types/plugin/index"
import type { SelectionActionLayout } from "./preferences"

/** A plugin action as the toolbar window sees it. */
export interface SelectionHostActionDescriptor extends PluginSelectionActionSpec {
  /** The registry's full id, `<plugin>:<action>`. */
  id: string
  title: string
  /** The plugin's name. */
  attribution: string
  icon?: string
  accelerator?: string
}

/** Action IDs partitioned into toolbar buttons and the More menu. */
export interface SelectionActionSlots {
  primaryIds: string[]
  /** Empty when everything fits, and then no More button is needed. */
  overflowIds: string[]
}

/** Everything the row has room for, counting the More button when it is needed. */
export const SELECTION_ROW_SLOTS = 6
/** How many pinned actions are sure to be in the row next to Copy and More. */
export const SELECTION_PIN_CAPACITY = SELECTION_ROW_SLOTS - 2

export interface SelectionSlotCandidate {
  id: string
  /** Lower stays in the row longer when the user has not ordered the actions. */
  priority: number
  /** Offered because of what was selected, so it outranks the everyday actions. */
  contextual?: boolean
}

/** Whether an action runs at all. Turning one off covers its buttons, submenu and shortcuts. */
export function isSelectionActionEnabled(layout: SelectionActionLayout, id: string): boolean {
  return id === "copy" || !layout.hidden.includes(id)
}

/**
 * Split every available action between the row and More.
 *
 * Nothing available is dropped: what does not fit goes to More. Copy keeps the
 * first slot, then come the user's pins, what this selection calls for, and the
 * rest by the user's order. The row itself is drawn in the user's order.
 */
export function resolveSelectionActionSlots(input: {
  /** In default display order. */
  actions: readonly SelectionSlotCandidate[]
  layout: SelectionActionLayout
}): SelectionActionSlots {
  const { layout } = input
  const available = new Map<string, SelectionSlotCandidate>()
  for (const action of input.actions) {
    if (isSelectionActionEnabled(layout, action.id)) available.set(action.id, action)
  }

  const userOrder = new Map(layout.ordered.map((id, index) => [id, index]))
  const display = [
    ...new Set([
      ...(available.has("copy") ? ["copy"] : []),
      ...layout.ordered.filter((id) => available.has(id)),
      ...available.keys(),
    ]),
  ]
  if (display.length <= SELECTION_ROW_SLOTS) return { primaryIds: display, overflowIds: [] }

  const pinOrder = new Map(layout.pinned.map((id, index) => [id, index]))
  const rank = (id: string): [tier: number, within: number] => {
    const pin = pinOrder.get(id)
    const ordered = userOrder.get(id)
    const { contextual, priority } = available.get(id)!
    if (id === "copy") return [0, 0]
    if (pin !== undefined) return [1, ordered ?? layout.ordered.length + pin]
    if (contextual) return [2, priority]
    return ordered === undefined ? [4, priority] : [3, ordered]
  }
  const kept = new Set(
    display
      .map((id) => ({ id, rank: rank(id) }))
      .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1])
      .slice(0, SELECTION_ROW_SLOTS - 1)
      .map(({ id }) => id)
  )
  return {
    primaryIds: display.filter((id) => kept.has(id)),
    overflowIds: display.filter((id) => !kept.has(id)),
  }
}

/** Checks whether a plugin selection action matches the current selection origin, types, and length. */
export function pluginActionIsEligible(
  action: SelectionHostActionDescriptor,
  input: {
    origin: PluginSelectionOrigin
    contentTypes: readonly PluginSelectionContentType[]
    chars: number
  }
): boolean {
  if (action.origins?.length && !action.origins.includes(input.origin)) return false
  if (
    action.contentTypes?.length &&
    !action.contentTypes.some((type) => input.contentTypes.includes(type))
  ) {
    return false
  }
  return action.maxChars === undefined || input.chars <= action.maxChars
}
