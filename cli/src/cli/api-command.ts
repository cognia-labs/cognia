/**
 * `cognia-agent api ...`, the complete surface over a Cognia Host's command
 * plane.
 *
 * Everything the host exposes is reachable here without the CLI having to
 * grow a hand-written command per RPC, because the generated index already
 * describes every command's fields, risk, approval and wire. `api call` is
 * the floor. `api list` / `describe` / `schema` exist so the floor is
 * discoverable rather than something you need the OpenAPI spec open to use.
 */

import { API_CONTRACT_VERSION } from "../api/generated/command-index"
import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { StringDecoder } from "node:string_decoder"
import os from "node:os"

import {
  describeArgProblem,
  parseCommandArgv,
  stringFlag,
  type CommandArgs,
  type FlagKind,
  type ParsedArgs,
} from "./args"
import {
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  emitFailure,
  usageFailure,
  type CliFailure,
} from "./errors"
import {
  apiFlagKinds,
  apiFlagSubcommands,
  emitResult,
  parseDuration,
  resolveOutputOptions,
  type ApiSubcommand,
  type OutputOptions,
} from "./format"
import { realOutput, withJsonFailure, type OutputSink } from "./output"
import { writeAtomicFileAsync } from "../util/fs"
import { connectHost, type ConnectDeps } from "../api/connect"
import {
  commandGroups,
  filterCommands,
  remoteCommandEntry,
  findCommand,
  listCommands,
  suggestCommands,
  type ApiCommandEntry,
} from "../api/catalog"
import { INTERRUPTED, invokeCommand, preflight, type ResultPage } from "../api/invoke"
import { paginationPlan } from "../api/paging"
import {
  buildRequestBody,
  optionalFields,
  outputCoverage,
  parseDataFlag,
  requestTemplate,
  validateContract,
} from "../api/validate"
import { commandForWire, type ApiWire } from "../api/types"
import {
  DEVICE_CATALOG_PATH,
  operationPath,
  type CommandOutcome,
  type HostTransport,
} from "../api/transport"
import { resolveHost, type HostResolution } from "../host/resolve"
import { resolveHome } from "../config/load"

export const API_HELP = `cognia-agent api - call any command a Cognia Host exposes

Usage:
  cognia-agent api call <command> [--data JSON|@file|-] [--<field> value ...] [--wait]
  cognia-agent api list [--group g] [--wire internal|http] [--capability c]
                        [--risk low|high|critical] [--approval none|interactive|signed-policy]
                        [--search text]
  cognia-agent api groups [--wire internal|http]
  cognia-agent api describe <command>
  cognia-agent api schema <command> [--template]
  cognia-agent api request <METHOD> <path> [--data JSON|@file|-]
                         [--body-file path | --multipart JSON]
                         [--header JSON] [--content-type type]
                         [--response json|text|bytes|stream] [--save path]
                         [--max-bytes n]
  cognia-agent api events --channels <channel,...> [--since seq]
                         [--cursor-file path] [--max-events n] [--reconnects n]
                         one cursor file holds one Host's position in one
                         --channels set; it is written once the watch is ready

Host selection:
  --host <name> / --profile <name>  a saved host (or COGNIA_PROFILE)
  --endpoint <url>                  an explicit base URL (or COGNIA_ENDPOINT)
  --tenant <id>                     tenant for the device wire (or COGNIA_TENANT_ID)

Output:
  --format raw|json|pretty  compact JSON | indented JSON | rendered (default pretty)
  -o, --output <dir>        write the result into <dir> instead of stdout (implies raw)
  --timeout <30s|1m|500ms>  budget of each request, of an event watch, and of
                            --wait unless --total-timeout is given (default 30s)
  --total-timeout <duration> budget of the whole command: auth, discovery, every
                            page and every poll (default: none)
  --all / --paginate        follow a paged result to its last page
  --max-pages <n>            bound on --all, 1..10000 (default 1000)
  --jsonl                   with --all, write each item as one JSON line as its
                            page arrives instead of collecting the whole list
  --strict-output           validate the selected wire's domain response
  --live                    discover admitted commands and schemas from the Host
  --wire internal|http       select an offline schema/discovery projection
  --output-schema           export the domain response schema
  --body-idempotency-key k   business intent key, separate from --idempotency-key UUID
  --max-bytes <n>            bound a text, bytes or stream response (default 64 MiB)
  --save <path>              api request: keep the response itself. bytes and stream
                            go to disk as they arrive; json and text are held whole.
                            An existing file is replaced only by a complete answer
  --debug                   log command and request field names only
  --json                    alias for --format raw

Exit codes:
  0 done | 1 failed | 2 the line was not understood, and nothing was sent

Wires:
  internal  POST /internal/_rpc/{name}, loopback service token, every command
  http      POST /api/_rpc/{name}, DPoP device session, execution and host-admin
            commands only, with capability grants and approvals enforced
`

export interface ApiCommandDeps {
  out?: OutputSink
  /** The process argv slice, parsed again by the contract of the command it names. */
  argv: string[]
  /** How many words of `argv` name the command (`api call <command>` is 3). */
  commandWords?: number
  env?: Record<string, string | undefined>
  cwd?: string
  home?: string
  connect?: typeof connectHost
  resolve?: typeof resolveHost
  connectDeps?: ConnectDeps
  sleep?: (ms: number) => Promise<void>
  signal?: AbortSignal
}

