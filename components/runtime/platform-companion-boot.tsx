"use client"

import dynamic from "next/dynamic"
import { usePlatform } from "@/hooks/use-platform"

const WebCompanionBootProvider = dynamic(
  () =>
    import("@/components/providers/web-companion-boot-provider").then(
      (m) => m.WebCompanionBootProvider
    ),
  { ssr: false }
)

const CompanionBootProvider = dynamic(
  () =>
    import("@/components/providers/companion-boot-provider").then((m) => m.CompanionBootProvider),
  { ssr: false }
)

const WebDavMobileAutosyncProvider = dynamic(
  () =>
    import("@/components/providers/webdav-mobile-autosync-provider").then(
      (m) => m.WebDavMobileAutosyncProvider
    ),
  { ssr: false }
)

/**
 * Runtime-gated sibling host for platform-exclusive companion/sync boot effects.
 *
 * `WebCompanionBootProvider` (web-only, ~580 files), `CompanionBootProvider`
 * (mobile-only, ~685 files), and `WebDavMobileAutosyncProvider` (mobile-only,
 * ~290 files) all hold no React context and return `<>{children}</>`. Mounting
 * them dynamically behind `usePlatform()` keeps ~1,500 web/mobile-only modules
 * out of the Tauri desktop bundle without delaying `{shell}` rendering.
 */
export function PlatformCompanionBoot() {
  const platform = usePlatform()

  if (platform === "web") {
    return <WebCompanionBootProvider>{null}</WebCompanionBootProvider>
  }
  if (platform === "mobile") {
    return (
      <>
        <CompanionBootProvider>{null}</CompanionBootProvider>
        <WebDavMobileAutosyncProvider>{null}</WebDavMobileAutosyncProvider>
      </>
    )
  }
  return null
}
