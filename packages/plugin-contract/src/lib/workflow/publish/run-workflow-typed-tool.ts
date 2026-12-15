/**
 * The plugin contract's share of `lib/workflow/publish/run-workflow-typed-tool.ts`, which re-exports these.
 */
export type RunWorkflowTypedResult =
  | {
      ok: true
      workflowId: string
      workflowName: string
      runId: string
      status?: string
      output: unknown
    }
  | {
      ok: false
      runId?: string
      status?: string
      error: { code: string; message: string; detail?: unknown }
    }
