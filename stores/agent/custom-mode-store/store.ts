import { create } from "zustand"
import { persist } from "zustand/middleware"
import { z } from "zod"
import { persistLocalStorage } from "@/stores/persist-storage"
import { initialState } from "./initial-state"
import { createCustomModeActionsSlice, normalizeImportedModeRecord } from "./slices/actions.slice"
import type { CustomModeState } from "./types"

// Usage and origin belong to the local store only. File imports never set them.
const storedDate = z.union([z.string(), z.number()]).pipe(z.coerce.date())
const storedMetadata = z.object({
  type: z.literal("custom"),
  isBuiltIn: z.literal(false).default(false),
  createdAt: storedDate,
  updatedAt: storedDate,
  lastUsedAt: storedDate.optional(),
  usageCount: z.number().int().nonnegative().optional(),
  source: z.enum(["plugin", "user"]).optional(),
  pluginId: z.string().optional(),
  isShared: z.boolean().optional(),
  sharedBy: z.string().optional(),
})

export const useCustomModeStore = create<CustomModeState>()(
  persist(
    (set, get) => ({
      ...initialState,
      ...createCustomModeActionsSlice(set, get),
    }),
    {
      name: "cognia-custom-modes",
      storage: persistLocalStorage(),
      partialize: (state) => ({
        rejectedImports: state.rejectedImports,
        customModes: Object.fromEntries(
          Object.entries(state.customModes).map(([id, mode]) => [
            id,
            {
              ...mode,
              // Convert dates to strings for storage
              createdAt:
                mode.createdAt instanceof Date ? mode.createdAt.toISOString() : mode.createdAt,
              updatedAt:
                mode.updatedAt instanceof Date ? mode.updatedAt.toISOString() : mode.updatedAt,
              lastUsedAt:
                mode.lastUsedAt instanceof Date ? mode.lastUsedAt.toISOString() : mode.lastUsedAt,
            },
          ])
        ),
      }),
      // Validate before publishing to subscribers. A post-hydration callback is
      // too late for a mounted picker that projects the entire mode catalog.
      merge: (persisted, current) => {
        const stored = persisted as Partial<CustomModeState> | undefined
        if (!stored?.customModes) return current
        const rejectedImports = { ...stored.rejectedImports }
        const customModes: CustomModeState["customModes"] = {}
        for (const [id, mode] of Object.entries(stored.customModes)) {
          try {
            customModes[id] = {
              description: "",
              icon: "Bot",
              ...normalizeImportedModeRecord(mode),
              ...storedMetadata.parse(mode),
              id,
            }
          } catch {
            rejectedImports[id] = mode
          }
        }
        return { ...current, customModes, rejectedImports }
      },
    }
  )
)
