import type { Capabilities } from "./types"

/**
 * Whether this desktop can read and operate application windows. A Host that
 * does not report its operations is judged by its accessibility tree.
 */
export function supportsAppSessions(
  caps: Pick<Capabilities, "operations" | "hasUia" | "hasA11yTree">
): boolean {
  return caps.operations?.appSessions ?? (caps.hasUia || caps.hasA11yTree)
}
