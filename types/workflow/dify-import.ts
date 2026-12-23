import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

export type DifyImportBlockerCode =
  | "invalid_yaml"
  | "invalid_envelope"
  | "unsupported_version"
  | "unsupported_node"
  | "unsupported_setting"
  | "invalid_node"
  | "invalid_graph"
  | "workflow_conflict"
  | "missing_plugin"
  | "missing_model"
  | "missing_tool"
  | "missing_knowledge"
  | "secret_value_present"
  | "unsupported_reference"

interface DifyImportFinding<Code extends string> {
  code: Code
  /** Which text describes it (`lib/workflow/portability/dify-issues.ts`). */
  reason: string
  path: string
  /** The English text, for errors and logs. The UI translates `reason`. */
  message: string
  values: Record<string, string>
  /** Title of the Dify node it concerns. */
  node?: string
}

export type DifyImportIssue = DifyImportFinding<DifyImportBlockerCode>

export type DifyImportWarning = DifyImportFinding<
  "older_dsl_version" | "feature_not_ported" | "reference_differs"
>

export type DifyToolBinding =
  | { kind: "plugin"; pluginId: string; toolName: string }
  | { kind: "mcp"; serverId: string; toolName: string }

export interface DifyModelTarget {
  provider: string
  model: string
}

/**
 * Something of the Dify workspace the workflow uses, and what stands in for it
 * here. Without a `target` the import is blocked.
 */
export type DifyImportBinding = {
  /** Stable within one file; what a choice is stored under. */
  key: string
  /** Titles of the Dify nodes that use it. */
  nodes: string[]
} & (
  | { kind: "model"; provider: string; model: string; target?: DifyModelTarget }
  | { kind: "tool"; providerId: string; toolName: string; target?: DifyToolBinding }
  | { kind: "knowledge"; datasetId: string; target?: string }
)

export interface DifyImportPreflight {
  profile: "dify-1.16"
  ok: boolean
  workflow?: VisualWorkflow
  appMode?: "workflow" | "chatflow"
  bindings: DifyImportBinding[]
  blockers: DifyImportIssue[]
  warnings: DifyImportWarning[]
}

export interface DifyImportResolver {
  resolvePlugin(input: {
    uniqueIdentifier: string
    currentIdentifier?: string
  }): Promise<string | undefined>
  resolveModel(input: DifyModelTarget): Promise<DifyModelTarget | undefined>
  resolveTool(input: { providerId: string; toolName: string }): Promise<DifyToolBinding | undefined>
  resolveKnowledge(datasetId: string): Promise<string | undefined>
}
