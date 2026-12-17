/**
 * Supported agent lifecycle hook event names and matcher discriminator re-exports.
 */

import { HOOK_EVENTS } from "@anthropic-ai/claude-agent-sdk"

/**
 * Every lifecycle event the SDK can fire, taken from the SDK itself.
 *
 * This used to be a hand-written list of three, so the other 28 events could be
 * configured in settings.json and would simply never run — no error, no log,
 * just a hook that did nothing. Importing the SDK's own export means the list
 * cannot drift: a release that adds an event adds it here, and
 * `check:sdk-surface` fails if the manifest has not triaged it.
 */
export const SUPPORTED_EVENTS = HOOK_EVENTS

// Each event's matcher discriminator is shared with the CLI runner.
export {
  HOOK_MATCH_FIELDS,
  HOOK_EVENTS_WITHOUT_MATCHERS,
  hookMatchTarget,
} from "@cognia/hooks-kernel"
