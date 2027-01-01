/**
 * The subjects an acceptance question can name that the Host itself reads
 * (ADR-0264 §4). A plugin may ask about any other kind; these two carry rules.
 */

/** A changeset, accepted at its head: final acceptance, and what a merge needs. */
export const CHANGESET_DECISION_SUBJECT = "changeset"

/**
 * Permission to publish a changeset, given before its pull request exists. It
 * lets the work out for review and answers nothing else: it neither authorizes
 * the merge nor completes the delivery.
 */
export const CHANGESET_PUBLISH_SUBJECT = "changeset-publish"
