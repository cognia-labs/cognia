import { definePlugin, definePluginManifest, type PluginContext } from "@cognia/plugin-sdk"
import manifestJson from "../plugin.json"

export interface FormatOptions {
  uppercase?: boolean
}

export function formatText(input: string, options?: FormatOptions): string {
  const trimmed = input.trim()
  return options?.uppercase ? trimmed.toUpperCase() : trimmed
}

export const manifest = definePluginManifest(manifestJson)

export default definePlugin({
  manifest,
  activate(ctx: PluginContext) {
    ctx.events.ipc?.expose({
      formatText: (input: unknown, options?: unknown) =>
        formatText(String(input), options as FormatOptions | undefined),
    })
  },
})
