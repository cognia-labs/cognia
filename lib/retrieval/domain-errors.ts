/**
 * Why a retrieval domain could not answer a search (ADR-0115 §12): the code
 * index without a SQLite binding, a session with no working directory, a
 * sandbox that covers neither the repository nor the session. A
 * `retrieval-domain` member throws it from `searchRows`; the search reports
 * the domain as failed with this reason (`RetrievalSearchResult.domainFailures`),
 * and the other domains still answer.
 *
 * Any other error from a member is reported as `unreadable`, without its
 * message: only a member decides what of its failure an agent may read.
 */
export class RetrievalDomainUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(reason)
    this.name = "RetrievalDomainUnavailableError"
  }
}

/** The reason a failed domain is reported with. */
export function domainFailureReason(error: unknown): string {
  return error instanceof RetrievalDomainUnavailableError ? error.reason : "unreadable"
}
