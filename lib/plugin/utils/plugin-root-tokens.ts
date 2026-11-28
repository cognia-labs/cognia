/**
 * Canonical plugin-root token handling shared by converted plugin surfaces.
 *
 * Cognia stores `${COGNIA_PLUGIN_ROOT}` in its canonical manifest. Importers
 * also accept the equivalent source-ecosystem spellings so the original
 * skill and agent files can remain byte-for-byte intact. At registration or
 * skill-resolution time every supported spelling is bound to the installed
 * plugin directory.
 */

export const PLUGIN_ROOT_TOKENS = [
  "${COGNIA_PLUGIN_ROOT}",
  "${CLAUDE_PLUGIN_ROOT}",
  "${CODEX_PLUGIN_ROOT}",
  "${extensionPath}",
] as const

export function replacePluginRootTokens<T>(value: T, pluginRoot: string): T {
  if (!pluginRoot) return value
  if (typeof value === "string") {
    let replaced: string = value
    for (const token of PLUGIN_ROOT_TOKENS) {
      replaced = replaced.replaceAll(token, pluginRoot)
    }
    return replaced as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => replacePluginRootTokens(item, pluginRoot)) as T
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, replacePluginRootTokens(item, pluginRoot)])
    ) as T
  }
  return value
}

/** The shell a command hook's text runs through: `sh -c` or `cmd /d /s /c`. */
export type HookCommandShell = "posix" | "cmd"

/** The shell command hooks run through on this platform. */
export function hostHookCommandShell(
  platform: NodeJS.Platform = process.platform
): HookCommandShell {
  return platform === "win32" ? "cmd" : "posix"
}

const POSIX_CLOSE_REOPEN = `'"'"'`

/** The root as `sh` must read it outside quotes, inside `'…'` and inside `"…"`. */
function posixForms(root: string) {
  const inSingle = root.replaceAll("'", POSIX_CLOSE_REOPEN)
  return {
    none: `'${inSingle}'`,
    single: inSingle,
    double: root.replace(/[\\"$`]/g, (c) => `\\${c}`),
  }
}

/**
 * Bind every plugin-root token in one command hook's shell text (ADR-0040,
 * Q2; the cases are `hooks/plugin-root-binding.json`, which
 * `crates/cognia-plugin-runtime/src/command_hooks.rs` also reads). The text
 * is scanned with the shell's own quoting rules and the root is written for
 * the quote the author put around the token: quoted whole outside any quote,
 * escaped for `'…'` or `"…"` inside one. So `"${ROOT}/scripts/my hook.sh"`
 * stays one argument and a root with spaces, quotes or `$` never splits,
 * expands or ends a quote. A token the shell takes literally (`\${…}` for
 * `sh`, `^${…}` for `cmd`) is left as written. `cmd` quotes only with `"`;
 * Windows paths hold no `"`, so the root goes in as is inside a quote.
 */
export function bindPluginRootInShellCommand(
  command: string,
  pluginRoot: string,
  shell: HookCommandShell
): string {
  if (!pluginRoot) return command
  const posix = shell === "posix" ? posixForms(pluginRoot) : null
  const escape = shell === "posix" ? "\\" : "^"
  let state: "none" | "single" | "double" = "none"
  let out = ""
  let i = 0
  while (i < command.length) {
    const c = command[i]
    const token = PLUGIN_ROOT_TOKENS.find((t) => command.startsWith(t, i))
    if (token) {
      out += posix ? posix[state] : state === "double" ? pluginRoot : `"${pluginRoot}"`
      i += token.length
      continue
    }
    if (state === "single") {
      if (c === "'") state = "none"
    } else if (c === escape && (state === "none" || posix)) {
      // An escape keeps the next character (and any token it starts) as is.
      out += command.slice(i, i + 2)
      i += 2
      continue
    } else if (c === '"') {
      state = state === "double" ? "none" : "double"
    } else if (c === "'" && posix && state === "none") {
      state = "single"
    }
    out += c
    i += 1
  }
  return out
}
