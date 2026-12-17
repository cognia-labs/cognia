import manifestJson from "@/protocol/companion-commands.json"

export type CommandTarget = "client" | "execution" | "host-admin" | "service"
export type CommandOperation = "read" | "write" | "side-effect"
export type CommandRisk = "low" | "high" | "critical"
export type CommandApproval = "none" | "interactive" | "signed-policy"
export type CommandIdempotency = "structural" | "required" | "forbidden"
export type CommandTransport = "http" | "websocket" | "webrtc" | "internal"

export type CommandPagination = "none" | "page-token" | "byte-range"

export interface CommandDescriptor {
  name: string
  /** Declared resource path in protocol/companion-resources.json (ADR-0175). */
  resource: string
  /** Vocabulary verb, optionally qualified, from protocol/companion-verbs.json. */
  verb: string
  /** The Rust dispatch literal. Equal to `name` until the ADR-0175 rename cut. */
  arm: string
  target: CommandTarget
  operation: CommandOperation
  capability: string
  risk: CommandRisk
  approval: CommandApproval
  idempotency: CommandIdempotency
  transports: CommandTransport[]
  pagination: CommandPagination
  longRunning: boolean
  inputSchema: string
  outputSchema: string
}

export interface CommandManifest {
  /** One version for the whole command contract (ADR-0175). */
  contractVersion: number
  commands: CommandDescriptor[]
}

// scripts/build/dev-catalog-loader.mjs interns identical policies in browser
// development. The ordered rows retain every command, including future arms.
interface IndexedManifest {
  header: Omit<CommandManifest, "commands">
  rows: [name: string, resource: string, verb: string, policy: number, arm?: string][]
  policies: string[]
}

const source = manifestJson as CommandManifest | IndexedManifest
const rows = "rows" in source ? source.rows : source.commands
const indices = new Map<string, number>()
for (const [index, row] of rows.entries()) {
  const name = Array.isArray(row) ? row[0] : row.name
  if (indices.has(name)) throw new Error(`Duplicate companion command descriptor: ${name}`)
  indices.set(name, index)
}

function readCommand(index: number): CommandDescriptor {
  if ("commands" in source) return source.commands[index]
  const [name, resource, verb, policy, arm = name] = source.rows[index]
  return { name, resource, verb, arm, ...JSON.parse(source.policies[policy]) }
}

/**
 * The command contract this client was built against (ADR-0175). A Host
 * reports its own number in `GET /api/whoami`; when the two differ the
 * companion transport refuses to dispatch rather than failing one command at a
 * time, because a mismatch means the names, the shapes, or the error document
 * have changed under it.
 */
export const COMPANION_CONTRACT_VERSION: number =
  "header" in source ? source.header.contractVersion : source.contractVersion

const descriptors: CommandDescriptor[] = []
let manifest: CommandManifest | undefined

export function getCommandDescriptor(name: string): CommandDescriptor | undefined {
  const index = indices.get(name)
  if (index === undefined) return undefined
  return (descriptors[index] ??= Object.freeze({ ...readCommand(index) }))
}

/** Host feature discovery only needs the commands for the requested prefix. */
export function getExecutionCommandNames(prefix: string): string[] {
  const names: string[] = []
  for (const name of indices.keys()) {
    if (name.startsWith(prefix) && getCommandDescriptor(name)?.target === "execution")
      names.push(name)
  }
  return names
}

export function getCommandManifest(): Readonly<CommandManifest> {
  // Never expose the backing rows to callers. An edit to an inspection copy
  // must not change an as-yet unrequested command's routing or approvals.
  return (manifest ??= {
    ...("header" in source ? source.header : source),
    commands: rows.map((_, i) => {
      const command = readCommand(i)
      return { ...command, transports: [...command.transports] }
    }),
  })
}

/**
 * True when `name` can only ever be answered by local IPC, never by a Host
 * over a companion transport.
 *
 * `target: "client"` means the command runs *in* the client — it reaches this
 * machine's sandbox, keyring, or window, none of which a paired Host has. The
 * Host enforces exactly that: `api.rs` refuses the request with a 403
 * `command_transport_forbidden` before dispatch, and every device-facing
 * adapter (HTTP, WebSocket, WebRTC, A2A) funnels through
 * `remote_execution::authorize_transport`, which only admits `execution` and
 * `host-admin` targets. So there is no transport on which one of these can
 * succeed, and a companion shell that sends one is paying for a round trip to
 * learn something the manifest it already ships could have told it.
 *
 * `RoutingTransport` has always known this — it sends `target: "client"` to the
 * local transport rather than the active remote — but it is only installed on
 * Tauri, where a local transport exists. The Capacitor and web-companion shells
 * hold a bare `CompanionTransport`, which is why 629 commands' worth of
 * client-local calls went onto the wire and came back 403.
 */
/**
 * True when `name` reads or writes the CALLER'S OWN client data plane —
 * its sessions, messages, settings, characters, plugins and sync deltas.
 *
 * This is a different question from {@link isLocalOnlyCommand}. A `client.*`
 * capability says *whose data* the command touches; `target` says *which
 * transports may carry it*. Twenty-two of these commands are `target:
 * "execution"` precisely so a paired phone or browser can reach its own mirror
 * over the wire — `authorize_transport` admits no other target — but that does
 * not make the data the remote Host's. On the desktop, "my settings" and "my
 * sessions" are this machine's, and a `RoutingTransport` that keyed only on
 * `target` sent them to whichever Host happened to be selected.
 *
 * `client.local` is included for completeness; those commands are already
 * `target: "client"` and never reach the remote branch.
 */
export function isClientDataPlaneCommand(name: string): boolean {
  return getCommandDescriptor(name)?.capability.startsWith("client.") === true
}

export function isLocalOnlyCommand(name: string): boolean {
  return getCommandDescriptor(name)?.target === "client"
}
