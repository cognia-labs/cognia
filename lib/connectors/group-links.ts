/**
 * Cross-app group links for a conversation's settings (QQ-12), answered by the
 * platform's vendor contribution (`vendor-contribution.ts`), so the inbox
 * reaches them without importing an adapter. A platform whose vendor offers
 * none has no links.
 */

import { connectorVendor, type ConnectorVendorGroupLinks } from "./vendor-contribution"

export type { ConnectorGroupLinkCandidate, ConnectorVendorGroupLinks } from "./vendor-contribution"

/** The platform's group links, or `undefined` when its vendor offers none. */
export function connectorGroupLinks(
  platform: string | undefined
): ConnectorVendorGroupLinks | undefined {
  return platform ? connectorVendor(platform)?.groupLinks : undefined
}
