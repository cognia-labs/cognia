/**
 * The command behind each install method of the runtime catalog.
 *
 * The CLI starts `command` with `args`; the desktop types `display` into a
 * terminal, where an installer can ask for a password. Both show `display`
 * first, and both run it only when the user says so.
 */

import type { ExternalAgentInstallMethod } from "@cognia/agent-contracts/external-agent-lifecycle"

export interface InstallMethod<Kind extends string = ExternalAgentInstallMethod["kind"]> {
  kind: Kind
  /** Short name of the way it installs, "npm" say. */
  label: string
  /** The command line in full. It also runs as it is, in the user's own shell. */
  display: string
  /** The executable actually spawned. */
  command: string
  args: string[]
  /** Programs that must ALL be present before this method may be offered. */
  requires: string[]
}

/**
 * The catalog gate keeps shell syntax out of every word. The brackets of a
 * Python extra are the exception: zsh reads them as a file pattern.
 */
function shown(word: string): string {
  return word.includes("[") ? `'${word}'` : word
}

function direct(
  kind: ExternalAgentInstallMethod["kind"],
  label: string,
  command: string,
  args: string[]
): InstallMethod {
  return {
    kind,
    label,
    display: [command, ...args].map(shown).join(" "),
    command,
    args,
    requires: [command],
  }
}

/**
 * A failed download must not look like a success: `pipefail` reports it for
 * bash, and a POSIX sh, which has no such option, runs the script from a file.
 */
function script({
  url,
  shell,
  env = {},
}: Extract<ExternalAgentInstallMethod, { kind: "script" }>): InstallMethod {
  const run = [...Object.entries(env).map(([name, value]) => `${name}=${value}`), shell].join(" ")
  const pipeline = `curl -fsSL ${url} | ${run}`
  return {
    kind: "script",
    label: `${shell} installer`,
    display: pipeline,
    command: shell,
    args:
      shell === "bash"
        ? ["-o", "pipefail", "-c", pipeline]
        : [
            "-c",
            `set -e; tmp="$(mktemp)" && trap 'rm -f "$tmp"' EXIT && curl -fsSL ${url} -o "$tmp" && ${run} "$tmp"`,
          ],
    requires: ["curl", shell],
  }
}

export function installMethodOf(source: ExternalAgentInstallMethod): InstallMethod {
  switch (source.kind) {
    case "npm":
      return direct("npm", "npm", "npm", ["install", "-g", source.package])
    case "brew":
      return direct("brew", "Homebrew", "brew", [
        "install",
        ...(source.cask ? ["--cask"] : []),
        source.formula,
      ])
    case "uv":
      return direct("uv", "uv", "uv", ["tool", "install", ...(source.args ?? []), source.package])
    case "script":
      return script(source)
  }
}

/**
 * The first method whose programs are all present, or `undefined` when none can
 * run here, so that the caller falls back to the docs link.
 */
export async function pickInstallMethod<Method extends Pick<InstallMethod, "requires">>(
  methods: readonly Method[],
  programExists: (program: string) => Promise<boolean>
): Promise<Method | undefined> {
  for (const method of methods) {
    const present = await Promise.all(method.requires.map(programExists))
    if (present.every(Boolean)) return method
  }
  return undefined
}
