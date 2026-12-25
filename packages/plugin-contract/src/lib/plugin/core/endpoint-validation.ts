/**
 * Structural validation of `manifest.endpoints[]` and
 * `manifest.discoverySources[]` (ADR-0279).
 *
 * The native Host checks endpoints again when the plugin loads
 * (`crates/cognia-plugin-runtime/src/endpoints.rs`). This is where an author
 * gets a message that names the field.
 */

type PushDiagnostic = (field: string, code: string, message: string, hint?: string) => void

export const MAX_ENDPOINTS = 16
export const MAX_DISCOVERY_SOURCES = 8
export const MAX_DISCOVERY_READS = 8

export const ENDPOINT_PERMISSIONS = {
  program: "endpoint:program",
  http: "endpoint:http",
  mcp: "endpoint:mcp",
} as const

const PLATFORMS = new Set(["macos", "linux", "windows"])
const METHODS = new Set(["GET", "HEAD", "POST"])
const RISKS = new Set(["read", "write", "destructive"])
const RECORD_KINDS = new Set(["service", "worktree", "project", "host", "environment"])
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

type Fields = Record<string, unknown>
type Report = (field: string, code: string, message: string, hint?: string) => void

function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== ""
}

interface ManifestShape {
  endpoints?: unknown
  discoverySources?: unknown
  permissions?: unknown
  requires?: unknown
}

/** `id` and `label` of one entry. Returns the id when it can be referred to. */
function checkNames(entry: Fields, field: string, seen: Set<string>, report: Report): void {
  if (!isText(entry.id) || !ID.test(entry.id)) {
    report(`${field}.id`, "id.invalid", 'must be a name of letters, digits, ".", "_" and "-"')
  } else if (seen.has(entry.id)) {
    report(`${field}.id`, "id.duplicate", `repeats "${entry.id}"`)
  } else {
    seen.add(entry.id)
  }
  if (!isText(entry.label)) report(`${field}.label`, "label.missing", "must be a non-empty string")
}

/** Each entry of a list, once the list itself is one. */
function eachEntry(
  value: unknown,
  field: string,
  max: number,
  report: Report,
  check: (entry: Fields, field: string) => void
): void {
  if (!Array.isArray(value)) {
    report(field, "invalid", "must be an array")
    return
  }
  if (value.length > max) report(field, "tooMany", `allows at most ${max} entries`)
  value.forEach((entry, index) => {
    const entryField = `${field}[${index}]`
    if (isObject(entry)) check(entry, entryField)
    else report(entryField, "entry.invalid", "must be an object")
  })
}

function checkRisk(entry: Fields, field: string, report: Report): void {
  if (!RISKS.has(entry.risk as string)) {
    report(`${field}.risk`, "risk.invalid", 'must be "read", "write" or "destructive"')
  }
}

function checkRecordKinds(entry: Fields, field: string, report: Report): void {
  const kinds = entry.records
  if (!Array.isArray(kinds) || kinds.length === 0 || kinds.some((kind) => !RECORD_KINDS.has(kind)))
    report(
      `${field}.records`,
      "records.invalid",
      `must list some of ${[...RECORD_KINDS].join(", ")}`
    )
}

