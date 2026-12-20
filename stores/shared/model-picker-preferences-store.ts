// Zustand store for model picker discovery preferences:
// starred ("favorite") models and a most-recently-used list, persisted to
// localStorage via `partialize`. Mirrors `stores/workflow/palette-preferences-store.ts`.
// Entries are stored as `${providerId}:${modelId}` strings so the picker can
// resolve them against whichever providers/groups are currently visible and
// silently ignore models that were disabled or removed.
//
// The shared model picker (`components/shared/model-select.tsx`) is its only
// reader and writer, so it lives beside that picker in the foundation layer:
// every surface that offers the picker shares one list (ADR-0250 §14).

import { create } from "zustand"
import { persist } from "zustand/middleware"
import { persistLocalStorage } from "@/stores/persist-storage"
import { pushRecent, toggleInList } from "@cognia/primitives"

/** How many recently-used models to remember. */
export const RECENT_MODEL_LIMIT = 8

/** Stable key identifying a model within its provider. */
export function modelChoiceKey(providerId: string, modelId: string): string {
  return `${providerId}:${modelId}`
}

interface ModelPickerPreferencesState {
  favoriteModels: string[]
  recentModels: string[]
  toggleFavorite: (providerId: string, modelId: string) => void
  isFavorite: (providerId: string, modelId: string) => boolean
  recordRecent: (providerId: string, modelId: string) => void
}

export const useModelPickerPreferencesStore = create<ModelPickerPreferencesState>()(
  persist(
    (set, get) => ({
      favoriteModels: [],
      recentModels: [],

      toggleFavorite: (providerId, modelId) => {
        const key = modelChoiceKey(providerId, modelId)
        set((s) => ({ favoriteModels: toggleInList(s.favoriteModels, key) }))
      },

      isFavorite: (providerId, modelId) =>
        get().favoriteModels.includes(modelChoiceKey(providerId, modelId)),

      recordRecent: (providerId, modelId) => {
        const key = modelChoiceKey(providerId, modelId)
        set((s) => ({
          recentModels: pushRecent(s.recentModels, key, RECENT_MODEL_LIMIT),
        }))
      },
    }),
    {
      name: "model-picker-prefs",
      version: 1,
      storage: persistLocalStorage({ skipShallowEqual: true }),
      partialize: (s) => ({
        favoriteModels: s.favoriteModels,
        recentModels: s.recentModels,
      }),
    }
  )
)
