/**
 * References to a desktop control come in two kinds. Reading an application
 * hands out short numbers that end with the running host. A picked control
 * comes with a locator: a description the host finds the control by again, also
 * after a restart. Only a locator may be written down.
 *
 * The prefix is `LOCATOR_PREFIX` in the host's `element_locator.rs`.
 */
export function isElementLocator(reference: string): boolean {
  return reference.startsWith("ael1:")
}
