// What a user changed on the components, as plain data: reading it safely and
// editing it. Every function returns a new value and never stores "the same as
// it comes", so "is this changed?" is always "is there anything stored?".

import type {
  ComponentBorder,
  ComponentElevation,
  ComponentFill,
  ComponentMotion,
  ComponentPadding,
  ComponentScrim,
  ComponentStyleKey,
  ComponentStyleOverride,
  ComponentStyles,
  ComponentTonality,
} from "@cognia/plugin-contract/types/appearance/index"
import {
  COMPONENT_STYLE_REGISTRY,
  restingOption,
  type ComponentAxis,
  type ComponentStyleEntry,
} from "./component-style-registry"

/** Axes with a fixed set of values, in the order the page offers them. */
export const COMPONENT_AXIS_VALUES = {
  fill: ["page", "card", "muted", "sidebar", "tint"],
  border: ["none", "thin", "strong", "accent"],
  elevation: ["0", "1", "2", "3"],
  padding: ["tight", "loose"],
  tonality: ["solid", "translucent", "glass", "frosted"],
  motion: ["fade", "rise", "none"],
  scrim: ["none", "light", "dark", "blur"],
} as const satisfies {
  fill: readonly ComponentFill[]
  border: readonly ComponentBorder[]
  elevation: readonly ComponentElevation[]
  padding: readonly ComponentPadding[]
  tonality: readonly ComponentTonality[]
  motion: readonly ComponentMotion[]
  scrim: readonly ComponentScrim[]
}

export const RADIUS_SCALE_MAX = 2
export const RADIUS_SCALE_STEP = 0.05

/** One thing that can be set: a shared option, or one of the component's own. */
export type ComponentField =
  { axis: ComponentAxis; choice?: never } | { choice: string; axis?: never }
export type ComponentFieldValue = string | number

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The multiplier within range and short enough to read in a file. */
export function clampRadiusScale(scale: number): number {
  return Math.round(Math.min(RADIUS_SCALE_MAX, Math.max(0, scale)) * 100) / 100
}

/** The value a component can store for a field, or `undefined` when it cannot take it. */
function accepted(
  entry: ComponentStyleEntry,
  field: ComponentField,
  value: unknown
): ComponentFieldValue | undefined {
  if (field.choice !== undefined) {
    const choice = entry.choices?.find(({ id }) => id === field.choice)
    const option = choice?.options.find(({ id }) => id === value)
    return choice && option && option.id !== restingOption(choice) ? option.id : undefined
  }
  if (!entry.axes.includes(field.axis)) return undefined
  if (field.axis === "radiusScale") {
    return typeof value === "number" && Number.isFinite(value) ? clampRadiusScale(value) : undefined
  }
  const values: readonly unknown[] = COMPONENT_AXIS_VALUES[field.axis]
  return values.includes(value) ? (value as string) : undefined
}

export function takesComponentValue(
  entry: ComponentStyleEntry,
  field: ComponentField,
  value: ComponentFieldValue
): boolean {
  return accepted(entry, field, value) !== undefined
}

export function readComponentField(
  override: ComponentStyleOverride | undefined,
  field: ComponentField
): ComponentFieldValue | undefined {
  return field.choice === undefined ? override?.[field.axis] : override?.choices?.[field.choice]
}

/** Every field a component has changed. */
export function changedFields(override: ComponentStyleOverride | undefined): ComponentField[] {
  if (!override) return []
  const { choices, ...axes } = override
  return [
    ...Object.keys(choices ?? {}).map((choice) => ({ choice })),
    ...(Object.keys(axes) as ComponentAxis[]).map((axis) => ({ axis })),
  ]
}

function withField(
  entry: ComponentStyleEntry,
  override: ComponentStyleOverride | undefined,
  field: ComponentField,
  value: unknown
): ComponentStyleOverride {
  const next = accepted(entry, field, value)
  const { choices: stored, ...axes } = override ?? {}
  const choices = { ...stored }
  if (field.choice !== undefined) {
    if (next === undefined) delete choices[field.choice]
    else choices[field.choice] = String(next)
  } else if (next === undefined) {
    delete axes[field.axis]
  } else {
    Object.assign(axes, { [field.axis]: next })
  }
  return Object.keys(choices).length > 0 ? { ...axes, choices } : axes
}

/**
 * Set a field on some components. `undefined`, or the value the component comes
 * with, clears it. Components without the field are left as they are.
 */
export function setComponentField(
  styles: ComponentStyles,
  keys: readonly ComponentStyleKey[],
  field: ComponentField,
  value: ComponentFieldValue | undefined
): ComponentStyles {
  const next = { ...styles }
  for (const entry of COMPONENT_STYLE_REGISTRY) {
    if (!keys.includes(entry.key)) continue
    const override = withField(entry, next[entry.key], field, value)
    if (changedFields(override).length > 0) next[entry.key] = override
    else delete next[entry.key]
  }
  return next
}

/** Put back the components as they come: these, or all of them. */
export function resetComponents(
  styles: ComponentStyles,
  keys: readonly ComponentStyleKey[]
): ComponentStyles {
  const next = { ...styles }
  for (const key of keys) delete next[key]
  return next
}

/** Give other components the changes of one, as far as each can take them. */
export function spreadComponentChanges(
  styles: ComponentStyles,
  from: ComponentStyleKey,
  to: readonly ComponentStyleEntry[]
): { styles: ComponentStyles; changed: number } {
  const source = styles[from]
  let next = styles
  let changed = 0
  for (const entry of to) {
    if (entry.key === from) continue
    let took = false
    for (const field of changedFields(source)) {
      const value = readComponentField(source, field)
      if (value === undefined || !takesComponentValue(entry, field, value)) continue
      next = setComponentField(next, [entry.key], field, value)
      took = true
    }
    if (took) changed += 1
  }
  return { styles: next, changed }
}

/**
 * The changes that mean something here, from a stored row, an imported file or
 * a plugin's pack. Anything else (a component that is gone, an option it does
 * not have) is dropped.
 */
export function normalizeComponentStyles(value: unknown): ComponentStyles {
  const styles: ComponentStyles = {}
  if (!isRecord(value)) return styles
  for (const entry of COMPONENT_STYLE_REGISTRY) {
    const stored = value[entry.key]
    if (!isRecord(stored)) continue
    let override: ComponentStyleOverride = {}
    for (const axis of entry.axes) override = withField(entry, override, { axis }, stored[axis])
    const choices = isRecord(stored.choices) ? stored.choices : {}
    for (const { id } of entry.choices ?? [])
      override = withField(entry, override, { choice: id }, choices[id])
    if (changedFields(override).length > 0) styles[entry.key] = override
  }
  return styles
}
