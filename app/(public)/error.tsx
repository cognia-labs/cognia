"use client"

/** A public document that throws shows the error page inside its own frame. */

import { ErrorPage } from "@/components/error/error-page"

export default function PublicRouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  return <ErrorPage variant="error" error={error} reset={reset} />
}
