// Unified ambient-effect registry — holds both Cognia's built-in atmospheric
// presets (`"glacier-snowfall"`) and plugin-contributed
// `manifest.ambientEffects[]` entries (`plugin-<pluginId>-<id>`).
//
// In-memory + `useSyncExternalStore` snapshot so disabling a plugin drops its
// ambient effects immediately without touching persisted Dexie rows.

import type { PluginAmbientEffectContribution } from "../../types/plugin/plugin"
import {
  AMBIENT_EFFECT_PRESETS,
  AMBIENT_EFFECT_SHAPES,
  BUILTIN_GLACIER_AMBIENT_ID,
  type AmbientEffectDef,
  type AmbientEffectPreset,
  type AmbientEffectShape,
} from "../../types/appearance/seasonal"

const VALID_PRESETS = new Set<string>(AMBIENT_EFFECT_PRESETS)
const VALID_SHAPES = new Set<string>(AMBIENT_EFFECT_SHAPES)

const MIN_INTENSITY = 0.2
const MAX_INTENSITY = 1.5

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

function isSafeCssColor(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 120 &&
    !/[<>{};]/.test(value)
  )
}

export const BUILTIN_AMBIENT_EFFECTS: readonly AmbientEffectDef[] = [
  {
    id: BUILTIN_GLACIER_AMBIENT_ID,
    name: "Glacier Snowfall",
    source: "builtin",
    preset: "snowfall",
    shape: "flake",
    color: { light: "#5ca5d6", dark: "#dff2ff" },
    intensity: 1,
    centerColumnCalm: 0.58,
  },
]

const BUILTIN_BY_ID = new Map<string, AmbientEffectDef>(
  BUILTIN_AMBIENT_EFFECTS.map((entry) => [entry.id, entry])
)

const pluginRegistry = new Map<string, AmbientEffectDef>()
const listeners = new Set<() => void>()
let snapshot: AmbientEffectDef[] | null = null

function notify(): void {
  snapshot = null
  for (const fn of listeners) {
    try {
      fn()
    } catch (err) {
      console.warn("Ambient effect registry listener threw:", err)
    }
  }
}

export function ambientEffectPluginKey(pluginId: string, contributionId: string): string {
  return `plugin-${pluginId}-${contributionId}`
}

export function contributionToAmbientEffect(input: {
  pluginId: string
  contribution: PluginAmbientEffectContribution
}): AmbientEffectDef {
  const { pluginId, contribution } = input
  const id = contribution.id?.trim()
  const name = contribution.name?.trim()
  if (!id || !name) {
    throw new Error("Ambient effect contribution missing id or name")
  }
  if (!VALID_PRESETS.has(contribution.preset)) {
    throw new Error(`Unsupported ambient effect preset: "${String(contribution.preset)}"`)
  }
  if (contribution.shape !== undefined && !VALID_SHAPES.has(contribution.shape)) {
    throw new Error(`Unsupported ambient effect shape: "${String(contribution.shape)}"`)
  }

  const color =
    contribution.color &&
    isSafeCssColor(contribution.color.light) &&
    isSafeCssColor(contribution.color.dark)
      ? {
          light: contribution.color.light.trim(),
          dark: contribution.color.dark.trim(),
        }
      : undefined

  return {
    id: ambientEffectPluginKey(pluginId, id),
    name,
    source: "plugin",
    pluginId,
    contributionId: id,
    preset: contribution.preset as AmbientEffectPreset,
    ...(contribution.shape ? { shape: contribution.shape as AmbientEffectShape } : {}),
    ...(color ? { color } : {}),
    intensity:
      contribution.intensity === undefined
        ? 1
        : clamp(contribution.intensity, MIN_INTENSITY, MAX_INTENSITY),
    centerColumnCalm:
      contribution.centerColumnCalm === undefined
        ? 0.58
        : clamp(contribution.centerColumnCalm, 0, 1),
  }
}

export interface ApplyPluginAmbientEffectsArgs {
  pluginId: string
  effects: ReadonlyArray<PluginAmbientEffectContribution>
}

export interface ApplyPluginAmbientEffectsResult {
  registered: string[]
  rejected: Array<{ contributionId: string; reason: string }>
}

export function applyPluginAmbientEffects(
  args: ApplyPluginAmbientEffectsArgs
): ApplyPluginAmbientEffectsResult {
  revertPluginAmbientEffects(args.pluginId, { silent: true })
  const registered: string[] = []
  const rejected: Array<{ contributionId: string; reason: string }> = []

  for (const contribution of args.effects) {
    try {
      const def = contributionToAmbientEffect({ pluginId: args.pluginId, contribution })
      pluginRegistry.set(def.id, def)
      registered.push(def.id)
    } catch (err) {
      rejected.push({
        contributionId: (contribution as { id?: string }).id ?? "<unknown>",
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }
  notify()
  return { registered, rejected }
}

export function revertPluginAmbientEffects(
  pluginId: string,
  options: { silent?: boolean } = {}
): number {
  let removed = 0
  for (const [k, def] of pluginRegistry) {
    if (def.pluginId === pluginId) {
      pluginRegistry.delete(k)
      removed += 1
    }
  }
  if (removed > 0 && !options.silent) notify()
  return removed
}

export function listAmbientEffects(): AmbientEffectDef[] {
  if (!snapshot) {
    snapshot = [...BUILTIN_AMBIENT_EFFECTS, ...pluginRegistry.values()]
  }
  return snapshot
}

export function getAmbientEffect(id: string | null | undefined): AmbientEffectDef | undefined {
  if (!id) return undefined
  return BUILTIN_BY_ID.get(id) ?? pluginRegistry.get(id)
}

export function resolveAmbientEffectId(rawId: string, pluginId?: string): string | null {
  if (BUILTIN_BY_ID.has(rawId)) return rawId
  if (pluginRegistry.has(rawId)) return rawId
  if (pluginId) {
    const namespaced = ambientEffectPluginKey(pluginId, rawId)
    if (pluginRegistry.has(namespaced)) return namespaced
  }
  return null
}

export function subscribeAmbientEffects(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function __resetAmbientEffectsForTesting(): void {
  pluginRegistry.clear()
  listeners.clear()
  snapshot = null
}
