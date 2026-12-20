import { create } from "zustand"
import { persist } from "zustand/middleware"
import { persistLocalStorage } from "@/stores/persist-storage"
import { initialState } from "./initial-state"
import { createExternalAgentActionsSlice } from "./slices/actions.slice"
import type { ExternalAgentStore } from "./types"
import { withoutEnvironmentScopedVerdicts } from "@/lib/ai/agent/external/canonical-contract"

let lastAgentValidityInput: ExternalAgentStore["agentValidity"] | null = null
let lastAgentValidityFiltered: ExternalAgentStore["agentValidity"] = {}

function memoizedAgentValidity(
  validity: ExternalAgentStore["agentValidity"]
): ExternalAgentStore["agentValidity"] {
  if (validity === lastAgentValidityInput) return lastAgentValidityFiltered
  lastAgentValidityInput = validity
  lastAgentValidityFiltered = withoutEnvironmentScopedVerdicts(validity)
  return lastAgentValidityFiltered
}

export const useExternalAgentStore = create<ExternalAgentStore>()(
  persist(
    (set, get) => ({
      ...initialState,
      ...createExternalAgentActionsSlice(set, get),
    }),
    {
      name: "cognia-external-agents",
      version: 7,
      storage: persistLocalStorage({ skipShallowEqual: true }),
      partialize: (state) => ({
        agents: state.agents,
        delegationRules: state.delegationRules,
        activeAgentId: state.activeAgentId,
        agentValidity: memoizedAgentValidity(state.agentValidity),
        benchmarkCapabilityMap: state.benchmarkCapabilityMap,
        lastRunSnapshots: state.lastRunSnapshots,
        defaultPermissionMode: state.defaultPermissionMode,
        autoConnectOnStartup: state.autoConnectOnStartup,
        showConnectionNotifications: state.showConnectionNotifications,
        chatFailurePolicy: state.chatFailurePolicy,
        overviewBannerCollapsed: state.overviewBannerCollapsed,
        railGroupBy: state.railGroupBy,
      }),
    }
  )
)

export default useExternalAgentStore
