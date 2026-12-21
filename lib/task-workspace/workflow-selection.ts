import { remoteWorkflowSession } from "./remote-workflow"

export type WorkflowChoice = Readonly<{
  id: string
  label: string
  providerId: string
  propose: boolean
}>
type Target = { sessionId: string; squadId?: string }
type Selection = Target & { id: string; state: "connecting" | "ready" | "unavailable" }
type Catalog = {
  choices: readonly WorkflowChoice[]
  open: (id: string, target: Target) => Promise<void>
}
let catalog: Catalog | undefined
const listeners = new Set<() => void>()
const selections = new Map<string, Selection>()
let revision = 0
function changed() {
  revision++
  for (const notify of listeners) notify()
}
export function subscribeWorkflowChoices(notify: () => void) {
  listeners.add(notify)
  return () => {
    listeners.delete(notify)
  }
}
export function workflowChoiceRevision() {
  return revision
}
export function workflowChoices() {
  return catalog?.choices ?? []
}
export function workflowSelection(sessionId: string) {
  return selections.get(sessionId)
}

/** A durable denial marker, never a grant. Only a matching private Host journal can restore a selection. */
export function requiresWorkflowChoice(session?: object | null) {
  return !!session && "workflowSelectionRequired" in session
}

export async function markWorkflowSelectionRequired(sessionId: string, pin?: string) {
  const { getSession, updateSession } = await import("@/lib/db/sessions")
  const session = await getSession(sessionId)
  if (
    !session ||
    session.hostBinding ||
    session.projectThread ||
    session.collaboration ||
    session.executionContext?.workspaceBinding?.kind === "ssh" ||
    (session.runtimeRef &&
      (session.runtimeRef.kind !== "builtin" || session.runtimeRef.engine !== "ai-sdk"))
  )
    throw new Error("Workflow selection requires a local Cognia conversation")
  if ("workflowSelectionRequired" in session) {
    if (pin && session.workflowSelectionRequired === "pending:" + pin) return "pending" as const
    if (!pin || session.workflowSelectionRequired !== pin)
      throw new Error("Workflow selection mismatch")
    return "resume" as const
  }
  const marker: Parameters<typeof updateSession>[1] & { workflowSelectionRequired: true | string } =
    {
      workflowSelectionRequired: pin ? "pending:" + pin : true,
    }
  await updateSession(sessionId, marker)
  return "new" as const
}

export async function confirmWorkflowSelection(sessionId: string, pin: string) {
  const { getSession, updateSession } = await import("@/lib/db/sessions")
  const session = await getSession(sessionId)
  if (
    !session ||
    !("workflowSelectionRequired" in session) ||
    session.workflowSelectionRequired !== "pending:" + pin
  )
    throw new Error("Workflow selection changed")
  const marker: Parameters<typeof updateSession>[1] & { workflowSelectionRequired: string } = {
    workflowSelectionRequired: pin,
  }
  await updateSession(sessionId, marker)
}

// Only the Host owns the opener. UI and chat receive opaque identifiers.
export function installWorkflowChoices(source: Catalog, signal: AbortSignal) {
  signal.throwIfAborted()
  if (catalog) throw new Error("Workflow catalog already installed")
  catalog = source
  signal.addEventListener(
    "abort",
    () => {
      catalog = undefined
      for (const [key, selection] of selections)
        selections.set(key, { ...selection, state: "unavailable" })
      changed()
    },
    { once: true }
  )
  changed()
}

export function invalidateWorkflowChoice(sessionId: string) {
  const prior = selections.get(sessionId)
  if (prior) {
    selections.set(sessionId, { ...prior, state: "unavailable" })
    changed()
  }
}

export async function selectWorkflowWorkspace(id: string, { sessionId, squadId }: Target) {
  const source = catalog
  const option = source?.choices.find((choice) => choice.id === id)
  const prior = selections.get(sessionId)
  if (prior?.state === "ready" && prior.id === id && prior.squadId === squadId) {
    assertWorkflowChoice({ sessionId, squadId })
    return
  }
  if (!source || !sessionId || !option || prior || remoteWorkflowSession(sessionId))
    throw new Error("Workflow selection unavailable")
  const request = { id, sessionId, squadId }
  selections.set(sessionId, { ...request, state: "connecting" })
  changed()
  try {
    await source.open(id, { sessionId, squadId })
    const lease = remoteWorkflowSession(sessionId)
    if (
      source !== catalog ||
      lease?.providerId !== option.providerId ||
      lease.squadId !== squadId ||
      (squadId && lease.propose)
    )
      throw new Error("Workflow selection mismatch")
    selections.set(sessionId, { ...request, state: "ready" })
    changed()
  } catch (error) {
    invalidateWorkflowChoice(sessionId)
    throw error
  }
}

export function assertWorkflowChoice({ sessionId, squadId }: Target) {
  const selected = selections.get(sessionId)
  const lease = remoteWorkflowSession(sessionId)
  if (
    (selected && (selected.state !== "ready" || selected.squadId !== squadId || !lease)) ||
    (lease && lease.squadId !== squadId)
  )
    throw new Error("Workflow selection unavailable for this turn")
  return lease
}
