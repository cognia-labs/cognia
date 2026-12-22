import {
  definePlugin,
  definePluginManifest,
  type PluginContext,
  type PluginManifest,
} from "@cognia/plugin-sdk"
import manifestJson from "../plugin.json"
import { setActiveMeetingState } from "./active"
import {
  checkMeetingHealth,
  feishuMeetingsIntegration,
  fetchPage,
  inspectActive,
  join,
  leave,
  sendReaction,
  sendText,
} from "./integration"
import { MeetingRuntime } from "./runtime"
import { handleMeetingCommand, registerMeetingToolsAndActions } from "./tools"

export {
  checkMeetingHealth,
  feishuMeetingsIntegration,
  fetchPage,
  inspectActive,
  join,
  leave,
  sendReaction,
  sendText,
}
export { MeetingsView } from "./ui/meetings-view"

export const manifest = definePluginManifest({
  ...(manifestJson as unknown as PluginManifest),
  integrations: [feishuMeetingsIntegration],
})

export default definePlugin({
  manifest,
  activate: async (context: PluginContext) => {
    const runtime = new MeetingRuntime(context)
    setActiveMeetingState(context, runtime)

    const disposeTools = registerMeetingToolsAndActions(context, runtime)
    context.lifecycle.onDispose(disposeTools, "cognia-meetings:tools")

    if (context.auth?.connections?.onDidChange) {
      const disposeAuthWatch = context.auth.connections.onDidChange((event) => {
        void runtime.handleConnectionChanges(event)
      })
      context.lifecycle.onDispose(disposeAuthWatch, "cognia-meetings:auth-watch")
    }

    context.lifecycle.onDispose(
      context.scheduler.registerHandler("maintainMeetings", async () => {
        const result = await runtime.runMaintenance()
        return {
          success: true,
          output: result,
        }
      }),
      "cognia-meetings:maintenance-handler"
    )

    context.lifecycle.onDispose(async () => {
      setActiveMeetingState(null, null)
      await runtime.dispose()
    }, "cognia-meetings:runtime")

    // The Host registers the integration after activate, before enable/resume.
    const recover = () => runtime.recoverOnStart()
    return {
      onEnable: recover,
      onResume: recover,
      onCommand: (command, args) => handleMeetingCommand(context, command, args),
    }
  },
  deactivate: async () => {
    setActiveMeetingState(null, null)
  },
})
