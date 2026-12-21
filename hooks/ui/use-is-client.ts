"use client"

import { useSyncExternalStore } from "react"

/**
 * Shared no-op subscription for `useSyncExternalStore` call sites whose
 * snapshot never changes after hydration (client-only gates, static
 * environment probes). Keeps a single stable function reference across renders.
 */
export const NOOP_SUBSCRIBE = () => () => {}

const getClientSnapshot = () => true
const getServerSnapshot = () => false

/**
 * Hydration-safe client detection without `useEffect` + `setState`.
 * Returns `false` during SSR / static prerender and `true` on the client.
 */
export function useIsClient(): boolean {
  return useSyncExternalStore(NOOP_SUBSCRIBE, getClientSnapshot, getServerSnapshot)
}
