/**
 * The host's side of the contract's dispatch seam
 * (`@cognia/plugin-contract/lib/plugin/core/plugin-host-dispatch`).
 *
 * Every target stays a lazy import, as it was when the registries lived in
 * the host: the slash registry and the shortcut bridge pull in large parts of
 * the app, and the plugin store imports this module while it is created.
 */

import {
  installPluginHostDispatch,
  type PluginHostDispatch,
} from "@cognia/plugin-contract/lib/plugin/core/plugin-host-dispatch"

export const hostPluginDispatch: PluginHostDispatch = {
  async dispatchSlashCommand(line, ctx, selection) {
    const { dispatchSlashCommand } = await import("@/lib/slash-commands/registry")
    return selection ? dispatchSlashCommand(line, ctx, selection) : dispatchSlashCommand(line, ctx)
  },
  async findManifestCommand(pluginId, commandId) {
    const { usePluginStore } = await import("@/stores/plugin-runtime")
    const command = usePluginStore
      .getState()
      .plugins[pluginId]?.commands?.find((candidate) => candidate.id === commandId)
    if (!command) return undefined
    return {
      id: command.id,
      async execute(invocation) {
        if (invocation?.surface !== "selection") return void (await command.execute())
        // Only the owner may see the selection, so no other plugin is asked.
        const { getPluginLifecycleHooks } = await import("@/lib/plugin/messaging/hooks-system")
        const answer = await getPluginLifecycleHooks().invokePluginCommand(
          pluginId,
          command.id.slice(pluginId.length + 1),
          [],
          { quickAction: invocation }
        )
        if (!answer) throw new Error(`${command.id} did not handle the selection`)
        return answer
      },
    }
  },
  async bindPluginShortcut(request) {
    const { bindPluginShortcut } = await import("@/lib/plugin/shortcuts/plugin-shortcut-bridge")
    return bindPluginShortcut(request)
  },
}

/** Install the host dispatcher into the contract registries. Idempotent. */
export function installHostPluginDispatch(): void {
  installPluginHostDispatch(hostPluginDispatch)
}
