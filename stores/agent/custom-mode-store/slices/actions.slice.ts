import type { StoreApi } from "zustand"
import { nanoid } from "nanoid"
import { z } from "zod"
import { loggers } from "@cognia/logging"
import { importedParameters, modeOverrides } from "@/lib/agent/modes/custom-mode-parameters"
import { type CustomModeConfig } from "../definitions"
import { analyzeModeDescription } from "../helpers"
import { initialState } from "../initial-state"
import type { CustomModeState } from "../types"

const customModeLogger = loggers.agent.child("custom-mode-store")
const SUPPORTED_MODE_SCHEMA_VERSIONS = new Set(["1.0", "1"])
const nonEmpty = z.string().trim().min(1)
const importedMode = z.object({
  name: nonEmpty,
  description: z.string().optional(),
  icon: nonEmpty.optional(),
  systemPrompt: z.string().optional(),
  tools: z.array(nonEmpty).optional(),
  tags: z.array(nonEmpty).optional(),
  mcpTools: z
    .array(z.object({ serverId: nonEmpty, toolName: nonEmpty, displayName: z.string().optional() }))
    .optional(),
  category: z
    .enum([
      "productivity",
      "creative",
      "technical",
      "research",
      "education",
      "business",
      "personal",
      "other",
    ])
    .optional(),
  permissionMode: z.enum(["default", "acceptEdits", "bypassPermissions", "plan"]).optional(),
  outputFormat: z.enum(["text", "code", "html", "react", "markdown"]).optional(),
  previewEnabled: z.boolean().optional(),
  a2uiEnabled: z.boolean().optional(),
  a2uiTemplate: z
    .object({
      id: nonEmpty,
      name: nonEmpty,
      components: z.array(z.object({ id: nonEmpty }).passthrough()),
      dataModel: z.record(z.string(), z.unknown()),
    })
    .passthrough()
    .optional(),
  customConfig: z.record(z.string(), z.unknown()).optional(),
})

/**
 * Normalize either a GUI `{ version, type: "custom-mode", mode }` envelope or a
 * flat CLI `.cognia/modes/*.json` payload (`model` / `temperature` / `maxTokens`)
 * into `Partial<CustomModeConfig>`. Rejects unknown envelope versions or missing
 * `name` so incompatible records fail closed instead of silently misimporting.
 */
export function normalizeImportedModeRecord(
  raw: unknown
): Partial<CustomModeConfig> & Pick<CustomModeConfig, "name"> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid custom mode payload: expected an object")
  }
  const obj = raw as Record<string, unknown>
  let source: Record<string, unknown>
  if ("type" in obj && obj.type === "custom-mode") {
    if (obj.version !== undefined && !SUPPORTED_MODE_SCHEMA_VERSIONS.has(String(obj.version))) {
      throw new Error(`Unsupported custom mode schema version: ${String(obj.version)}`)
    }
    if (!obj.mode || typeof obj.mode !== "object" || Array.isArray(obj.mode)) {
      throw new Error("Invalid mode export format")
    }
    source = obj.mode as Record<string, unknown>
  } else if ("type" in obj && obj.type !== "custom") {
    throw new Error("Invalid mode export format")
  } else {
    if (obj.version !== undefined && !SUPPORTED_MODE_SCHEMA_VERSIONS.has(String(obj.version))) {
      throw new Error(`Unsupported custom mode schema version: ${String(obj.version)}`)
    }
    source = obj
  }

  const fields = importedMode.parse(source)
  const { model, temperature, maxTokens } = importedParameters.parse(source)
  return {
    ...fields,
    a2uiTemplate: fields.a2uiTemplate as CustomModeConfig["a2uiTemplate"],
    modelOverride: model,
    temperatureOverride: temperature,
    maxTokensOverride: maxTokens,
  }
}

type CustomModeStoreSet = StoreApi<CustomModeState>["setState"]
type CustomModeStoreGet = StoreApi<CustomModeState>["getState"]

type CustomModeActions = Omit<CustomModeState, keyof typeof initialState>

