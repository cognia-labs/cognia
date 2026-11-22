/**
 * Moved to `@cognia/plugin-contract`, which owns the plugin contract types.
 * This re-export keeps host imports of `@/types/notifications` working while
 * extending host-side `NotificationInput` with transport/bridge channel fences.
 */
export * from "@cognia/plugin-contract/types/notifications/index"
import type {
  NotificationChannel,
  NotificationInput as ContractNotificationInput,
} from "@cognia/plugin-contract/types/notifications/index"

export type NotificationInput = ContractNotificationInput & {
  /** Bridge fence (N01/N03): channels forbidden regardless of level or critical override. */
  disallowChannels?: readonly NotificationChannel[]
}
