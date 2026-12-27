/**
 * The resolver every workflow run uses unless its caller passes another one.
 *
 * A workflow can come from anyone, and it names both the ref and the address
 * its step calls. So a ref reaches only the keys a person entered for workflow
 * steps, never another entry of the secret store, and each key only leaves for
 * the site it was entered for.
 */

import { httpOrigin, isHttpCredentialId } from "@/lib/credentials/http-credential"
import { getHttpCredential } from "@/lib/credentials/http-credential-store"
import { nonRetryable } from "@/lib/workflow/nodes/shared/executor-support"

import type { SecretResolver } from "./secret-resolver"

export const storedKeyResolver: SecretResolver = {
  async resolve(refId, url) {
    if (!isHttpCredentialId(refId)) {
      throw nonRetryable(
        `"${refId}" is not a key of a workflow. A step can only use a key entered in the step itself. Open the step and enter one.`
      )
    }
    const credential = await getHttpCredential(refId)
    if (!credential) return undefined
    if (httpOrigin(url) !== credential.origin) {
      throw nonRetryable(
        `The key of this step may only be sent to ${credential.origin}, and the step goes to ${httpOrigin(url) ?? "an address without a site"}.`
      )
    }
    return credential.value
  },
}
