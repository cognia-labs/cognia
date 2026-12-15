/**
 * `/output-style` — switch the agent's response mode (Claude Code parity).
 *
 *   /output-style                 open the style picker (reuses the select overlay)
 *   /output-style <name>          set the style (default|concise|explanatory|learning)
 *
 * Pure handler: it returns an `outputStyle` effect the App persists (to
 * config.json), live-applies via the reducer, and re-resolves SendOptions for —
 * the style appends an instruction to the system prompt. Mirrors `/mascot`.
 */
import { OUTPUT_STYLES, type OutputStyle } from "../../config/schema"
import { createEnumPickerHandler } from "./command-builders"
import type { CommandDescriptor } from "./types"

const handle = createEnumPickerHandler<OutputStyle>({
  modes: OUTPUT_STYLES,
  title: "Output style",
  noun: "output style",
  onSelectCommand: "output-style",
  getCurrent: (ctx) => ctx.config.outputStyle ?? "default",
  selectCurrentIndex: false,
  effect: (style) => ({ kind: "outputStyle", style }),
})

export const outputStyleCommand: CommandDescriptor = {
  name: "output-style",
  aliases: ["outputstyle"],
  description: "switch the agent's response mode (concise / explanatory / learning)",
  category: "config",
  argumentHint: "[default | concise | explanatory | learning]",
  handler: handle,
}
