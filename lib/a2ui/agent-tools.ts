/**
 * The a2ui module's tool family (ADR-0250 §14 amendment): the standard
 * component descriptors, loaded on demand (T03).
 *
 * A turn that renders A2UI used to carry a starting descriptor for every
 * standard component in its system prompt, about half of the whole A2UI
 * section, though a reply uses a handful of components. The section now lists
 * the component types and this tool returns the descriptors the model asks
 * for: an example tree from the editor's component factories and the
 * component's enum values, the exact text the inline block carried. The kernel
 * offers the tool only to a run it resolved with A2UI on
 * (`ToolSurfaceContext.a2ui`), and the protocol section falls back to the
 * inline block when the turn does not carry the tool
 * (`./ports/system-prompt.ts`).
 */

import type { ModuleToolEntry, ModuleToolFamily } from "@/lib/modules/manifest-types"
import { getStandardComponentTypes } from "./catalog"
import { createA2UIComponentBundle } from "./component-definitions"
import { getA2UIEnumPropertyDefinitions } from "./component-properties"

export const A2UI_COMPONENT_DESCRIPTORS_TOOL = "a2ui_component_descriptors"

/** Most component types one call returns. */
export const A2UI_DESCRIPTOR_LIMIT = 20

/** One standard component's starting descriptor, as the inline block printed it. */
export interface A2UIComponentDescriptor {
  component: string
  example: unknown
  enums: unknown
}

export function standardComponentDescriptor(type: string): A2UIComponentDescriptor {
  return {
    component: type,
    example: createA2UIComponentBundle(type, "example").components,
    enums: getA2UIEnumPropertyDefinitions(type),
  }
}

/** Every standard descriptor, one JSON object per line: the inline fallback block's body. */
export function standardComponentDescriptorLines(): string[] {
  return getStandardComponentTypes().map((type) =>
    JSON.stringify(standardComponentDescriptor(type))
  )
}

const ENTRY: ModuleToolEntry = {
  name: A2UI_COMPONENT_DESCRIPTORS_TOOL,
  description:
    "Return the starting descriptors of standard A2UI components: an example component tree from the editor's factories and the allowed enum values. Call it with the component types you are about to use when you are unsure of their fields.",
  jsonSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      components: {
        type: "array",
        minItems: 1,
        maxItems: A2UI_DESCRIPTOR_LIMIT,
        items: { type: "string", minLength: 1, maxLength: 64 },
        description: 'Standard component types, e.g. ["DatePicker", "Tabs"].',
      },
    },
    required: ["components"],
  },
}

/** One call: the descriptors for the named types, and the names that match none. */
export function describeA2UIComponents(args: Record<string, unknown>): unknown {
  const requested = args.components
  if (
    Object.keys(args).some((key) => key !== "components") ||
    !Array.isArray(requested) ||
    requested.length === 0 ||
    requested.length > A2UI_DESCRIPTOR_LIMIT ||
    requested.some((name) => typeof name !== "string" || !name.trim())
  )
    return { ok: false, code: "invalid_arguments" }
  const byName = new Map(getStandardComponentTypes().map((type) => [type.toLowerCase(), type]))
  const descriptors: A2UIComponentDescriptor[] = []
  const unknown: string[] = []
  const seen = new Set<string>()
  for (const name of requested as string[]) {
    const type = byName.get(name.trim().toLowerCase())
    if (!type) {
      unknown.push(name)
      continue
    }
    if (seen.has(type)) continue
    seen.add(type)
    descriptors.push(standardComponentDescriptor(type))
  }
  return { ok: true, descriptors, ...(unknown.length ? { unknown } : {}) }
}

export const toolFamily: ModuleToolFamily = {
  surface: (ctx) => (ctx.a2ui === true ? { tools: [ENTRY] } : null),
  run: async (name, args) =>
    name === A2UI_COMPONENT_DESCRIPTORS_TOOL
      ? describeA2UIComponents(args)
      : { ok: false, code: "unknown_tool" },
}
