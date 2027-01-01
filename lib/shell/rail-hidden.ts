/**
 * Whether the navigation rail is off screen: the user switched it off, or
 * focus mode is on. Everything that says or depends on the rail being there
 * asks this; `guildRailCollapsed` alone is the user's preference.
 *
 * A selector over the layout store: `useUIStore(isRailHidden)`.
 */
export function isRailHidden(state: { guildRailCollapsed: boolean; focusMode: unknown }): boolean {
  return state.guildRailCollapsed || Boolean(state.focusMode)
}
