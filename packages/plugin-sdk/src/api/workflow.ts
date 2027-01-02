/**
 * Plugin SDK — `workflow` capability surface (ADR-0017).
 *
 * Re-exports the type contracts plugins use to contribute custom workflow
 * node executors and trigger sources to the visual editor + runtime. The
 * runtime API (`ctx.workflow.registerNode` / `registerTrigger`) lives on
 * `PluginContext` and is re-exported from `@cognia/plugin-sdk/context` as
 * `PluginWorkflowAPI`. The manifest-side block (`PluginManifestWorkflowsBlock`)
 * is re-exported here for static authoring.
 *
 * Source: `types/plugin/plugin-workflow.ts`.
 */

/** The kind your node or trigger has in the catalog, in templates and in saved workflows. */
export { prefixPluginKind } from "@cognia/plugin-contract/lib/plugin/bridge/kind-prefix"

export type {
  PluginNodeContext,
  PluginNodeDef,
  PluginNodeExecuteFn,
  PluginNodeFindOutcomeFn,
  PluginNodeTargetFn,
  PluginTriggerDef,
  PluginTriggerHandle,
  PluginTriggerStartContext,
  PluginTriggerLogger,
  PluginTriggerEmitOptions,
  PluginTriggerEmitResult,
  PluginTriggerRejection,
  PluginManifestNodeDef,
  PluginManifestTriggerDef,
  PluginManifestWorkflowsBlock,
} from "@cognia/plugin-contract/types/plugin/plugin-workflow"

/**
 * The visual-workflow domain vocabulary a node/trigger implementation speaks:
 * the graph it is embedded in, the node data it reads, and the execution
 * context/result it exchanges with the runtime.
 */
export type {
  StepExecutionContext,
  StepExecutionResult,
  TriggerEvent,
  VisualWorkflow,
  WorkflowEdge,
  WorkflowNode,
  WorkflowNodeData,
  WorkflowNodeKind,
  WorkflowRunOrigin,
  WorkflowStepFinding,
  WorkflowStepTarget,
  WorkflowTriggeredFrom,
} from "@cognia/plugin-contract/types/workflow/visual"
