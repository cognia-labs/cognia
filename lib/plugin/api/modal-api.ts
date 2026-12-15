/**
 * Moved to `@cognia/plugin-contract`, which owns the plugin contract.
 * This re-export keeps host imports of `@/lib/plugin/api/modal-api` working.
 */
export * from "@cognia/plugin-contract/lib/plugin/api/modal-api"

import {
  createModalAPI as createPortableModalAPI,
  type PluginModalAPI,
} from "@cognia/plugin-contract/lib/plugin/api/modal-api"
import { markPluginSynchronousRenderer } from "@/lib/plugin/core/invocation-identity"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"

/** Host callback policy & `extension:ui` permission enforcement stay outside the portable contract. */
export function createModalAPI(pluginId: string): PluginModalAPI {
  const portable = createPortableModalAPI(pluginId)
  const api: PluginModalAPI = {
    ...portable,
    openModal: (component, args, options) =>
      portable.openModal(markPluginSynchronousRenderer(pluginId, component), args, options),
  }
  return createGuardedAPI(
    pluginId,
    api,
    {
      openModal: "extension:ui",
      openById: "extension:ui",
      closeAll: "extension:ui",
    },
    {
      consentExempt: ["openModal", "openById", "closeAll"],
    }
  )
}