function projectRow(entry: ApiCommandEntry): Record<string, unknown> {
  return {
    command: entry.name,
    group: entry.group,
    action: entry.action,
    wires: entry.wires.join("+"),
    capability: entry.capability,
    risk: entry.risk,
    approval: entry.approval,
  }
}

/** How much of the result its schema pins down, for `describe` and `--strict-output`. */
function coverageText(entry: ApiCommandEntry): string {
  const { level, reasons } = outputCoverage(entry)
  return reasons.length > 0 ? `${level}: ${reasons.join("; ")}` : level
}

function describeEntry(entry: ApiCommandEntry): Record<string, unknown> {
  return {
    command: entry.name,
    resource: entry.action.length > 0 ? `${entry.group} ${entry.action}` : entry.group,
    ...(entry.description ? { description: entry.description } : {}),
    target: entry.target,
    capability: entry.capability,
    risk: entry.risk,
    approval: entry.approval,
    idempotency: entry.idempotency,
    wires: entry.wires.join(", "),
    body: entry.bodyKind,
    pages: paginationPlan(entry) ? "yes (--all follows every page)" : "no",
    result: coverageText(entry),
    ...(entry.requireOneOf
      ? { requireOneOf: entry.requireOneOf.map((group) => group.join(" or ")) }
      : {}),
    fields: entry.flags.map((flag) => ({
      field: flag.name,
      flag: flag.flag.length > 0 ? `--${flag.flag}` : "(use --data)",
      type: flag.type,
      required: flag.required ? "yes" : "",
      ...(flag.nullable ? { nullable: "yes" } : {}),
      ...(flag.enum ? { allowed: flag.enum.join(", ") } : {}),
      ...(flag.description ? { description: flag.description } : {}),
    })),
  }
}

function unknownCommandFailure(name: string): CliFailure {
  const suggestions = suggestCommands(name)
  return {
    error: `no command named "${name}"`,
    cause: "unknown-command",
    fix:
      suggestions.length > 0
        ? [`did you mean: ${suggestions.join(", ")}`]
        : ["cognia-agent api list --search <text>"],
    inspect: ["cognia-agent api list", "cognia-agent api groups"],
  }
}

/** Resolve a host and open a transport, or hand back the failure to print. */
async function openTransport(
  args: ParsedArgs,
  deps: ApiCommandDeps
): Promise<{ transport: HostTransport } | { failure: CliFailure }> {
  const env = deps.env ?? process.env
  const home = deps.home ?? resolveHome(env, os.homedir())
  const cwd = deps.cwd ?? process.cwd()
  const profile = stringFlag(args, "host") ?? stringFlag(args, "profile")
  const resolution: HostResolution = (deps.resolve ?? resolveHost)({
    ...(stringFlag(args, "endpoint") ? { endpoint: stringFlag(args, "endpoint") } : {}),
    ...(profile ? { profile } : {}),
    ...(stringFlag(args, "tenant") ? { tenantId: stringFlag(args, "tenant") } : {}),
    env,
    home,
    cwd,
  })
  const connected = await (deps.connect ?? connectHost)(resolution, deps.connectDeps ?? {})
  return connected.ok ? { transport: connected.transport } : { failure: connected.failure }
}

function readData(args: ParsedArgs): { value?: unknown } | { failure: CliFailure } {
  const raw = stringFlag(args, "data")
  if (raw === undefined) return {}
  const parsed = parseDataFlag(raw)
  if (parsed.ok) return { value: parsed.value }
  return {
    failure: {
      error: parsed.error,
      ...(parsed.details ? { details: parsed.details } : {}),
      cause: "invalid-request",
      fix: parsed.fix,
    },
  }
}

function failureFix(entry: ApiCommandEntry, code?: string): string[] {
  switch (code) {
    case "interactive_approval_required":
      return [
        `cognia-agent api call host_admin_lease_issue --operations '["${entry.name}"]'`,
        "then pass --admin-lease <lease>",
      ]
    case "signed_policy_required":
      return ["pass --policy-id <id> naming a policy the host has signed"]
    case "idempotency_key_required":
      return ["pass --idempotency-key <uuid>, or report this as a CLI bug"]
    case "command_transport_forbidden":
      return [`this wire does not carry ${entry.name}`, `cognia-agent api describe ${entry.name}`]
    case "unknown_command":
      return ["this host predates the command", "cognia-agent api list --wire internal"]
    default:
      return [
        "cognia-agent host show",
        "re-run with --debug to see the command and request field names",
      ]
  }
}

/** How a request field's flag reads its value. */
function fieldKinds(entries: readonly Pick<ApiCommandEntry, "flags">[]): Array<[string, FlagKind]> {
  return entries
    .flatMap((entry) => entry.flags)
    .filter((flag) => flag.flag.length > 0)
    .map((flag) => [
      flag.flag,
      flag.type === "boolean"
        ? "boolean"
        : flag.type === "integer" || flag.type === "number"
          ? "number"
          : "value",
    ])
}

