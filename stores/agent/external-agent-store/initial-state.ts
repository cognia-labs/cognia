import type { ExternalAgentState } from "./types"

/** The storage key these settings are saved under. */
export const EXTERNAL_AGENT_STORE_KEY = "cognia-external-agents"

export const initialState: ExternalAgentState = {
  agents: {},
  connectionStatus: {},
  agentValidity: {},
  benchmarkCapabilityMap: {},
  lastRunSnapshots: {},
  activeAgentId: null,
  delegationRules: [],
  defaultPermissionMode: "default",
  autoConnectOnStartup: false,
  showConnectionNotifications: true,
  chatFailurePolicy: "fallback",
  overviewBannerCollapsed: false,
  railGroupBy: "readiness",
  // Runtime state
  runningAgents: {},
  runningAgentIds: [],
  terminals: {},
  terminalIds: [],
  isLoading: false,
  lastError: null,
  agentFailures: {},
  pendingRemovals: {},
}
