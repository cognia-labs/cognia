/**
 * Workflow JSON import/export helpers — shared by the desktop canvas toolbar
 * and the mobile editor top bar so the file-download + parse/validate logic
 * lives in one place.
 */

import type { VisualWorkflow } from "@/types/workflow/visual"
import { DEFAULT_WORKFLOW_SETTINGS } from "@/types/workflow/visual"
import {
  validateGraphIntegrity,
  validateWorkflow,
  visualWorkflowSchema,
} from "@/lib/workflow/definition/validate"

const partialWorkflowSchema = visualWorkflowSchema.partial().required({ nodes: true, edges: true })

function safeFileName(name: string): string {
  return name.replace(/[^a-z0-9-_]+/gi, "_") || "workflow"
}

/** Trigger a browser download of the workflow as pretty-printed JSON. */
export function downloadWorkflowJson(wf: VisualWorkflow): void {
  const blob = new Blob([JSON.stringify(wf, null, 2)], { type: "application/json" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = `${safeFileName(wf.name)}.json`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

/**
 * Parse + shallow-validate imported workflow JSON. Throws with a readable
 * message on malformed input. Returns the parsed partial; callers merge it
 * onto the current workflow (preserving the existing id).
 */
export function parseWorkflowImport(jsonText: string): Partial<VisualWorkflow> {
  const parsed = JSON.parse(jsonText) as Partial<VisualWorkflow>
  return validateWorkflowShape(parsed)
}

function validateWorkflowShape(parsed: unknown): Partial<VisualWorkflow> {
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Top-level must be an object")
  }
  const raw = parsed as Partial<VisualWorkflow>
  if (!Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
    throw new Error("Missing 'nodes' or 'edges' array")
  }
  const complete =
    typeof raw.id === "string" &&
    raw.schemaVersion !== undefined &&
    typeof raw.name === "string" &&
    typeof raw.createdAt === "number" &&
    typeof raw.updatedAt === "number" &&
    raw.settings !== undefined
  if (complete) {
    const result = validateWorkflow(raw)
    if (!result.ok) throw new Error(result.errors.join("; "))
    return result.workflow as VisualWorkflow
  }

  const partial = partialWorkflowSchema.safeParse(raw)
  if (!partial.success) {
    throw new Error(
      partial.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")
    )
  }
  const graph = validateGraphIntegrity({
    id: "wf_import_validation",
    schemaVersion: partial.data.schemaVersion ?? 2,
    name: partial.data.name ?? "Imported workflow",
    createdAt: partial.data.createdAt ?? 0,
    updatedAt: partial.data.updatedAt ?? 0,
    nodes: partial.data.nodes,
    edges: partial.data.edges,
    settings: partial.data.settings ?? DEFAULT_WORKFLOW_SETTINGS,
  })
  if (graph.errors.length > 0) throw new Error(graph.errors.join("; "))
  return partial.data as Partial<VisualWorkflow>
}

/** Bundle envelope produced by {@link downloadWorkflowsBundle}. */
interface WorkflowsBundle {
  version: 1
  workflows: VisualWorkflow[]
}

function isBundle(value: unknown): value is WorkflowsBundle {
  return (
    !!value &&
    typeof value === "object" &&
    Array.isArray((value as { workflows?: unknown }).workflows)
  )
}

/**
 * Parse imported JSON that holds EITHER a single workflow OR a
 * `{ workflows: [...] }` bundle (as written by the library's bulk export).
 * Each workflow is shallow-validated; throws on the first malformed entry.
 * Always returns an array (length 1 for the single-workflow case).
 */
export function parseWorkflowsImport(jsonText: string): Partial<VisualWorkflow>[] {
  const parsed = JSON.parse(jsonText) as unknown
  if (isBundle(parsed)) {
    if (parsed.workflows.length === 0) {
      throw new Error("Bundle contains no workflows")
    }
    return parsed.workflows.map((wf) => validateWorkflowShape(wf))
  }
  return [validateWorkflowShape(parsed)]
}

/** Download several workflows as one `{ version, workflows }` bundle file. */
export function downloadWorkflowsBundle(workflows: VisualWorkflow[]): void {
  const bundle: WorkflowsBundle = { version: 1, workflows }
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = `workflows-${workflows.length}.json`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

export interface PreparedImportedWorkflow {
  /** Fresh workflow id allocated for this imported record. */
  id: string
  /** Original workflow id from the import JSON, if present. */
  sourceId?: string
  /** Sanitized workflow draft with in-bundle references rewritten to fresh ids. */
  draft: Partial<VisualWorkflow>
}

export interface PreparedWorkflowImportPlan {
  /** Ordered child-before-parent when acyclic so referenced children exist first. */
  entries: PreparedImportedWorkflow[]
  /** Number of node workflow references rewritten to freshly allocated bundle ids. */
  remappedReferences: number
  /** Distinct workflow ids referenced by nodes that were NOT part of the imported batch. */
  externalReferences: string[]
}

function defaultAllocateImportWorkflowId(): string {
  return "wf_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

/**
 * Prepare a batch of parsed imported workflows for persistence (ADV-09):
 *   1. Allocate fresh workflow ids for every entry and map `oldId → newId`.
 *   2. Rewrite in-bundle references (`flow.subworkflow`, `ai.ensemble`
 *      subworkflow target, and `trigger.workflow.completed`) to the fresh ids.
 *   3. Strip stale `published` envelopes so fresh copies require explicit publish.
 *   4. Order children before parents (cycle-safe) and report unresolved
 *      external workflow references so the caller can warn the user.
 */
export function prepareImportedWorkflowsForCreation(
  workflows: ReadonlyArray<Partial<VisualWorkflow>>,
  allocateId: () => string = defaultAllocateImportWorkflowId
): PreparedWorkflowImportPlan {
  const idMap = new Map<string, string>()
  const allocated: Array<{ id: string; sourceId?: string; raw: Partial<VisualWorkflow> }> = []
  const usedIds = new Set<string>()
  for (const wf of workflows) {
    let nextId = allocateId()
    while (usedIds.has(nextId)) nextId = allocateId()
    usedIds.add(nextId)
    const sourceId = typeof wf.id === "string" && wf.id.trim().length > 0 ? wf.id.trim() : undefined
    if (sourceId && !idMap.has(sourceId)) idMap.set(sourceId, nextId)
    allocated.push({ id: nextId, sourceId, raw: wf })
  }

  let remappedReferences = 0
  const externalRefSet = new Set<string>()
  const depsByEntryId = new Map<string, Set<string>>()

  const rewriteRef = (
    ownerId: string,
    rawTarget: unknown
  ): { next: string; changed: boolean } | undefined => {
    if (typeof rawTarget !== "string") return undefined
    const trimmed = rawTarget.trim()
    if (!trimmed) return undefined
    const mapped = idMap.get(trimmed)
    if (mapped) {
      remappedReferences += 1
      if (mapped !== ownerId) {
        let deps = depsByEntryId.get(ownerId)
        if (!deps) {
          deps = new Set()
          depsByEntryId.set(ownerId, deps)
        }
        deps.add(mapped)
      }
      return { next: mapped, changed: mapped !== rawTarget }
    }
    externalRefSet.add(trimmed)
    return undefined
  }

  const byId = new Map<string, PreparedImportedWorkflow>()
  for (const item of allocated) {
    const cloned = structuredClone(item.raw)
    delete cloned.id
    delete cloned.published
    if (Array.isArray(cloned.nodes)) {
      cloned.nodes = cloned.nodes.map((node) => {
        const params = (node.data?.params ?? {}) as Record<string, unknown>
        if (node.type === "flow.subworkflow" || node.type === "trigger.workflow.completed") {
          const rewritten = rewriteRef(item.id, params.workflowId)
          if (rewritten?.changed) {
            return {
              ...node,
              data: { ...node.data, params: { ...params, workflowId: rewritten.next } },
            }
          }
          return node
        }
        if (node.type === "ai.ensemble") {
          const target =
            params.target && typeof params.target === "object"
              ? (params.target as Record<string, unknown>)
              : undefined
          if (target?.kind === "subworkflow") {
            const rewritten = rewriteRef(item.id, target.workflowId)
            if (rewritten?.changed) {
              return {
                ...node,
                data: {
                  ...node.data,
                  params: { ...params, target: { ...target, workflowId: rewritten.next } },
                },
              }
            }
          }
        }
        return node
      })
    }
    byId.set(item.id, {
      id: item.id,
      ...(item.sourceId ? { sourceId: item.sourceId } : {}),
      draft: cloned,
    })
  }

  // Order dependencies (children) before dependents (parents) when acyclic.
  const ordered: PreparedImportedWorkflow[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const visit = (id: string) => {
    if (visited.has(id) || visiting.has(id)) return
    visiting.add(id)
    for (const dep of depsByEntryId.get(id) ?? []) {
      visit(dep)
    }
    visiting.delete(id)
    visited.add(id)
    const entry = byId.get(id)
    if (entry) ordered.push(entry)
  }
  for (const item of allocated) visit(item.id)

  return {
    entries: ordered,
    remappedReferences,
    externalReferences: [...externalRefSet],
  }
}