/** What to use instead of a flag another subcommand reads. */
function misplacedFix(name: string, subcommand: ApiSubcommand): string {
  if (name === "save" && subcommand === "call")
    return "use -o <dir> to write a command's result to a file; --save is for api request"
  const readers = apiFlagSubcommands(name) ?? []
  return readers.length > 0
    ? `--${name} is read by: ${readers.map((reader) => `api ${reader}`).join(", ")}`
    : `drop --${name}: no api command reads it`
}

/**
 * Refuse a line that says something the subcommand would not act on: a flag
 * without its value, a word too many, a flag that belongs to another
 * subcommand. Nothing is sent for a line that is not understood whole.
 */
function refuseArgs(
  out: OutputSink,
  args: CommandArgs,
  subcommand: ApiSubcommand
): number | undefined {
  const misplaced = args.unknown.filter((name) => apiFlagSubcommands(name) !== undefined)
  // A call's other unknown flags are checked against its request fields.
  const strange =
    subcommand === "call" ? [] : args.unknown.filter((name) => !misplaced.includes(name))
  const problems = [
    ...args.problems.map(describeArgProblem),
    ...misplaced.map((name) => `--${name} does not apply to api ${subcommand}`),
    ...strange.map((name) => `api ${subcommand} has no --${name}`),
  ]
  if (problems.length === 0) return undefined
  return usageFailure(out, problems.join("; "), [
    ...misplaced.map((name) => misplacedFix(name, subcommand)),
    "cognia-agent api --help",
  ])
}

const WIRES: readonly ApiWire[] = ["internal", "http"]
export const ENUM_FLAGS: Record<string, readonly string[]> = {
  wire: WIRES,
  risk: ["low", "high", "critical"],
  approval: ["none", "interactive", "signed-policy"],
}

function refuseEnums(out: OutputSink, args: ParsedArgs): number | undefined {
  for (const [name, allowed] of Object.entries(ENUM_FLAGS)) {
    const value = stringFlag(args, name)
    if (value !== undefined && !allowed.includes(value))
      return usageFailure(out, `unknown --${name} "${value}"`, [
        `use one of: ${allowed.join(", ")}`,
      ])
  }
  return undefined
}

/** The named command as `--wire` projects it, or the refusal's exit code. */
function namedEntry(
  out: OutputSink,
  args: ParsedArgs,
  live: ApiCommandEntry[] | undefined,
  example: string
): ApiCommandEntry | number {
  const name = args.positionals[0]
  if (!name) return usageFailure(out, `api ${args.subcommand} needs a <command>`, [example])
  const found = live ? live.find((entry) => entry.name === name) : findCommand(name)
  if (!found) return emitFailure(out, unknownCommandFailure(name), EXIT_USAGE)
  const wire = stringFlag(args, "wire") as ApiWire | undefined
  if (wire && !found.wires.includes(wire))
    return usageFailure(out, `the ${wire} wire does not carry ${name}`, [
      `use --wire ${found.wires.join(" or --wire ")}`,
    ])
  return commandForWire(found, wire ?? found.wires[0] ?? "internal")
}

async function liveEntries(
  transport: HostTransport,
  options: OutputOptions,
  signal?: AbortSignal
): Promise<ApiCommandEntry[]> {
  const result = await transport.request(
    "GET",
    transport.wire === "internal" ? "/internal/catalog" : DEVICE_CATALOG_PATH,
    undefined,
    { timeoutMs: options.timeoutMs, signal }
  )
  if (!result.ok) throw new Error(`Host catalog unavailable: ${result.message}`)
  const catalog = result.result as {
    contractVersion?: number
    commands?: Record<string, unknown>[]
    schemas?: Record<string, { input?: Record<string, unknown>; output?: Record<string, unknown> }>
  }
  if (catalog?.contractVersion !== API_CONTRACT_VERSION || !Array.isArray(catalog.commands))
    throw new Error("Host contract version mismatch; upgrade the CLI or Host before dispatch")
  return catalog.commands.map((descriptor) => {
    const name = String(descriptor.name)
    const local = findCommand(name)
    const compiled = local ? commandForWire(local, transport.wire) : undefined
    const schema = catalog.schemas?.[name] ?? {
      input: compiled?.inputSchema,
      output: compiled?.outputSchema,
    }
    return remoteCommandEntry(descriptor, schema, transport.wire)
  })
}

