/**
 * An issue write no run answers for: a click in the plugin's own view, a
 * command, a timer.
 *
 * An issue can be synced to another tracker, so its audience is unknown and
 * the content needs a source the Host can check (ADR-0243). A run is one. Here
 * there is none, and a plugin cannot vouch for itself, so the Host shows the
 * whole write to the person at this app. A yes covers what was shown: the
 * arguments are copied before the question and only the fields it listed are
 * written.
 *
 * A yes cannot disclose somebody else's content. A plugin that was handed
 * personal content is refused without a question, and a host with no page has
 * nobody to ask, so it keeps the refusal.
 */

import { PersonalSinkWithheldError } from "@/lib/execution/personal-sink"
import { personalOperationSources } from "@/lib/execution/personal-operation"
import {
  getPluginConsentBroker,
  type IssueWritePreview,
} from "@/lib/plugin/security/consent-broker"
import { getPermissionGuard, PermissionError } from "@/lib/plugin/security/permission-guard"
import { pluginEgressContext, pluginExecutionContext } from "../core/invocation-identity"

/** A description takes longer to read than a permission name. */
const READING_TIME_MS = 120_000

/** Nothing the Host started answers for what the plugin is writing now. */
export function issueWriteNeedsPerson(pluginId: string): boolean {
  // Not `window`: the headless host assigns that one itself.
  if (typeof document === "undefined") return false
  const call = pluginExecutionContext(pluginId)
  return (
    !call ||
    (!call.executionRunId &&
      !call.sessionId &&
      call.localAuthorization === undefined &&
      !call.personalEgressBlocked &&
      !personalOperationSources(call))
  )
}

/**
 * Resolves to the arguments to write with. Rejects unless the person agreed to
 * them. `describe` reads one copy of the call into what is shown and what is
 * written, so the two cannot differ.
 */
export async function confirmIssueWrite<Method extends IssueWritePreview["action"]>(
  pluginId: string,
  method: Method,
  given: readonly unknown[],
  describe: (
    method: Method,
    given: readonly unknown[]
  ) => Promise<Pick<IssueWritePreview, "target" | "fields"> & { args: unknown[] }>
): Promise<unknown[]> {
  const copy = structuredClone([...given])
  const held = pluginEgressContext(pluginId)
  const { personalEgressFenced } = await import("@/lib/execution/personal-egress")
  if (await personalEgressFenced(held))
    throw new PersonalSinkWithheldError([], "plugin-holds-personal-content")
  const { target, fields, args } = await describe(method, copy)
  // Nothing would be written, so there is nothing to agree to.
  if (!fields.length) return args
  if (!(await ask(pluginId, { kind: "issue-write", action: method, target, fields })))
    throw new PermissionError(`The person did not allow issues.${method}`, pluginId, "issue:write")
  // The grant can be taken back while the question is open.
  getPermissionGuard().require(pluginId, "issue:write", `Allowed by the person: ${method}`)
  return args
}

const questions = new Map<string, Promise<boolean>>()

/** One question at a time per plugin. A no also answers those already waiting behind it. */
function ask(pluginId: string, preview: IssueWritePreview): Promise<boolean> {
  const before = questions.get(pluginId)
  const answer = (async () =>
    (before === undefined || (await before)) &&
    getPluginConsentBroker().request(
      { pluginId, permission: "issue:write" },
      { preview, timeoutMs: READING_TIME_MS }
    ))()
  questions.set(pluginId, answer)
  void answer.finally(() => {
    if (questions.get(pluginId) === answer) questions.delete(pluginId)
  })
  return answer
}
