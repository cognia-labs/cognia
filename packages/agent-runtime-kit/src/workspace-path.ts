/**
 * Absolute-path rules for session workspaces. A client does not run on the Host
 * that owns the workspace, so it accepts the spellings of every Host platform
 * instead of asking its own.
 */

/** Whether `path` is absolute on some Host: `/…`, `C:\…`, `C:/…` or `\\server\…`. */
export function isAbsoluteWorkspacePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\")
}

/** `file` as an absolute path: unchanged when it already is one, else below `cwd`. */
export function resolveWorkspacePath(file: string, cwd: string): string {
  return isAbsoluteWorkspacePath(file) ? file : `${cwd.replace(/[\\/]+$/, "")}/${file}`
}