async function runCall(
  args: ParsedArgs,
  options: OutputOptions,
  deps: ApiCommandDeps,
  out: OutputSink
): Promise<number> {
  const name = args.positionals[0]
  if (!name) {
    return usageFailure(out, "api call needs a <command>", [
      "cognia-agent api call plugin_list",
      "cognia-agent api list --search plugin",
    ])
  }
  const catalogEntry = findCommand(name)
  if (!catalogEntry && args.flags.live !== true)
    return emitFailure(out, unknownCommandFailure(name), EXIT_USAGE)
  const parse = (entries: readonly Pick<ApiCommandEntry, "flags">[]): CommandArgs =>
    parseCommandArgv(deps.argv, {
      flags: new Map([...fieldKinds(entries), ...apiFlagKinds("call")]),
      maxWords: deps.commandWords ?? 3,
    })
  // Before a connection is opened, by every shape this CLI knows the command
  // in; again below by the one shape the chosen wire carries.
  const asked = parse(
    catalogEntry ? [catalogEntry, ...Object.values(catalogEntry.planes ?? {})] : []
  )
  const refused = refuseArgs(out, asked, "call")
  if (refused !== undefined) return refused
  const all = asked.flags.all === true || asked.flags.paginate === true
  const maxPages = stringFlag(asked, "max-pages")
  const jsonl = asked.flags.jsonl === true
  if ((maxPages !== undefined || jsonl) && !all)
    return usageFailure(
      out,
      `--${jsonl ? "jsonl" : "max-pages"} shapes --all, which was not given`,
      ["add --all"]
    )
  if (jsonl && (options.outputDir || asked.flags["strict-output"] === true))
    return usageFailure(out, "--jsonl writes items to stdout as they arrive", [
      "drop --output and --strict-output, or drop --jsonl to collect the whole result first",
    ])
  const opened = await openTransport(args, deps)
  if ("failure" in opened) return emitFailure(out, opened.failure)
  try {
    const entry =
      args.flags.live === true
        ? (await liveEntries(opened.transport, options, deps.signal)).find(
            (command) => command.name === name
          )
        : catalogEntry
          ? commandForWire(catalogEntry, opened.transport.wire)
          : undefined
    if (!entry) return emitFailure(out, unknownCommandFailure(name), EXIT_USAGE)

    const reparsed = parse([entry])
    const unfit = refuseArgs(out, reparsed, "call")
    if (unfit !== undefined) return unfit

    const data = readData(reparsed)
    if ("failure" in data) return emitFailure(out, data.failure, EXIT_USAGE)

    const approval = preflight({
      entry,
      transport: opened.transport,
      body: {
        ...(data.value && typeof data.value === "object"
          ? (data.value as Record<string, unknown>)
          : {}),
        ...(stringFlag(reparsed, "admin-lease")
          ? { adminLease: stringFlag(reparsed, "admin-lease") }
          : {}),
        ...(stringFlag(reparsed, "policy-id")
          ? { policyId: stringFlag(reparsed, "policy-id") }
          : {}),
      },
    })
    if (approval) return emitFailure(out, approval)
    const built = buildRequestBody({
      entry,
      flags: reparsed.flags,
      ...(data.value !== undefined ? { data: data.value } : {}),
    })
    if (!built.ok) {
      return emitFailure(
        out,
        {
          error: built.error,
          ...(built.details ? { details: built.details } : {}),
          cause: "invalid-request",
          fix: built.fix,
        },
        EXIT_USAGE
      )
    }

    const runOpenedCommand = async (transport: HostTransport): Promise<number> => {
      if (options.debug) {
        out.error(
          `[debug] ${transport.wire} ${entry.name} ${JSON.stringify(Object.keys(built.body))}`
        )
      }

      const result = await invokeCommand({
        entry,
        body: built.body,
        transport: transport,
        timeoutMs: options.timeoutMs,
        wait: reparsed.flags.wait === true,
        all,
        ...(maxPages !== undefined ? { maxPages: Number(maxPages) } : {}),
        ...(stringFlag(reparsed, "total-timeout")
          ? { totalTimeoutMs: parseDuration(stringFlag(reparsed, "total-timeout")!) }
          : {}),
        ...(jsonl
          ? {
              onPage: async (page: ResultPage) => {
                for (const item of page.items) {
                  out.write(`${JSON.stringify(item)}\n`)
                  await out.drain?.()
                }
              },
            }
          : {}),
        signal: deps.signal,
        ...(stringFlag(reparsed, "idempotency-key")
          ? { idempotencyKey: stringFlag(reparsed, "idempotency-key") }
          : {}),
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
      })

      if (!result.outcome.ok) {
        const failure = result.outcome
        // Refused here, before anything was sent: a mistake in the line, not
        // something to look for on the host.
        const usage = failure.unsent === true && failure.cause === "invalid-request"
        const operationId = failure.operationId ?? result.operationId
        return emitFailure(
          out,
          {
            error: `${entry.name} failed`,
            details: [failure.message, ...(failure.details ?? [])],
            cause: failure.cause,
            problem: failure.problem,
            fix: usage
              ? ["cognia-agent api --help"]
              : operationId
                ? [
                    `the host accepted this call as operation ${operationId}, so do not send it again`,
                    `cognia-agent api request GET ${operationPath(transport.wire, operationId)}`,
                  ]
                : failureFix(entry, failure.code),
            inspect: [`cognia-agent api describe ${entry.name}`],
            diagnostics: {
              ...(failure.status ? { status: failure.status } : {}),
              ...(failure.code ? { code: failure.code } : {}),
              ...(failure.requestId ? { requestId: failure.requestId } : {}),
              wire: transport.wire,
              retryable: failure.retryable === undefined ? undefined : String(failure.retryable),
              retryAfter: failure.retryAfter,
              retryAfterMs: failure.retryAfterMs,
              operationId,
            },
          },
          usage ? EXIT_USAGE : EXIT_FAILURE
        )
      }

      if (result.outcome.accepted && !result.waited) {
        out.error(
          `[accepted] ${entry.name} is running as operation ${result.operationId ?? "(no id)"}. Add --wait to follow it.`
        )
      }
      if (reparsed.flags["strict-output"] === true) {
        // An accepted call that was not waited on answers with the running
        // Operation, not the command's result: its result schema does not
        // apply until the operation settles (`--wait`).
        const pending = result.outcome.accepted === true && !result.waited
        const invalid = pending
          ? operationShapeRefusal(entry.name, result.outcome.result)
          : validateContract(entry, result.outcome.result, "output")
        if (invalid)
          return emitFailure(out, {
            error: invalid.error,
            details: invalid.details,
            cause: "failed",
            fix: invalid.fix,
          })
        // A pass says nothing about the parts the contract leaves open.
        if (!pending && outputCoverage(entry).level !== "fields")
          out.error(
            `[strict-output] not fully checked, the result schema is ${coverageText(entry)}`
          )
      }
      // Under --jsonl the items are already out; stdout holds nothing else.
      if (!jsonl) emitResult(out, result.outcome.result, options, entry.name)
      return EXIT_OK
    }
    return await runOpenedCommand(opened.transport)
  } finally {
    opened.transport.close?.()
  }
}

