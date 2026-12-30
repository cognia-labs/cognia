// Adapter: project plugin-contributed slash commands (registered in the unified
// `registry.ts` as `SlashCommandDefinition`) into the `SlashCommand` shape the
// chat composer's `/` picker + submit pipeline understand.
//
// Why an adapter: the two handler signatures are incompatible. The registry's
// handler is `(args, ctx?) => Promise<{message?}>`; the composer's is
// `(ctx: SlashContext) => void` whose output is surfaced via
// `ctx.pushSystemMessage`. We wrap the registry handler so picking/running a
// plugin command in the composer runs it through `dispatchSlashCommand` (which
// preserves lazy `onCommand:<id>` plugin activation) and pushes any returned
// message into the chat.

import { capturePluginRuntimeOwner } from "@/lib/plugin/security/account-runtime-gate"
import type { SlashCommand, SlashContext } from "./builtin"
import { projectPluginSlashTokens } from "./manifest"
import {
  dispatchSlashCommand,
  listRoutablePluginCommands,
  withDirectSlashInvocation,
  type LazySlashCommand,
  type SlashCommandContext,
  type SlashCommandDefinition,
} from "./registry"

export { slashCommandToken } from "./manifest"

export type PluginSlashCommand = SlashCommand & { commandId: string }
export type PluginCommandDescriptor = Omit<SlashCommandDefinition, "handler"> &
  Pick<LazySlashCommand, "i18n">

/** No registry handler ran. The composer must retain this action for retry. */
export type PluginSlashContext = SlashContext & { onUnavailable?: () => void }

/**
 * The character bound to a session, or `undefined`.
 *
 * Read from Dexie rather than a store: `SlashContext` carries only the session
 * id, and the character binding lives on the session row. A plugin that
 * personalizes its answer (or bills a character's model) needs it, and reading
 * the authoritative row avoids depending on which surface happens to have
 * hydrated a mirror.
 */
async function resolveCharacterId(sessionId: string | null): Promise<string | undefined> {
  if (!sessionId) return undefined
  try {
    const { getSession } = await import("@/lib/db/sessions")
    const session = await getSession(sessionId)
    return session?.characterId ?? undefined
  } catch {
    // No Dexie on this host (tests, headless) — the id is optional.
    return undefined
  }
}

/** Build the composer-side action handler for one plugin command def. */
function makePluginHandler(
  def: Pick<SlashCommandDefinition, "id" | "pluginId">
): (ctx: PluginSlashContext) => Promise<void> {
  return async (ctx) => {
    const owner = capturePluginRuntimeOwner()
    try {
      const signal = ctx.signal ? AbortSignal.any([owner.signal, ctx.signal]) : owner.signal
      if (signal.aborted) return
      const line = `/${def.id}${ctx.args ? ` ${ctx.args}` : ""}`
      const characterId = await resolveCharacterId(ctx.activeSessionId)
      if (signal.aborted) return
      const context: SlashCommandContext = {
        sessionId: ctx.activeSessionId ?? undefined,
        ...(characterId ? { characterId } : {}),
        signal,
        ...(ctx?.reportProgress ? { reportProgress: ctx.reportProgress } : {}),
      }
      // The person picked this command in the composer: their own act.
      const res = await withDirectSlashInvocation(context, def.id, () =>
        dispatchSlashCommand(line, context, undefined, { expectedPluginId: def.pluginId })
      )
      if (signal.aborted) return
      if (res === null) return ctx.onUnavailable?.()
      const draft = res.payload?.composerText
      if (def.id === "cognia-ocr.ocr" && typeof draft === "string" && ctx.insertIntoDraft?.(draft))
        return
      if (res.message) ctx.pushSystemMessage(res.message)
    } finally {
      owner.dispose()
    }
  }
}

/**
 * Map plugin-source registry definitions to composer `SlashCommand`s. ONLY
 * `source === "plugin"` entries are mapped — builtins self-seed into the
 * registry (`seedBuiltinSlashCommands`) and are already present in the
 * composer via `BUILTIN_SLASH_COMMANDS`, so including them would duplicate
 * every builtin.
 *
 * `describe` lets a caller that knows the UI language resolve a command's
 * `descriptionKey` from the owning plugin's bundle (the composer's hook does).
 * Without it, or when it returns nothing, the declared `description` shows.
 */
export function pluginSlashCommandsToSlashCommands(
  defs: readonly (SlashCommandDefinition | LazySlashCommand)[],
  describe?: (def: PluginCommandDescriptor) => string | undefined
): PluginSlashCommand[] {
  return projectPluginSlashTokens(defs).map(({ def, name }) => ({
    name,
    commandId: def.id,
    description: describe?.(def) || def.description || "",
    scope: "plugin" as const,
    category: def.category ?? "plugins",
    argumentHint: def.shortcut ?? undefined,
    handler: makePluginHandler(def),
  }))
}

/** Both a picker token and its canonical id name the same action. */
export function indexPluginSlashCommands(
  commands: readonly PluginSlashCommand[],
  isAside: boolean
): Map<string, SlashCommand> {
  const index = new Map<string, SlashCommand>()
  for (const command of commands) {
    if (isAside && ["btw", "side"].includes(command.name)) continue
    index.set(command.name, command)
    index.set(command.commandId, command)
  }
  return index
}

/** Convenience snapshot for non-reactive callers (tests, submit-time map). */
export function getPluginSlashCommands(
  describe?: (def: PluginCommandDescriptor) => string | undefined
): PluginSlashCommand[] {
  return pluginSlashCommandsToSlashCommands(listRoutablePluginCommands(), describe)
}
