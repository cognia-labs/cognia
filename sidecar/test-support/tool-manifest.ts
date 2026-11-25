// A tool manifest the size of a real session's. On 2026-11-25 a CLI session
// served 138 module tools, 149k characters and about 12k content-safety
// inspection nodes, which ran one shared 10k-node budget out. Entries carry
// the host-only fields the real ones do (plugin id, manifest path, timeout,
// approval flag), which the model never sees.

export interface ManifestEntry {
  name: string
  description: string
  jsonSchema: Record<string, unknown>
  pluginId: string
  manifestPath: string
  timeoutMs: number
  requiresApproval: boolean
}

/** `count` tools with twelve described string arguments each. */
export function realSizeToolManifest(count = 138): ManifestEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `module_tool_${index + 1}`,
    description:
      `Tool ${index + 1} of the module tool surface. ` +
      "It reads the workspace, checks its arguments and returns a structured result. ".repeat(2),
    jsonSchema: {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 12 }, (_, field) => [
          `field_${field}`,
          {
            type: "string",
            description: `Argument ${field + 1}: a path, an identifier or free text.`,
          },
        ])
      ),
      required: ["field_0"],
    },
    pluginId: `cognia-module-${index % 20}`,
    manifestPath: `/plugins/cognia-module-${index % 20}/plugin.json`,
    timeoutMs: 120_000,
    requiresApproval: false,
  }))
}