/** A pending ADR-0175 Operation names itself and is not done yet. */
function operationShapeRefusal(
  name: string,
  value: unknown
): { error: string; details: string[]; fix: string[] } | undefined {
  const operation = value as { id?: unknown; done?: unknown } | null
  if (
    operation &&
    typeof operation === "object" &&
    typeof operation.id === "string" &&
    operation.id.length > 0 &&
    operation.done === false
  )
    return undefined
  return {
    error: `${name} was accepted but its answer is not a running Operation`,
    details: ["expected an object with a string id and done: false"],
    fix: [`cognia-agent api call ${name} --wait --strict-output`],
  }
}

interface RawRequest {
  mode: "json" | "text" | "bytes" | "stream"
  headers: Record<string, string>
  data?: unknown
  rawBody?: Blob
  maxBytes?: number
  save?: string
}

/** One multipart form, its files read from disk only as they are sent. */
async function multipartBody(json: string): Promise<{ body: Blob; contentType: string }> {
  const fields: unknown = JSON.parse(json)
  if (!fields || typeof fields !== "object" || Array.isArray(fields))
    throw new Error("--multipart must be a JSON field map (file values begin with @)")
  const boundary = `cognia-${randomUUID()}`
  const quoted = (value: string) =>
    value.replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22")
  const parts: Array<string | Blob> = []
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== "string") throw new Error("multipart field values must be strings")
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(name)}"`
    if (value.startsWith("@")) {
      const file = value.slice(1)
      parts.push(
        `${head}; filename="${quoted(path.basename(file))}"\r\n` +
          "Content-Type: application/octet-stream\r\n\r\n",
        await fs.openAsBlob(file)
      )
    } else parts.push(`${head}\r\n\r\n${value}`)
    parts.push("\r\n")
  }
  parts.push(`--${boundary}--\r\n`)
  return { body: new Blob(parts), contentType: `multipart/form-data; boundary=${boundary}` }
}

function requestHeaders(json: string | undefined): Record<string, string> {
  if (!json) return {}
  const parsed: unknown = JSON.parse(json)
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((value) => typeof value !== "string")
  )
    throw new Error("--header must be a JSON object of strings")
  const headers = Object.fromEntries(new Headers(parsed as Record<string, string>))
  if (
    Object.keys(headers).some((key) =>
      /^(authorization|dpop|host|cookie|content-length|connection|transfer-encoding|proxy-authorization)$/i.test(
        key
      )
    )
  )
    throw new Error("--header cannot override authentication or routing headers")
  return headers
}

/** Read the request the flags describe, or throw what is wrong with it. */
async function readRawRequest(args: ParsedArgs, options: OutputOptions): Promise<RawRequest> {
  const mode = stringFlag(args, "response") ?? "json"
  if (mode !== "json" && mode !== "text" && mode !== "bytes" && mode !== "stream")
    throw new Error("invalid --response: use json|text|bytes|stream")
  const save = stringFlag(args, "save")
  if (mode === "bytes" && !save)
    throw new Error("--response bytes needs --save <path>, which keeps the bytes as they are")
  if (options.outputDir && (save || mode !== "json"))
    throw new Error(
      "-o writes a rendered JSON result into a directory; use --save <path> alone to keep the response itself"
    )
  const [body, bodyFile, multipart] = ["data", "body-file", "multipart"].map((name) =>
    stringFlag(args, name)
  )
  if ([body, bodyFile, multipart].filter((value) => value !== undefined).length > 1)
    throw new Error("choose one of --data, --body-file, --multipart")
  const maxBytes = stringFlag(args, "max-bytes")
  if (maxBytes !== undefined && (!Number.isSafeInteger(Number(maxBytes)) || Number(maxBytes) <= 0))
    throw new Error("--max-bytes must be a positive integer")
  if (maxBytes !== undefined && mode === "json")
    throw new Error(
      "--max-bytes bounds --response text, bytes or stream; JSON is read up to 16 MiB"
    )

  const data = readData(args)
  if ("failure" in data)
    throw new Error([data.failure.error, ...(data.failure.details ?? [])].join(": "))
  const headers = requestHeaders(stringFlag(args, "header"))
  const contentType = stringFlag(args, "content-type")
  if (contentType) headers["content-type"] = contentType
  let rawBody: Blob | undefined
  if (bodyFile !== undefined) {
    rawBody = await fs.openAsBlob(bodyFile)
    headers["content-type"] ??= "application/octet-stream"
  } else if (multipart !== undefined) {
    const form = await multipartBody(multipart)
    rawBody = form.body
    headers["content-type"] = form.contentType
  }
  return {
    mode,
    headers,
    ...(data.value !== undefined ? { data: data.value } : {}),
    ...(rawBody ? { rawBody } : {}),
    ...(maxBytes !== undefined ? { maxBytes: Number(maxBytes) } : {}),
    ...(save ? { save } : {}),
  }
}

