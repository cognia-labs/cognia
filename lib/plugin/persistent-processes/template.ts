/**
 * What a start runs, from the declaration and the parameters. Pure.
 *
 * One parameter fills one argument and never becomes a flag, so the command that
 * the user agreed to keeps its meaning for every later value.
 */

import type {
  PluginCliArgvToken,
  PluginPersistentProcessDef,
} from "@cognia/plugin-contract/types/plugin/index"
import { z } from "zod"

import { sha256Hex } from "@cognia/plugin-contract/lib/share/hash"
import { bindCliToolPluginRoot } from "@/lib/plugin/cli-tools/plugin-root-binding"
import { buildArgv, CliTemplateError } from "@/lib/plugin/cli-tools/template"

import { PersistentProcessError, type PersistentProcessStartToken } from "./client"

export interface BoundProcess {
  args: PersistentProcessStartToken[]
  /** Only the variables whose text names the plugin's own directory. */
  env: Record<string, string>
  key: string
  directory: string
  /** Names everything about this start that the declaration leaves open. */
  optionsDigest: string
}

function invalid(detail: string): PersistentProcessError {
  return new PersistentProcessError(undefined, detail)
}

function checkParams(def: PluginPersistentProcessDef, params: Record<string, unknown>): void {
  const properties = (def.parameters as { properties?: Record<string, unknown> } | undefined)
    ?.properties
  const unknown = Object.keys(params).find((name) => !properties || !(name in properties))
  if (unknown) throw invalid(`"${unknown}" is no parameter of the process "${def.id}"`)
  if (!def.parameters) return
  let schema: z.ZodType
  try {
    schema = z.fromJSONSchema(def.parameters as Parameters<typeof z.fromJSONSchema>[0])
  } catch (error) {
    throw invalid(
      `The parameters of the process "${def.id}" cannot be checked: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  const checked = schema.safeParse(params)
  if (!checked.success) {
    throw invalid(
      checked.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ")
    )
  }
}

function checkNoFlag(token: PluginCliArgvToken, params: Record<string, unknown>): void {
  if (!("param" in token)) return
  const value = params[token.param]
  const values: unknown[] = Array.isArray(value) ? value : [value]
  if (values.some((item) => typeof item === "string" && item.startsWith("-"))) {
    throw invalid(`The parameter "${token.param}" must not start with "-"`)
  }
}

export async function bindProcess(
  def: PluginPersistentProcessDef,
  pluginPath: string,
  options: { params?: Record<string, unknown>; directory?: string }
): Promise<BoundProcess> {
  const params = options.params ?? {}
  checkParams(def, params)
  if (/^([\\/]|[A-Za-z]:)/.test(options.directory ?? "")) {
    throw new PersistentProcessError(
      "directory_outside_workspace",
      "The directory must be relative to the workspace"
    )
  }

  const texts: Record<string, string> = {}
  for (const [name, value] of Object.entries(def.env ?? {})) {
    if (typeof value === "string") texts[name] = value
  }
  const args: PersistentProcessStartToken[] = []
  const env: Record<string, string> = {}
  try {
    // The binding replaces literals only, and leaves a port token as it is.
    const bound = bindCliToolPluginRoot(
      { name: def.id, argv: def.argv as PluginCliArgvToken[], env: texts },
      pluginPath
    )
    for (const token of bound.argv as PluginPersistentProcessDef["argv"]) {
      if ("port" in token) {
        args.push({ port: token.port, prefix: token.prefix ?? "" })
      } else {
        checkNoFlag(token, params)
        args.push(...buildArgv([token], params).map((text) => ({ text })))
      }
    }
    for (const [name, value] of Object.entries(bound.env)) {
      if (value !== texts[name]) env[name] = value
    }
  } catch (error) {
    if (error instanceof CliTemplateError) throw invalid(error.message)
    throw error
  }

  const keyValue = def.keyParam ? params[def.keyParam] : undefined
  const key = keyValue === undefined || keyValue === null ? "" : String(keyValue)
  const directory = (options.directory ?? "").replace(/^\.?$|^\.[\\/]+$|[\\/]+$/g, "")
  return {
    args,
    env,
    key,
    directory,
    optionsDigest: await sha256Hex(JSON.stringify({ args, directory, key })),
  }
}

function quoted(text: string): string {
  return text === "" || /[\s"'\\]/.test(text) ? JSON.stringify(text) : text
}

/** The command line for the user, with `<name>` where the Host puts a port. */
export function describeProcessCommand(
  def: Pick<PluginPersistentProcessDef, "program">,
  args: readonly PersistentProcessStartToken[]
): string {
  const { program } = def
  const head =
    program.kind === "requires"
      ? quoted(program.name)
      : program.kind === "plugin-dir"
        ? quoted(program.relPath)
        : program.kind === "workspace"
          ? program.relPaths.map(quoted).join(" | ")
          : `python -m ${quoted(program.module)}`
  const rest = args.map((token) =>
    "text" in token ? quoted(token.text) : `${token.prefix}<${token.port}>`
  )
  return [head, ...rest].join(" ")
}
