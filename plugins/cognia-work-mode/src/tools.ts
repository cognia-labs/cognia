import {
  combineAbortSignals,
  definePluginTool,
  type PluginToolRegistration,
} from "@cognia/plugin-sdk"
import { ALL_DELIVERABLE_FORMATS, DELIVERABLE_KINDS } from "./deliverables"
import type {
  CreateDeliverableInput,
  ParallelWorkInput,
  ReviewDeliverableInput,
  UpdateDeliverableInput,
  WorkPluginContext,
} from "./runtime"
import { createWorkRuntime, DraftVersionConflict } from "./runtime"

const SPECIALIST_ROLES = ["researcher", "analyst", "deliverable-reviewer"]

export const WORK_TOOL_NAMES = [
  "work_create_deliverable",
  "work_update_deliverable",
  "work_review_deliverable",
  "work_parallelize",
] as const

const [
  CREATE_DELIVERABLE_TOOL,
  UPDATE_DELIVERABLE_TOOL,
  REVIEW_DELIVERABLE_TOOL,
  PARALLELIZE_TOOL,
] = WORK_TOOL_NAMES

/**
 * Per-tool budgets. A registered tool without `timeoutMs` gets 30 s; review
 * and parallel dispatch run whole subagent turns, and a spreadsheet goes
 * through cognia-office's workbook writer.
 */
export const WORK_TOOL_TIMEOUTS_MS = {
  create: 120_000,
  review: 300_000,
  parallelize: 600_000,
} as const

