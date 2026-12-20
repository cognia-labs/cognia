import { registerAccountStorageLifecycle } from "@/lib/accounts/account-storage-registry"
import { create } from "zustand"
import { persist } from "zustand/middleware"
import {
  createAccountScopedPersistLifecycle,
  persistLocalStorage,
  readPersistedStorageState,
} from "@/stores/persist-storage"
import { registerProjectBucketPurger } from "@/lib/project/project-bucket-purge"
import { initialState } from "./initial-state"
import { createAgentTeamActionsSlice } from "./slices/actions.slice"
import type { AgentTeamState } from "./types"

/**
 * Persisted-state version. Bump it whenever the persisted shape changes
 * incompatibly; a blob written under another version is discarded and the
 * store starts from its defaults. Teams, teammates and tasks are not in this
 * blob: Dexie owns them (`dexie-bridge.ts`).
 */
const PERSIST_VERSION = 9
const AGENT_TEAM_STORAGE_KEY = "cognia-agent-teams"

function agentTeamAccountStorageKey(accountId: string): string {
  return `${AGENT_TEAM_STORAGE_KEY}:${accountId}`
}

/**
 * Select the persisted slice of the store. Exported for tests.
 *
 * Persists team templates + defaults + UI tab state + the adapter-sync cursor.
 * Live runtime ephemera (messages / events / consensus / delegations /
 * shared-memory) are intentionally excluded — they carry non-serializable
 * handles + unbounded churn, and run history lives in Dexie `workflowRuns`.
 */
export function partializeAgentTeamState(state: AgentTeamState) {
  return {
    templates: state.templates,
    defaultConfig: state.defaultConfig,
    displayMode: state.displayMode,
    workspaceTab: state.workspaceTab,
    tasksView: state.tasksView,
    lastAdapterSyncVersion: state.lastAdapterSyncVersion,
    // teams / teammates / tasks are Dexie's from v8 on. Leaving them here as
    // well would give the subsystem two durable copies with no rule for which
    // wins, and the localStorage one cannot be workspace-scoped or synced.
    // `dexie-bridge.ts` owns them; only what is left is UI-shaped preference.
  }
}

export const useAgentTeamStore = create<AgentTeamState>()(
  persist(
    (set, get) => ({
      ...initialState,
      ...createAgentTeamActionsSlice(set, get),
    }),
    {
      name: AGENT_TEAM_STORAGE_KEY,
      storage: persistLocalStorage({ skipShallowEqual: true }),
      version: PERSIST_VERSION,
      partialize: partializeAgentTeamState,
    }
  )
)

registerProjectBucketPurger("agent-teams", (projectId) => {
  useAgentTeamStore.getState().purgeProject(projectId)
})

const agentTeamAccountLifecycle = createAccountScopedPersistLifecycle<AgentTeamState>({
  baseKey: AGENT_TEAM_STORAGE_KEY,
  keyForAccount: agentTeamAccountStorageKey,
  store: useAgentTeamStore,
  readState: (storageKey) => ({
    ...initialState,
    ...readAgentTeamPersistedState(storageKey),
  }),
  resetState: () => initialState,
  persistOnActivate: true,
})

export const activateAgentTeamAccountStorage = agentTeamAccountLifecycle.activate
export const clearAgentTeamAccountStorage = agentTeamAccountLifecycle.clear
export const purgeAgentTeamAccountStorage = agentTeamAccountLifecycle.purge

/** Only the fields `partializeAgentTeamState` writes. */
function pickPersistedFields(state: Partial<AgentTeamState>): Partial<AgentTeamState> {
  const picked: Partial<AgentTeamState> = {}
  if (state.templates && typeof state.templates === "object") picked.templates = state.templates
  if (state.defaultConfig && typeof state.defaultConfig === "object")
    picked.defaultConfig = state.defaultConfig
  if (state.displayMode !== undefined) picked.displayMode = state.displayMode
  if (state.workspaceTab !== undefined) picked.workspaceTab = state.workspaceTab
  if (state.tasksView !== undefined) picked.tasksView = state.tasksView
  if (state.lastAdapterSyncVersion && typeof state.lastAdapterSyncVersion === "object")
    picked.lastAdapterSyncVersion = state.lastAdapterSyncVersion
  return picked
}

function readAgentTeamPersistedState(storageKey: string): Partial<AgentTeamState> {
  // Same rule as the persist middleware: another version's blob is not read.
  const persisted = readPersistedStorageState<Partial<AgentTeamState>>(storageKey, PERSIST_VERSION)
  return persisted && typeof persisted === "object" ? pickPersistedFields(persisted) : {}
}

export default useAgentTeamStore

registerAccountStorageLifecycle({
  id: "agent-team-store",
  activate: activateAgentTeamAccountStorage,
  clear: clearAgentTeamAccountStorage,
  purge: purgeAgentTeamAccountStorage,
})
