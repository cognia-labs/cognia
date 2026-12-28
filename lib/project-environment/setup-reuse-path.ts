/**
 * A root-relative path setup reuse may read, or a reason it may not. Saving and
 * running share this rule, for the setup's own lists and the bootstrap Agent's.
 * Absolute paths and `..` segments are refused outright rather than normalized:
 * the workspace fs commands confine reads to the root anyway, and a declaration
 * that tries to leave it is a mistake worth surfacing, not silently fixing.
 */
export function validateSetupReusePath(raw: string): { ok: true; path: string } | { ok: false } {
  const path = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "")
  if (!path || path.includes("\0")) return { ok: false }
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return { ok: false }
  if (path.split("/").some((segment) => segment === ".." || segment === "")) return { ok: false }
  return { ok: true, path }
}