export function createWorkTools(
  ctx: WorkPluginContext,
  lifecycleSignal?: AbortSignal
): PluginToolRegistration[] {
  const runtime = createWorkRuntime(ctx)
  return [
    definePluginTool({
      name: CREATE_DELIVERABLE_TOOL,
      definition: {
        name: CREATE_DELIVERABLE_TOOL,
        preferredModes: ["work"],
        description:
          "Create and open a finished knowledge-work artifact. document/report: Markdown by " +
          'default, or format "docx" for a native Word document (cognia-documents; comments, ' +
          "tracked changes, DOCX export) built from the same Markdown. spreadsheet: pass CSV and " +
          "cognia-office writes a native workbook. presentation/site: sandboxed HTML. For PowerPoint choose pptx and supply a text outline, one title and body per slide, separated by --- lines.",
        timeoutMs: WORK_TOOL_TIMEOUTS_MS.create,
        parametersSchema: {
          type: "object",
          properties: {
            kind: { type: "string", enum: [...DELIVERABLE_KINDS] },
            format: {
              type: "string",
              enum: [...ALL_DELIVERABLE_FORMATS],
              description:
                "document/report: markdown (default) or docx; spreadsheet: xlsx; presentation: html or pptx; site: html.",
            },
            goal: {
              type: "string",
              minLength: 1,
              description: "Delivery goal for a new plan, if no specialist checkpoint.",
            },
            sources: {
              type: "array",
              items: { type: "string", minLength: 1 },
              description: "Evidence links or source references for this version.",
            },
            checkpointId: {
              type: "string",
              minLength: 1,
              description: "Work plan id from work_parallelize.",
            },
            columnTypes: {
              type: "array",
              items: { type: "string", enum: ["auto", "text", "number"] },
              description: "Spreadsheet column types in order. Use text for literal identifiers.",
            },
            title: { type: "string", minLength: 1 },
            content: {
              type: "string",
              minLength: 1,
              description: "Markdown, CSV, a PPTX slide outline, or HTML.",
            },
          },
          required: ["kind", "title", "content"],
          additionalProperties: false,
        },
      },
      execute: async (args, toolCtx) => {
        const combined = combineAbortSignals(toolCtx.signal, lifecycleSignal)
        try {
          return await runtime.createDeliverable({
            ...(args as unknown as CreateDeliverableInput),
            sessionId: toolCtx.sessionId,
            messageId: toolCtx.messageId,
            executionRunId: toolCtx.executionRunId,
            signal: combined?.signal,
          })
        } finally {
          combined?.cleanup()
        }
      },
    }),
    definePluginTool({
      name: UPDATE_DELIVERABLE_TOOL,
      definition: {
        name: UPDATE_DELIVERABLE_TOOL,
        preferredModes: ["work"],
        description:
          "Apply a complete revised title and/or content to an existing Markdown or HTML Work " +
          "artifact using its draft expectedVersion from artifact_read. On version-conflict, show the comparison, ask which edits to keep and read the current draft before reconciling. Respect staged review. Native workbooks, PPTX decks and DOCX documents are edited " +
          "with their own plugin's operations; this tool names them when refused.",
        parametersSchema: {
          type: "object",
          properties: {
            artifactId: { type: "string", minLength: 1 },
            expectedVersion: { type: "integer", minimum: 1 },
            title: { type: "string", minLength: 1 },
            content: { type: "string", minLength: 1 },
          },
          required: ["artifactId", "expectedVersion"],
          anyOf: [{ required: ["title"] }, { required: ["content"] }],
          additionalProperties: false,
        },
      },
      execute: async (args) => {
        try {
          return runtime.updateDeliverable(args as unknown as UpdateDeliverableInput)
        } catch (error) {
          if (error instanceof DraftVersionConflict) return error.comparison
          throw error
        }
      },
    }),
    definePluginTool({
      name: REVIEW_DELIVERABLE_TOOL,
      definition: {
        name: REVIEW_DELIVERABLE_TOOL,
        preferredModes: ["work"],
        description:
          "Run an independent reviewer subagent against explicit criteria and create a linked " +
          "review artifact. Native workbooks and documents are reviewed as their text. Returns " +
          "status (pass | pass-with-caveats | revise | unknown) with the verdict; very large " +
          "deliverables require continuation by startOffset or sheet and range (`truncated`).",
        timeoutMs: WORK_TOOL_TIMEOUTS_MS.review,
        parametersSchema: {
          type: "object",
          properties: {
            artifactId: { type: "string", minLength: 1 },
            checkpointId: { type: "string", minLength: 1 },
            startOffset: {
              type: "integer",
              minimum: 0,
              description: "Continue at the preceding scope.end, within the same version.",
            },
            expectedVersion: { type: "integer", minimum: 1 },
            sheet: { type: "string", minLength: 1 },
            range: { type: "string", minLength: 1, description: "A1 range on the named sheet." },
            verifyExport: {
              type: "boolean",
              description: "Generate and validate a native package in memory; no save dialog.",
            },
            criteria: {
              type: "array",
              minItems: 1,
              maxItems: 12,
              items: { type: "string", minLength: 1 },
            },
          },
          required: ["artifactId"],
          additionalProperties: false,
        },
      },
      execute: async (args, toolCtx) => {
        const combined = combineAbortSignals(toolCtx.signal, lifecycleSignal)
        try {
          return await runtime.reviewDeliverable(
            {
              ...(args as unknown as ReviewDeliverableInput),
              sessionId: toolCtx.sessionId,
              messageId: toolCtx.messageId,
              executionRunId: toolCtx.executionRunId,
            },
            { signal: combined?.signal }
          )
        } finally {
          combined?.cleanup()
        }
      },
    }),
    definePluginTool({
      name: PARALLELIZE_TOOL,
      definition: {
        name: PARALLELIZE_TOOL,
        preferredModes: ["work"],
        description:
          "Run 1–4 independent research, analysis, or review tasks concurrently. Save the goal and steps in a session plan. Pass checkpointId alone to start unattempted steps and retry recoverable failures. Waiting runs keep their original runId. Use the id on create and review. Do not use for simultaneous writes to one mutable source.",
        timeoutMs: WORK_TOOL_TIMEOUTS_MS.parallelize,
        parametersSchema: {
          type: "object",
          properties: {
            goal: { type: "string", minLength: 1 },
            checkpointId: { type: "string", minLength: 1 },
            tasks: {
              type: "array",
              minItems: 1,
              maxItems: 4,
              items: {
                type: "object",
                properties: {
                  role: { type: "string", enum: SPECIALIST_ROLES },
                  prompt: { type: "string", minLength: 1 },
                },
                required: ["role", "prompt"],
                additionalProperties: false,
              },
            },
            cwd: { type: "string", minLength: 1 },
          },
          oneOf: [{ required: ["tasks"] }, { required: ["checkpointId"] }],
          additionalProperties: false,
        },
      },
      execute: async (args, toolCtx) => {
        const combined = combineAbortSignals(toolCtx.signal, lifecycleSignal)
        try {
          return await runtime.runParallel(args as unknown as ParallelWorkInput, {
            sessionId: toolCtx.sessionId,
            messageId: toolCtx.messageId,
            executionRunId: toolCtx.executionRunId,
            reportProgress: toolCtx.reportProgress,
            signal: combined?.signal,
          })
        } finally {
          combined?.cleanup()
        }
      },
    }),
  ]
}