async function runRequest(
  args: ParsedArgs,
  options: OutputOptions,
  deps: ApiCommandDeps,
  out: OutputSink
): Promise<number> {
  const [method, routePath] = args.positionals
  if (!method || !routePath) {
    return usageFailure(out, "api request needs <METHOD> and <path>", [
      "cognia-agent api request GET /api/devices",
    ])
  }
  if (!routePath.startsWith("/")) {
    return usageFailure(out, 'path must start with "/"', [
      "cognia-agent api request GET /api/devices",
    ])
  }
  // Everything the line itself can get wrong is settled before a connection
  // is opened or the target file is touched.
  let request: RawRequest
  try {
    request = await readRawRequest(args, options)
  } catch (error) {
    return usageFailure(out, error instanceof Error ? error.message : String(error), [
      "cognia-agent api --help",
    ])
  }

  const opened = await openTransport(args, deps)
  if ("failure" in opened) return emitFailure(out, opened.failure)

  const displayPath = new URL(routePath, "https://display.invalid").pathname
  if (options.debug) out.error(`[debug] ${opened.transport.wire} ${method} request`)

  const { mode, save } = request
  // Bytes are streamed too: only JSON and text are held whole.
  const streamed = mode === "bytes" || mode === "stream"
  let temporary: string | undefined
  let fd: number | undefined
  const decoder = new StringDecoder("utf8")
  let outcome: CommandOutcome
  try {
    if (save) {
      temporary = `${path.resolve(save)}.${randomUUID()}.tmp`
      fd = fs.openSync(temporary, "wx", 0o600)
    }
    outcome = await opened.transport.request(method, routePath, request.data, {
      timeoutMs: options.timeoutMs,
      signal: deps.signal,
      responseMode: streamed ? "stream" : (mode as "json" | "text"),
      headers: request.headers,
      ...(request.rawBody ? { rawBody: request.rawBody } : {}),
      ...(request.maxBytes !== undefined ? { maxBytes: request.maxBytes } : {}),
      ...(stringFlag(args, "idempotency-key")
        ? { idempotencyKey: stringFlag(args, "idempotency-key") }
        : {}),
      onChunk: (chunk) => {
        if (fd !== undefined) return fs.writeFileSync(fd, chunk)
        out.write(decoder.write(Buffer.from(chunk)))
        return out.drain?.()
      },
    })
    if (outcome.ok && fd !== undefined && !streamed)
      fs.writeFileSync(
        fd,
        mode === "text" ? String(outcome.result) : JSON.stringify(outcome.result)
      )
    if (mode === "stream" && !save) out.write(decoder.end())
    if (fd !== undefined) {
      fs.closeSync(fd)
      fd = undefined
    }
    if (outcome.ok && temporary && save) {
      fs.renameSync(temporary, path.resolve(save))
      temporary = undefined
    }
  } catch (error) {
    outcome = {
      ok: false,
      cause: "failed",
      message: error instanceof Error ? error.message : String(error),
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
    if (temporary) fs.rmSync(temporary, { force: true })
    opened.transport.close?.()
  }
  if (!outcome.ok) {
    return emitFailure(out, {
      error: `${method.toUpperCase()} ${displayPath} failed`,
      details: [outcome.message, ...(outcome.details ?? [])],
      cause: outcome.cause,
      problem: outcome.problem,
      fix: ["cognia-agent host show", "check the route against protocol/companion-api-routes.json"],
      diagnostics: {
        ...(outcome.status ? { status: outcome.status } : {}),
        ...(outcome.code ? { code: outcome.code } : {}),
        wire: opened.transport.wire,
        requestId: outcome.requestId,
        retryable: outcome.retryable === undefined ? undefined : String(outcome.retryable),
        retryAfter: outcome.retryAfter,
        retryAfterMs: outcome.retryAfterMs,
        operationId: outcome.operationId,
      },
    })
  }
  const basename = displayPath.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")
  if (!save && mode === "json")
    emitResult(out, outcome.result, options, basename.length > 0 ? basename : "request")
  else if (!save && mode === "text") out.write(String(outcome.result))
  return EXIT_OK
}

/** Where an event watch left off, and of which stream that is a position. */
interface EventCheckpoint {
  host: string
  channels: string[]
  seq: number
}

/** Read a cursor file, or throw when it is not a position in this stream. */
function readCheckpoint(file: string, stream: Omit<EventCheckpoint, "seq">): number | undefined {
  if (!fs.existsSync(file)) return undefined
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<EventCheckpoint> | null
  if (saved?.host !== stream.host) throw new Error("cursor file belongs to a different Host")
  // Another subscription's position says nothing about this one's: it may be
  // ahead of events this one has not delivered.
  if (JSON.stringify(saved.channels) !== JSON.stringify(stream.channels))
    throw new Error("cursor file belongs to a different --channels set; give each its own file")
  if (!Number.isSafeInteger(saved.seq) || saved.seq! < 0)
    throw new Error("cursor file holds no position")
  return saved.seq
}

function countFlag(args: ParsedArgs, name: string, min: number, max?: number): number | undefined {
  const raw = stringFlag(args, name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max))
    throw new Error(
      `--${name} takes a whole number from ${min}${max === undefined ? "" : ` to ${max}`}, got "${raw}"`
    )
  return value
}

