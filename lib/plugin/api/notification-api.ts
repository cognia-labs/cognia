/**
 * Plugin Notification Center API Implementation
 *
 * Provides notification capabilities to plugins.
 */

import type {
  PluginNotificationCenterAPI,
  NotificationOptions,
  Notification,
} from "@cognia/plugin-contract/types/plugin/plugin"
import { nanoid } from "nanoid"
import { createPluginSystemLogger } from "../core/logger"

// Global notification registry
const notifications = new Map<string, Notification>()
const actionHandlers = new Map<string, (id: string, action: string) => void>()

export const PLUGIN_NOTIFICATION_ACTION_COMMAND = "plugin.notification.action"

// Toast dispatcher — injected by the host app (the Notification Center bridge)
// to decouple from UI imports. `id`/`pluginId` let the bridge attribute the
// center record and persist serializable action descriptors that survive restarts.
type ToastDispatcher = (options: {
  id: string
  pluginId: string
  title: string
  message: string
  type: "info" | "success" | "warning" | "error"
  duration?: number
  progress?: number
  persistent?: boolean
  operation?: "create" | "update"
  action?: { label: string; onClick: () => void }
  actions?: Array<{ label: string; action: string }>
}) => void

type ToastDismissDispatcher = (id: string, pluginId: string) => void

let toastDispatcher: ToastDispatcher | null = null
let toastDismissDispatcher: ToastDismissDispatcher | null = null

/**
 * Set the toast dispatcher function. Called by the app's provider layer
 * to connect plugin notifications to the actual toast UI.
 */
export function setToastDispatcher(dispatcher: ToastDispatcher): void {
  toastDispatcher = dispatcher
}

/**
 * Set the dismiss dispatcher so `ctx.notifications.dismiss()` and
 * `dismissAll()` also dismiss the rendered toast / Notification Center entry.
 */
export function setToastDismissDispatcher(dispatcher: ToastDismissDispatcher | null): void {
  toastDismissDispatcher = dispatcher
}

function assertNotificationOwnership(pluginId: string, id: string, op: "update" | "dismiss"): void {
  if (!id.startsWith(`${pluginId}:`)) {
    throw new Error(
      `Plugin "${pluginId}" cannot ${op} notification "${id}" — notification is not owned by this plugin`
    )
  }
}

function dispatchNotificationToast(
  pluginId: string,
  notification: Notification,
  opts: { operation: "create" | "update"; duration?: number }
): boolean {
  if (!toastDispatcher) return false
  toastDispatcher({
    id: notification.id,
    pluginId,
    title: notification.title,
    message: notification.message,
    type: notification.type || "info",
    duration: notification.persistent ? undefined : (opts.duration ?? 5000),
    progress: notification.progress,
    persistent: notification.persistent,
    operation: opts.operation,
    action: notification.actions?.[0]
      ? {
          label: notification.actions[0].label,
          onClick: () => {
            dispatchPluginNotificationAction(
              pluginId,
              notification.id,
              notification.actions![0].action
            )
          },
        }
      : undefined,
    actions: notification.actions,
  })
  return true
}

/**
 * Create the Notification Center API for a plugin
 */