function createModeRecord(mode: Partial<CustomModeConfig>): CustomModeConfig {
  const id = mode.id || `custom-${nanoid()}`
  const now = new Date()

  const newMode: CustomModeConfig = {
    id,
    type: "custom",
    isBuiltIn: false,
    name: mode.name || "New Custom Mode",
    description: mode.description || "",
    icon: mode.icon || "Bot",
    systemPrompt: mode.systemPrompt || "",
    tools: mode.tools || [],
    ...(mode.permissionMode !== undefined ? { permissionMode: mode.permissionMode } : {}),
    outputFormat: mode.outputFormat || "text",
    previewEnabled: mode.previewEnabled ?? false,
    customConfig: mode.customConfig || {},
    a2uiEnabled: mode.a2uiEnabled ?? false,
    a2uiTemplate: mode.a2uiTemplate,
    ...modeOverrides.parse(mode),
    mcpTools: mode.mcpTools || [],
    category: mode.category || "other",
    tags: mode.tags || [],
    usageCount: 0,
    createdAt: now,
    updatedAt: now,
    // Origin tagging — populated only when callers (the plugin manager)
    // pass them explicitly, so existing user-created modes keep the
    // serialized shape they had pre-port.
    ...(mode.source !== undefined ? { source: mode.source } : {}),
    ...(mode.pluginId !== undefined ? { pluginId: mode.pluginId } : {}),
  }

  return newMode
}

