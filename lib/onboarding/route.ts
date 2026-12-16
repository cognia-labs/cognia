/**
 * The first-run flow's route (ADR-0122).
 *
 * A constant rather than a string literal at each call site because three
 * places have to agree on it — the gate that redirects into it, the page that
 * serves it, and the Settings "re-run setup" entry point — and a typo in any
 * one of them produces a redirect loop rather than a build error.
 */
export const ONBOARDING_ROUTE = "/onboarding"

/**
 * Whether a path is the first-run takeover.
 *
 * The flow owns the entire window: `DesktopAppShell` suppresses its chrome
 * here the way it does for the deep-link screens, so the title bar, guild
 * rail, status bar, terminal dock and the residual finish-setup notice are all
 * absent for the length of it. Setup is not a page you visit *inside* the app
 * — the app is what it is setting up — and the half-painted shell behind it
 * was advertising a workspace the user cannot use yet.
 *
 * Kept here rather than added to `lib/shell/bypass-routes` because that list
 * means something narrower: mid-task deep links and small frameless windows
 * that keep the document scroll. The takeover is a full-height flex column
 * that draws its own window bar, so it needs the chrome suppressed for a
 * different reason and answers to a different owner.
 *
 * Matches the exported-HTML form (`/onboarding.html`) too — a static export
 * serves the route under both names.
 */
export function isOnboardingRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false
  return (
    pathname === ONBOARDING_ROUTE ||
    pathname === `${ONBOARDING_ROUTE}.html` ||
    pathname.startsWith(`${ONBOARDING_ROUTE}/`)
  )
}

/**
 * What a re-entry into the flow is *for* (ADR-0193).
 *
 *  - `model` — the device still cannot reach a model; land on the sign-in.
 *  - `task`  — setup is otherwise done; land on the first-task cards.
 *
 * Without it, every way back into the flow — the finish-setup bar, the
 * setup-status block in Settings — resumed wherever the user last stood, which
 * for the recommended path meant re-reading (and re-running) the whole plan to
 * get to the one thing that was actually missing.
 */
export type OnboardingFocus = "model" | "task"

/**
 * Which way to connect a model, chosen before entering the flow (ADR-0270
 * amendment A1): the welcome's missing-model notice offers the three, and the
 * model step opens on the one picked instead of making the user find it again.
 *
 *  - `subscription` — sign in with a subscription account (the chooser).
 *  - `key`          — paste an API key for a provider.
 *  - `local`        — point at a model server running on this machine.
 *
 * Only meaningful with the `model` focus.
 */
export type OnboardingConnectWay = "subscription" | "key" | "local"

const FOCUS_PARAM = "focus"
const FOCUS_VALUES: readonly OnboardingFocus[] = ["model", "task"]
const WAY_PARAM = "way"
const WAY_VALUES: readonly OnboardingConnectWay[] = ["subscription", "key", "local"]

/**
 * The flow's route, optionally aimed at one thing to finish, and for the
 * `model` focus at one way to connect.
 */
export function onboardingHref(focus?: OnboardingFocus, way?: OnboardingConnectWay): string {
  if (!focus) return ONBOARDING_ROUTE
  const params = new URLSearchParams({ [FOCUS_PARAM]: focus })
  if (focus === "model" && way) params.set(WAY_PARAM, way)
  return `${ONBOARDING_ROUTE}?${params.toString()}`
}

/**
 * Read the focus from a query string (`useSearchParams().toString()`, with or
 * without its leading `?`).
 *
 * Anything other than the two known values is ignored rather than trusted.
 */
export function readOnboardingFocus(search: string | null | undefined): OnboardingFocus | null {
  if (!search) return null
  const value = new URLSearchParams(search).get(FOCUS_PARAM)
  return FOCUS_VALUES.find((focus) => focus === value) ?? null
}

/**
 * Whether a way to connect opens the sign-in step's key panel — a key, or a
 * local server's address — rather than its chooser, whose cards are the
 * subscription sign-ins.
 */
export function connectWayOpensKeyPanel(way: OnboardingConnectWay | null | undefined): boolean {
  return way === "key" || way === "local"
}

/**
 * Read the way to connect from a query string. Only a `model` focus carries
 * one, and anything other than the three known values is ignored.
 */
export function readOnboardingConnectWay(
  search: string | null | undefined
): OnboardingConnectWay | null {
  if (!search || readOnboardingFocus(search) !== "model") return null
  const value = new URLSearchParams(search).get(WAY_PARAM)
  return WAY_VALUES.find((way) => way === value) ?? null
}