async function runEvents(
  args: ParsedArgs,
  options: OutputOptions,
  deps: ApiCommandDeps,
  out: OutputSink
): Promise<number> {
  const refuse = (error: unknown) =>
    usageFailure(out, error instanceof Error ? error.message : String(error), [
      "check the event flags and cursor file",
    ])
  const channels = [...new Set((stringFlag(args, "channels") ?? "").split(",").filter(Boolean))]
  if (!channels.length || channels.length > 32)
    return usageFailure(out, "events needs --channels <channel,...> (at most 32)", [
      "choose channels from the Host's event catalog",
    ])
  let since: number | undefined
  let maxEvents: number | undefined
  let reconnects: number
  try {
    since = countFlag(args, "since", 0)
    maxEvents = countFlag(args, "max-events", 1)
    reconnects = countFlag(args, "reconnects", 0, 10) ?? 3
  } catch (error) {
    return refuse(error)
  }
  const opened = await openTransport(args, deps)
  if ("failure" in opened) return emitFailure(out, opened.failure)
  try {
    if (!opened.transport.watch)
      return emitFailure(out, { error: "this transport cannot watch events", cause: "refused" })
    const checkpoint = stringFlag(args, "cursor-file")
    const stream = { host: opened.transport.label, channels: [...channels].sort() }
    if (checkpoint) {
      try {
        const saved = readCheckpoint(checkpoint, stream)
        since ??= saved
      } catch (error) {
        return refuse(error)
      }
    }
    // Coalesce cursor checkpoints asynchronously so high-rate event streams
    // never stall the event loop on per-event sync rename+fsync.
    let latestCursorSeq: number | null = null
    let cursorFlushing = false
    let cursorFlushPromise: Promise<void> = Promise.resolve()
    const flushCursor = (): Promise<void> => {
      if (!checkpoint || cursorFlushing || latestCursorSeq === null) return cursorFlushPromise
      cursorFlushing = true
      cursorFlushPromise = (async () => {
        try {
          while (latestCursorSeq !== null) {
            const seq = latestCursorSeq
            latestCursorSeq = null
            await writeAtomicFileAsync(
              checkpoint,
              JSON.stringify({ ...stream, seq } satisfies EventCheckpoint),
              0o600
            )
          }
        } finally {
          cursorFlushing = false
        }
      })()
      return cursorFlushPromise
    }
    let outcome: Awaited<ReturnType<typeof opened.transport.watch>>
    let watchFailed = false
    try {
      outcome = await opened.transport.watch({
        channels,
        since,
        maxEvents,
        reconnects,
        timeoutMs: options.timeoutMs,
        signal: deps.signal,
        onEvent: (event) => {
          out.write(`${JSON.stringify(event)}\n`)
          return out.drain?.()
        },
        onCursor: (seq) => {
          if (!checkpoint) return
          latestCursorSeq = seq
          void flushCursor().catch(() => undefined)
        },
      })
    } catch (error) {
      watchFailed = true
      throw error
    } finally {
      // Never let a cursor flush failure mask an error thrown by `watch()`.
      const finishFlush =
        checkpoint && latestCursorSeq !== null ? flushCursor() : cursorFlushPromise
      if (watchFailed) {
        await finishFlush.catch(() => undefined)
      } else {
        await finishFlush
      }
    }
    return outcome.ok
      ? EXIT_OK
      : emitFailure(out, { error: outcome.message, cause: outcome.cause, problem: outcome.problem })
  } finally {
    opened.transport.close?.()
  }
}

/** How many words each subcommand's line holds, `api <subcommand>` included. */
const SUBCOMMAND_WORDS: Record<Exclude<ApiSubcommand, "call">, number> = {
  list: 2,
  groups: 2,
  describe: 3,
  schema: 3,
  request: 4,
  events: 2,
}

