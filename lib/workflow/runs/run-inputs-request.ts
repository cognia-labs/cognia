/**
 * Ask for a workflow's start inputs from anywhere in the app.
 *
 * The form belongs to `components/workflow/run-inputs-host.tsx`, mounted once
 * at the app root: a phone's row closes its sheet before it runs, and a chat
 * command has no component of its own to show a form in.
 */

export type RunInputs = Record<string, unknown>

export interface RunInputsRequest {
  /** The workflow, as the form names it. */
  name: string
  schema: Record<string, unknown>
  /** Values the form starts with. */
  entered?: RunInputs
}

export interface PendingRunInputs extends RunInputsRequest {
  id: number
  settle: (inputs: RunInputs | undefined) => void
}

let pending: PendingRunInputs | null = null
let sequence = 0
const hosts = new Set<() => void>()

function show(next: PendingRunInputs | null): void {
  pending = next
  for (const notify of hosts) notify()
}

export function pendingRunInputs(): PendingRunInputs | null {
  return pending
}

/** For the host. When the last one goes, an open question counts as closed. */
export function subscribeRunInputs(notify: () => void): () => void {
  hosts.add(notify)
  return () => {
    hosts.delete(notify)
    if (hosts.size === 0) pending?.settle(undefined)
  }
}

/** Whether a form can be shown here (a window without the app shell has none). */
export function canAskRunInputs(): boolean {
  return hosts.size > 0
}

/** The inputs to start with, or undefined when the form was closed. */
export function askRunInputs(request: RunInputsRequest): Promise<RunInputs | undefined> {
  if (!canAskRunInputs()) return Promise.reject(new Error("No window can ask for start inputs"))
  pending?.settle(undefined)
  return new Promise((resolve) => {
    const id = ++sequence
    show({
      ...request,
      id,
      settle: (inputs) => {
        if (pending?.id === id) show(null)
        resolve(inputs)
      },
    })
  })
}
