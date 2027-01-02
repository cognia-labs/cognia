/**
 * Workflow JSON import/export helpers — shared by the desktop canvas toolbar
 * and the mobile editor top bar so the file-download + parse/validate logic
 * lives in one place.
 */

import type { VisualWorkflow, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { DEFAULT_WORKFLOW_SETTINGS } from "@cognia/plugin-contract/types/workflow/visual"
import type { EditorStore } from "./store"
import { workflowContentOf } from "@/lib/workflow/definition/content"
import { assertWorkflowWritable } from "@/lib/workflow/definition/read-only"
import { nodeCatalogEntry } from "@/lib/workflow/nodes/catalog"
import type { WorkflowVersionExport } from "@/lib/workflow/versioning/version-workbench"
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

/**
 * Replace an editor's content with an exported workflow's, as one step Undo
 * takes back. The open workflow keeps its identity, its place in the library,
 * what is published of it and whether it can be edited. A file that holds only
 * part of a workflow replaces that part. Throws on malformed input, and when the
 * open workflow is read-only.
 */
export function importWorkflowJson(store: EditorStore, jsonText: string): void {
  const imported = parseWorkflowImport(jsonText)
  const { toWorkflow, applyWorkflowTransaction } = store.getState()
  const current = toWorkflow()
  assertWorkflowWritable(current)
  const content = workflowContentOf(imported)
  const replaced = isWholeWorkflow(imported)
    ? content
    : Object.fromEntries(Object.entries(content).filter(([, value]) => value !== undefined))
  applyWorkflowTransaction({ ...current, ...replaced })
}

function isWholeWorkflow(raw: Partial<VisualWorkflow>): raw is VisualWorkflow {
  return (
    typeof raw.id === "string" &&
    raw.schemaVersion !== undefined &&
    typeof raw.name === "string" &&
    typeof raw.createdAt === "number" &&
    typeof raw.updatedAt === "number" &&
    raw.settings !== undefined
  )
}

/** The definition in a version archive (`exportWorkflowVersion`), or the value itself. */
function workflowIn(parsed: unknown): unknown {
  const archive = parsed as Partial<WorkflowVersionExport> | null
  return archive?.format === "cognia-workflow-version"
    ? archive.workflowVersion?.definition
    : parsed
}

function validateWorkflowShape(input: unknown): Partial<VisualWorkflow> {
  const parsed = workflowIn(input)
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Top-level must be an object")
  }
  const raw = parsed as Partial<VisualWorkflow>
  if (!Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
    throw new Error("Missing 'nodes' or 'edges' array")
  }
  if (isWholeWorkflow(raw)) {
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
  /**
   * The workflows, those that refer to one another together. A group is created
   * as a whole or not at all: a workflow without the one it calls cannot run.
   */
  groups: PreparedImportedWorkflow[][]
  /** Distinct workflow ids referenced by nodes that were NOT part of the imported batch. */
  externalReferences: string[]
  /**
   * Steps pinned to a version of a workflow of the batch. A file holds no
   * versions, and the copy has none yet, so these steps keep a pin that fails
   * their run until the user picks a version: running another one instead would
   * answer for the wrong workflow.
   */
  unresolvedVersions: { workflowId: string; stepId: string; step: string }[]
}

function defaultAllocateImportWorkflowId(): string {
  return "wf_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

/**
 * Prepare a batch of parsed imported workflows for persistence (ADV-09):
 *   1. Allocate fresh workflow ids for every entry and map `oldId → newId`.
 *   2. Point the steps that name another workflow of the batch (each kind says
 *      in its catalog entry which params do, `workflowRef`) at its fresh id.
 *   3. Strip stale `published` envelopes so fresh copies require explicit publish.
 *   4. Group the workflows that refer to one another, and report references to
 *      workflows outside the batch so the caller can warn the user.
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

  const externalRefSet = new Set<string>()
  const unresolvedVersions: PreparedWorkflowImportPlan["unresolvedVersions"] = []
  const linked = new Map(allocated.map(({ id }) => [id, new Set<string>()]))

  const relinked = (ownerId: string, node: WorkflowNode): WorkflowNode => {
    const ref = nodeCatalogEntry(node.type, node.typeVersion).workflowRef
    if (!ref) return node
    const params = (node.data?.params ?? {}) as Record<string, unknown>
    const target = typeof params[ref.id] === "string" ? (params[ref.id] as string).trim() : ""
    // An expression only names a workflow once the step runs.
    if (!target || target.includes("{{")) return node
    const counts = !ref.when || params[ref.when.param] === ref.when.is
    const copy = idMap.get(target)
    if (!copy) {
      if (counts) externalRefSet.add(target)
      return node
    }
    if (counts) {
      linked.get(ownerId)!.add(copy)
      linked.get(copy)!.add(ownerId)
      const version = ref.version ? params[ref.version] : undefined
      if (typeof version === "string" && version.trim()) {
        unresolvedVersions.push({ workflowId: ownerId, stepId: node.id, step: node.data.label })
      }
    }
    return { ...node, data: { ...node.data, params: { ...params, [ref.id]: copy } } }
  }

  const byId = new Map<string, PreparedImportedWorkflow>()
  for (const item of allocated) {
    const cloned = structuredClone(item.raw)
    delete cloned.id
    delete cloned.published
    if (Array.isArray(cloned.nodes)) {
      cloned.nodes = cloned.nodes.map((node) => relinked(item.id, node))
    }
    byId.set(item.id, {
      id: item.id,
      ...(item.sourceId ? { sourceId: item.sourceId } : {}),
      draft: cloned,
    })
  }

  const groups: PreparedImportedWorkflow[][] = []
  const grouped = new Set<string>()
  for (const { id } of allocated) {
    if (grouped.has(id)) continue
    const group = new Set([id])
    // A set visits what is added to it while it is being iterated.
    for (const member of group) for (const other of linked.get(member)!) group.add(other)
    for (const member of group) grouped.add(member)
    groups.push([...group].map((member) => byId.get(member)!))
  }

  return {
    groups,
    externalReferences: [...externalRefSet],
    unresolvedVersions,
  }
}
