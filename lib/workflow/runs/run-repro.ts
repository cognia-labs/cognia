/**
 * Isolated failure reproduction from historical runs (Gap 1).
 *
 * Extracts trigger inputs and completed step outputs from a historical run,
 * deterministically redacts sensitive values (tokens, secrets, PII patterns)
 * for explicit user review, diffs the run's immutable snapshot against the
 * current editable draft, and stages a short-lived browser handoff into the
 * editor's existing `pinData` + isolated draft preview flow.
 */

import type {
  RunStatus,
  VisualWorkflow,
  WorkflowRunEventRow,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

const SENSITIVE_KEY_PATTERN =
  /(pass(word|phrase)?|secret|token|api[-_]?key|auth(orization)?|cookie|session[-_]?id|private[-_]?key|client[-_]?secret|access[-_]?key|refresh[-_]?token|bearer|ssn|credit[-_]?card|phone|mobile|email)/i

const SENSITIVE_STRING_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "bearer", regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi },
  { label: "api-key", regex: /\b(?:sk|pk|rk|ghp|gho|xoxb|xoxp|AKIA)[A-Za-z0-9_-]{8,}\b/g },
  { label: "jwt", regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { label: "email", regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
]

export const REDACTED_MARKER = "[REDACTED]"

export interface ReproRedactionResult<T = unknown> {
  value: T
  redactedCount: number
  redactedPaths: string[]
}

function redactStringValue(
  raw: string,
  path: string,
  paths: string[]
): { value: string; count: number } {
  let out = raw
  let count = 0
  for (const { regex } of SENSITIVE_STRING_PATTERNS) {
    regex.lastIndex = 0
    if (regex.test(out)) {
      regex.lastIndex = 0
      out = out.replace(regex, REDACTED_MARKER)
      count += 1
    }
  }
  if (count > 0) paths.push(path)
  return { value: out, count }
}

/**
 * Recursively redact sensitive keys and secret/PII token patterns from an
 * arbitrary JSON-compatible run payload so operators can review and safely pin
 * historical data into a draft editor session.
 */
export function redactReproValue<T = unknown>(input: T, rootPath = "$"): ReproRedactionResult<T> {
  const redactedPaths: string[] = []
  let redactedCount = 0

  const walk = (value: unknown, path: string, seen: WeakSet<object>): unknown => {
    if (value === null || value === undefined) return value
    if (typeof value === "string") {
      const res = redactStringValue(value, path, redactedPaths)
      redactedCount += res.count
      return res.value
    }
    if (typeof value !== "object") return value
    if (seen.has(value)) return "[Circular]"
    seen.add(value)
    if (Array.isArray(value)) {
      return value.map((item, idx) => walk(item, `${path}[${idx}]`, seen))
    }
    const out: Record<string, unknown> = {}
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const childPath = `${path}.${key}`
      if (
        SENSITIVE_KEY_PATTERN.test(key) &&
        nested !== undefined &&
        nested !== null &&
        nested !== ""
      ) {
        out[key] = REDACTED_MARKER
        redactedCount += 1
        redactedPaths.push(childPath)
      } else {
        out[key] = walk(nested, childPath, seen)
      }
    }
    return out
  }

  const redacted = walk(input, rootPath, new WeakSet()) as T
  return { value: redacted, redactedCount, redactedPaths }
}

export interface RunReproCandidate {
  nodeId: string
  label: string
  nodeType: string
  role: "trigger" | "step"
  value: unknown
  redactedValue: unknown
  redactedCount: number
  redactedPaths: string[]
  /** True when the run failed at this step (not eligible as a completed output pin). */
  failedHere?: boolean
}

export interface RunReproDraftDiff {
  sameVersion: boolean
  addedNodeIds: string[]
  removedNodeIds: string[]
  modifiedNodeIds: string[]
}

/**
 * Extract selectable trigger payload and completed step outputs from a run +
 * its event log in chronological order.
 */
export function extractRunReproCandidates(
  run: WorkflowRunRow,
  events: readonly WorkflowRunEventRow[]
): RunReproCandidate[] {
  const nodeMap = new Map(run.workflowSnapshot.nodes.map((node) => [node.id, node]))
  const candidates: RunReproCandidate[] = []
  const seen = new Set<string>()

  // 1. Trigger payload candidate (bound to triggerId or first matching trigger node).
  const triggerNode =
    (run.triggerId ? nodeMap.get(run.triggerId) : undefined) ??
    run.workflowSnapshot.nodes.find((node) => node.type === run.triggerKind) ??
    run.workflowSnapshot.nodes.find((node) => node.type.startsWith("trigger."))

  if (triggerNode && run.triggerPayload !== undefined) {
    const redaction = redactReproValue(run.triggerPayload, triggerNode.id)
    candidates.push({
      nodeId: triggerNode.id,
      label: triggerNode.data.label || triggerNode.id,
      nodeType: triggerNode.type,
      role: "trigger",
      value: run.triggerPayload,
      redactedValue: redaction.value,
      redactedCount: redaction.redactedCount,
      redactedPaths: redaction.redactedPaths,
    })
    seen.add(triggerNode.id)
  }

  // 2. Completed step outputs (latest completion per stepId wins).
  const latestStepOutput = new Map<string, unknown>()
  for (const event of events) {
    if (event.type !== "step_completed" || !event.stepId) continue
    const payload = event.payload as { output?: unknown } | undefined
    if (payload && "output" in payload) {
      latestStepOutput.set(event.stepId, payload.output)
    } else if (event.payload !== undefined) {
      latestStepOutput.set(event.stepId, event.payload)
    }
  }

  for (const [stepId, output] of latestStepOutput.entries()) {
    if (seen.has(stepId)) continue
    const node = nodeMap.get(stepId)
    const redaction = redactReproValue(output, stepId)
    candidates.push({
      nodeId: stepId,
      label: node?.data.label ?? stepId,
      nodeType: node?.type ?? "unknown",
      role: "step",
      value: output,
      redactedValue: redaction.value,
      redactedCount: redaction.redactedCount,
      redactedPaths: redaction.redactedPaths,
    })
    seen.add(stepId)
  }

  return candidates
}

