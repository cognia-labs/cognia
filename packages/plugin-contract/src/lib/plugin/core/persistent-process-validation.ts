/**
 * Structural validation of `manifest.persistentProcesses[]` and of
 * `networkAccess.processes[]` (ADR-0277).
 *
 * The desktop Host checks the same rules again when the plugin loads
 * (`crates/cognia-plugin-runtime/src/persistent_processes.rs`). This is where an
 * author gets a message that names the field. Both sides run the cases in
 * `protocol/persistent-process-fixtures.json`.
 */

type PushDiagnostic = (field: string, code: string, message: string, hint?: string) => void

export const MAX_PERSISTENT_PROCESSES = 16
export const MAX_PERSISTENT_PROCESS_PORTS = 4
export const MAX_START_TIMEOUT_MS = 300_000
export const MAX_STOP_TIMEOUT_MS = 10_000

const NAME = /^[A-Za-z0-9._-]{1,64}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Set by the Host itself. */
const RESERVED_ENV = new Set(["PORT", "COGNIA_PORT", "COGNIA_PORT_COUNT"])
/** Lower ports need rights that the Host does not have. */
const FIRST_USER_PORT = 1024
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"])

type Fields = Record<string, unknown>

function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== ""
}

/** Absolute paths and `..` segments can leave the directory they start in. */
function leavesDirectory(path: unknown): boolean {
  if (!isText(path) || /^([\\/]|[A-Za-z]:)/.test(path)) return true
  return path.split(/[\\/]+/).includes("..")
}

function isPort(value: unknown): boolean {
  return (
    Number.isInteger(value) && (value as number) >= FIRST_USER_PORT && (value as number) <= 65535
  )
}

function isMilliseconds(value: unknown, max: number): boolean {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max
}

interface ManifestShape {
  persistentProcesses?: unknown
  permissions?: unknown
  requires?: unknown
  pythonMain?: unknown
}

export function validatePersistentProcesses(m: ManifestShape, push: PushDiagnostic): void {
  const report = (field: string, code: string, message: string, hint?: string) =>
    push(field, `manifest.persistentProcesses.${code}`, `${field} ${message}`, hint)
  const entries = m.persistentProcesses
  if (!Array.isArray(entries)) {
    report("persistentProcesses", "invalid", "must be an array")
    return
  }
  if (entries.length > MAX_PERSISTENT_PROCESSES) {
    report("persistentProcesses", "tooMany", `allows at most ${MAX_PERSISTENT_PROCESSES} entries`)
  }
  const permissions = Array.isArray(m.permissions) ? m.permissions : []
  if (entries.length > 0 && !permissions.includes("process:persistent")) {
    push(
      "permissions",
      "manifest.persistentProcesses.permission.missing",
      'persistentProcesses entries require the "process:persistent" permission',
      'Add "process:persistent" to "permissions".'
    )
  }
  const binaries = isObject(m.requires) ? m.requires.binaries : undefined
  const required = new Set(
    (Array.isArray(binaries) ? binaries : []).map((entry) => (isObject(entry) ? entry.name : null))
  )

  const ids = new Set<string>()
  entries.forEach((entry: unknown, index) => {
    const field = `persistentProcesses[${index}]`
    if (!isObject(entry)) {
      report(field, "entry.invalid", "must be an object")
      return
    }
    if (typeof entry.id !== "string" || !NAME.test(entry.id)) {
      report(`${field}.id`, "id.invalid", 'needs 1 to 64 letters, digits, "-", "_" or "."')
    } else if (ids.has(entry.id)) {
      report(`${field}.id`, "id.duplicate", `"${entry.id}" is declared more than once`)
    } else {
      ids.add(entry.id)
    }
    if (!isText(entry.label))
      report(`${field}.label`, "label.missing", "must be a non-empty string")
    if (entry.labelKey !== undefined && !isText(entry.labelKey)) {
      report(`${field}.labelKey`, "labelKey.invalid", "must be a non-empty string")
    }
    if (entry.scope !== "workspace" && entry.scope !== "app") {
      report(`${field}.scope`, "scope.invalid", 'must be "workspace" or "app"')
    }

    const ports = checkPorts(entry.ports, `${field}.ports`, report)
    const names = (name: unknown) => typeof name === "string" && ports.has(name)
    checkProgram(entry, field, required, report)
    checkArguments(entry, field, names, report)
    checkEnvironment(entry, field, names, report)
    checkReady(entry.ready, `${field}.ready`, names, report)

    if (
      entry.exposure !== undefined &&
      entry.exposure !== "loopback" &&
      entry.exposure !== "network"
    ) {
      report(`${field}.exposure`, "exposure.invalid", 'must be "loopback" or "network"')
    }
    if (entry.stdin !== undefined && entry.stdin !== "closed" && entry.stdin !== "open") {
      report(`${field}.stdin`, "stdin.invalid", 'must be "closed" or "open"')
    }
    if (
      entry.startTimeoutMs !== undefined &&
      !isMilliseconds(entry.startTimeoutMs, MAX_START_TIMEOUT_MS)
    ) {
      report(
        `${field}.startTimeoutMs`,
        "startTimeoutMs.invalid",
        `must be an integer up to ${MAX_START_TIMEOUT_MS}`
      )
    }
    if (entry.stop !== undefined) {
      const stop = entry.stop
      if (
        !isObject(stop) ||
        (stop.signal !== undefined && stop.signal !== "SIGTERM" && stop.signal !== "SIGINT") ||
        (stop.timeoutMs !== undefined && !isMilliseconds(stop.timeoutMs, MAX_STOP_TIMEOUT_MS))
      ) {
        report(
          `${field}.stop`,
          "stop.invalid",
          `takes "signal" (SIGTERM or SIGINT) and "timeoutMs" up to ${MAX_STOP_TIMEOUT_MS}`
        )
      }
    }
    if (entry.preview !== undefined) {
      const preview = entry.preview
      if (
        !isObject(preview) ||
        !names(preview.port) ||
        (preview.path !== undefined &&
          !(typeof preview.path === "string" && preview.path.startsWith("/")))
      ) {
        report(
          `${field}.preview`,
          "preview.invalid",
          'needs a declared "port", and a "path" that starts with "/"'
        )
      }
    }
  })
}

