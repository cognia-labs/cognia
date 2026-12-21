/** Keys cmdk moves its highlight on (arrows, Home/End, and its vim chords). */
const NAVIGATION_KEYS = new Set(["ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"])
const VIM_NAVIGATION_KEYS = new Set(["n", "p", "j", "k"])

/** Whether a keydown is one cmdk treats as moving the active row. */
export function isListNavigationKey(event: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
}): boolean {
  if (NAVIGATION_KEYS.has(event.key)) return true
  return event.ctrlKey && !event.metaKey && !event.altKey && VIM_NAVIGATION_KEYS.has(event.key)
}
