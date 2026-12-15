/**
 * `/select` — switch the in-app drag-to-select model.
 *
 *   /select               open the picker (reuses the select overlay)
 *   /select off           no in-app selection (the historic input path)
 *   /select manual        drag paints a highlight; the copy chord takes it
 *   /select auto-copy     the drag copies itself the moment it ends
 *
 * Pure handler: it returns a `selection` effect the App persists (to config.json)
 * and live-applies — re-issuing the mouse escapes so button-event tracking turns
 * on/off with the feature. The picker re-dispatches `/select <mode>` through the
 * generic select overlay (mirrors `/mouse` and `/layout`), so there is no bespoke
 * overlay wiring. Only meaningful in the fullscreen layout with the `scroll`
 * mouse model; harmless otherwise (the notice says so).
 */
import { DEFAULT_SELECTION_MODE, SELECTION_MODES, type SelectionMode } from "../../config/schema"
import { createEnumPickerHandler, enumCompleteArg } from "./command-builders"
import type { CommandDescriptor } from "./types"

/** One-line description of each mode, shown as the picker hint. */
const MODE_HINTS: Record<SelectionMode, string> = {
  off: "no in-app selection (terminal defaults)",
  manual: "drag to highlight; copy with the copy-selection chord",
  "auto-copy": "drag to highlight and copy on release (划词自动复制)",
}

// `use-apply-effect.ts` automatically switches mouse mode to `"scroll"` when
// enabling in-app selection, so never block it here (P41).
const handle = createEnumPickerHandler<SelectionMode>({
  modes: SELECTION_MODES,
  title: "Text selection",
  noun: "selection mode",
  onSelectCommand: "select",
  getCurrent: (ctx) => ctx.config.selection ?? DEFAULT_SELECTION_MODE,
  hints: MODE_HINTS,
  effect: (mode) => ({ kind: "selection", mode }),
})

export const selectCommand: CommandDescriptor = {
  name: "select",
  description: "in-app drag-to-select: off / manual / auto-copy on release",
  category: "config",
  argumentHint: "[off | manual | auto-copy]",
  completeArg: enumCompleteArg(SELECTION_MODES, MODE_HINTS),
  handler: handle,
}
