// Plugin-facing desktop-pet API (ctx.pet, ADR-0273): whether the pet is there,
// its public view, a subscription to that view, and a message left in the pet
// conversation. Nurture and its `pet:interact` methods are gone.
//
// Plugin concerns kept here:
//   1. Capability gate. Without the `"pet"` capability every method is a
//      warn-once no-op (tray-api pattern), so ctx.pet never throws for
//      plugins that simply did not opt in.
//   2. Permission guard. Reading needs `pet:read`, a message `pet:deliver`
//      (fail-closed `createGuardedAPI` proxy).
//   3. Rate. A message also takes from the plugin's `pet:deliver` bucket; the
//      daily limit and the person's stop list are the pet's own
//      (`lib/pet/delivery/deliver.ts`), where a plugin cannot reach them.
//
// The view comes from the pet's `pet.status` topic (ADR-0250 §14), so this
// file reads no pet code and no table. It carries no conversation text and no
// appearance data.

import { loggers } from "@cognia/logging"
import type { PluginCapability } from "@cognia/plugin-contract/types/plugin/plugin"
import { resolveLivePetAvailability } from "@/lib/pet/access/availability"
import { isPetDndActive } from "@/lib/pet/dnd"
import { readTopic, subscribeTopic } from "@/lib/runtime/topics"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import { getPluginRateLimiter } from "@/lib/plugin/security/rate-limiter"
import type { PetStatusTopic } from "@/types/pet/topics"
import { recordSilentFailure } from "../contracts/diagnostics-store"
import type {
  PluginPetAvailability,
  PluginPetDelivery,
  PluginPetDeliveryResult,
  PluginPetView,
} from "@cognia/plugin-contract/lib/plugin/api/pet-api-contract"
import type { PluginPetAPI } from "@cognia/plugin-contract/lib/plugin/api/pet-api"
export type { PluginPetAPI } from "@cognia/plugin-contract/lib/plugin/api/pet-api"
export type {
  PluginPetAvailability,
  PluginPetDelivery,
  PluginPetDeliveryRefusal,
  PluginPetDeliveryResult,
  PluginPetEvent,
  PluginPetUnavailableReason,
  PluginPetView,
} from "@cognia/plugin-contract/lib/plugin/api/pet-api-contract"

/**
 * The permission each method requires. The single source for the guard
 * below, and pinned against the published contract catalog by a parity test,
 * so the catalog (and everything generated from it: the SDK reference, the
 * Python and Rust mirrors, the audit view) cannot drift from what the host
 * actually enforces.
 */
export const PET_API_PERMISSIONS = {
  getAvailability: "pet:read",
  getView: "pet:read",
  onEvent: "pet:read",
  deliver: "pet:deliver",
} as const satisfies Record<keyof PluginPetAPI, string>

interface CreatePetAPIArgs {
  pluginId: string
  /** Its name as the person knows it; the message is shown under it. */
  pluginName?: string
  capabilities: readonly PluginCapability[]
  /** Injectable clock for tests. */
  now?: () => number
}

/** The public view of one `pet.status` value, or null where nobody publishes it. */
export function projectPluginPetView(
  status: PetStatusTopic | undefined,
  now: number
): PluginPetView | null {
  if (!status) return null
  return {
    enabled: status.enabled,
    figureVisible: status.enabled && status.figureVisible,
    doNotDisturb: isPetDndActive(status.dndUntil, now),
  }
}

function sameView(a: PluginPetView | null, b: PluginPetView | null): boolean {
  if (a === null || b === null) return a === b
  return (
    a.enabled === b.enabled &&
    a.figureVisible === b.figureVisible &&
    a.doNotDisturb === b.doNotDisturb
  )
}

function readAvailability(): PluginPetAvailability {
  const status = readTopic("pet.status")
  const host = resolveLivePetAvailability(status?.enabled ?? false)
  return host.available ? { available: true } : { available: false, reason: host.reason }
}

export function createPetAPI({
  pluginId,
  pluginName = pluginId,
  capabilities,
  now = Date.now,
}: CreatePetAPIArgs): PluginPetAPI {
  if (!capabilities.includes("pet")) return noopPetAPI(pluginId)

  const api: PluginPetAPI = {
    getAvailability: async () => readAvailability(),
    getView: async () => projectPluginPetView(readTopic("pet.status"), now()),
    onEvent: (cb) => {
      let last = projectPluginPetView(readTopic("pet.status"), now())
      return subscribeTopic("pet.status", (status) => {
        const view = projectPluginPetView(status, now())
        if (view === null || sameView(view, last)) {
          last = view
          return
        }
        last = view
        try {
          cb({ kind: "changed", view, at: now() })
        } catch (err) {
          recordSilentFailure(
            pluginId,
            { site: "pet.onEvent", message: "pet event subscriber threw", expected: true },
            err
          )
        }
      })
    },
    async deliver(message) {
      getPluginRateLimiter().check(pluginId, "pet:deliver")
      // A plugin's object is whatever it is.
      const field = (key: keyof PluginPetDelivery) => {
        const value: unknown = message?.[key]
        return typeof value === "string" ? value : undefined
      }
      const title = field("title")
      const link = field("link")
      const { deliver } = await import("@/lib/pet/delivery/live")
      const result = await deliver({
        source: { kind: "plugin", id: pluginId, name: pluginName },
        text: field("text") ?? "",
        ...(title ? { title } : {}),
        ...(link ? { link } : {}),
      })
      // `self` is an Agent's refusal; a plugin has no conversation to be.
      if (result.delivered || result.reason !== "self") return result as PluginPetDeliveryResult
      return { delivered: false, reason: "pet-unavailable" }
    },
  }

  return createGuardedAPI(pluginId, api, PET_API_PERMISSIONS)
}

function noopPetAPI(pluginId: string): PluginPetAPI {
  const warnOnce = createWarnOnce(pluginId)
  return {
    getAvailability: async () => {
      warnOnce()
      return { available: false, reason: "missing-capability" }
    },
    getView: async () => {
      warnOnce()
      return null
    },
    onEvent: () => {
      warnOnce()
      return () => {}
    },
    deliver: async () => {
      warnOnce()
      return { delivered: false, reason: "missing-capability" }
    },
  }
}

function createWarnOnce(pluginId: string): () => void {
  let warned = false
  return () => {
    if (warned) return
    warned = true
    loggers.plugin.warn(
      "plugin tried to use ctx.pet without the 'pet' capability — declare it in plugin.json",
      { pluginId }
    )
    recordSilentFailure(
      pluginId,
      {
        site: "pet.capability",
        message: "ctx.pet used without the 'pet' capability",
        expected: true,
      },
      new Error("missing 'pet' capability")
    )
  }
}