/** Compare the historical run's frozen snapshot against the live editable draft. */
export function diffRunSnapshotVsDraft(
  snapshot: VisualWorkflow,
  draft: VisualWorkflow,
  sourceVersionId?: string
): RunReproDraftDiff {
  const snapNodes = new Map(snapshot.nodes.map((node) => [node.id, node]))
  const draftNodes = new Map(draft.nodes.map((node) => [node.id, node]))

  const addedNodeIds: string[] = []
  const removedNodeIds: string[] = []
  const modifiedNodeIds: string[] = []

  for (const [id, node] of draftNodes) {
    const prev = snapNodes.get(id)
    if (!prev) {
      addedNodeIds.push(id)
      continue
    }
    const prevSig = JSON.stringify({
      type: prev.type,
      typeVersion: prev.typeVersion,
      params: prev.data.params,
      disabled: prev.data.disabled ?? false,
    })
    const nextSig = JSON.stringify({
      type: node.type,
      typeVersion: node.typeVersion,
      params: node.data.params,
      disabled: node.data.disabled ?? false,
    })
    if (prevSig !== nextSig) modifiedNodeIds.push(id)
  }
  for (const id of snapNodes.keys()) {
    if (!draftNodes.has(id)) removedNodeIds.push(id)
  }

  const sameVersion =
    addedNodeIds.length === 0 &&
    removedNodeIds.length === 0 &&
    modifiedNodeIds.length === 0 &&
    (!sourceVersionId || draft.published?.versionId === sourceVersionId)

  return { sameVersion, addedNodeIds, removedNodeIds, modifiedNodeIds }
}

/** Build `pinData` map from the user's selected candidates with redaction applied. */
export function buildReproPins(
  candidates: readonly RunReproCandidate[],
  selectedNodeIds: ReadonlySet<string>,
  options: { applyRedaction?: boolean } = {}
): {
  pinData: Record<string, unknown>
  pinnedNodeIds: string[]
  redactedCount: number
  redactedPaths: string[]
} {
  const applyRedaction = options.applyRedaction !== false
  const pinData: Record<string, unknown> = {}
  const pinnedNodeIds: string[] = []
  let redactedCount = 0
  const redactedPaths: string[] = []

  for (const candidate of candidates) {
    if (!selectedNodeIds.has(candidate.nodeId)) continue
    pinnedNodeIds.push(candidate.nodeId)
    if (applyRedaction) {
      pinData[candidate.nodeId] = candidate.redactedValue
      redactedCount += candidate.redactedCount
      redactedPaths.push(...candidate.redactedPaths)
    } else {
      pinData[candidate.nodeId] = candidate.value
    }
  }

  return { pinData, pinnedNodeIds, redactedCount, redactedPaths }
}

export interface WorkflowReproSession {
  workflowId: string
  sourceRunId: string
  sourceRunStatus: RunStatus
  sourceRunStartedAt: number
  sourceVersionId?: string
  failedStepId?: string
  pinnedNodeIds: string[]
  pinData: Record<string, unknown>
  redactedCount: number
  redactionConfirmed: boolean
  diff?: RunReproDraftDiff
  stagedAt: number
}

const STORAGE_KEY_PREFIX = "cognia:workflow-repro:"
const memoryHandoffs = new Map<string, WorkflowReproSession>()

function storageKey(workflowId: string, runId: string): string {
  return `${STORAGE_KEY_PREFIX}${workflowId}:${runId}`
}

/** Stage an isolated repro payload for the editor route to consume on open. */
export function stageRunReproHandoff(session: WorkflowReproSession): void {
  const key = storageKey(session.workflowId, session.sourceRunId)
  memoryHandoffs.set(key, session)
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      window.sessionStorage.setItem(key, JSON.stringify(session))
    }
  } catch {
    // sessionStorage may be unavailable or full; in-memory handoff still works in-tab.
  }
}

/** Consume (and remove) a previously staged repro handoff for `(workflowId, runId)`. */
export function consumeRunReproHandoff(
  workflowId: string,
  runId: string
): WorkflowReproSession | undefined {
  const key = storageKey(workflowId, runId)
  const mem = memoryHandoffs.get(key)
  memoryHandoffs.delete(key)
  let stored: WorkflowReproSession | undefined
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      const raw = window.sessionStorage.getItem(key)
      window.sessionStorage.removeItem(key)
      if (raw) stored = JSON.parse(raw) as WorkflowReproSession
    }
  } catch {
    // ignore storage read errors
  }
  return mem ?? stored
}
