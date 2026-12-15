/**
 * `/mascot` — the terminal mascot (the little creature above the footer).
 *
 *   /mascot                 open the style picker (reuses the select overlay)
 *   /mascot on | off        show / hide the mascot
 *   /mascot style <name>    pick a style (clawd | cat | robot) — also re-enables
 *
 * Pure handler: it returns a `mascot` effect the App persists (to config.json)
 * and live-applies via the reducer. The picker re-dispatches `/mascot style <id>`
 * through the generic select overlay — no bespoke wiring (mirrors `/statusbar`).
 */
import { MASCOT_STYLES, type MascotStyle } from "../../config/schema"
import { createEnumPickerHandler } from "./command-builders"
import type { CommandContext, CommandDescriptor, CommandEffect } from "./types"

const handleStyle = createEnumPickerHandler<MascotStyle>({
  modes: MASCOT_STYLES,
  title: "Mascot style",
  noun: "mascot style",
  onSelectCommand: "mascot style",
  getCurrent: (ctx) => ctx.config.mascot?.style ?? "clawd",
  selectCurrentIndex: false,
  // Picking a style implies wanting the mascot on.
  effect: (style) => ({ kind: "mascot", patch: { style, enabled: true } }),
})

function handle(ctx: CommandContext): CommandEffect {
  const args = ctx.args.trim()
  if (!args) return handleStyle(ctx)

  const [verb, ...rest] = args.split(/\s+/)
  const value = rest.join(" ").trim()
  switch (verb.toLowerCase()) {
    case "on":
      return { kind: "mascot", patch: { enabled: true } }
    case "off":
      return { kind: "mascot", patch: { enabled: false } }
    case "style":
      return value
        ? handleStyle({ ...ctx, args: value })
        : {
            kind: "notice",
            message: `Unknown mascot style "${value}" — choose: ${MASCOT_STYLES.join(", ")}`,
          }
    default:
      return {
        kind: "notice",
        message: `Usage: /mascot [on | off | style <${MASCOT_STYLES.join(" | ")}>]`,
      }
  }
}

export const mascotCommand: CommandDescriptor = {
  name: "mascot",
  description: "toggle / style the terminal mascot",
  category: "config",
  argumentHint: "[on | off | style <name>]",
  handler: handle,
}
