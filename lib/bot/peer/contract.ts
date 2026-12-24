/** The fixed names and limits of directed messages (ADR-0278). */

/** The event a request arrives as, for a handler Bot to declare a trigger on. */
export const PEER_REQUEST_EVENT_TYPE = "bot.peer.request"

/** The event a request's reply resolves a handler's `waitForEvent` with. */
export const PEER_REPLY_EVENT_TYPE = "bot.peer.reply"

/**
 * The trigger a request runs under on a Bot whose work is an agent turn, a
 * workflow or a Squad. Those need no declaration: the request is the work.
 */
export const PEER_REQUEST_TRIGGER_ID = "__host:peer-request"

/** A request's commitment run is a `delegation` whose source id starts so. */
export const PEER_DELEGATION_PREFIX = "peer:"

export const PEER_TEXT_MAX_CHARS = 8_000
export const PEER_SUBJECT_MAX_CHARS = 160
export const PEER_DATA_MAX_BYTES = 16 * 1024
export const PEER_MATERIALS_MAX = 8
export const PEER_MATERIALS_MAX_BYTES = 256 * 1024

const MINUTE_MS = 60_000
export const PEER_REQUEST_DEFAULT_TTL_MS = 24 * 60 * MINUTE_MS
export const PEER_REQUEST_MIN_TTL_MS = MINUTE_MS

/** What one direction of a pair, and one run, may send. */
export const PEER_SEND_LIMITS = { perPair: 60, perRun: 20, windowMs: 60 * MINUTE_MS }

/** How often an automatic route may start its receiver before a person is asked. */
export const PEER_AUTOMATIC_LIMIT = { starts: 4, windowMs: 60 * MINUTE_MS }