type Report = (field: string, code: string, message: string, hint?: string) => void

function checkPorts(value: unknown, field: string, report: Report): Set<string> {
  const names = new Set<string>()
  if (value === undefined) return names
  if (!Array.isArray(value) || value.length > MAX_PERSISTENT_PROCESS_PORTS) {
    report(
      field,
      "ports.invalid",
      `must be an array of up to ${MAX_PERSISTENT_PROCESS_PORTS} ports`
    )
    return names
  }
  value.forEach((port: unknown, index) => {
    const at = `${field}[${index}]`
    if (!isObject(port) || typeof port.name !== "string" || !NAME.test(port.name)) {
      report(at, "ports.name.invalid", 'needs a name of letters, digits, "-", "_" or "."')
      return
    }
    if (names.has(port.name)) report(at, "ports.name.duplicate", `repeats "${port.name}"`)
    names.add(port.name)
    if (port.preferred !== undefined && port.fixed !== undefined) {
      report(at, "ports.number.invalid", 'takes "preferred" or "fixed", not both')
    }
    for (const number of [port.preferred, port.fixed]) {
      if (number !== undefined && !isPort(number)) {
        report(at, "ports.number.invalid", `needs a number from ${FIRST_USER_PORT} to 65535`)
      }
    }
  })
  return names
}

function checkProgram(entry: Fields, field: string, required: Set<unknown>, report: Report): void {
  const at = `${field}.program`
  const program = isObject(entry.program) ? entry.program : {}
  switch (program.kind) {
    case "requires":
      if (!required.has(program.name)) {
        report(
          at,
          "program.name.undeclared",
          `names "${String(program.name)}", which is not declared in requires.binaries`,
          "Add the binary to manifest.requires.binaries, so that the Host can look for it."
        )
      }
      return
    case "plugin-dir":
      if (leavesDirectory(program.relPath)) {
        report(at, "program.relPath.invalid", "needs a relative path inside the plugin directory")
      }
      return
    case "workspace":
      if (
        !Array.isArray(program.relPaths) ||
        program.relPaths.length === 0 ||
        program.relPaths.some(leavesDirectory)
      ) {
        report(at, "program.relPaths.invalid", "needs relative paths inside the start directory")
      }
      if (entry.scope === "app") {
        report(at, "program.scope.invalid", 'of the kind "workspace" needs the scope "workspace"')
      }
      return
    case "plugin-python":
      if (
        typeof program.module !== "string" ||
        !/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(program.module)
      ) {
        report(at, "program.module.invalid", "needs the dotted name of a Python module")
      }
      return
    default:
      report(
        at,
        "program.kind.invalid",
        'needs the kind "requires", "plugin-dir", "workspace" or "plugin-python"'
      )
  }
}

