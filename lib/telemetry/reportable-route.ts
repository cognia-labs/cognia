// Shared by early performance collection and app-session telemetry. Keep this
// leaf free of logging/database imports so diagnostics do not delay app boot.
const ROUTE_SEGMENT = /^[a-z][a-z0-9-]{0,31}$/

/**
 * The static export serves every page under its `.html` file name as well
 * (`/status` and `/status.html`, `/` and `/index.html`). They are one route;
 * counting them apart splits its measurements.
 */
const STATIC_DOCUMENT_SUFFIX = /\.html$/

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
  const kept = segments.slice(0, 2)
  if (!kept.every((segment) => ROUTE_SEGMENT.test(segment))) return "other"
  return `/${kept.join("/")}`
}
