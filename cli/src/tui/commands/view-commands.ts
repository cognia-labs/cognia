/**
 * Slash-command descriptor for the file viewer (`/view <path>`). Pure handler —
 * emits a `runtime` effect the App routes to the view controller, which reads the
 * file and opens the scrollable document viewer.
 */
import { createCliTranslator } from "../i18n"
import type { ContentPartCell } from "../state/types"
import { openContentPartEffect } from "./command-builders"
import { rt } from "./runtime-handler"
import type { CommandDescriptor } from "./types"

const openFile = rt("view", "open")

export const VIEW_COMMANDS: CommandDescriptor[] = [
  {
    name: "view",
    aliases: ["cat"],
    description: "open a file in the scrollable viewer (markdown or highlighted text)",
    category: "system",
    argumentHint: "<path>",
    handler: (ctx) => {
      const t = createCliTranslator(ctx.config.locale, "cliUiCommands")
      const target = ctx.args.trim()
      if (!target)
        return {
          kind: "openForm",
          form: {
            title: t("viewForm"),
            commandName: "view",
            specs: [
              {
                name: "path",
                label: t("viewPath"),
                type: "string",
                required: true,
                style: "positional",
              },
            ],
          },
        }
      const cell = ctx.state.cells.find(
        (candidate): candidate is ContentPartCell =>
          candidate.kind === "content-part" && candidate.partId === target
      )
      if (!cell) return openFile(ctx)
      return openContentPartEffect(target, cell, ctx.config.locale)
    },
  },
]
