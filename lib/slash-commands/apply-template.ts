/**
 * Pure template-substitution for custom slash commands, split out of `builtin.ts`
 * so consumers (the desktop picker AND the standalone CLI) can import it without
 * dragging in `builtin.ts`'s store / React / settings-nav side effects. Mirrors
 * how `build-args.ts` is a pure sibling the CLI already imports.
 */

/** Split command args preserving quoted tokens (`"foo bar"` / `'a b'`, P43). */
export function splitTemplateArgs(args: string): string[] {
  const trimmed = args.trim()
  if (!trimmed) return []
  const tokens: string[] = []
  let current = ""
  let quote = ""
  let started = false
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) {
        current += trimmed[++i]
      } else if (ch === quote) {
        quote = ""
      } else {
        current += ch
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
      started = true
    } else if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current)
        current = ""
        started = false
      }
    } else {
      current += ch
      started = true
    }
  }
  if (started) tokens.push(current)
  return tokens
}

export interface ApplyTemplateOptions {
  /** Optional file reader for `@<path>` inline expansion in custom templates (P43). */
  readFile?: (refPath: string) => string | null
  /** Optional command executor for trusted `` !`cmd` `` pre-execution (P43). */
  execCommand?: (cmd: string) => string | null
}

/**
 * Replace `$ARGUMENTS` and `$1..$9` placeholders in a template body (supporting
 * quoted positional args), plus optional `@file` inline expansion and trusted
 * `` !`cmd` `` expansion when callers supply the corresponding hooks (P43).
 */
export function applyTemplate(template: string, args: string, opts?: ApplyTemplateOptions): string {
  // Expand static template directives (`!`cmd`` and `@file`) BEFORE inserting
  // untrusted user `$ARGUMENTS`/`$1..$9`, so user input can never inject
  // commands or arbitrary file reads.
  let out = template
  if (opts?.execCommand) {
    out = out.replace(/!`([^`\n]+)`/g, (full, cmd: string) => {
      const res = opts.execCommand?.(cmd.trim())
      return res === null || res === undefined ? full : res
    })
  }
  if (opts?.readFile) {
    out = out.replace(/(^|\s)@([^\s@"]+\.[A-Za-z0-9_-]+)/g, (full, lead: string, file: string) => {
      const content = opts.readFile?.(file)
      return content === null || content === undefined ? full : `${lead}${content}`
    })
  }
  // Single-pass callback substitution avoids JS `$&`/`$$` replacement meta-chars
  // AND prevents `$1..$9` inside `$ARGUMENTS` from being recursively expanded.
  const trimmedArgs = args.trim()
  const positional = splitTemplateArgs(args)
  return out.replace(/\$ARGUMENTS|\$([1-9])/g, (match, digit?: string) =>
    match === "$ARGUMENTS" ? trimmedArgs : (positional[Number(digit) - 1] ?? "")
  )
}
