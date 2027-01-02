/**
 * A GitHub write a person confirmed after reading all of it (ADR-0243).
 *
 * Using someone's own token marks the job with that person, and a marked run
 * may not write: what it read through the token could leave with the write.
 * The person the mark names can disclose their own content, and pressing the
 * button under the complete text does so for that one write. The runner lets a
 * request pass its personal checks only while everything here holds:
 *
 * - a dialog showed the complete input, and the job still has that input;
 * - the job was started by that press, not by a chat, a workflow or an agent;
 * - the only personal content it can hold came through the person's own GitHub
 *   token;
 * - the request stays in the confirmed repository, and a write carries no text
 *   the person did not see.
 *
 * It opens no credential and says nothing about who may use one.
 */
import type { IntegrationActionJobRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { readRunPersonalTaint } from "@/lib/execution/personal-sink"
import { githubRequestTargets } from "@/lib/policy/action-review/github-targets"
import {
  outboundFingerprint,
  type OutboundTarget,
} from "@/lib/policy/action-review/outbound-targets"
import { sha256String } from "@/lib/utils/hash"
import { stableJson } from "@/lib/utils/stable-json"

type ConfirmedContent = Pick<
  IntegrationActionJobRow,
  "pluginId" | "integrationId" | "accountId" | "actionId" | "input"
>

/** What the person confirmed: this account, this action, this complete input. */
export function confirmedWriteDigest(content: ConfirmedContent): Promise<string> {
  const { pluginId, integrationId, accountId, actionId, input } = content
  return sha256String(stableJson({ pluginId, integrationId, accountId, actionId, input }))
}

export async function isConfirmedWrite(job: IntegrationActionJobRow): Promise<boolean> {
  return (
    job.confirmedDigest !== undefined && job.confirmedDigest === (await confirmedWriteDigest(job))
  )
}

/** Whether a run was started by the person at the app and holds only what their GitHub token reads. */
export async function holdsOnlyOwnGithubContent(executionRunId: string): Promise<boolean> {
  const run = await getDb().executionRuns.get(executionRunId)
  const identity = run?.actingIdentity
  if (
    !run ||
    run.parentRunId ||
    identity?.trigger !== "local" ||
    identity.lane === "service" ||
    identity.authorizingPrincipal?.kind !== "local-person"
  )
    return false
  const taint = await readRunPersonalTaint({ executionRunId })
  return (
    taint.verified &&
    taint.marks.every(
      ({ person, source }) => person.kind === "local-person" && source === "github-user"
    )
  )
}

/** GitHub's own words for closing an issue: the button says them, not the input. */
const ISSUE_STATES = new Set(["closed", "completed", "not_planned"])

function textsOf(value: unknown): string[] {
  if (typeof value === "string") return [value]
  return value && typeof value === "object" ? Object.values(value).flatMap(textsOf) : []
}

/**
 * What GitHub Delivery's `createIssue` adds to a body so that a retry finds the
 * issue an earlier attempt opened. It is invisible on GitHub and names this job
 * only, so a request may carry it although no dialog showed it.
 */
export async function issuePublicationMarker(jobId: string): Promise<string> {
  return `<!-- cognia-issue:v1:${await sha256String(jobId)} -->`
}

export interface ConfirmedRequest {
  url: string
  method: string
  body?: string
}

/** Whether a request stays in the confirmed repositories and sends only confirmed text. */
export function sendsOnlyConfirmed(
  request: ConfirmedRequest,
  confirmed: {
    input: unknown
    targets: readonly OutboundTarget[]
    apiBaseUrl?: string
    issueMarker?: string
  }
): boolean {
  const repositories = new Set(
    confirmed.targets.filter(({ kind }) => kind !== "unknown").map(outboundFingerprint)
  )
  const targets = githubRequestTargets(request.url, confirmed.apiBaseUrl)
  if (!targets.every((target) => repositories.has(outboundFingerprint(target)))) return false
  if (request.method === "GET") return request.body === undefined
  if (new URL(request.url).search) return false
  if (request.body === undefined) return true
  let body: unknown
  try {
    body = JSON.parse(request.body)
  } catch {
    return false
  }
  const shown = textsOf(confirmed.input)
  const { issueMarker } = confirmed
  const seen = new Set([
    ...shown,
    ...(issueMarker ? [issueMarker, ...shown.map((text) => `${text}\n\n${issueMarker}`)] : []),
  ])
  return textsOf(body).every((text) => seen.has(text) || ISSUE_STATES.has(text))
}
