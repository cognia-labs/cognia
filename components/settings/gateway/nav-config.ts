/**
 * Panels of the Settings → Gateway master/detail pane.
 *
 * Grouped around operator intent:
 * - Service & connect: live health deck, one-click CLI / protocol onboarding, API keys.
 * - Network, routing & guardrails: inbound listener, unified routing/protection, exposure/privacy.
 * - Observability & advanced: request log, route tickets, validated raw JSON/YAML editor.
 *
 * Legacy deep links (`reliability`, `upstream`) resolve transparently to `routing`
 * so existing bookmarks and docs links remain intact.
 */

import {
  EyeIcon,
  FileSlidersIcon,
  GaugeIcon,
  KeyRoundIcon,
  PlugIcon,
  RadioIcon,
  ScrollTextIcon,
  ShieldIcon,
  TicketIcon,
} from "lucide-react"

import { panelIdSet, resolvePanelId } from "@/components/settings/common/resolve-panel-id"
import type {
  SettingsNavGroup,
  SettingsNavItem,
} from "@/components/settings/common/settings-panel-nav"
import type { GatewayBindTimeField } from "@/types/gateway"

export type GatewayPanelId =
  | "overview"
  | "connect"
  | "keys"
  | "listener"
  | "routing"
  | "exposure"
  | "logs"
  | "tickets"
  | "custom"

export type GatewayNavGroupId = "serviceGroup" | "routingGroup" | "observabilityGroup"

export type GatewayNavItem = SettingsNavItem<GatewayPanelId>

export type GatewayNavGroup = SettingsNavGroup<GatewayPanelId, GatewayNavGroupId>

export const GATEWAY_NAV_GROUPS: readonly GatewayNavGroup[] = [
  {
    id: "serviceGroup",
    items: [
      { id: "overview", icon: GaugeIcon },
      { id: "connect", icon: PlugIcon },
      { id: "keys", icon: KeyRoundIcon },
    ],
  },
  {
    id: "routingGroup",
    items: [
      { id: "listener", icon: RadioIcon },
      { id: "routing", icon: ShieldIcon },
      { id: "exposure", icon: EyeIcon },
    ],
  },
  {
    id: "observabilityGroup",
    items: [
      { id: "logs", icon: ScrollTextIcon },
      { id: "tickets", icon: TicketIcon },
      { id: "custom", icon: FileSlidersIcon },
    ],
  },
]

export const GATEWAY_NAV_ITEMS: readonly GatewayNavItem[] = GATEWAY_NAV_GROUPS.flatMap(
  (group) => group.items
)

const PANEL_IDS = panelIdSet(GATEWAY_NAV_ITEMS)

const LEGACY_PANEL_REDIRECT: Readonly<Record<string, GatewayPanelId>> = {
  reliability: "routing",
  upstream: "routing",
}

export type GatewayRoutingSubTab = "live" | "timeouts" | "protection" | "stripping"

const ROUTING_SUB_TABS: ReadonlySet<string> = new Set<GatewayRoutingSubTab>([
  "live",
  "timeouts",
  "protection",
  "stripping",
])

export const GATEWAY_PANEL_PARAM = "gatewayPanel"

/**
 * Request-log key filter, carried in the URL so another panel can open the log
 * already narrowed to one key ("view this key's requests") and the filter
 * survives a reload. Panel-scoped: picking a panel from the nav drops it.
 */
export const GATEWAY_LOG_KEY_PARAM = "gatewayLogKey"

/** Sub-tab of the Routing & protection panel, carried in the URL for deep links. */
export const GATEWAY_ROUTING_TAB_PARAM = "gatewayRoutingTab"

/** Query params that belong to one panel and must not leak into the next. */
export const GATEWAY_PANEL_SCOPED_PARAMS: readonly string[] = [
  GATEWAY_LOG_KEY_PARAM,
  GATEWAY_ROUTING_TAB_PARAM,
]

export function resolveGatewayRoutingSubTab(
  rawPanel: string | null | undefined,
  rawTab: string | null | undefined
): GatewayRoutingSubTab {
  if (rawTab && ROUTING_SUB_TABS.has(rawTab)) return rawTab as GatewayRoutingSubTab
  if (rawPanel === "reliability") return "timeouts"
  return "live"
}

/**
 * Panels that render and edit the persisted `GatewayConfig`. They wait for the
 * real config before mounting so edits can never overwrite saved values with
 * `DEFAULT_GATEWAY_CONFIG`. Keys, logs and tickets read their own sources.
 */
export const CONFIG_BACKED_PANELS: ReadonlySet<GatewayPanelId> = new Set<GatewayPanelId>([
  "overview",
  "connect",
  "listener",
  "routing",
  "exposure",
  "custom",
])

export const DEFAULT_GATEWAY_PANEL: GatewayPanelId = "overview"

/** Narrow an untrusted deep-link value, mapping retired panel ids and falling back to overview. */
export function resolveGatewayPanel(raw: string | null | undefined): GatewayPanelId {
  if (raw && raw in LEGACY_PANEL_REDIRECT) return LEGACY_PANEL_REDIRECT[raw]
  return resolvePanelId(raw, PANEL_IDS, DEFAULT_GATEWAY_PANEL)
}

/**
 * Which panel edits each bind-time field, so a pending restart badges the
 * panel the user would go back to.
 */
export const BIND_TIME_FIELD_PANEL: Record<GatewayBindTimeField, GatewayPanelId> = {
  port: "listener",
  bindInterface: "listener",
  allowlist: "listener",
  rateLimitPerMin: "listener",
  connectTimeoutSecs: "routing",
}
