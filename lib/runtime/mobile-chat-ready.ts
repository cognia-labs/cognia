/**
 * Lightweight readiness latch tying the Capacitor splash overlay (`AppSplash`)
 * to the mobile home chat shell (`AppShellMobile`).
 *
 * `AppSplash` evaluates `isMobileChatHomePath(usePathname())` synchronously
 * during render, so there is no render-vs-effect race with `RouteBody` and it
 * works identically for both `route-body.tsx` and the Capacitor
 * `route-body.mobile.tsx` variant. When a Capacitor launch lands on `/` (or
 * `/index.html`), `AppSplash` holds smoothly across the dynamic
 * `AppShellMobile` chunk load until `AppShellMobile` mounts and calls
 * `markMobileChatShellReady()`, or until the route redirects away (e.g.
 * `defaultLanding !== "chat"`), or until `AppSplash`'s `MAX_HOLD_MS` ceiling.
 */

export interface MobileChatReadySnapshot {
  readonly shellReady: boolean
}

const SERVER_SNAPSHOT: MobileChatReadySnapshot = Object.freeze({
  shellReady: false,
})

let snapshot: MobileChatReadySnapshot = SERVER_SNAPSHOT
const listeners = new Set<() => void>()

function publish(next: MobileChatReadySnapshot): void {
  if (next.shellReady === snapshot.shellReady) return
  snapshot = Object.freeze(next)
  for (const listener of listeners) listener()
}

/** Whether `pathname` is the home chat route (in either canonical or static-export spelling). */
export function isMobileChatHomePath(pathname: string | null | undefined): boolean {
  return pathname === "/" || pathname === "/index.html"
}

/** Called once AppShellMobile mounts and renders the interactive chat surface. */
export function markMobileChatShellReady(): void {
  publish({ shellReady: true })
}

/** True while a mobile launch on the home chat route is still waiting for AppShellMobile. */
export function isMobileChatSplashHolding(
  pathname: string | null | undefined,
  state: MobileChatReadySnapshot
): boolean {
  return isMobileChatHomePath(pathname) && !state.shellReady
}

export function getMobileChatReadySnapshot(): MobileChatReadySnapshot {
  return snapshot
}

export function getServerMobileChatReadySnapshot(): MobileChatReadySnapshot {
  return SERVER_SNAPSHOT
}

export function subscribeMobileChatReady(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function __resetMobileChatReadyForTesting(): void {
  snapshot = SERVER_SNAPSHOT
  listeners.clear()
}
