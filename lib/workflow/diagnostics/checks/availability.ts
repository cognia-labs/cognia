/**
 * Static availability preflight — surfaces problems the runtime would
 * otherwise only hit mid-run:
 *   • `credentialMissing` (error) — a node references a credential id that
 *     isn't declared in the workflow's `credentials` map. This is a static
 *     check (declaration present?), NOT a keychain probe — the actual secret
 *     is resolved asynchronously at run time.
 *   • `credentialForeign` (error) — a node refers to something other than a key
 *     entered for a workflow step, such as an entry another part of the app
 *     keeps in the keyring. The run refuses to read it.
 *   • `httpKeyMissing` (error) — an HTTP step signs in, but no key is bound to
 *     it. An import leaves it so, because a key never travels with a workflow.
 *   • `formKeyMissing` (error) — the same for a field of a browser form.
 *   • `pluginUnavailable` (warning) — a plugin-contributed node kind whose
 *     provider isn't currently installed/registered. Gated behind an injected
 *     predicate so this module stays pure.
 *   • `pluginVersionUnavailable` (error) — the provider is installed but does
 *     not serve the version the node was authored for, so the step would fail.
 *   • `kindRetired` (error) — an unavailable kind that this app used to
 *     provide and no longer does. Split out from `pluginUnavailable` because
 *     that message tells the user to install a plugin, which for a retired
 *     kind is advice they cannot act on.
 *   • `kindReplaced` (error) — a retired kind that a built-in kind replaces;
 *     the message names it, since re-authoring with it is the fix.
 */

import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { retiredNodeKind } from "@/lib/workflow/nodes/retired-kinds"
import { isHttpCredentialId } from "@/lib/credentials/http-credential"
import { formKeySlots } from "@/lib/workflow/credentials/form-key-slots"
import { HTTP_CREDENTIAL_SLOT } from "@/lib/workflow/credentials/http-auth"
import { makeDiagnostic } from "../diagnostic-id"
import type { Diagnostic } from "../types"

export function checkCredentials(wf: VisualWorkflow): Diagnostic[] {
  const creds = wf.credentials ?? {}
  const credExists = (id: string): boolean =>
    id in creds || Object.values(creds).some((c) => c.id === id)

  const out: Diagnostic[] = []
  for (const node of wf.nodes) {
    const refs = node.data?.credentialRefs
    if (
      node.type === "io.http" &&
      node.data.params?.auth &&
      !node.data.disabled &&
      !refs?.[HTTP_CREDENTIAL_SLOT]
    ) {
      out.push(
        makeDiagnostic({
          severity: "error",
          code: "httpKeyMissing",
          nodeId: node.id,
          field: HTTP_CREDENTIAL_SLOT,
        })
      )
    }
    if (node.type === "action.browser.fillForm" && !node.data.disabled) {
      const slots = formKeySlots(node.data.params).filter((slot) => !refs?.[slot])
      if (slots.length > 0) {
        out.push(
          makeDiagnostic({
            severity: "error",
            code: "formKeyMissing",
            nodeId: node.id,
            field: "fields",
            messageParams: { slots: slots.join(", ") },
          })
        )
      }
    }
    if (!refs) continue
    const missing = new Set<string>()
    for (const credId of Object.values(refs)) {
      const foreign = !isHttpCredentialId(credId)
      if (!credId || missing.has(credId) || (!foreign && credExists(credId))) continue
      missing.add(credId)
      out.push(
        makeDiagnostic({
          severity: "error",
          code: foreign ? "credentialForeign" : "credentialMissing",
          nodeId: node.id,
          messageParams: { ref: credId },
        })
      )
    }
  }
  return out
}

export function checkKindAvailability(
  wf: VisualWorkflow,
  isKindAvailable: (kind: string) => boolean,
  isVersionAvailable: (kind: string, typeVersion: number) => boolean = () => true
): Diagnostic[] {
  const out: Diagnostic[] = []
  for (const node of wf.nodes) {
    // Availability wins over retirement: the compatibility plugin re-registers
    // the retired kind strings, so a workflow whose provider is installed is
    // not broken and must not be reported as such.
    if (isKindAvailable(node.type)) {
      if (!isVersionAvailable(node.type, node.typeVersion)) {
        out.push(
          makeDiagnostic({
            severity: "error",
            code: "pluginVersionUnavailable",
            nodeId: node.id,
            messageParams: { kind: node.type, typeVersion: node.typeVersion },
          })
        )
      }
      continue
    }
    const retired = retiredNodeKind(node.type)
    out.push(
      retired
        ? makeDiagnostic({
            // An uninstalled plugin is a warning because installing it fixes
            // the workflow. A retired kind has no such remedy in the product,
            // so the run would fail at this step — report it before it starts.
            severity: "error",
            nodeId: node.id,
            ...(retired.replacedBy
              ? {
                  code: "kindReplaced" as const,
                  messageParams: {
                    kind: node.type,
                    removedIn: retired.removedIn,
                    replacedBy: retired.replacedBy,
                  },
                }
              : {
                  code: "kindRetired" as const,
                  messageParams: {
                    kind: node.type,
                    removedIn: retired.removedIn,
                    hasCompatPlugin: retired.hasCompatPlugin ? "yes" : "no",
                  },
                }),
          })
        : makeDiagnostic({
            severity: "warning",
            code: "pluginUnavailable",
            nodeId: node.id,
            messageParams: { kind: node.type },
          })
    )
  }
  return out
}
