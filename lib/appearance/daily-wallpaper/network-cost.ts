/**
 * Is this connection one a user would mind spending several megabytes on?
 *
 * Delegates to the shared foundation helpers in `lib/network/network-snapshot.ts`
 * (N9) so metered-connection and online predicates have a single source of truth.
 */

import {
  isBrowserOnline,
  isConnectionMetered,
  readNetworkInformationHint,
  type NetworkInformationHint,
} from "@/lib/network/network-snapshot"

export function readNetworkInformation(): NetworkInformationHint | null {
  return readNetworkInformationHint()
}

export function isLikelyMeteredConnection(
  info: NetworkInformationHint | null = readNetworkInformation()
): boolean {
  return isConnectionMetered(undefined, info)
}

export function isOnline(): boolean {
  return isBrowserOnline()
}
