import { registerAccountStorageLifecycle } from "@/lib/accounts/account-storage-registry"
import { create } from "zustand"
import { persist } from "zustand/middleware"
import {
  createAccountScopedPersistLifecycle,
  persistCoalescedLocalStorage,
  readPersistedStorageState,
} from "@/stores/persist-storage"
import type { ProjectEditorSession } from "@cognia/plugin-contract/types/editor/project-editor"

const STORAGE_KEY = "cognia-project-editor-sessions"
const MAX_EDITOR_SESSIONS = 100

interface ProjectEditorSessionState {
  sessions: Record<string, ProjectEditorSession>
  setSession: (scopeKey: string, patch: Partial<ProjectEditorSession>) => void
}

const DEFAULTS = {
  sessions: {} as Record<string, ProjectEditorSession>,
}

const editorPersistStorage = persistCoalescedLocalStorage<
  Pick<ProjectEditorSessionState, "sessions">
>({ skipShallowEqual: true })

function accountStorageKey(accountId: string): string {
  return `${STORAGE_KEY}:${accountId}`
}

function readSessions(key: string): Record<string, ProjectEditorSession> {
  const persisted = readPersistedStorageState<{
    sessions?: Record<string, ProjectEditorSession>
  }>(key)
  const sessions = persisted && typeof persisted === "object" ? persisted.sessions : undefined
  return sessions && typeof sessions === "object" ? sessions : {}
}

export const useProjectEditorSessionStore = create<ProjectEditorSessionState>()(
  persist(
    (set) => ({
      ...DEFAULTS,
      setSession: (scopeKey, patch) =>
        set((state) => {
          const previous = state.sessions[scopeKey] ?? {
            rootKey: "",
            openPaths: [],
            activePath: null,
          }
          const sessions = { ...state.sessions }
          // Re-insert at tail so oldest scopes evict first under LRU cap.
          delete sessions[scopeKey]
          sessions[scopeKey] = { ...previous, ...patch }
          const keys = Object.keys(sessions)
          if (keys.length > MAX_EDITOR_SESSIONS) {
            for (const stale of keys.slice(0, keys.length - MAX_EDITOR_SESSIONS)) {
              delete sessions[stale]
            }
          }
          return { sessions }
        }),
    }),
    {
      name: STORAGE_KEY,
      storage: editorPersistStorage,
      partialize: (state) => ({ sessions: state.sessions }),
    }
  )
)

const editorAccountLifecycle = createAccountScopedPersistLifecycle<ProjectEditorSessionState>({
  baseKey: STORAGE_KEY,
  keyForAccount: accountStorageKey,
  store: useProjectEditorSessionStore,
  storage: editorPersistStorage,
  readState: (storageKey) => ({ ...DEFAULTS, sessions: readSessions(storageKey) }),
  resetState: () => DEFAULTS,
})

export const activateProjectEditorAccountStorage = editorAccountLifecycle.activate
export const clearProjectEditorAccountStorage = editorAccountLifecycle.clear
export const purgeProjectEditorAccountStorage = editorAccountLifecycle.purge

registerAccountStorageLifecycle({
  id: "project-editor-session-store",
  activate: activateProjectEditorAccountStorage,
  clear: clearProjectEditorAccountStorage,
  purge: purgeProjectEditorAccountStorage,
})
