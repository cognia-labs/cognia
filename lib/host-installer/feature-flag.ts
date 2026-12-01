/**
 * Whether this build offers installing a Cognia Host on a machine
 * (ADR-0235 P5 / D1.5): the "Install a Cognia Host" action on a saved SSH host
 * and the "This machine" controls of a Host installed that way.
 *
 * Enabled by default so desktop builds expose one-click Host installation out
 * of the box (D1.5). Can still be explicitly disabled at build time via
 * `NEXT_PUBLIC_COGNIA_HOST_INSTALLER=0|false|off` (kill-switch).
 */

export interface HostInstallerFlagEnv {
  flag?: string
  nodeEnv?: string
}

/** Next inlines only literal `process.env.NEXT_PUBLIC_*` reads into the static export. */
function buildEnv(): HostInstallerFlagEnv {
  return { flag: process.env.NEXT_PUBLIC_COGNIA_HOST_INSTALLER, nodeEnv: process.env.NODE_ENV }
}

export function hostInstallerEnabled(env: HostInstallerFlagEnv = buildEnv()): boolean {
  const flag = env.flag?.trim().toLowerCase()
  if (flag === "0" || flag === "false" || flag === "off") return false
  if (flag === "1" || flag === "true" || flag === "on") return true
  return true
}