function checkArguments(
  entry: Fields,
  field: string,
  isDeclaredPort: (name: unknown) => boolean,
  report: Report
): void {
  let properties: Fields = {}
  if (entry.parameters !== undefined) {
    const schema = entry.parameters
    if (
      !isObject(schema) ||
      (schema.type !== undefined && schema.type !== "object") ||
      !isObject(schema.properties)
    ) {
      report(
        `${field}.parameters`,
        "parameters.invalid",
        'must be a JSON schema: { "type": "object", "properties": { … } }'
      )
    } else {
      properties = schema.properties
    }
  }
  const isDeclared = (name: unknown) => typeof name === "string" && Object.hasOwn(properties, name)
  if (entry.keyParam !== undefined && !isDeclared(entry.keyParam)) {
    report(`${field}.keyParam`, "keyParam.undeclared", "must name a declared parameter")
  }
  if (!Array.isArray(entry.argv)) {
    report(`${field}.argv`, "argv.missing", "must be an array of tokens (it may be empty)")
    return
  }
  entry.argv.forEach((token: unknown, index) => {
    const at = `${field}.argv[${index}]`
    const kinds = isObject(token)
      ? ["literal", "param", "port"].filter((kind) => typeof token[kind] === "string")
      : []
    if (!isObject(token) || kinds.length !== 1) {
      report(at, "argv.token.invalid", 'needs exactly one of "literal", "param" or "port"')
    } else if (kinds[0] === "param" && !isDeclared(token.param)) {
      report(at, "argv.param.undeclared", `names the undeclared parameter "${String(token.param)}"`)
    } else if (kinds[0] === "port" && !isDeclaredPort(token.port)) {
      report(at, "argv.port.undeclared", `names the undeclared port "${String(token.port)}"`)
    }
  })
}

function checkEnvironment(
  entry: Fields,
  field: string,
  isDeclaredPort: (name: unknown) => boolean,
  report: Report
): void {
  const settable = (name: unknown) =>
    typeof name === "string" && ENV_NAME.test(name) && !RESERVED_ENV.has(name)
  if (entry.env !== undefined) {
    if (!isObject(entry.env)) {
      report(`${field}.env`, "env.invalid", "must be an object")
    } else {
      for (const [name, value] of Object.entries(entry.env)) {
        const valid = typeof value === "string" || (isObject(value) && isDeclaredPort(value.port))
        if (!settable(name) || !valid) {
          report(
            `${field}.env.${name}`,
            "env.invalid",
            "needs a name that the Host does not set itself, and a string or a declared port"
          )
        }
      }
    }
  }
  if (
    entry.passEnv !== undefined &&
    (!Array.isArray(entry.passEnv) || !entry.passEnv.every(settable))
  ) {
    report(`${field}.passEnv`, "passEnv.invalid", "must be an array of variable names")
  }
}

