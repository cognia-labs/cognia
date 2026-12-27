"use client"

import { useEffect } from "react"

import { useConnectionState } from "@/hooks/companion/use-connection-state"

/**
 * Read a Host list again when the network or the Host link comes back.
 *
 * Both are needed. Opening the app from a notification can mount the list
 * before the Host link is up, and `online` does not fire then: the network was
 * there all along. Pass a stable `reload`.
 */
export function useReloadOnReconnect(reload: () => unknown): void {
  const connected = useConnectionState() === "connected"

  useEffect(() => {
    const onOnline = () => void reload()
    window.addEventListener("online", onOnline)
    return () => window.removeEventListener("online", onOnline)
  }, [reload])

  useEffect(() => {
    if (!connected) return
    const catchUp = setTimeout(() => void reload(), 0)
    return () => clearTimeout(catchUp)
  }, [connected, reload])
}