async function apiCommandImpl(
  args: ParsedArgs,
  options: OutputOptions,
  out: OutputSink,
  deps: ApiCommandDeps
): Promise<number> {
  if (args.help || !args.subcommand) {
    out.write(API_HELP)
    return args.help ? EXIT_OK : EXIT_USAGE
  }
  if (args.subcommand === "call") return runCall(args, options, deps, out)
  if (!Object.hasOwn(SUBCOMMAND_WORDS, args.subcommand)) {
    return usageFailure(
      out,
      `unknown api subcommand "${args.subcommand}"`,
      ["cognia-agent api --help"],
      ["cognia-agent api list"]
    )
  }
  const subcommand = args.subcommand as keyof typeof SUBCOMMAND_WORDS
  const line = parseCommandArgv(deps.argv, {
    flags: apiFlagKinds(subcommand),
    // `<command> --help` reaches `describe` with a line of its own shape.
    maxWords: deps.commandWords ?? SUBCOMMAND_WORDS[subcommand],
  })
  const refused = refuseArgs(out, line, subcommand) ?? refuseEnums(out, line)
  if (refused !== undefined) return refused

  let currentEntries: ApiCommandEntry[] | undefined
  if (args.flags.live === true && ["list", "groups", "describe", "schema"].includes(subcommand)) {
    const opened = await openTransport(args, deps)
    if ("failure" in opened) return emitFailure(out, opened.failure)
    try {
      currentEntries = await liveEntries(opened.transport, options, deps.signal)
    } finally {
      opened.transport.close?.()
    }
  }
  switch (subcommand) {
    case "list": {
      const rows = filterCommands(currentEntries ?? listCommands(), {
        group: stringFlag(args, "group"),
        wire: stringFlag(args, "wire") as "internal" | "http" | undefined,
        capability: stringFlag(args, "capability"),
        risk: stringFlag(args, "risk") as ApiCommandEntry["risk"] | undefined,
        approval: stringFlag(args, "approval") as ApiCommandEntry["approval"] | undefined,
        search: stringFlag(args, "search"),
      }).map(projectRow)
      emitResult(out, rows, options, "api-list")
      return EXIT_OK
    }
    case "groups": {
      const wire = stringFlag(args, "wire") as "internal" | "http" | undefined
      const admitted = currentEntries ? filterCommands(currentEntries, { wire }) : undefined
      let groups: Array<{ group: string; count: number }>
      if (admitted) {
        const counts = new Map<string, number>()
        for (const entry of admitted) counts.set(entry.group, (counts.get(entry.group) ?? 0) + 1)
        groups = [...counts.entries()].map(([group, count]) => ({ group, count }))
      } else {
        groups = commandGroups(wire)
      }
      emitResult(out, groups, options, "api-groups")
      return EXIT_OK
    }
    case "describe": {
      const entry = namedEntry(out, args, currentEntries, "cognia-agent api describe plugin_list")
      if (typeof entry === "number") return entry
      emitResult(out, describeEntry(entry), options, `${entry.name}-describe`)
      return EXIT_OK
    }
    case "schema": {
      const entry = namedEntry(
        out,
        args,
        currentEntries,
        "cognia-agent api schema adapter_update_policy --template"
      )
      if (typeof entry === "number") return entry
      if (args.flags.template === true) {
        // A template is meant to be piped into an editor and back through
        // --data, so it is always JSON regardless of --format.
        emitResult(
          out,
          requestTemplate(entry),
          { ...options, format: "json" },
          `${entry.name}-body`
        )
        const optional = optionalFields(entry)
        if (optional.length > 0) out.error(`optional fields: ${optional.join(", ")}`)
        return EXIT_OK
      }
      emitResult(
        out,
        args.flags["output-schema"] === true ? entry.outputSchema : entry.inputSchema,
        options,
        `${entry.name}-schema`
      )
      return EXIT_OK
    }
    case "events":
      return runEvents(args, options, deps, out)
    case "request":
      return runRequest(args, options, deps, out)
  }
}

/**
 * One cancellation scope for the whole command. `--timeout` bounds each
 * request on its own; only `--total-timeout` bounds them together.
 */
export async function apiCommand(args: ParsedArgs, deps: ApiCommandDeps): Promise<number> {
  const base = deps.out ?? realOutput
  const machine =
    args.flags.json === true || ["raw", "json"].includes(stringFlag(args, "format") ?? "")
  const out: OutputSink = machine ? withJsonFailure(base) : base
  const output = resolveOutputOptions(args, deps.env ?? process.env)
  if ("error" in output) return usageFailure(out, output.error, [output.fix])
  const total = stringFlag(args, "total-timeout")
  const budget = total === undefined ? undefined : parseDuration(total)
  if (total !== undefined && budget === undefined)
    return usageFailure(out, "invalid --total-timeout", ["use a duration such as 30s"])
  const controller = new AbortController()
  const timer = budget === undefined ? undefined : setTimeout(() => controller.abort(), budget)
  const signal = deps.signal ? AbortSignal.any([controller.signal, deps.signal]) : controller.signal
  const interrupt = () => controller.abort(INTERRUPTED)
  process.once("SIGINT", interrupt)
  try {
    return await apiCommandImpl(args, output, out, { ...deps, out, signal })
  } catch (error) {
    return emitFailure(out, {
      error: error instanceof Error ? error.message : String(error),
      cause: signal.aborted ? "timeout" : "failed",
    })
  } finally {
    clearTimeout(timer)
    process.removeListener("SIGINT", interrupt)
  }
}