function checkReady(
  value: unknown,
  field: string,
  isDeclaredPort: (name: unknown) => boolean,
  report: Report
): void {
  const ready = isObject(value) ? value : {}
  if ((ready.kind === "http" || ready.kind === "listen") && !isDeclaredPort(ready.port)) {
    report(field, "ready.port.undeclared", "must name a declared port")
  }
  switch (ready.kind) {
    case "http":
      if (typeof ready.path !== "string" || !ready.path.startsWith("/")) {
        report(field, "ready.path.invalid", 'needs a "path" that starts with "/"')
      }
      if (
        (ready.status !== undefined &&
          !(
            Number.isInteger(ready.status) &&
            (ready.status as number) >= 100 &&
            (ready.status as number) <= 599
          )) ||
        (ready.bodyIncludes !== undefined && typeof ready.bodyIncludes !== "string")
      ) {
        report(field, "ready.invalid", 'takes an HTTP "status" and a string "bodyIncludes"')
      }
      return
    case "listen":
      return
    case "output":
      if (!isText(ready.pattern) || ready.pattern.length > 500) {
        report(field, "ready.pattern.invalid", 'needs a "pattern" of up to 500 characters')
      }
      return
    case "alive":
      if (!isMilliseconds(ready.afterMs, MAX_START_TIMEOUT_MS)) {
        report(field, "ready.afterMs.invalid", 'needs "afterMs" in milliseconds')
      }
      return
    default:
      report(field, "ready.kind.invalid", 'needs the kind "http", "listen", "output" or "alive"')
  }
}

/** `networkAccess.processes[]`: every rule names a declared process and port. */
export function validateProcessAccessRules(
  rules: unknown,
  declarations: unknown,
  push: PushDiagnostic
): void {
  const base = "networkAccess.processes"
  if (!Array.isArray(rules)) {
    push(base, "manifest.networkAccess.processes.invalid", `"${base}" must be an array`)
    return
  }
  const declared = new Map(
    (Array.isArray(declarations) ? declarations : [])
      .filter(isObject)
      .map((entry) => [
        entry.id,
        new Set(
          (Array.isArray(entry.ports) ? entry.ports : []).map((port: unknown) =>
            isObject(port) ? port.name : null
          )
        ),
      ])
  )
  rules.forEach((rule: unknown, index) => {
    const field = `${base}[${index}]`
    if (!isObject(rule) || !declared.get(rule.process)?.has(rule.port)) {
      push(
        field,
        "manifest.networkAccess.processes.target.undeclared",
        `${field} must name a port of an entry in persistentProcesses`
      )
      return
    }
    if (
      !Array.isArray(rule.methods) ||
      rule.methods.length === 0 ||
      rule.methods.some((method) => !HTTP_METHODS.has(method as string))
    ) {
      push(
        `${field}.methods`,
        "manifest.networkAccess.processes.methods.invalid",
        `${field}.methods must contain supported uppercase HTTP methods`
      )
    }
    if (
      !Array.isArray(rule.paths) ||
      rule.paths.length === 0 ||
      rule.paths.some((path) => typeof path !== "string" || !path.startsWith("/"))
    ) {
      push(
        `${field}.paths`,
        "manifest.networkAccess.processes.paths.invalid",
        `${field}.paths must contain absolute pathname globs`
      )
    }
  })
}

/** Resources that belong to a conversation, and so to its workspace. */
const CONVERSATION_RESOURCES = new Set<unknown>(["session", "artifact", "canvas-document"])

/** Checks a `contextPanels` entry with `kind: "process"`. */
export function validateProcessPanel(
  entry: Fields,
  processes: unknown,
  push: (severity: "error", code: string, message: string) => void
): void {
  const report = (code: string, message: string) =>
    push("error", code, `contextPanels "kind": "process" ${message}`)
  const def = Array.isArray(processes)
    ? processes.find(
        (candidate): candidate is Fields => isObject(candidate) && candidate.id === entry.process
      )
    : undefined
  if (entry.startTool !== undefined && !isText(entry.startTool)) {
    report("startTool.invalid", `needs a tool name in "startTool"`)
  }
  if (!def) {
    report("process.unknown", `must name an entry of "persistentProcesses" in "process"`)
    return
  }
  const required = isObject(def.parameters) ? def.parameters.required : undefined
  if (Array.isArray(required) && required.length > 0 && entry.startTool === undefined) {
    report(
      "startTool.missing",
      `needs a "startTool", because "${String(def.id)}" has required parameters`
    )
  }
  const kinds = Array.isArray(entry.resourceKinds) ? entry.resourceKinds : []
  if (def.scope === "workspace" && kinds.some((kind) => !CONVERSATION_RESOURCES.has(kind))) {
    report(
      "process.resourceKinds",
      `can use the resource kinds session, artifact and canvas-document only, because "${String(def.id)}" runs in the workspace of a conversation`
    )
  }
}
