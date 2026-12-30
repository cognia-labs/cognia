import type { PluginManifestCommandDef } from "@cognia/plugin-contract/types/plugin/index"
import type { SlashCommandDefinition } from "@cognia/plugin-contract/lib/slash-commands/registry"

export type ManifestSlashCommand = Omit<SlashCommandDefinition, "handler"> & {
  source: "plugin"
  pluginId: string
}

export function slashCommandToken(def: Pick<SlashCommandDefinition, "id" | "name">): string {
  const declared = def.name?.trim().replace(/^\/+/, "") ?? ""
  return declared.length > 0 && !/\s/.test(declared) ? declared : def.id
}

/** The first declaration owns a friendly token. Exact ids always remain routable. */
export function projectPluginSlashTokens<
  T extends Pick<SlashCommandDefinition, "id" | "name" | "source">,
>(defs: readonly T[], reservedIds: readonly string[] = []) {
  const plugins = defs.filter((def) => def.source === "plugin")
  const taken = new Set([...reservedIds, ...plugins.map((def) => def.id)])
  return plugins.map((def) => {
    const preferred = slashCommandToken(def)
    const name = taken.has(preferred) ? def.id : preferred
    taken.add(name)
    return { def, name }
  })
}

export function manifestSlashCommands(
  pluginId: string,
  command: PluginManifestCommandDef
): ManifestSlashCommand[] {
  const canonical: ManifestSlashCommand = {
    id: `${pluginId}.${command.id}`,
    name: command.name,
    description: command.description || command.name,
    ...(command.descriptionKey ? { descriptionKey: command.descriptionKey } : {}),
    source: "plugin",
    pluginId,
  }
  const aliases = new Set(
    command.aliases?.map((alias) => alias.trim().replace(/^\/+/, "").toLowerCase())
  )
  aliases.delete("")
  aliases.delete(command.id.toLowerCase())
  return [
    canonical,
    ...Array.from(aliases, (name) => ({ ...canonical, id: `${canonical.id}#alias:${name}`, name })),
  ]
}

export function commandNames(localId: string, commands: ManifestSlashCommand[]): string[] {
  return [localId, ...commands.flatMap((command) => [command.id, slashCommandToken(command)])]
}