export function validateEndpoints(m: ManifestShape, push: PushDiagnostic): void {
  const report: Report = (field, code, message, hint) =>
    push(field, `manifest.endpoints.${code}`, `${field} ${message}`, hint)
  const binaries = isObject(m.requires) ? m.requires.binaries : undefined
  const named = new Set(
    (Array.isArray(binaries) ? binaries : []).filter(isObject).map((binary) => binary.name)
  )
  const permissions: unknown[] = Array.isArray(m.permissions) ? m.permissions : []
  const missing = new Set<string>()
  const seen = new Set<string>()
  eachEntry(m.endpoints, "endpoints", MAX_ENDPOINTS, report, (entry, field) => {
    checkNames(entry, field, seen, report)
    switch (entry.kind) {
      case "program": {
        const program = entry.program
        if (!isObject(program) || Object.keys(program).length === 0) {
          report(`${field}.program`, "program.invalid", "must name a program for some platform")
          break
        }
        for (const [platform, name] of Object.entries(program)) {
          if (!PLATFORMS.has(platform)) {
            report(`${field}.program.${platform}`, "platform.unknown", "is no known platform")
          } else if (!named.has(name)) {
            report(
              `${field}.program.${platform}`,
              "program.undeclared",
              `names "${String(name)}", which is not in requires.binaries`,
              'Add it there, with "optional": true when the plugin works without it.'
            )
          }
        }
        break
      }
      case "http": {
        if (Array.isArray(entry.requests) && entry.requests.length === 0) {
          report(`${field}.requests`, "requests.empty", "must allow at least one request")
        }
        eachEntry(entry.requests, `${field}.requests`, 64, report, (request, requestField) => {
          if (!METHODS.has(request.method as string)) {
            report(`${requestField}.method`, "method.invalid", 'must be "GET", "HEAD" or "POST"')
          }
          if (!isText(request.path) || !request.path.startsWith("/")) {
            report(`${requestField}.path`, "path.invalid", 'must start with "/"')
          }
          checkRisk(request, requestField, report)
        })
        const ports = entry.suggestedPorts
        const isPort = (port: unknown) =>
          Number.isInteger(port) && (port as number) > 0 && (port as number) <= 65535
        if (ports !== undefined && !(Array.isArray(ports) && ports.every(isPort))) {
          report(`${field}.suggestedPorts`, "ports.invalid", "must be a list of ports")
        }
        break
      }
      case "mcp": {
        if (Array.isArray(entry.tools) && entry.tools.length === 0) {
          report(`${field}.tools`, "tools.empty", "must allow at least one tool")
        }
        eachEntry(entry.tools, `${field}.tools`, 256, report, (tool, toolField) => {
          if (!isText(tool.name)) report(`${toolField}.name`, "tool.invalid", "must be a tool name")
          checkRisk(tool, toolField, report)
        })
        if (
          entry.scopes !== undefined &&
          !(Array.isArray(entry.scopes) && entry.scopes.every(isText))
        ) {
          report(`${field}.scopes`, "scopes.invalid", "must be a list of names")
        }
        break
      }
      default:
        report(`${field}.kind`, "kind.invalid", 'must be "program", "http" or "mcp"')
        return
    }
    const permission = ENDPOINT_PERMISSIONS[entry.kind as keyof typeof ENDPOINT_PERMISSIONS]
    if (!permissions.includes(permission)) missing.add(permission)
  })
  for (const permission of missing) {
    push(
      "permissions",
      "manifest.endpoints.permission.missing",
      `these endpoints require the "${permission}" permission`,
      `Add "${permission}" to "permissions".`
    )
  }
}

/** What `validateLazyFactoryArray` does not know: endpoint, reads and actions. */
export function validateDiscoverySources(m: ManifestShape, push: PushDiagnostic): void {
  const report: Report = (field, code, message, hint) =>
    push(field, `manifest.discoverySources.${code}`, `${field} ${message}`, hint)
  const endpoints = new Set(
    (Array.isArray(m.endpoints) ? m.endpoints : []).filter(isObject).map((endpoint) => endpoint.id)
  )
  eachEntry(
    m.discoverySources,
    "discoverySources",
    MAX_DISCOVERY_SOURCES,
    report,
    (entry, field) => {
      if (!endpoints.has(entry.endpoint)) {
        report(`${field}.endpoint`, "endpoint.unknown", 'must name an entry of "endpoints"')
      }
      if (entry.backend === "python") {
        report(`${field}.backend`, "backend.unsupported", "must be JavaScript")
      }
      if (
        entry.minimumToolVersion !== undefined &&
        !(isText(entry.minimumToolVersion) && /^\d+(\.\d+){0,3}$/.test(entry.minimumToolVersion))
      ) {
        report(`${field}.minimumToolVersion`, "version.invalid", 'must look like "1.4.0"')
      }
      if (Array.isArray(entry.reads) && entry.reads.length === 0) {
        report(`${field}.reads`, "reads.empty", "must have at least one read")
      }
      const reads = new Set<string>()
      eachEntry(entry.reads, `${field}.reads`, MAX_DISCOVERY_READS, report, (read, readField) => {
        checkNames(read, readField, reads, report)
        checkRecordKinds(read, readField, report)
      })
      if (entry.actions === undefined) return
      const actions = new Set<string>()
      eachEntry(entry.actions, `${field}.actions`, 16, report, (action, actionField) => {
        checkNames(action, actionField, actions, report)
        checkRecordKinds(action, actionField, report)
        checkRisk(action, actionField, report)
      })
    }
  )
}
