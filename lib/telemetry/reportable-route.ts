// Shared by early performance collection and app-session telemetry. Keep this
// leaf free of logging/database imports so diagnostics do not delay app boot.
const ROUTE_SEGMENT = /^[a-z][a-z0-9-]{0,31}$/

/**
 * The static export serves every page under its `.html` file name as well
 * (`/status` and `/status.html`, `/` and `/index.html`). They are one route;
 * counting them apart splits its measurements.
 */
const STATIC_DOCUMENT_SUFFIX = /\.html$/

/**
 * Static pages deeper than two path segments (audit UI05). Keeping an explicit
 * finite allowlist preserves page-level attribution without opening cardinality
 * to arbitrary deep/user paths.
 */
const DEEP_STATIC_ROUTES: ReadonlySet<string> = new Set([
  "/me/external-agents/detail",
  "/me/external-agents/new",
  "/me/external-agents/new/configure",
])

export function toReportableRoute(pathname: string | null | undefined): string {
  if (!pathname) return "other"
  const [path] = pathname.split(/[?#]/)
  const segments = path.split("/").filter(Boolean)
  const last = segments.length - 1
  if (last >= 0 && STATIC_DOCUMENT_SUFFIX.test(segments[last])) {
    const page = segments[last].replace(STATIC_DOCUMENT_SUFFIX, "")
    if (page === "index") segments.pop()
    else segments[last] = page
  }
  if (segments.length === 0) return "/"
  for (let depth = Math.min(4, segments.length); depth >= 3; depth -= 1) {
    const candidate = segments.slice(0, depth)
    if (!candidate.every((segment) => ROUTE_SEGMENT.test(segment))) continue
    const joined = `/${candidate.join("/")}`
    if (DEEP_STATIC_ROUTES.has(joined)) return joined
  }
  const kept = segments.slice(0, 2)
  if (!kept.every((segment) => ROUTE_SEGMENT.test(segment))) return "other"
  return `/${kept.join("/")}`
}
