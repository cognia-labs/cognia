"use client"

import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import { useSandboxConnections } from "@/hooks/automation/use-sandbox-connections"
import {
  managedDesktopClient,
  subscribeLocalManagedDesktopInventory,
  managedDesktopTargetConfig,
  subscribeManagedDesktopTargetChanges,
  type ManagedDesktopConfigSummary,
  type ManagedDesktopResource,
} from "@/lib/automation/managed-desktop-client"
import { watchManagedDesktopBindings } from "@/lib/sandbox/managed-desktop-binding"
import {
  managedDesktopCapabilities,
  supportsSandboxOperation,
} from "@/lib/sandbox/connection-capabilities"
import { projectSandboxConnectionCapabilities } from "@/lib/sandbox/runtime-availability"
import { isTauri } from "@/lib/tauri"
import { useAccountStore } from "@/stores/account/account-store"

const LOCAL = { kind: "local" } as const

/** Shared character/composer options. Managed routing is local to this Host. */
export function useComputerUseTargets({ includeManaged = true } = {}) {
  const { connections } = useSandboxConnections()
  const owner = useAccountStore((state) => state.unlockedAccountId)
  const locked = useAccountStore((state) => state.locked)
  const hostConfig = useSyncExternalStore(
    subscribeManagedDesktopTargetChanges,
    () => managedDesktopTargetConfig(LOCAL),
    () => undefined
  )
  const identity = JSON.stringify([owner, locked, hostConfig])
  const [managed, setManaged] = useState<{
    desktops: ManagedDesktopResource[]
    configs: ManagedDesktopConfigSummary[]
    failed: boolean
    identity: string
  }>({ desktops: [], configs: [], failed: false, identity })

  const load = useCallback(async () => {
    const [desktops, configs] = await Promise.all([
      managedDesktopClient.list({ kind: "local" }),
      managedDesktopClient.listConfigs({ kind: "local" }),
    ])
    return { desktops, configs, failed: false }
  }, [])

  useEffect(() => {
    if (!includeManaged) return
    let active = true
    let generation = 0
    const stops: (() => void)[] = []
    const refresh = () => {
      const request = ++generation
      void load().then(
        (next) => {
          if (active && request === generation) setManaged({ ...next, identity })
        },
        () => {
          if (active && request === generation)
            setManaged({ desktops: [], configs: [], failed: true, identity })
        }
      )
    }
    // The local binding projection only tracks already delegated desktops.
    // Listen to the inventory separately, including newly created resources.
    void Promise.resolve()
      .then(() => {
        if (!active) return
        stops.push(watchManagedDesktopBindings())
        stops.push(subscribeLocalManagedDesktopInventory(refresh))
        refresh()
      })
      .catch(() => {
        if (active) setManaged({ desktops: [], configs: [], failed: true, identity })
      })
    return () => {
      active = false
      stops.forEach((stop) => stop())
    }
  }, [load, identity, includeManaged])

  return {
    // Managed rows are selected through a fresh human delegation below, never
    // by borrowing another grantee's stored routing id. Remote Hosts are absent.
    connections: connections.filter(
      (row) =>
        row.provider !== "e2b" &&
        supportsSandboxOperation(
          row.provider === "lume"
            ? projectSandboxConnectionCapabilities(row, isTauri())
            : row.capabilities,
          "gui"
        )
    ),
    managed: (includeManaged && managed.identity === identity ? managed.desktops : [])
      .filter((desktop) => desktop.state === "running")
      .map((desktop) => {
        const config = managed.configs.find((item) => item.id === desktop.providerConfigId)
        const enabled =
          !!config &&
          managedDesktopCapabilities({
            ...config,
            agentControl: config.enablement.agentControl,
          }).gui
        return { desktop, enabled }
      }),
    failed: includeManaged && managed.identity === identity && managed.failed,
  }
}
