import { PlatformCompanionBoot } from "@/components/providers/platform-companion-boot"
import { AppRuntime } from "@/components/runtime/app-runtime"
import { SurfaceAvailabilityBoundary } from "@/components/runtime/surface-availability-boundary"
import { PlatformShell } from "@/components/shell/platform-shell"
import { PendingDialogsHost } from "@/components/shell/pending-dialogs-host"

/**
 * The application around a route: the runtime (accounts, settings, plugins,
 * initializers) drawing the route inside the platform chrome. Its lightweight
 * branch (the secondary Tauri windows) draws the bare route.
 *
 * The `(app)` layout renders it for every application route. The root 404
 * loads it lazily inside a native shell, where the chrome carries the window
 * controls a frameless window has no other way to offer. Public documents
 * (`app/(public)`) never load it: that is the point of the route groups
 * (docs/plans/2026-12-03-frontend-route-entry-split.md).
 *
 * Composed here, in the app layer, because the runtime is a foundation module
 * that may not import the shell (ADR-0250 §14). The platform companion boot
 * host is the initializer shell's, so it is handed over the same way.
 */
export function AppFrame({ children }: { children: React.ReactNode }) {
  return (
    <AppRuntime
      companionBoot={<PlatformCompanionBoot />}
      pendingDialogs={<PendingDialogsHost />}
      shell={
        <PlatformShell>
          <SurfaceAvailabilityBoundary>{children}</SurfaceAvailabilityBoundary>
        </PlatformShell>
      }
    >
      {children}
    </AppRuntime>
  )
}
