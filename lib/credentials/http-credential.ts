/**
 * A key that a step of a workflow sends to a site, and the reference the workflow
 * holds in its place. `http-credential-store.ts` keeps the key.
 */

import type {
  VisualWorkflow,
  WorkflowCredentialRef,
} from "@cognia/plugin-contract/types/workflow/visual"

export interface HttpCredential {
  /** The key. For `basic`, `username:password`. */
  value: string
  /** The only origin the key may be sent to. */
  origin: string
}

/** Secret-store namespace of these keys. */
export const HTTP_CREDENTIAL_NAMESPACE = "workflow-http-credentials"

const HTTP_CREDENTIAL_ID = /^wfcred_[A-Za-z0-9_-]{16,64}$/

export function isHttpCredentialId(id: unknown): id is string {
  return typeof id === "string" && HTTP_CREDENTIAL_ID.test(id)
}

/** The keys a workflow declares or its steps refer to. */
export function httpCredentialIdsOf(workflow: Pick<VisualWorkflow, "credentials" | "nodes">) {
  const declared = Object.values(workflow.credentials ?? {}).map((ref) => ref.id)
  const bound = workflow.nodes.flatMap((node) => Object.values(node.data?.credentialRefs ?? {}))
  return [...new Set([...declared, ...bound])].filter(isHttpCredentialId)
}

export function isHttpCredentialRef(ref: WorkflowCredentialRef): boolean {
  return isHttpCredentialId(ref.id)
}

/** The origin of an http(s) address, or undefined when it names none, or an expression decides it. */
export function httpOrigin(url: string): string | undefined {
  try {
    const { protocol, origin } = new URL(url.trim())
    if (origin.includes("{")) return undefined
    return protocol === "https:" || protocol === "http:" ? origin : undefined
  } catch {
    return undefined
  }
}

/** What stops `credential` from being stored, or undefined when it can be. */
export function httpCredentialProblem(credential: HttpCredential): "value" | "origin" | undefined {
  if (!credential.value.trim() || /[\u0000-\u001f\u007f]/.test(credential.value)) return "value"
  return httpOrigin(credential.origin) === credential.origin ? undefined : "origin"
}
