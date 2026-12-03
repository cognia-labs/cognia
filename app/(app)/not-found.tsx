"use client"

/**
 * `notFound()` from an application route (a workflow or run that does not
 * exist) renders here, inside the `(app)` layout, so the runtime and the
 * chrome stay mounted. An address no route matches renders the root 404.
 */

import { ErrorPage } from "@/components/error/error-page"

export default function AppNotFound() {
  return <ErrorPage variant="not-found" />
}