export const createCustomModeActionsSlice = (
  set: CustomModeStoreSet,
  get: CustomModeStoreGet
): CustomModeActions => ({
  createMode: (mode) => {
    const newMode = createModeRecord(mode)
    set((state) => ({ customModes: { ...state.customModes, [newMode.id]: newMode } }))

    return newMode
  },

  updateMode: (id, updates) => {
    set((state) => {
      const mode = state.customModes[id]
      if (!mode) return state

      return {
        customModes: {
          ...state.customModes,
          [id]: {
            ...mode,
            ...updates,
            ...modeOverrides.parse(updates),
            updatedAt: new Date(),
          },
        },
      }
    })
  },

  deleteMode: (id) => {
    set((state) => {
      const { [id]: _removed, ...rest } = state.customModes
      return {
        customModes: rest,
        activeModeId: state.activeModeId === id ? null : state.activeModeId,
      }
    })
  },

  duplicateMode: (id) => {
    const mode = get().customModes[id]
    if (!mode) return null

    const duplicated = get().createMode({
      ...mode,
      id: undefined, // Generate new ID
      name: `${mode.name} (Copy)`,
      usageCount: 0,
      lastUsedAt: undefined,
    })

    return duplicated
  },

  // =====================================================================
  // Selection Actions
  // =====================================================================

  setActiveMode: (id) => {
    set({ activeModeId: id })
  },

  // =====================================================================
  // Query Actions
  // =====================================================================

  getMode: (id) => {
    return get().customModes[id]
  },

  getModesByCategory: (category) => {
    return Object.values(get().customModes).filter((mode) => mode.category === category)
  },

  getModesByTags: (tags) => {
    return Object.values(get().customModes).filter((mode) =>
      tags.some((tag) => mode.tags?.includes(tag))
    )
  },

  searchModes: (query) => {
    const lowerQuery = query.toLowerCase()
    return Object.values(get().customModes).filter(
      (mode) =>
        mode.name.toLowerCase().includes(lowerQuery) ||
        mode.description.toLowerCase().includes(lowerQuery) ||
        mode.tags?.some((tag) => tag.toLowerCase().includes(lowerQuery))
    )
  },

  getRecentModes: (limit = 5) => {
    return Object.values(get().customModes)
      .filter((mode) => mode.lastUsedAt)
      .sort((a, b) => {
        const aTime = a.lastUsedAt?.getTime() || 0
        const bTime = b.lastUsedAt?.getTime() || 0
        return bTime - aTime
      })
      .slice(0, limit)
  },

  getMostUsedModes: (limit = 5) => {
    return Object.values(get().customModes)
      .sort((a, b) => (b.usageCount || 0) - (a.usageCount || 0))
      .slice(0, limit)
  },

  // =====================================================================
  // Usage Tracking
  // =====================================================================

  recordModeUsage: (id) => {
    set((state) => {
      const mode = state.customModes[id]
      if (!mode) return state

      return {
        customModes: {
          ...state.customModes,
          [id]: {
            ...mode,
            usageCount: (mode.usageCount || 0) + 1,
            lastUsedAt: new Date(),
          },
        },
      }
    })
  },

  // =====================================================================
  // A2UI Templates
  // =====================================================================

  setModeA2UITemplate: (id, template) => {
    set((state) => {
      const mode = state.customModes[id]
      if (!mode) return state

      return {
        customModes: {
          ...state.customModes,
          [id]: {
            ...mode,
            a2uiTemplate: template,
            a2uiEnabled: !!template,
            updatedAt: new Date(),
          },
        },
      }
    })
  },

  // =====================================================================
  // Import/Export
  // =====================================================================

  exportMode: (id) => {
    const mode = get().customModes[id]
    if (!mode) return null

    const exportData = {
      version: "1.0",
      type: "custom-mode",
      mode: {
        ...mode,
        // Emit CLI-compatible flat aliases alongside GUI `*Override` fields so
        // both desktop and CLI consumers read the exact same effective settings.
        ...(mode.modelOverride ? { model: mode.modelOverride } : {}),
        ...(mode.temperatureOverride !== undefined
          ? { temperature: mode.temperatureOverride }
          : {}),
        ...(mode.maxTokensOverride !== undefined ? { maxTokens: mode.maxTokensOverride } : {}),
        // Reset usage stats for export
        usageCount: 0,
        lastUsedAt: undefined,
      },
    }

    return JSON.stringify(exportData, null, 2)
  },

  importMode: (json, onInvalidFields) => {
    try {
      const data = JSON.parse(json)
      const normalized = normalizeImportedModeRecord(data)

      const imported = get().createMode({
        ...normalized,
        id: undefined, // Generate new ID
        isShared: true,
        sharedBy: normalized.name,
      })

      return imported
    } catch (error) {
      if (error instanceof z.ZodError) {
        onInvalidFields?.(error.issues.map(({ path }) => path.join(".")))
      }
      customModeLogger.warn("Failed to import custom mode JSON", { error })
      return null
    }
  },

  exportAllModes: () => {
    const modes = Object.values(get().customModes).map((mode) => ({
      ...mode,
      ...(mode.modelOverride ? { model: mode.modelOverride } : {}),
      ...(mode.temperatureOverride !== undefined ? { temperature: mode.temperatureOverride } : {}),
      ...(mode.maxTokensOverride !== undefined ? { maxTokens: mode.maxTokensOverride } : {}),
      usageCount: 0,
      lastUsedAt: undefined,
    }))

    const exportData = {
      version: "1.0",
      type: "custom-modes-collection",
      modes,
      exportedAt: new Date().toISOString(),
    }

    return JSON.stringify(exportData, null, 2)
  },

  importModes: (json, onInvalidItem) => {
    try {
      const data = JSON.parse(json)
      if (!data || typeof data !== "object") {
        throw new Error("Invalid modes collection format")
      }
      if (
        "version" in data &&
        data.version !== undefined &&
        !SUPPORTED_MODE_SCHEMA_VERSIONS.has(String(data.version))
      ) {
        throw new Error(`Unsupported custom modes collection version: ${String(data.version)}`)
      }
      const rawModes =
        data.type === "custom-modes-collection" && Array.isArray(data.modes)
          ? data.modes
          : data.type === "custom-mode" && data.mode
            ? [data.mode]
            : null
      if (!rawModes) {
        throw new Error("Invalid modes collection format")
      }

      if (!rawModes.length) return 0
      const imported: Record<string, CustomModeConfig> = {}
      for (const [index, rawMode] of rawModes.entries()) {
        try {
          const mode = createModeRecord({ ...normalizeImportedModeRecord(rawMode), isShared: true })
          imported[mode.id] = mode
        } catch (error) {
          onInvalidItem?.(index + 1)
          throw error
        }
      }
      set((state) => ({ customModes: { ...state.customModes, ...imported } }))
      return rawModes.length
    } catch (error) {
      customModeLogger.warn("Failed to import custom modes collection JSON", { error })
      return 0
    }
  },

  // =====================================================================
  // Mode Generation from Natural Language
  // =====================================================================

  generateModeFromDescription: async (request) => {
    set({ isGenerating: true, generationError: null })

    try {
      // Analyze description for patterns
      const result = analyzeModeDescription(request)

      set({ isGenerating: false })
      return result
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Generation failed"
      customModeLogger.error("Custom mode generation failed", { error })
      set({ isGenerating: false, generationError: errorMessage })
      throw error
    }
  },

  setGenerationError: (error) => {
    set({ generationError: error })
  },

  // =====================================================================
  // Reset
  // =====================================================================

  reset: () => {
    set(initialState)
  },
})
