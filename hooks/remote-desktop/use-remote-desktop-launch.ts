"use client"

import { useRouter } from "next/navigation"
import { useRef, useState } from "react"

import { launchRemoteDesktopBinding } from "@/lib/remote-desktop/host-client"
import {
  openLaunched,
  remoteDesktopClientKind,
  type LaunchDeps,
  type RemoteDesktopClientKind,
} from "@/lib/remote-desktop/launch"
import type {
  RemoteDesktopBinding,
  RemoteDesktopHostRef,
  RemoteDesktopTarget,
} from "@/lib/remote-desktop/types"
import { remoteDesktopViewerHref } from "@/lib/remote-desktop/viewer-href"

/** What opening did: went to the viewer page, opened a console, asked an app. */
export type RemoteDesktopLaunchOutcome = "viewer" | "console" | "app"

export interface RemoteDesktopLaunchDeps extends LaunchDeps {
  launch?: typeof launchRemoteDesktopBinding
  navigate?: (href: string) => void
}

/** A binding the client opens itself: a web console or an external app. */
export function isLaunchable(binding: RemoteDesktopBinding): boolean {
  return binding.access === "web-console" || binding.access === "external-app"
}

/**
 * Whether this caller may open the binding. A Host leaves the console link
 * and the app's peer out of the list for a caller that may only view,
 * because opening them is control.
 */
export function canLaunch(binding: RemoteDesktopBinding): boolean {
  if (binding.access === "web-console") return Boolean(binding.console?.url)
  if (binding.access === "external-app") return Boolean(binding.launch?.peerId)
  return false
}

/**
 * Open web console and external-app bindings (ADR-0234). On the
 * desktop app a console goes to the viewer page, which embeds it; everywhere
 * else the Host is asked where to go and the console or app opens directly.
 * Refusals are thrown as `RemoteDesktopError`s for the caller to show.
 */
export function useRemoteDesktopLaunch(
  host: RemoteDesktopHostRef,
  deps: RemoteDesktopLaunchDeps = {}
) {
  const router = useRouter()
  const requests = useRef(new Map<string, Promise<RemoteDesktopLaunchOutcome>>())
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const bindingKey = (target: RemoteDesktopTarget, binding: RemoteDesktopBinding) =>
    JSON.stringify([host.kind === "remote" ? host.hostRef : null, target.id, binding.id])
  const isPending = (target: RemoteDesktopTarget, binding: RemoteDesktopBinding) =>
    pending.has(bindingKey(target, binding))
  const { launch = launchRemoteDesktopBinding, navigate, ...openDeps } = deps

  const open = async (
    target: RemoteDesktopTarget,
    binding: RemoteDesktopBinding
  ): Promise<RemoteDesktopLaunchOutcome> => {
    const kind: RemoteDesktopClientKind = openDeps.kind ?? remoteDesktopClientKind()
    if (binding.access === "web-console" && kind === "desktop") {
      const href = remoteDesktopViewerHref({
        host,
        targetId: target.id,
        bindingId: binding.id,
        mode: "control",
      })
      ;(navigate ?? router.push)(href)
      return "viewer"
    }
    const key = bindingKey(target, binding)
    const inflight = requests.current
    const existing = inflight.get(key)
    if (existing) return existing
    const request = launch(host, { targetId: target.id, bindingId: binding.id }).then(
      async (launched): Promise<RemoteDesktopLaunchOutcome> => {
        await openLaunched(launched, { ...openDeps, kind, navigate })
        return launched.kind === "external-app" ? "app" : "console"
      }
    )
    inflight.set(key, request)
    setPending(new Set(inflight.keys()))
    try {
      return await request
    } finally {
      inflight.delete(key)
      setPending(new Set(inflight.keys()))
    }
  }

  return { open, isPending }
}
