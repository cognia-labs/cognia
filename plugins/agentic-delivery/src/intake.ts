/**
 * P01 intake: a person starts a delivery for a local issue.
 *
 * One delivery per issue at a time: pressing Start again while one is going
 * answers that one. The delivery's root is created here, with its completion
 * obligation, under a key of the issue and its cycle, so a retried run finds
 * the root it already created and a reopened issue starts the next cycle.
 */
import type { IssueWire } from "@cognia/plugin-sdk/api/issues"

import { DELIVERY_PROFILES, type DeliveryProfile } from "./config"
import { translate, type DeliveryEnv } from "./env"
import { record, retryPendingCleanup } from "./ops"
import { isTerminalDelivery, needsDeliveryCleanup, type Delivery } from "./records"
import { ROOT_TERMINAL } from "./stages"
import { CODING_TEMPLATE } from "./template"

export interface StartInput {
  issue: string
  profile?: DeliveryProfile
}

export type IntakeResult =
  | { outcome: "started"; delivery: Delivery }
  | { outcome: "exists"; delivery: Delivery }
  | {
      outcome: "refused"
      reason:
        | "invalid-input"
        | "issue-not-found"
        | "issue-finished"
        | "root-unavailable"
        | "cleanup-pending"
    }

/** The run's form values, checked: the payload of a manual run is untrusted. */
export function parseStartInput(payload: unknown): StartInput | null {
  const value = payload as Record<string, unknown> | null
  const issue = typeof value?.issue === "string" ? value.issue.trim() : ""
  if (!issue || issue.length > 200) return null
  const profile = value?.profile
  if (
    profile !== undefined &&
    profile !== "" &&
    !DELIVERY_PROFILES.includes(profile as DeliveryProfile)
  ) {
    return null
  }
  return { issue, ...(profile ? { profile: profile as DeliveryProfile } : {}) }
}

/** `cognia/delivery/` + `merc-12-1`: a branch name git accepts for any identifier. */
export function deliveryBranch(prefix: string, identifier: string, cycle: number): string {
  const slug = identifier
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
  return `${prefix}${slug || "issue"}-${cycle}`
}

export function deliveryId(issueId: string, cycle: number): string {
  return `d:${issueId}:${cycle}`
}

const MAX_CYCLE_PROBES = 5

export async function startDelivery(env: DeliveryEnv, input: StartInput): Promise<IntakeResult> {
  const { ctx, run, store, config } = env
  const issue: IssueWire | null = await ctx.issues.get(input.issue)
  if (!issue) return { outcome: "refused", reason: "issue-not-found" }
  const previous = await store.forIssue(issue.id)
  const going = previous.find((delivery) => !isTerminalDelivery(delivery))
  if (going) return { outcome: "exists", delivery: going }
  if (issue.statusCategory === "completed" || issue.statusCategory === "canceled") {
    return { outcome: "refused", reason: "issue-finished" }
  }
  // Retry any unfinished cleanup from a prior stopped/ended cycle (e.g. a
  // lingering completion hold) before starting a new delivery cycle (P1-05, R3-M6).
  // Respect an active lease on the prior row, and refuse creating a new cycle if
  // the prior cycle's completion hold still could not be released.
  for (const prior of previous) {
    if (!needsDeliveryCleanup(prior)) continue
    const holder = prior.lease?.runId
    if (holder && holder !== run.runId) {
      const other = await ctx.bots.getRunResult(run.runId, { runId: holder })
      if (other && !ROOT_TERMINAL.has(other.status)) {
        if (prior.pendingCleanup?.includes("release-hold")) {
          return { outcome: "refused", reason: "cleanup-pending" }
        }
        continue
      }
    }
    const cleaned = await retryPendingCleanup(env, prior)
    if (cleaned.pendingCleanup?.includes("release-hold")) {
      return { outcome: "refused", reason: "cleanup-pending" }
    }
  }

  const profile = input.profile ?? config.profile
  // A cycle whose root already ended (a crash after the root, before the
  // record) is skipped rather than reused.
  let cycle = previous.length
  let root
  for (let probe = 0; probe < MAX_CYCLE_PROBES; probe++) {
    cycle += 1
    const candidate = cycle
    const created = await run.step.run(`start:root:${issue.id}:${candidate}`, () =>
      ctx.executionRoots.create({
        key: `delivery:${issue.id}:${candidate}`,
        title: translate(env, "root.title", {
          identifier: issue.identifier,
          title: issue.title.slice(0, 120),
        }),
        projectId: issue.projectId,
        completionObligation: { profile },
      })
    )
    if (!["completed", "failed", "cancelled"].includes(created.root.status)) {
      root = created.root
      break
    }
  }
  if (!root) return { outcome: "refused", reason: "root-unavailable" }

  const now = env.now()
  const delivery: Delivery = {
    id: deliveryId(issue.id, cycle),
    issueId: issue.id,
    issueIdentifier: issue.identifier,
    issueTitle: issue.title,
    projectId: issue.projectId,
    issueProjectId: issue.issueProjectId,
    cycle,
    template: CODING_TEMPLATE.id,
    templateRevision: CODING_TEMPLATE.revision,
    profile,
    installationId: run.installationId,
    rootId: root.id,
    branch: deliveryBranch(config.branchPrefix, issue.identifier, cycle),
    stage: "readiness",
    status: "active",
    attempt: 0,
    reworks: 0,
    captures: 0,
    asked: {},
    notes: [],
    createdAt: now,
    updatedAt: now,
  }
  const existing = await store.get(delivery.id)
  if (existing) return { outcome: "exists", delivery: existing }
  await store.put(delivery)
  await record(env, delivery, "started", cycle, { profile, root: root.id })
  return { outcome: "started", delivery }
}
