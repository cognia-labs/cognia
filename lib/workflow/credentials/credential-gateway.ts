/**
 * Where the editor keeps the keys of workflow steps: in this machine's secret
 * store, or, on a client paired to a Host, in the Host's, because that is
 * where the workflow runs.
 *
 * A key never joins the outbound queue that carries workflow edits. The queue
 * writes its payloads to IndexedDB until the Host has applied them.
 */

import { withInteractiveApproval } from "@/lib/tauri/interactive-approval"
import { transport } from "@/lib/tauri/transport-instance"
import { workflowWriteAuthority } from "@/lib/workflow/remote/write-authority"

import type { HttpCredential } from "@/lib/credentials/http-credential"
import {
  deleteHttpCredential,
  listHttpCredentials,
  saveHttpCredential,
  type HttpCredentialStatus,
} from "@/lib/credentials/http-credential-store"

const listeners = new Set<() => void>()

/** Called after this window stored or removed a key. */
export function onWorkflowCredentialChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function notify(): void {
  for (const listener of [...listeners]) listener()
}

/**
 * Store a key. Call it from the gesture that asks for it: a Host that waits for
 * a person answers with `HostConsentRequiredError`, and nothing is stored.
 */
export async function storeWorkflowCredential(
  id: string,
  { value, origin }: HttpCredential
): Promise<void> {
  if (workflowWriteAuthority() === "local") {
    await saveHttpCredential(id, { value, origin })
  } else {
    const command = "workflow_credential_set"
    await transport.call(command, await withInteractiveApproval(command, { id, value, origin }))
  }
  notify()
}

/** Remove a key. Same approval as {@link storeWorkflowCredential}. */
export async function removeWorkflowCredential(id: string): Promise<void> {
  if (workflowWriteAuthority() === "local") {
    await deleteHttpCredential(id)
  } else {
    const command = "workflow_credential_delete"
    await transport.call(command, await withInteractiveApproval(command, { id }))
  }
  notify()
}

/** The keys that exist among `ids`, with the site each may be sent to. */
export async function workflowCredentialStatus(
  ids: readonly string[]
): Promise<HttpCredentialStatus[]> {
  if (ids.length === 0) return []
  if (workflowWriteAuthority() === "local") return listHttpCredentials(ids)
  const { credentials } = await transport.call<{ credentials: HttpCredentialStatus[] }>(
    "workflow_credential_status",
    { ids: [...ids] }
  )
  return credentials
}