export function createNotificationCenterAPI(pluginId: string): PluginNotificationCenterAPI {
  const logger = createPluginSystemLogger(pluginId)
  return {
    create: (options: NotificationOptions): string => {
      const id = `${pluginId}:${nanoid()}`

      const notification: Notification = {
        id,
        title: options.title,
        message: options.message,
        type: options.type || "info",
        createdAt: new Date(),
        actions: options.actions,
        progress: options.progress,
        persistent: options.persistent || false,
      }

      notifications.set(id, notification)

      // Auto-dismiss non-persistent notifications
      if (!options.persistent && options.duration !== 0) {
        const duration = options.duration || 5000
        setTimeout(() => {
          notifications.delete(id)
        }, duration)
      }

      // Dispatch to toast UI if available
      if (
        !dispatchNotificationToast(pluginId, notification, {
          operation: "create",
          duration: options.duration,
        })
      ) {
        logger.info(`Notification: ${options.title} - ${options.message}`)
      }

      return id
    },

    update: (id: string, updates: Partial<NotificationOptions>) => {
      const notification = notifications.get(id)
      if (!notification) return
      assertNotificationOwnership(pluginId, id, "update")
      Object.assign(notification, {
        title: updates.title ?? notification.title,
        message: updates.message ?? notification.message,
        type: updates.type ?? notification.type,
        progress: updates.progress ?? notification.progress,
        actions: updates.actions ?? notification.actions,
        persistent: updates.persistent ?? notification.persistent,
      })
      dispatchNotificationToast(pluginId, notification, {
        operation: "update",
        duration: updates.duration,
      })
    },

    dismiss: (id: string) => {
      if (notifications.has(id)) {
        assertNotificationOwnership(pluginId, id, "dismiss")
        notifications.delete(id)
      } else if (!id.startsWith(`${pluginId}:`)) {
        return
      }
      toastDismissDispatcher?.(id, pluginId)
      logger.info(`Dismissed notification: ${id}`)
    },

    dismissAll: () => {
      // Only dismiss this plugin's notifications
      const prefix = `${pluginId}:`
      for (const key of Array.from(notifications.keys())) {
        if (key.startsWith(prefix)) {
          notifications.delete(key)
          toastDismissDispatcher?.(key, pluginId)
        }
      }
      logger.info("Dismissed all notifications")
    },

    getAll: (): Notification[] => {
      const prefix = `${pluginId}:`
      return Array.from(notifications.values()).filter((n) => n.id.startsWith(prefix))
    },

    onAction: (handler: (id: string, action: string) => void) => {
      const handlerId = `${pluginId}:${nanoid()}`
      actionHandlers.set(handlerId, handler)

      return () => {
        actionHandlers.delete(handlerId)
      }
    },

    createProgress: (title: string, message: string) => {
      const id = `${pluginId}:${nanoid()}`

      const notification: Notification = {
        id,
        title,
        message,
        type: "info",
        createdAt: new Date(),
        progress: 0,
        persistent: true,
      }

      notifications.set(id, notification)
      if (!dispatchNotificationToast(pluginId, notification, { operation: "create" })) {
        logger.info(`Progress notification: ${title}`)
      }

      return {
        id,
        update: (progress: number, newMessage?: string) => {
          const n = notifications.get(id)
          if (n) {
            n.progress = Math.min(100, Math.max(0, progress))
            if (newMessage !== undefined) n.message = newMessage
            dispatchNotificationToast(pluginId, n, { operation: "update" })
          }
        },
        complete: (completeMessage?: string) => {
          const n = notifications.get(id)
          if (n) {
            n.progress = 100
            n.type = "success"
            n.persistent = false
            if (completeMessage !== undefined) n.message = completeMessage
            dispatchNotificationToast(pluginId, n, { operation: "update", duration: 3000 })

            // Auto-dismiss after completion
            setTimeout(() => {
              notifications.delete(id)
              toastDismissDispatcher?.(id, pluginId)
            }, 3000)
          }
        },
        error: (errorMessage: string) => {
          const n = notifications.get(id)
          if (n) {
            n.type = "error"
            n.message = errorMessage
            n.persistent = false
            dispatchNotificationToast(pluginId, n, { operation: "update", duration: 5000 })

            // Auto-dismiss after error
            setTimeout(() => {
              notifications.delete(id)
              toastDismissDispatcher?.(id, pluginId)
            }, 5000)
          }
        },
      }
    },
  }
}

/**
 * Dispatch a persisted notification action to the owning plugin's `onAction`
 * handlers only. Returns `true` when at least one handler for `pluginId` ran.
 */
export function dispatchPluginNotificationAction(
  pluginId: string,
  notificationId: string,
  action: string
): boolean {
  const prefix = `${pluginId}:`
  let handled = false
  for (const [handlerId, handler] of actionHandlers.entries()) {
    if (!handlerId.startsWith(prefix)) continue
    handled = true
    handler(notificationId, action)
  }
  return handled
}

/**
 * Dispatch a notification action
 */
export function dispatchNotificationAction(notificationId: string, action: string) {
  for (const handler of actionHandlers.values()) {
    handler(notificationId, action)
  }
}
