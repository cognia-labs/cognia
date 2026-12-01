"use client"

/**
 * Connectivity → Remote hosts (Wave 3 / D3.4 consolidation).
 *
 * Remote Host pairing, switching, renaming, removing, and SSH workspace
 * management are consolidated onto `/devices` (the single machine management
 * surface). This topic preserves the `/settings?section=connectivity&topic=remote-hosts`
 * route with a read-only summary, a direct hand-off to `/devices`, and the
 * GitHub Runner section.
 */

import Link from "next/link"
import { useTranslations } from "next-intl"
import { ArrowRightIcon, ServerIcon } from "lucide-react"

import { GitHubRunnerPanel } from "@/components/settings/connectivity/github-runner-panel"
import { DeviceConsoleLink } from "@/components/devices/device-console-link"
import { SettingsBlock, SettingsStack } from "@/components/settings/common/settings-block"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { remoteHostRef } from "@/lib/devices/build-device-rows"
import type { RemoteHostInput } from "@/lib/devices/types"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

export function RemoteHostsPanel() {
  const t = useTranslations("settings.connectivity.remoteHosts")
  const hosts = useRemoteHostStore((s) => s.hosts)
  const activeHostId = useRemoteHostStore((s) => s.activeHostId)
  const active = hosts.find((host) => host.id === activeHostId)
  const activeRef = active ? remoteHostRef(active as unknown as RemoteHostInput) : undefined

  return (
    <SettingsStack>
      <SettingsBlock
        icon={<ServerIcon />}
        title={t("registryTitle")}
        description={t("consolidatedBody")}
        badge={
          <Badge variant="secondary" data-testid="remote-hosts-count">
            {t("count", { count: hosts.length })}
          </Badge>
        }
        action={
          <Button asChild size="sm" data-testid="remote-hosts-open-devices">
            <Link
              href={activeRef ? `/devices?device=${encodeURIComponent(activeRef)}` : "/devices"}
            >
              {t("openDevices")}
              <ArrowRightIcon className="ml-1 size-3.5" aria-hidden="true" />
            </Link>
          </Button>
        }
        testid="remote-hosts-registry"
      >
        <p className="text-xs text-muted-foreground" data-testid="remote-hosts-summary">
          {active ? t("activeSummary", { label: active.label }) : t("localSummary")}
        </p>
      </SettingsBlock>

      <GitHubRunnerPanel />

      <DeviceConsoleLink surface="hosts" count={hosts.length} deviceRef={activeRef} />
    </SettingsStack>
  )
}
