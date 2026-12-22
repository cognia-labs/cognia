// The `remote-workflow-tools` capability port (ADR-0250 §14): what the `wf_*`
// tools of a remote workflow lease do with the graph the lease lets them read.
// The plugin tool bridge (`lib/plugin/bridge/remote-workflow-tools.ts`) owns the
// lease: which tools it grants, the arguments they take and when it ends. The
// workflow module (`lib/workflow/module.ts`) provides the graph half. With no
// provider the bridge refuses the call.

interface RemoteWorkflowGraph {
  workflowId: string
  /** The workflow file as the lease's Host read it, not yet checked. */
  content: string
  /** Where a proposal waits for review. */
  proposalKey: string
  /** Throws once the lease ended or the call was cancelled. */
  assertLive(): void
  /** Asks the Host again, right before a proposal opens. Throws when refused. */
  recheck(): Promise<void>
}

export type RemoteWorkflowToolCall = RemoteWorkflowGraph &
  (
    | { tool: "wf_read_graph" }
    | { tool: "wf_propose_batch"; summary: string; ops: readonly Record<string, unknown>[] }
    | {
        tool: "wf_apply_template"
        templateId: string
        slots?: Record<string, string | number>
        summary?: string
      }
  )

export interface RemoteWorkflowToolsPort {
  /** Reads the graph, or stages a proposal for review. It never writes the graph. */
  run(call: RemoteWorkflowToolCall): Promise<Record<string, unknown>>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "remote-workflow-tools": RemoteWorkflowToolsPort
  }
}
