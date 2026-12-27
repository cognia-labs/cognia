/**
 * The route host a headless Router + Fusion entry point routes against
 * (ADR-0188).
 *
 * `POST /v1/runs`, the companion lane and the live smoke all route the same
 * way: the user's own providers, through the app's routing engine, with the
 * settings the run was accepted with rather than the live settings store. Two
 * copies of a routing host would be two sets of capabilities a run can be
 * assessed against.
 *
 * Chat is deliberately not a caller: its send path builds a host with
 * `surface: "chat"` and the live settings store, because a chat turn is routed
 * inside the window that owns those settings.
 */

import type { AppSettings } from "@cognia/agent-config-types"

import { liveSettingsReader } from "../calls/live-settings"
import { createChatRouteHost } from "../chat/chat-route-host"
import type { ChatRouteHost } from "../chat/route-chat-turn"

/**
 * Build the Run API's route host from one settings snapshot.
 *
 * The snapshot is also what the host's live check reads (`currentSettings`), so
 * the reservations of a run are checked against the settings it was accepted with.
 */
export function createRunApiRouteHost(appSettings: AppSettings): ChatRouteHost {
  return {
    ...createChatRouteHost({ appSettings }),
    currentSettings: liveSettingsReader(appSettings),
  }
}
