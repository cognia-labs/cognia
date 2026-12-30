import { create } from "zustand"
import { persist } from "zustand/middleware"
import { keepSavedState, oneOf, persistLocalStorage, restoreFields } from "@/stores/persist-storage"
import { EXTERNAL_AGENT_STORE_KEY, initialState } from "./initial-state"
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
      name: EXTERNAL_AGENT_STORE_KEY,
      version: 7,
      // Before 7 one switch turned every agent off. Read without it, agents the
      // person had switched off would start again.
      migrate: keepSavedState({ startOverBefore: 7 }),
      merge: restoreFields(
        {
          agents: initialState.agents,
          delegationRules: initialState.delegationRules,
          activeAgentId: initialState.activeAgentId,
          agentValidity: initialState.agentValidity,
          benchmarkCapabilityMap: initialState.benchmarkCapabilityMap,
          lastRunSnapshots: initialState.lastRunSnapshots,
          defaultPermissionMode: initialState.defaultPermissionMode,
          autoConnectOnStartup: initialState.autoConnectOnStartup,
          showConnectionNotifications: initialState.showConnectionNotifications,
          chatFailurePolicy: initialState.chatFailurePolicy,
          overviewBannerCollapsed: initialState.overviewBannerCollapsed,
          railGroupBy: initialState.railGroupBy,
          pendingRemovals: initialState.pendingRemovals,
        },
        {
          activeAgentId: (saved) => (typeof saved === "string" ? saved : null),
          defaultPermissionMode: oneOf(
            ["default", "acceptEdits", "bypassPermissions", "plan"],
            initialState.defaultPermissionMode
          ),
          chatFailurePolicy: oneOf(["fallback", "strict"], initialState.chatFailurePolicy),
          railGroupBy: oneOf(["readiness", "runtime"], initialState.railGroupBy),
        }
      ),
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
        pendingRemovals: state.pendingRemovals,
      }),
    }
  )
)

export default useExternalAgentStore
