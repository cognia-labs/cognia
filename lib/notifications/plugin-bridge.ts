import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
// Plugin → Notification Center bridge (ADR-0042). Wires the previously-dangling
// `setToastDispatcher` so plugin notifications become first-class, persistent
// center entries (with history) instead of ephemeral in-memory toasts. The
// plugin action closure is registered as a serializable command so it survives
// persistence and still fires from the center row / toast button.

import { toast } from "sonner"
import * as personalSinkHost from "@/lib/execution/personal-sink"
import {
  PLUGIN_NOTIFICATION_ACTION_COMMAND,
  dispatchPluginNotificationAction,
  setToastDismissDispatcher,
  setToastDispatcher,
} from "@/lib/plugin/api/notification-api"
import { useNotificationStore } from "@/stores/notifications/notification-store"
import type { NotificationAction, NotificationLevel } from "@/types/notifications"
import { registerNotificationCommand } from "./action-registry"
import { notify } from "./runtime"

const TYPE_TO_LEVEL: Record<"info" | "success" | "warning" | "error", NotificationLevel> = {
  info: "info",
  success: "success",
  warning: "warning",
  error: "error",
}

const sessionClosureFallbacks = new Map<string, () => void>()

let installed = false

/** Install the plugin notification bridge once (idempotent). */
export function installPluginNotificationBridge(): void {
  if (installed) return
  installed = true

  // Register ONE static serializable command key at boot so persisted plugin
  // notification actions in Dexie remain executable across app restarts as soon
  // as the owning plugin re-registers `api.onAction(...)` (N10).
  registerNotificationCommand(PLUGIN_NOTIFICATION_ACTION_COMMAND, ({ args }) => {
    const pluginId = typeof args?.pluginId === "string" ? args.pluginId : undefined
    const pluginNotificationId =
      typeof args?.pluginNotificationId === "string" ? args.pluginNotificationId : undefined
    const action = typeof args?.action === "string" ? args.action : undefined
    if (pluginId && pluginNotificationId && action) {
      if (dispatchPluginNotificationAction(pluginId, pluginNotificationId, action)) {
        return
      }
    }
    const fallbackKey =
      pluginNotificationId && typeof args?.actionIndex === "number"
        ? `${pluginNotificationId}:${args.actionIndex}`
        : undefined
    const fallback = fallbackKey ? sessionClosureFallbacks.get(fallbackKey) : undefined
    if (fallback) {
      fallback()
      return
    }
    throw new Error(
      pluginId
        ? `Plugin "${pluginId}" has no active notification action handler`
        : "Plugin notification action arguments are incomplete"
    )
  })

  setToastDismissDispatcher((id) => {
    toast.dismiss(id)
    const store = useNotificationStore.getState?.()
    const matching = store?.items?.filter((item) => item.dedupeKey === id || item.id === id) ?? []
    if (matching.length > 0) {
      store.evict?.(matching.map((item) => item.id))
    }
  })

  setToastDispatcher(
    ({
      id,
      pluginId,
      title,
      message,
      type,
      duration,
      progress,
      persistent,
      operation,
      action,
      actions: rawActions,
    }) => {
      // Progress & in-place updates refresh the live Sonner toast by stable `id`
      // so users see progress bars and updates immediately without spawning
      // duplicate Notification Center rows on every tick.
      if (progress !== undefined || operation === "update") {
        const label =
          progress !== undefined && type === "info" ? `${title} (${Math.round(progress)}%)` : title
        const opts = {
          id,
          description: message,
          duration: persistent ? Infinity : (duration ?? 5000),
        }
        if (type === "success") toast.success(label, opts)
        else if (type === "error") toast.error(label, opts)
        else if (type === "warning") toast.warning(label, opts)
        else if (progress !== undefined && progress < 100) toast.loading(label, opts)
        else toast.info(label, opts)
        if (operation === "update") return
      }

      let actions: NotificationAction[] | undefined
      if (rawActions && rawActions.length > 0) {
        if (action) sessionClosureFallbacks.set(`${id}:0`, () => action.onClick())
        actions = rawActions.map((item, idx) => ({
          id: String(idx),
          label: item.label,
          command: PLUGIN_NOTIFICATION_ACTION_COMMAND,
          args: {
            pluginId,
            pluginNotificationId: id,
            action: item.action,
            actionIndex: idx,
          },
        }))
      } else if (action) {
        sessionClosureFallbacks.set(`${id}:0`, () => action.onClick())
        actions = [
          {
            id: "0",
            label: action.label,
            command: PLUGIN_NOTIFICATION_ACTION_COMMAND,
            args: {
              pluginId,
              pluginNotificationId: id,
              actionIndex: 0,
            },
          },
        ]
      }
      void notify(
        {
          source: "plugin",
          pluginId,
          level: TYPE_TO_LEVEL[type],
          title,
          body: message,
          ttlMs: duration,
          actions,
          dedupeKey: id,
          groupKey: pluginId,
          sourceRef: { kind: "plugin", id: pluginId },
        },
        {
          personalContext: personalSinkHost.personalSinkContextForRun(
            pluginExecutionContext(pluginId) ?? {},
            "plugin invocation unavailable"
          ),
        }
      )
    }
  )
}

/** Test-only: allow re-installation. */
export function __resetPluginBridgeForTesting(): void {
  installed = false
  setToastDismissDispatcher(null)
  sessionClosureFallbacks.clear()
}
