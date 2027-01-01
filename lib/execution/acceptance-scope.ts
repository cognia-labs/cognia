/**
 * Does a person's acceptance still authorize this step? (ADR-0264 §4)
 *
 * The one verdict behind the changeset approval, the merge, the root's
 * obligation close, the plugin's acceptance of a held issue and the automated
 * completion of that issue. An acceptance stands when:
 *  - it is a person's approve of the named subject, at the named revision;
 *  - it is the newest question about that subject on its root, so a question
 *    asked again, revised or rejected since replaces it;
 *  - the issue's acceptance scope has not moved since it was asked
 *    (`lib/db/issue-acceptance-scope.ts`).
 *
 * A caller may name an older decision: when the person approved again after a
 * new opinion, the renewed approval answers for the one it renews.
 */

import { CHANGESET_PUBLISH_SUBJECT } from "./decision-subjects"
import { acceptanceQuestions, currentScopeRevision } from "@/lib/db/issue-acceptance-scope"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"

export interface StandingAcceptanceQuery {
  /** This decision, or a later one that renews it. */
  decisionId?: string
  /**
   * Subject kinds that authorize the step, in order of preference. Without them
   * the step is a completion: the named decision's own kind counts, unless it
   * only gave permission to publish.
   */
  subjectKinds?: readonly string[]
  subjectId?: string
  subjectRevision?: string
}

/** `row` and every earlier approval it renews, newest first. */
function lineageOf(
  row: ExecutionRunInterrupt,
  byId: ReadonlyMap<string, ExecutionRunInterrupt>
): string[] {
  const ids: string[] = []
  let current: ExecutionRunInterrupt | undefined = row
  while (current && !ids.includes(current.id)) {
    ids.push(current.id)
    const renews: string | undefined = current.deliveryDecision?.scope?.renews
    current = renews ? byId.get(renews) : undefined
  }
  return ids
}

/** The acceptance that stands for `query` among a root's decisions, if one does. */
export async function standingAcceptance(
  rows: readonly ExecutionRunInterrupt[],
  query: StandingAcceptanceQuery,
  scopeRevisionOf: (
    row: ExecutionRunInterrupt
  ) => Promise<number | undefined> = currentScopeRevision
): Promise<ExecutionRunInterrupt | undefined> {
  const questions = acceptanceQuestions(rows)
  const byId = new Map(questions.map((row) => [row.id, row]))
  const named = query.decisionId ? byId.get(query.decisionId) : undefined
  if (query.decisionId && !named) return undefined
  const kinds =
    query.subjectKinds ??
    (named && named.deliveryDecision!.subject.kind !== CHANGESET_PUBLISH_SUBJECT
      ? [named.deliveryDecision!.subject.kind]
      : [])
  const subjectId = query.subjectId ?? named?.deliveryDecision?.subject.id
  for (const kind of kinds) {
    const newest = questions.find(
      ({ deliveryDecision }) =>
        deliveryDecision?.subject.kind === kind && deliveryDecision.subject.id === subjectId
    )
    const decision = newest?.deliveryDecision
    if (
      !newest ||
      !decision ||
      newest.status !== "approved" ||
      decision.outcome?.outcome !== "approve" ||
      // Asked again since, even if that question was then withdrawn.
      rows.some((row) => row.deliveryDecision?.scope?.renews === newest.id) ||
      (query.subjectRevision !== undefined && decision.subjectRevision !== query.subjectRevision) ||
      (query.decisionId && !lineageOf(newest, byId).includes(query.decisionId))
    ) {
      continue
    }
    const current = await scopeRevisionOf(newest)
    if (current !== undefined && current !== (decision.scope?.revision ?? 0)) continue
    return newest
  }
  return undefined
}

/** The newest question that renews `row`, for the requester that still holds `row`'s id. */
export function renewalOf(
  row: ExecutionRunInterrupt,
  rows: readonly ExecutionRunInterrupt[]
): ExecutionRunInterrupt | undefined {
  const byId = new Map(rows.map((entry) => [entry.id, entry]))
  return [...rows]
    .sort((left, right) => right.createdAt - left.createdAt)
    .find((entry) => entry.id !== row.id && lineageOf(entry, byId).includes(row.id))
}
