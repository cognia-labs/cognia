import { version } from "../package.json"

/**
 * The single source of truth for the CLI version string. A leaf module so any
 * layer (command dispatcher, TUI footer/`/about`) can read it without pulling
 * in the command graph and risking an import cycle. It is the manifest's own
 * version, so a release bump cannot leave the two apart.
 */
export const VERSION: string = version
