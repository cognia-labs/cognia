/**
 * Feature module manifests as data (ADR-0250 §14): reading, shape checks and
 * the generated registries.
 *
 * Shared by the module gate (`scripts/gates/check-modules.mjs`), which checks
 * every manifest and that the generated registries are current (G5), and by
 * the generator (`scripts/build/gen-module-registry.mjs`), which writes them.
 * One reader and one renderer, so the gate and the generator can never
 * disagree about what a manifest says or what the registry holds.
 *
 * The schema itself is `lib/modules/manifest-types.ts`; the field lists here
 * are pinned to it by `scripts/gates/check-modules.test.mjs`.
 */

import { existsSync, readdirSync } from "node:fs"
import { join, posix } from "node:path"

import ts from "typescript"

import { ALIASES } from "./subsystems.mjs"

export const DEFINE_MODULE = "@/lib/modules/define"

/** Top-level fields of `HostModuleManifest` (`lib/modules/manifest-types.ts`). */
export const HOST_FIELDS = [
  "id",
  "kind",
  "stage",
  "owner",
  "acceptance",
  "owns",
  "dependsOn",
  "api",
  "provides",
  "requires",
  "runtimes",
  "settings",
  "tables",
  "tools",
  "capabilityContributions",
  "context",
  "taskExecutors",
  "syncHandlers",
  "hostWriteCommands",
  "builtinSkills",
  "builtinSeeds",
  "pluginApi",
  "workflowNodes",
  "searchProviders",
  "slashCommands",
  "nav",
  "prompts",
  "flags",
  "messages",
]
/** Top-level fields of `UiModuleManifest`. */
export const UI_FIELDS = [
  "id",
  "slots",
  "settingsSections",
  "effects",
  "welcomeNotices",
  "welcomeStarters",
]
/** Fields of `ModuleSlashCommand`. */
export const SLASH_COMMAND_FIELDS = [
  "name",
  "description",
  "category",
  "argumentHint",
  "argumentOptions",
  "load",
]
/** Fields of `ModuleSettingsSection`. */
export const SETTINGS_SECTION_FIELDS = [
  "id",
  "group",
  "icon",
  "label",
  "description",
  "after",
  "requires",
  "profiles",
  "hostOperation",
  "layout",
  "keywords",
  "load",
]
/** Fields of `ModuleNavEntry`. */
export const NAV_ENTRY_FIELDS = [
  "id",
  "route",
  "label",
  "aliases",
  "icon",
  "spotIcon",
  "group",
  "category",
  "after",
  "goMenuAfter",
  "desktopOnly",
  "fullViewport",
  "mobileShortcut",
]
/** Fields of `ModuleNavEntry.mobileShortcut`. */
export const MOBILE_SHORTCUT_FIELDS = ["after"]
/** Fields of `ModuleRuntime`, its brain adapter, and of `ModuleEffect`. */
export const RUNTIME_FIELDS = ["name", "criticality", "boot", "adapters", "absent"]
export const BRAIN_ADAPTER_FIELDS = ["module", "hosts"]
export const EFFECT_FIELDS = ["name", "load"]
export const WELCOME_NOTICE_FIELDS = ["id", "priority", "load"]
/**
 * The highest priority a module's welcome notice may declare. The built-in
 * sources rank above it (`WELCOME_NOTICE_PRIORITY` in `lib/chat/welcome-notice.ts`),
 * so a module can never hide a missing model behind its own notice.
 */
export const WELCOME_NOTICE_MODULE_MAX_PRIORITY = 899
export const WELCOME_STARTER_FIELDS = [
  "id",
  "icon",
  "title",
  "prompt",
  "context",
  "setting",
  "order",
]
/** A dotted path into `AppSettings`: `artifacts.agentAuthoring`. */
const SETTING_PATH = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*$/
/** `WelcomeStarterContext` (`lib/modules/manifest-types.ts`). */
export const WELCOME_STARTER_CONTEXTS = ["workspace", "general", "any"]
/** Fields of `ModulePortProvision`. */
export const PORT_PROVISION_FIELDS = ["port", "load"]

export const SETTINGS_FIELDS = ["keys", "section", "load"]
/** Where the kernel declares each port's contract: `types/modules/ports/<id>.ts`. */
export const PORTS_DIR = "types/modules/ports/"
/** `ModuleHost`, `HeadlessHost` and `ModuleRuntimeBoot` (`lib/modules/manifest-types.ts`). */
export const MODULE_HOSTS = ["brain", "desktop", "mobile"]
export const BRAIN_PROFILES = ["brain", "person-brain"]
export const RUNTIME_BOOTS = [
  "core-chat",
  "workflow-automation",
  "integrations",
  "knowledge-agents",
]
export const CRITICALITIES = ["required", "optional"]
/** `SidebarNavMeta.group` and `SidebarNavCategory` (`packages/plugin-contract/src/types/shell/sidebar.ts`). */
export const NAV_GROUPS = ["feature", "auxiliary"]
export const NAV_CATEGORIES = ["explore", "agents", "spaces", "insights", "system", "you"]
export const KINDS = ["kernel", "module"]
export const STAGES = ["kernel", "stable", "beta", "experimental", "deprecated"]

/** Where the generator writes. Gitignored: a committed aggregate would conflict in a shared tree. */
export const GENERATED_HOST = "lib/modules/generated/host.ts"
export const GENERATED_TABLE_OWNERS = "lib/modules/generated/table-owners.ts"
export const GENERATED_DEV_IMPORTS = "lib/modules/generated/dev-lazy.json"
export const GENERATED_UI = "components/modules/generated/ui.ts"
/** One runtime registry per host, holding only that host's adapters. */
export const GENERATED_RUNTIMES = {
  brain: "lib/modules/generated/brain.ts",
  desktop: "lib/modules/generated/desktop.ts",
  mobile: "lib/modules/generated/mobile.ts",
}
/** Every module's `prompts` file, lazily: the prompt catalog's only route to a module. */
export const GENERATED_PROMPTS = "lib/modules/generated/prompts.ts"
/** Every module's `capabilityContributions` file, lazily: the send resolver's only route to one. */
export const GENERATED_CAPABILITIES = "lib/modules/generated/capabilities.ts"
/**
 * Every module's tool declarations as data, with a lazy import of its family:
 * the send resolver's and the tool dispatcher's only route to one.
 */
export const GENERATED_TOOLS = "lib/modules/generated/tools.ts"
/** Every module's `context` file, lazily: the send resolver's only route to one. */
export const GENERATED_CONTEXT = "lib/modules/generated/context.ts"
/** Every module's `workflowNodes` file, lazily: the workflow engine's only route to one. */
export const GENERATED_WORKFLOW_NODES = "lib/modules/generated/workflow-nodes.ts"
/** Every module's `builtinSkills` file, lazily: the built-in skill registry's only route to one. */
export const GENERATED_BUILTIN_SKILLS = "lib/modules/generated/builtin-skills.ts"
/** Every module's `builtinSeeds` file, lazily: the data layer's boot seeder's only route to one. */
export const GENERATED_BUILTIN_SEEDS = "lib/modules/generated/builtin-seeds.ts"
/** Every module's `taskExecutors` file, lazily, with the task types it owns: the scheduler's only route to one. */
export const GENERATED_TASK_EXECUTORS = "lib/modules/generated/task-executors.ts"
/** Every module's `syncHandlers` file, lazily, with the tables it owns: the sync orchestrator's and the host reader's only route to one. */
export const GENERATED_SYNC_HANDLERS = "lib/modules/generated/sync-handlers.ts"
/** Every module's `hostWriteCommands` file, lazily, with the commands it answers: the paired-device write dispatcher's only route to one. */
export const GENERATED_HOST_WRITE_COMMANDS = "lib/modules/generated/host-write-commands.ts"
/** Every module's `pluginApi` file, lazily, with the namespaces and bridges it builds: the plugin host's only route to one. */
export const GENERATED_PLUGIN_API = "lib/modules/generated/plugin-api.ts"
export const GENERATED_FILES = [
  GENERATED_HOST,
  GENERATED_TABLE_OWNERS,
  GENERATED_DEV_IMPORTS,
  ...Object.values(GENERATED_RUNTIMES),
  GENERATED_PROMPTS,
  GENERATED_CAPABILITIES,
  GENERATED_TOOLS,
  GENERATED_CONTEXT,
  GENERATED_WORKFLOW_NODES,
  GENERATED_BUILTIN_SKILLS,
  GENERATED_BUILTIN_SEEDS,
  GENERATED_TASK_EXECUTORS,
  GENERATED_SYNC_HANDLERS,
  GENERATED_HOST_WRITE_COMMANDS,
  GENERATED_PLUGIN_API,
  GENERATED_UI,
]
export const GENERATOR = "scripts/build/gen-module-registry.mjs"

/** Fields of `ModuleToolDeclaration`, and the values each takes. */
export const TOOL_DECLARATION_FIELDS = [
  "consent",
  "effect",
  "secrets",
  "cancellable",
  "precedence",
  "network",
]
export const TOOL_CONSENTS = ["allow", "ask", "per-call", "default"]
export const TOOL_EFFECTS = ["read", "write", "outbound"]
/** A bare tool name as the model and the sidecar see it; `__` is the MCP separator. */
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

const HOST_MANIFEST = /^lib\/([^/]+)\/module\.ts$/
const UI_MANIFEST = /^components\/([^/]+)\/module\.ui\.ts$/
const SLASH_NAME = /^[a-z][a-z0-9-]*$/
const SECTION_ID = /^[a-z][a-zA-Z0-9-]*$/
const NAV_ID = /^[a-z][a-z0-9-]*$/
const NAV_ROUTE = /^\/[a-z0-9][a-z0-9/-]*$/
const RUNTIME_NAME = /^[a-z][a-z0-9-]*$/
const PORT_ID = /^[a-z][a-z0-9-]*$/
/** An adapter specifier: beside the manifest (`./…`) or rooted (`@/…`), never a package. */
const ADAPTER_SPEC = /^(\.\/|@\/)[A-Za-z0-9_./-]+$/

// ------------------------------------------------------------------ read

export function unwrap(node) {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  )
    node = node.expression
  return node
}

function propertyName(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
    return name.text
  return null
}

/**
 * Evaluate a manifest expression as data. Literals, arrays and objects pass
 * through; `() => import("…")` becomes `{ $lazy: "…" }`; anything else is an
 * error, because it would run when a host imports the generated registry.
 */
function literalValue(node, at, errors) {
  node = unwrap(node)
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isNumericLiteral(node)) return Number(node.text)
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (node.kind === ts.SyntaxKind.NullKeyword) return null
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(node.operand)
  )
    return -Number(node.operand.text)
  if (ts.isArrayLiteralExpression(node))
    return node.elements.map((element, index) => literalValue(element, `${at}[${index}]`, errors))
  if (ts.isObjectLiteralExpression(node)) {
    const out = {}
    for (const property of node.properties) {
      const name = ts.isPropertyAssignment(property) ? propertyName(property.name) : null
      if (name === null) {
        errors.push(`${at}: only plain \`key: value\` properties are data`)
        continue
      }
      out[name] = literalValue(property.initializer, `${at}.${name}`, errors)
    }
    return out
  }
  if (ts.isArrowFunction(node) && node.parameters.length === 0) {
    const body = unwrap(node.body)
    if (
      ts.isCallExpression(body) &&
      body.expression.kind === ts.SyntaxKind.ImportKeyword &&
      body.arguments.length === 1 &&
      ts.isStringLiteralLike(body.arguments[0])
    )
      return { $lazy: body.arguments[0].text }
  }
  errors.push(`${at}: not data — use a literal or a lazy entry \`() => import("…")\``)
  return undefined
}

/**
 * Read a manifest file: one named import of `helper` from `@/lib/modules/define`
 * and `export default helper({ … })`, nothing else. `ctx` is the counter's
 * disk adapter (`scripts/gates/convergence/counter.mjs`).
 */
export function readManifest(ctx, file, helper) {
  const errors = []
  const sourceFile = ctx.ast(file)
  let value
  for (const statement of sourceFile.statements) {
    const line = sourceFile.getLineAndCharacterOfPosition(statement.getStart(sourceFile)).line + 1
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause
      const names =
        clause?.namedBindings && ts.isNamedImports(clause.namedBindings)
          ? clause.namedBindings.elements.map((element) => element.name.text)
          : []
      const ok =
        ts.isStringLiteralLike(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === DEFINE_MODULE &&
        !clause?.name &&
        !clause?.isTypeOnly &&
        names.length === 1 &&
        names[0] === helper
      if (!ok)
        errors.push(`line ${line}: a manifest imports only { ${helper} } from "${DEFINE_MODULE}"`)
    } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const call = unwrap(statement.expression)
      if (
        !ts.isCallExpression(call) ||
        !ts.isIdentifier(call.expression) ||
        call.expression.text !== helper ||
        call.arguments.length !== 1
      )
        errors.push(`line ${line}: export default ${helper}({ … })`)
      else value = literalValue(call.arguments[0], "manifest", errors)
    } else {
      errors.push(
        `line ${line}: a manifest's top level holds only its import and \`export default ${helper}(…)\``
      )
    }
  }
  if (value === undefined && errors.length === 0) errors.push(`exports no ${helper}(…) manifest`)
  return { value, errors }
}

/** Every lazy entry in a manifest value, with where it sits. */
export function lazyEntries(value, at = "manifest", out = []) {
  if (Array.isArray(value))
    value.forEach((item, index) => lazyEntries(item, `${at}[${index}]`, out))
  else if (value && typeof value === "object") {
    if (typeof value.$lazy === "string") out.push({ at, spec: value.$lazy })
    else for (const [key, item] of Object.entries(value)) lazyEntries(item, `${at}.${key}`, out)
  }
  return out
}

// ----------------------------------------------------------------- shape

const isStringArray = (value) =>
  Array.isArray(value) && value.every((item) => typeof item === "string")
const isLazy = (value) => !!value && typeof value === "object" && typeof value.$lazy === "string"
const isText = (value) => typeof value === "string" && value.trim() !== ""

function unknownFields(entry, fields, at) {
  return Object.keys(entry)
    .filter((key) => !fields.includes(key))
    .map((key) => `${at}: unknown field "${key}"`)
}

/** `tools`: `{ declare, load }`, every declaration complete and nothing else in it. */
export function toolsErrors(tools) {
  if (!tools || typeof tools !== "object" || Array.isArray(tools))
    return ["tools is { declare, load }"]
  const errors = unknownFields(tools, ["declare", "load", "when"], "tools")
  const { when } = tools
  if (when !== undefined) {
    if (!when || typeof when !== "object" || Array.isArray(when)) {
      errors.push("tools.when is an object")
    } else {
      errors.push(...unknownFields(when, ["hosts", "requires", "selfInvoke"], "tools.when"))
      for (const [key, allowed] of [
        ["hosts", ["desktop", "web", "mobile", "cli", "brain"]],
        ["requires", ["session", "project", "a2ui", "nonIm"]],
      ]) {
        const values = when[key]
        if (
          values !== undefined &&
          (!isStringArray(values) ||
            !values.length ||
            values.some((item) => !allowed.includes(item)))
        )
          errors.push(`tools.when.${key} must be a nonempty subset of ${allowed.join(", ")}`)
      }
      if (when.selfInvoke !== undefined && !isText(when.selfInvoke))
        errors.push("tools.when.selfInvoke must name a selfInvokeTools setting")
    }
  }
  if (!isLazy(tools.load)) errors.push('tools.load is a lazy entry `() => import("…")`')
  const declare = tools.declare
  if (!declare || typeof declare !== "object" || Array.isArray(declare)) {
    errors.push("tools.declare maps each tool name to its declaration")
    return errors
  }
  if (Object.keys(declare).length === 0) errors.push("tools.declare names at least one tool")
  for (const [name, declaration] of Object.entries(declare)) {
    const at = `tools.declare.${name}`
    if (!TOOL_NAME.test(name) || name.includes("__"))
      errors.push(`${at}: a tool name is a letter then letters, digits or single underscores`)
    if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)) {
      errors.push(`${at} is { consent, effect }`)
      continue
    }
    errors.push(...unknownFields(declaration, TOOL_DECLARATION_FIELDS, at))
    if (!TOOL_CONSENTS.includes(declaration.consent))
      errors.push(`${at}.consent is one of ${TOOL_CONSENTS.join(", ")}`)
    if (!TOOL_EFFECTS.includes(declaration.effect))
      errors.push(`${at}.effect is one of ${TOOL_EFFECTS.join(", ")}`)
    if (declaration.secrets !== undefined && declaration.secrets !== true)
      errors.push(`${at}.secrets is true or absent`)
    if (declaration.cancellable !== undefined && declaration.cancellable !== false)
      errors.push(`${at}.cancellable is false or absent`)
    if (declaration.precedence !== undefined && declaration.precedence !== "fallback")
      errors.push(`${at}.precedence is "fallback" or absent`)
    if (declaration.network !== undefined && declaration.network !== true)
      errors.push(`${at}.network is true or absent`)
  }
  return errors
}

function slashCommandErrors(commands) {
  if (!Array.isArray(commands)) return ["slashCommands is a list of commands"]
  const errors = []
  const names = new Set()
  commands.forEach((command, index) => {
    const at = `slashCommands[${index}]`
    if (!command || typeof command !== "object" || Array.isArray(command)) {
      errors.push(`${at} is not an object`)
      return
    }
    errors.push(...unknownFields(command, SLASH_COMMAND_FIELDS, at))
    if (!SLASH_NAME.test(command.name ?? ""))
      errors.push(`${at}.name is lower-case kebab without the slash`)
    else if (names.has(command.name)) errors.push(`${at}.name "${command.name}" is listed twice`)
    names.add(command.name)
    if (!isText(command.description)) errors.push(`${at}.description is required`)
    for (const field of ["category", "argumentHint"])
      if (command[field] !== undefined && !isText(command[field]))
        errors.push(`${at}.${field} is text`)
    if (command.argumentOptions !== undefined && !isStringArray(command.argumentOptions))
      errors.push(`${at}.argumentOptions is a list of strings`)
    if (!isLazy(command.load)) errors.push(`${at}.load is a lazy entry \`() => import("…")\``)
  })
  return errors
}

/** A host operation a paired host advertises in its manifest: `pet_get`. */
const HOST_OPERATION = /^[a-z][a-z0-9_]*$/

function settingsSectionErrors(sections, iconNames) {
  if (!Array.isArray(sections)) return ["settingsSections is a list of sections"]
  const errors = []
  const ids = new Set()
  sections.forEach((section, index) => {
    const at = `settingsSections[${index}]`
    if (!section || typeof section !== "object" || Array.isArray(section)) {
      errors.push(`${at} is not an object`)
      return
    }
    errors.push(...unknownFields(section, SETTINGS_SECTION_FIELDS, at))
    if (!SECTION_ID.test(section.id ?? "")) errors.push(`${at}.id is a \`?section=\` value`)
    else if (ids.has(section.id)) errors.push(`${at}.id "${section.id}" is listed twice`)
    ids.add(section.id)
    for (const field of ["group", "icon", "label", "description"])
      if (!isText(section[field])) errors.push(`${at}.${field} is required`)
    if (isText(section.icon) && iconNames && !iconNames.has(section.icon))
      errors.push(`${at}.icon "${section.icon}" is not a Lucide icon name (e.g. "Users")`)
    for (const field of ["label", "description"])
      if (isText(section[field]) && !section[field].includes("."))
        errors.push(`${at}.${field} is a full i18n key ("<namespace>.<key>")`)
    if (section.after !== undefined && !isText(section.after)) errors.push(`${at}.after is text`)
    for (const field of ["requires", "profiles", "keywords"])
      if (section[field] !== undefined && !isStringArray(section[field]))
        errors.push(`${at}.${field} is a list of strings`)
    if (section.hostOperation !== undefined && !HOST_OPERATION.test(section.hostOperation))
      errors.push(`${at}.hostOperation is a host operation name (e.g. "pet_get")`)
    if (section.layout !== undefined && section.layout !== "fill")
      errors.push(`${at}.layout is "fill" or absent`)
    if (!isLazy(section.load)) errors.push(`${at}.load is a lazy entry \`() => import("…")\``)
  })
  return errors
}

function navErrors(entries, vocabulary) {
  if (!Array.isArray(entries)) return ["nav is a list of destinations"]
  const { iconNames, spotIconNames } = vocabulary
  const errors = []
  const ids = new Set()
  const icon = (value, at) => {
    if (!isText(value)) errors.push(`${at} is required`)
    else if (iconNames && !iconNames.has(value))
      errors.push(`${at} "${value}" is not a Lucide icon name (e.g. "Users")`)
  }
  entries.forEach((entry, index) => {
    const at = `nav[${index}]`
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`${at} is not an object`)
      return
    }
    errors.push(...unknownFields(entry, NAV_ENTRY_FIELDS, at))
    if (!NAV_ID.test(entry.id ?? "")) errors.push(`${at}.id is lower-case kebab`)
    else if (ids.has(entry.id)) errors.push(`${at}.id "${entry.id}" is listed twice`)
    ids.add(entry.id)
    if (!NAV_ROUTE.test(entry.route ?? "")) errors.push(`${at}.route is a top-level route ("/x")`)
    for (const field of ["label", "aliases"]) {
      if (field === "label" && !isText(entry.label)) errors.push(`${at}.label is required`)
      else if (entry[field] !== undefined && !(isText(entry[field]) && entry[field].includes(".")))
        errors.push(`${at}.${field} is a full i18n key ("<namespace>.<key>")`)
    }
    icon(entry.icon, `${at}.icon`)
    if (!isText(entry.spotIcon)) errors.push(`${at}.spotIcon is required`)
    else if (spotIconNames && !spotIconNames.has(entry.spotIcon))
      errors.push(`${at}.spotIcon "${entry.spotIcon}" is not a MobileSpotIconName`)
    if (!NAV_GROUPS.includes(entry.group))
      errors.push(`${at}.group is one of ${NAV_GROUPS.join(", ")}`)
    if (!NAV_CATEGORIES.includes(entry.category))
      errors.push(`${at}.category is one of ${NAV_CATEGORIES.join(", ")}`)
    for (const field of ["after", "goMenuAfter"])
      if (entry[field] !== undefined && !isText(entry[field])) errors.push(`${at}.${field} is text`)
    for (const field of ["desktopOnly", "fullViewport"])
      if (entry[field] !== undefined && typeof entry[field] !== "boolean")
        errors.push(`${at}.${field} is true or false`)
    const shortcut = entry.mobileShortcut
    if (shortcut !== undefined) {
      if (!shortcut || typeof shortcut !== "object" || Array.isArray(shortcut)) {
        errors.push(`${at}.mobileShortcut is an object`)
      } else {
        errors.push(...unknownFields(shortcut, MOBILE_SHORTCUT_FIELDS, `${at}.mobileShortcut`))
        if (shortcut.after !== undefined && !isText(shortcut.after))
          errors.push(`${at}.mobileShortcut.after is text`)
      }
    }
  })
  return errors
}

/**
 * `runtimes`: identity, criticality and one adapter per host, each a module
 * specifier rather than a lazy entry (see `ModuleRuntime`). A host without an
 * adapter says why in `absent`; that the specifiers resolve and export `start`
 * is checked by the module gate, which can read the tree.
 */
function runtimeErrors(runtimes) {
  if (!Array.isArray(runtimes)) return ["runtimes is a list of runtimes"]
  const errors = []
  const names = new Set()
  runtimes.forEach((runtime, index) => {
    const at = `runtimes[${index}]`
    if (!runtime || typeof runtime !== "object" || Array.isArray(runtime)) {
      errors.push(`${at} is not an object`)
      return
    }
    errors.push(...unknownFields(runtime, RUNTIME_FIELDS, at))
    if (!RUNTIME_NAME.test(runtime.name ?? "")) errors.push(`${at}.name is lower-case kebab`)
    else if (names.has(runtime.name)) errors.push(`${at}.name "${runtime.name}" is listed twice`)
    names.add(runtime.name)
    if (!CRITICALITIES.includes(runtime.criticality))
      errors.push(`${at}.criticality is one of ${CRITICALITIES.join(", ")}`)
    if (runtime.boot !== undefined && !RUNTIME_BOOTS.includes(runtime.boot))
      errors.push(`${at}.boot is one of ${RUNTIME_BOOTS.join(", ")}`)
    const adapters = runtime.adapters
    if (!adapters || typeof adapters !== "object" || Array.isArray(adapters)) {
      errors.push(`${at}.adapters maps hosts to adapters`)
      return
    }
    errors.push(...unknownFields(adapters, MODULE_HOSTS, `${at}.adapters`))
    const present = MODULE_HOSTS.filter((host) => adapters[host] !== undefined)
    if (!present.length) errors.push(`${at}.adapters names at least one host`)
    const brain = adapters.brain
    if (brain !== undefined) {
      if (!brain || typeof brain !== "object" || Array.isArray(brain)) {
        errors.push(`${at}.adapters.brain is { module, hosts }`)
      } else {
        errors.push(...unknownFields(brain, BRAIN_ADAPTER_FIELDS, `${at}.adapters.brain`))
        if (!ADAPTER_SPEC.test(brain.module ?? ""))
          errors.push(`${at}.adapters.brain.module is a "./…" or "@/…" module specifier`)
        if (
          !isStringArray(brain.hosts) ||
          !brain.hosts.length ||
          brain.hosts.some((host) => !BRAIN_PROFILES.includes(host)) ||
          new Set(brain.hosts).size !== brain.hosts.length
        )
          errors.push(
            `${at}.adapters.brain.hosts lists the brain profiles it starts on (${BRAIN_PROFILES.join(", ")})`
          )
      }
    }
    for (const host of ["desktop", "mobile"])
      if (adapters[host] !== undefined && !ADAPTER_SPEC.test(adapters[host]))
        errors.push(`${at}.adapters.${host} is a "./…" or "@/…" module specifier`)
    if (
      runtime.boot !== undefined &&
      adapters.desktop === undefined &&
      adapters.mobile === undefined
    )
      errors.push(`${at}.boot orders renderer runtimes; it has no desktop or mobile adapter`)
    const absent = runtime.absent ?? {}
    if (typeof absent !== "object" || Array.isArray(absent)) {
      errors.push(`${at}.absent maps hosts to reasons`)
      return
    }
    errors.push(...unknownFields(absent, MODULE_HOSTS, `${at}.absent`))
    for (const host of MODULE_HOSTS) {
      const has = adapters[host] !== undefined
      if (!has && !isText(absent[host]))
        errors.push(`${at} has no ${host} adapter; say why in absent.${host}`)
      if (has && absent[host] !== undefined)
        errors.push(`${at}.absent.${host} explains a host that has an adapter`)
    }
  })
  return errors
}

/** `effects`: named once each, loaded lazily. `ModuleEffectsHost` mounts them (see `ModuleEffect`). */
function effectErrors(effects) {
  if (!Array.isArray(effects)) return ["effects is a list of effects"]
  const errors = []
  const names = new Set()
  effects.forEach((effect, index) => {
    const at = `effects[${index}]`
    if (!effect || typeof effect !== "object" || Array.isArray(effect)) {
      errors.push(`${at} is not an object`)
      return
    }
    errors.push(...unknownFields(effect, EFFECT_FIELDS, at))
    if (!RUNTIME_NAME.test(effect.name ?? "")) errors.push(`${at}.name is lower-case kebab`)
    else if (names.has(effect.name)) errors.push(`${at}.name "${effect.name}" is listed twice`)
    names.add(effect.name)
    if (!isLazy(effect.load)) errors.push(`${at}.load is a lazy entry \`() => import("…")\``)
  })
  return errors
}

/** A UI manifest's `welcomeNotices` (ADR-0270 amendment A1). */
function welcomeNoticeErrors(notices) {
  if (!Array.isArray(notices)) return ["welcomeNotices is a list of notice sources"]
  const errors = []
  const ids = new Set()
  notices.forEach((notice, index) => {
    const at = `welcomeNotices[${index}]`
    if (!notice || typeof notice !== "object" || Array.isArray(notice)) {
      errors.push(`${at} is not an object`)
      return
    }
    errors.push(...unknownFields(notice, WELCOME_NOTICE_FIELDS, at))
    if (!RUNTIME_NAME.test(notice.id ?? "")) errors.push(`${at}.id is lower-case kebab`)
    else if (ids.has(notice.id)) errors.push(`${at}.id "${notice.id}" is listed twice`)
    ids.add(notice.id)
    if (
      !Number.isInteger(notice.priority) ||
      notice.priority < 1 ||
      notice.priority > WELCOME_NOTICE_MODULE_MAX_PRIORITY
    )
      errors.push(
        `${at}.priority is an integer from 1 to ${WELCOME_NOTICE_MODULE_MAX_PRIORITY}; the built-in sources rank above it`
      )
    if (!isLazy(notice.load)) errors.push(`${at}.load is a lazy entry \`() => import("…")\``)
  })
  return errors
}

/** The message at a dotted key of a locale's catalog, when it is non-empty text. */
function messageAt(catalog, key) {
  let node = catalog
  for (const part of key.split(".")) {
    if (!node || typeof node !== "object" || Array.isArray(node)) return undefined
    node = node[part]
  }
  return typeof node === "string" && node.trim().length > 0 ? node : undefined
}

/**
 * A UI manifest's `welcomeStarters` (ADR-0270 amendment A4). Plain data the
 * welcome draws itself, so the icon must be one the catalog can draw, both
 * keys must have a message in every locale (`messages`) and a `setting` must
 * resolve in `AppSettings` (`appSettingsKeys` / `appSettingsPaths`), when the
 * caller can read them.
 */
function welcomeStarterErrors(
  starters,
  { iconNames, messages, appSettingsKeys, appSettingsPaths } = {}
) {
  if (!Array.isArray(starters)) return ["welcomeStarters is a list of starters"]
  const errors = []
  const ids = new Set()
  starters.forEach((starter, index) => {
    const at = `welcomeStarters[${index}]`
    if (!starter || typeof starter !== "object" || Array.isArray(starter)) {
      errors.push(`${at} is not an object`)
      return
    }
    errors.push(...unknownFields(starter, WELCOME_STARTER_FIELDS, at))
    if (!RUNTIME_NAME.test(starter.id ?? "")) errors.push(`${at}.id is lower-case kebab`)
    else if (ids.has(starter.id)) errors.push(`${at}.id "${starter.id}" is listed twice`)
    ids.add(starter.id)
    if (!isText(starter.icon)) errors.push(`${at}.icon is required`)
    else if (iconNames && !iconNames.has(starter.icon))
      errors.push(`${at}.icon "${starter.icon}" is not a Lucide icon name (e.g. "Wrench")`)
    for (const field of ["title", "prompt"]) {
      const key = starter[field]
      if (!isText(key)) errors.push(`${at}.${field} is required`)
      else if (!key.includes("."))
        errors.push(`${at}.${field} is a full i18n key ("<namespace>.<key>")`)
      else
        for (const [locale, catalog] of Object.entries(messages ?? {}))
          if (messageAt(catalog, key) === undefined)
            errors.push(`${at}.${field} "${key}" has no ${locale} message`)
    }
    if (!WELCOME_STARTER_CONTEXTS.includes(starter.context))
      errors.push(`${at}.context is one of ${WELCOME_STARTER_CONTEXTS.join(", ")}`)
    if (starter.setting !== undefined) {
      if (typeof starter.setting !== "string" || !SETTING_PATH.test(starter.setting))
        errors.push(
          `${at}.setting is a dotted path into AppSettings (e.g. "artifacts.agentAuthoring")`
        )
      else if (appSettingsKeys && !appSettingsKeys.has(starter.setting.split(".")[0]))
        errors.push(`${at}.setting "${starter.setting}" does not start at an AppSettings key`)
      else if (
        appSettingsPaths &&
        starter.setting.includes(".") &&
        !appSettingsPaths.has(starter.setting)
      )
        errors.push(`${at}.setting "${starter.setting}" is not an AppSettings path`)
    }
    if (!Number.isInteger(starter.order) || starter.order < 1)
      errors.push(`${at}.order is a positive integer; the built-in starters hold 10, 20, 30 and 40`)
  })
  return errors
}

/** The module a port contract augments: `declare module "@/lib/modules/ports"`. */
const PORTS_MODULE = "@/lib/modules/ports"

/**
 * The ids a contract file adds to `PortMap` (`one`) and to `PortCollectionMap`
 * (`many`) inside its `declare module "@/lib/modules/ports"` block.
 */
export function portEntries(source) {
  const file = ts.createSourceFile("contract.ts", source, ts.ScriptTarget.Latest, true)
  const entries = { one: new Set(), many: new Set() }
  for (const statement of file.statements) {
    if (
      !ts.isModuleDeclaration(statement) ||
      !ts.isStringLiteral(statement.name) ||
      statement.name.text !== PORTS_MODULE ||
      !statement.body ||
      !ts.isModuleBlock(statement.body)
    )
      continue
    for (const member of statement.body.statements) {
      if (!ts.isInterfaceDeclaration(member)) continue
      const target =
        member.name.text === "PortMap"
          ? entries.one
          : member.name.text === "PortCollectionMap"
            ? entries.many
            : null
      if (!target) continue
      for (const property of member.members)
        if (
          ts.isPropertySignature(property) &&
          (ts.isStringLiteral(property.name) || ts.isIdentifier(property.name))
        )
          target.add(property.name.text)
    }
  }
  return entries
}

/** The contract files: `types/modules/ports/<id>.ts`, tests and declarations aside. */
export function contractFiles(files) {
  const found = []
  for (const file of files) {
    if (!file.startsWith(PORTS_DIR)) continue
    const name = file.slice(PORTS_DIR.length)
    if (!/^[^/]+\.ts$/.test(name) || /\.(?:test|d)\.ts$/.test(name)) continue
    found.push({ file, id: name.slice(0, -3) })
  }
  return found
}

/**
 * The ports the kernel's contracts declare, each `"one"` (`PortMap`: one
 * provider) or `"many"` (`PortCollectionMap`: every providing module adds a
 * member). A file is a contract only when it adds its own id to one of the two
 * maps: a file of the right name that does not declares no port, because
 * `loadPort` could not name it.
 */
export function declaredPorts(files, read) {
  const ports = new Map()
  for (const { file, id } of contractFiles(files)) {
    const { one, many } = portEntries(read(file))
    if (one.has(id) && !many.has(id)) ports.set(id, "one")
    else if (many.has(id) && !one.has(id)) ports.set(id, "many")
  }
  return ports
}

/** A contract file adds exactly its own id, to exactly one of the two maps. */
export function portContractErrors(files, read) {
  const errors = []
  for (const { file, id } of contractFiles(files)) {
    const { one, many } = portEntries(read(file))
    if (one.has(id) && many.has(id))
      errors.push(`${file}: adds "${id}" to both PortMap and PortCollectionMap`)
    else if (!one.has(id) && !many.has(id))
      errors.push(
        `${file}: adds no "${id}" entry to PortMap or PortCollectionMap in \`declare module "${PORTS_MODULE}"\`, so it declares no port`
      )
    for (const other of [...one, ...many])
      if (other !== id)
        errors.push(`${file}: adds "${other}"; a contract file declares only its own port, "${id}"`)
  }
  return errors
}

/**
 * `provides`: each a port the kernel declares, provided once per manifest and
 * loaded lazily. `ports` is the declared set; absent, it is not checked.
 */
function provisionErrors(provides, ports) {
  if (!Array.isArray(provides)) return ["provides is a list of port provisions"]
  const errors = []
  const seen = new Set()
  provides.forEach((provision, index) => {
    const at = `provides[${index}]`
    if (!provision || typeof provision !== "object" || Array.isArray(provision)) {
      errors.push(`${at} is not an object`)
      return
    }
    errors.push(...unknownFields(provision, PORT_PROVISION_FIELDS, at))
    if (!PORT_ID.test(provision.port ?? "")) errors.push(`${at}.port is a lower-case kebab port id`)
    else if (seen.has(provision.port)) errors.push(`${at}.port "${provision.port}" is listed twice`)
    else if (ports && !ports.has(provision.port))
      errors.push(`${at}.port "${provision.port}" has no contract ${PORTS_DIR}${provision.port}.ts`)
    seen.add(provision.port)
    if (!isLazy(provision.load)) errors.push(`${at}.load is a lazy entry \`() => import("…")\``)
  })
  return errors
}

/** `requires`: declared ports, each once; a trailing `?` marks an optional one. */
function requirementErrors(requires, ports) {
  const errors = []
  const seen = new Set()
  for (const entry of requires) {
    const id = entry.endsWith("?") ? entry.slice(0, -1) : entry
    if (!PORT_ID.test(id)) errors.push(`requires "${entry}" is a port id, optionally ending in "?"`)
    else if (seen.has(id)) errors.push(`requires names port "${id}" twice`)
    else if (ports && !ports.has(id))
      errors.push(`requires "${entry}": no contract ${PORTS_DIR}${id}.ts declares that port`)
    seen.add(id)
  }
  return errors
}

/** The module's own slots: each a canonical extension point holding a lazy entry. */
function slotErrors(slots, extensionPoints) {
  if (!slots || typeof slots !== "object" || Array.isArray(slots))
    return ["slots maps canonical extension points to lazy entries"]
  const errors = []
  for (const [point, entry] of Object.entries(slots)) {
    if (extensionPoints && !extensionPoints.has(point))
      errors.push(`slots["${point}"] is not a CANONICAL_EXTENSION_POINTS entry`)
    if (!isLazy(entry)) errors.push(`slots["${point}"] is a lazy entry \`() => import("…")\``)
  }
  return errors
}

/**
 * `vocabulary` holds the name sets the caller can read from the tree:
 * `iconNames` (the Lucide catalog), `spotIconNames` (`MobileSpotIconName`),
 * `extensionPoints` (`CANONICAL_EXTENSION_POINTS`), `ports` (the contracts
 * under `types/modules/ports/`), `messages` (each locale's message catalog,
 * by locale) and `appSettingsKeys` (the top-level `AppSettings` keys). An
 * absent set is not checked.
 */
export function validateHostManifest(manifest, id, vocabulary = {}) {
  const errors = []
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
    return ["manifest is not an object"]
  for (const key of Object.keys(manifest))
    if (!HOST_FIELDS.includes(key)) errors.push(`unknown field "${key}"`)
  if (manifest.id !== id) errors.push(`id "${manifest.id}" must equal its directory "${id}"`)
  if (!KINDS.includes(manifest.kind)) errors.push(`kind must be one of ${KINDS.join(", ")}`)
  if (!STAGES.includes(manifest.stage)) errors.push(`stage must be one of ${STAGES.join(", ")}`)
  if ((manifest.kind === "kernel") !== (manifest.stage === "kernel"))
    errors.push(`stage "kernel" goes with kind "kernel", and only with it`)
  if (manifest.owner !== undefined && typeof manifest.owner !== "string")
    errors.push("owner is one CODEOWNERS handle")
  for (const field of ["owns", "dependsOn", "api", "requires", "tables"])
    if (manifest[field] !== undefined && !isStringArray(manifest[field]))
      errors.push(`${field} is a list of strings`)
  if (manifest.settings !== undefined) {
    const settings = manifest.settings
    if (!settings || typeof settings !== "object" || Array.isArray(settings))
      errors.push("settings is an object")
    else {
      for (const key of Object.keys(settings))
        if (!SETTINGS_FIELDS.includes(key)) errors.push(`settings: unknown field "${key}"`)
      if (!isStringArray(settings.keys)) errors.push("settings.keys is a list of strings")
      if (settings.section !== undefined && !isText(settings.section))
        errors.push("settings.section is a settings section id")
      if (settings.load !== undefined && !isLazy(settings.load))
        errors.push('settings.load is a lazy entry `() => import("…")`')
    }
  }
  const smoke = manifest.acceptance?.realSmoke
  if (smoke !== undefined && smoke !== "pending" && !/^passed:\d{4}-\d{2}-\d{2}$/.test(smoke))
    errors.push(`acceptance.realSmoke is "pending" or "passed:<YYYY-MM-DD>"`)
  if (manifest.searchProviders !== undefined && !isLazy(manifest.searchProviders))
    errors.push('searchProviders is a lazy entry `() => import("…")`')
  if (manifest.prompts !== undefined && !isLazy(manifest.prompts))
    errors.push('prompts is a lazy entry `() => import("…")`')
  if (manifest.capabilityContributions !== undefined) {
    const contributions = manifest.capabilityContributions
    if (!contributions || typeof contributions !== "object" || !isLazy(contributions.load))
      errors.push('capabilityContributions.load is a lazy entry `() => import("…")`')
    else
      for (const key of Object.keys(contributions))
        if (key !== "load") errors.push(`capabilityContributions: unknown field "${key}"`)
  }
  if (manifest.context !== undefined) {
    const context = manifest.context
    if (!context || typeof context !== "object" || !isLazy(context.load))
      errors.push('context.load is a lazy entry `() => import("…")`')
    else
      for (const key of Object.keys(context))
        if (key !== "load") errors.push(`context: unknown field "${key}"`)
  }
  if (manifest.workflowNodes !== undefined) {
    const nodes = manifest.workflowNodes
    if (!nodes || typeof nodes !== "object" || !isLazy(nodes.load))
      errors.push('workflowNodes.load is a lazy entry `() => import("…")`')
    else
      for (const key of Object.keys(nodes))
        if (key !== "load") errors.push(`workflowNodes: unknown field "${key}"`)
  }
  if (manifest.builtinSkills !== undefined) {
    const skills = manifest.builtinSkills
    if (!skills || typeof skills !== "object" || !isLazy(skills.load))
      errors.push('builtinSkills.load is a lazy entry `() => import("…")`')
    else
      for (const key of Object.keys(skills))
        if (key !== "load") errors.push(`builtinSkills: unknown field "${key}"`)
  }
  if (manifest.builtinSeeds !== undefined) {
    const seeds = manifest.builtinSeeds
    if (!seeds || typeof seeds !== "object" || !isLazy(seeds.load))
      errors.push('builtinSeeds.load is a lazy entry `() => import("…")`')
    else
      for (const key of Object.keys(seeds))
        if (key !== "load") errors.push(`builtinSeeds: unknown field "${key}"`)
  }
  if (manifest.taskExecutors !== undefined) {
    const executors = manifest.taskExecutors
    if (!executors || typeof executors !== "object" || !isLazy(executors.load))
      errors.push('taskExecutors.load is a lazy entry `() => import("…")`')
    else {
      for (const key of Object.keys(executors))
        if (key !== "load" && key !== "types") errors.push(`taskExecutors: unknown field "${key}"`)
      const types = executors.types
      if (
        !Array.isArray(types) ||
        types.length === 0 ||
        types.some((type) => typeof type !== "string" || !/^[a-z][a-z0-9:-]*$/.test(type))
      )
        errors.push("taskExecutors.types lists the scheduled task types the file exports")
      else if (new Set(types).size !== types.length)
        errors.push("taskExecutors.types names a task type twice")
    }
  }
  if (manifest.syncHandlers !== undefined) {
    const handlers = manifest.syncHandlers
    if (!handlers || typeof handlers !== "object" || !isLazy(handlers.load))
      errors.push('syncHandlers.load is a lazy entry `() => import("…")`')
    else {
      for (const key of Object.keys(handlers))
        if (key !== "load" && key !== "tables") errors.push(`syncHandlers: unknown field "${key}"`)
      const tables = handlers.tables
      if (
        !Array.isArray(tables) ||
        tables.length === 0 ||
        tables.some((table) => typeof table !== "string" || !/^[a-z][A-Za-z0-9]*$/.test(table))
      )
        errors.push("syncHandlers.tables lists the companion sync tables the file exports")
      else if (new Set(tables).size !== tables.length)
        errors.push("syncHandlers.tables names a table twice")
    }
  }
  if (manifest.hostWriteCommands !== undefined) {
    const writes = manifest.hostWriteCommands
    if (!writes || typeof writes !== "object" || !isLazy(writes.load))
      errors.push('hostWriteCommands.load is a lazy entry `() => import("…")`')
    else {
      for (const key of Object.keys(writes))
        if (key !== "load" && key !== "commands")
          errors.push(`hostWriteCommands: unknown field "${key}"`)
      const commands = writes.commands
      if (
        !Array.isArray(commands) ||
        commands.length === 0 ||
        commands.some(
          (command) => typeof command !== "string" || !/^[a-z][a-z0-9_]*$/.test(command)
        )
      )
        errors.push("hostWriteCommands.commands lists the write commands the file exports")
      else if (new Set(commands).size !== commands.length)
        errors.push("hostWriteCommands.commands names a command twice")
    }
  }
  if (manifest.pluginApi !== undefined)
    errors.push(...pluginApiErrors(manifest.pluginApi, vocabulary))
  if (manifest.tools !== undefined) errors.push(...toolsErrors(manifest.tools))
  if (manifest.slashCommands !== undefined)
    errors.push(...slashCommandErrors(manifest.slashCommands))
  if (manifest.nav !== undefined) errors.push(...navErrors(manifest.nav, vocabulary))
  if (manifest.runtimes !== undefined) errors.push(...runtimeErrors(manifest.runtimes))
  if (manifest.provides !== undefined)
    errors.push(...provisionErrors(manifest.provides, vocabulary.ports))
  if (isStringArray(manifest.requires))
    errors.push(...requirementErrors(manifest.requires, vocabulary.ports))
  if (manifest.messages !== undefined && !isText(manifest.messages))
    errors.push("messages is an i18n namespace")
  return errors
}

/**
 * `pluginApi`: the `ctx.<namespace>` objects (catalog `apiNamespaces` ids) and
 * module bridges (catalog `capabilities` ids) a module builds, when the
 * vocabulary carries the catalog's lists.
 */
function pluginApiErrors(api, vocabulary) {
  const errors = []
  if (!api || typeof api !== "object" || !isLazy(api.load))
    return ['pluginApi.load is a lazy entry `() => import("…")`']
  for (const key of Object.keys(api))
    if (!["load", "namespaces", "bridges"].includes(key))
      errors.push(`pluginApi: unknown field "${key}"`)
  const lists = [
    ["namespaces", "plugin API namespaces", vocabulary.pluginApiNamespaces],
    ["bridges", "module bridge capabilities", vocabulary.pluginBridgeCapabilities],
  ]
  for (const [field, what, known] of lists) {
    const names = api[field]
    if (names === undefined && field === "bridges") continue
    if (
      !Array.isArray(names) ||
      names.some((name) => typeof name !== "string" || !/^[a-z][A-Za-z0-9-]*$/.test(name))
    ) {
      errors.push(`pluginApi.${field} lists the ${what} the file exports`)
      continue
    }
    if (new Set(names).size !== names.length) errors.push(`pluginApi.${field} names one twice`)
    if (known)
      for (const name of names)
        if (!known.has(name))
          errors.push(`pluginApi.${field}: "${name}" is not one of the plugin contract's ${what}`)
  }
  if (
    Array.isArray(api.namespaces) &&
    api.namespaces.length === 0 &&
    !(Array.isArray(api.bridges) && api.bridges.length > 0)
  )
    errors.push("pluginApi contributes at least one namespace or bridge")
  return errors
}

/** `vocabulary`: as for {@link validateHostManifest}. */
export function validateUiManifest(manifest, id, vocabulary = {}) {
  const errors = []
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
    return ["manifest is not an object"]
  for (const key of Object.keys(manifest))
    if (!UI_FIELDS.includes(key)) errors.push(`unknown field "${key}"`)
  if (manifest.id !== id) errors.push(`id "${manifest.id}" must equal its directory "${id}"`)
  if (manifest.settingsSections !== undefined)
    errors.push(...settingsSectionErrors(manifest.settingsSections, vocabulary.iconNames))
  if (manifest.slots !== undefined)
    errors.push(...slotErrors(manifest.slots, vocabulary.extensionPoints))
  if (manifest.effects !== undefined) errors.push(...effectErrors(manifest.effects))
  if (manifest.welcomeNotices !== undefined)
    errors.push(...welcomeNoticeErrors(manifest.welcomeNotices))
  if (manifest.welcomeStarters !== undefined)
    errors.push(...welcomeStarterErrors(manifest.welcomeStarters, vocabulary))
  return errors
}

// -------------------------------------------------------------- discover

/**
 * Which manifest a path is, if any. Its id is the subsystem key of its
 * directory: a plural directory the classifier aliases (`lib/artifacts`) holds
 * the singular subsystem's manifest (`artifact`), as its files are owned.
 */
export function manifestKind(file) {
  const host = HOST_MANIFEST.exec(file)
  if (host)
    return { layer: "host", id: ALIASES.get(host[1]) ?? host[1], helper: "defineHostModule" }
  const ui = UI_MANIFEST.exec(file)
  if (ui) return { layer: "ui", id: ALIASES.get(ui[1]) ?? ui[1], helper: "defineUiModule" }
  return null
}

/** Manifest files on disk, without walking the whole tree. */
export function findManifestFiles(root) {
  const found = []
  for (const [dir, name] of [
    ["lib", "module.ts"],
    ["components", "module.ui.ts"],
  ]) {
    if (!existsSync(join(root, dir))) continue
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true }))
      if (entry.isDirectory() && existsSync(join(root, dir, entry.name, name)))
        found.push(`${dir}/${entry.name}/${name}`)
  }
  return found.sort()
}

// ---------------------------------------------------------------- render

const HEADER = (source) =>
  [
    `// Generated by ${GENERATOR} from every ${source} (ADR-0250 §14).`,
    "// Not committed and never edited by hand: change a manifest, then rerun the",
    "// generator (predev, prebuild, postinstall, Jest and typecheck run it too).",
  ].join("\n")

function identifier(id, suffix) {
  const camel = id.replace(/[-.]+([a-zA-Z0-9])/g, (_, next) => next.toUpperCase())
  return `${camel}${suffix}`
}

function renderList(constName, entries, suffix) {
  const sorted = [...entries].sort((a, b) => a.id.localeCompare(b.id))
  const imports = sorted.map(
    ({ id, file }) => `import ${identifier(id, suffix)} from "@/${file.replace(/\.ts$/, "")}"`
  )
  const names = sorted.map(({ id }) => identifier(id, suffix))
  return [
    ...(imports.length ? [...imports, ""] : []),
    `export const ${constName} = [${names.join(", ")}] as const`,
  ].join("\n")
}

// Keep the DB catalog independent of the dynamic imports in every host manifest.
// Ownership includes dormant modules, just like the full HOST_MODULES registry.
function renderTableOwners(modules) {
  const claims = [...modules]
    .sort((a, b) => a.id.localeCompare(b.id))
    .flatMap(({ id, value }) =>
      isStringArray(value?.tables) ? value.tables.map((table) => [table, id]) : []
    )
  return `${HEADER("lib/<id>/module.ts")}\n\nexport const MODULE_TABLE_OWNERS = ${JSON.stringify(claims)} as const\n`
}

// The dev compiler sees the lazy targets of *all* manifests, even on an empty
// chat. Derive the optional targets alongside their registries so predev need
// only parse each manifest once. Registration and policy data stay synchronous.
const OPTIONAL_CONTRIBUTIONS = new Set([
  "builtinSkills",
  "capabilityContributions",
  "context",
  "hostWriteCommands",
  "pluginApi",
  "prompts",
  // Search opens all providers together. Keep their import() boundaries but
  // avoid overlapping HMR rebuilds while another tab is fetching the shell.
  "settingsSections",
  "slashCommands",
  "slots",
  "syncHandlers",
  "taskExecutors",
  "tools",
])

function renderDevImports(host, ui) {
  const optional = new Set()
  const startup = new Set()
  // Runtime adapters are plain specifiers, unlike the other lazy entries.
  for (const { load } of runtimeEntries("desktop", host)) startup.add(load.slice(2))
  for (const { file, value } of [...host, ...ui]) {
    for (const [field, contribution] of Object.entries(value ?? {})) {
      const targets = OPTIONAL_CONTRIBUTIONS.has(field) ? optional : startup
      for (const { spec } of lazyEntries(contribution)) {
        targets.add(adapterImport(file, spec).slice(2))
      }
    }
  }
  // Rspack matches the resolved target. A second use during boot wins.
  return JSON.stringify([...optional].filter((path) => !startup.has(path)).sort()) + "\n"
}

/** An adapter specifier as the `@/` import a registry writes: `./x` is beside the manifest. */
export function adapterImport(manifestFile, spec) {
  if (spec.startsWith("@/")) return spec
  return `@/${posix.normalize(posix.join(posix.dirname(manifestFile), spec))}`
}

/** One host's runtimes, in module id order and then manifest order. */
export function runtimeEntries(host, modules) {
  const out = []
  for (const { id, file, value } of [...modules].sort((a, b) => a.id.localeCompare(b.id))) {
    for (const runtime of Array.isArray(value?.runtimes) ? value.runtimes : []) {
      const adapter = runtime?.adapters?.[host]
      if (adapter === undefined) continue
      const spec = host === "brain" ? adapter.module : adapter
      out.push({
        module: id,
        stage: value.stage,
        name: runtime.name,
        criticality: runtime.criticality,
        ...(host === "brain" ? { hosts: adapter.hosts } : {}),
        ...(host !== "brain" && runtime.boot !== undefined ? { boot: runtime.boot } : {}),
        load: adapterImport(file, spec),
      })
    }
  }
  return out
}

const RUNTIME_REGISTRY = {
  brain: { constName: "BRAIN_RUNTIMES", type: "BrainRuntimeEntry" },
  desktop: { constName: "DESKTOP_RUNTIMES", type: "RendererRuntimeEntry" },
  mobile: { constName: "MOBILE_RUNTIMES", type: "RendererRuntimeEntry" },
}

function renderRuntimes(host, modules) {
  const { constName, type } = RUNTIME_REGISTRY[host]
  const rows = runtimeEntries(host, modules).map((entry) => {
    const fields = Object.entries(entry).map(([key, value]) =>
      key === "load"
        ? `    load: () => import(${JSON.stringify(value)}),`
        : `    ${key}: ${JSON.stringify(value)},`
    )
    return ["  {", ...fields, "  },"].join("\n")
  })
  return [
    `${HEADER("lib/<id>/module.ts")}`,
    "//",
    `// The ${host} adapters of every module's \`runtimes\`, and nothing for any other`,
    "// host: each host imports only its own registry.",
    "",
    `import type { ${type} } from "@/lib/modules/manifest-types"`,
    "",
    rows.length
      ? `export const ${constName}: readonly ${type}[] = [\n${rows.join("\n")}\n]`
      : `export const ${constName}: readonly ${type}[] = []`,
    "",
  ].join("\n")
}

/**
 * The registries that hold one lazy import per contributing module and
 * nothing else, so their reader (and anything that bundles it, such as the
 * CLI or the brain) loads no manifest and no other feature code. `spec`
 * finds a module's lazy specifier in its manifest value.
 */
const LAZY_REGISTRIES = {
  prompts: {
    spec: (value) => value?.prompts?.$lazy,
    constName: "MODULE_PROMPTS",
    type: "ModulePromptsEntry",
    reader: [
      "// Every module's `prompts` contribution, read by the prompt catalog",
      "// (`lib/prompts/catalog.ts`).",
    ],
  },
  capabilities: {
    spec: (value) => value?.capabilityContributions?.load?.$lazy,
    constName: "MODULE_CAPABILITY_CONTRIBUTIONS",
    type: "ModuleCapabilityContributionsEntry",
    reader: [
      "// Every module's `capabilityContributions`, read by the send resolver",
      "// (`lib/ai/agent/execution/contributions/capability-contributions.ts`, ADR-0198 amendment).",
    ],
  },
  context: {
    spec: (value) => value?.context?.load?.$lazy,
    constName: "MODULE_CONTEXT_CONTRIBUTIONS",
    type: "ModuleContextEntry",
    reader: [
      "// Every module's `context` contributions, read by the send resolver",
      "// (`lib/ai/agent/execution/contributions/context-contributions.ts`, ADR-0250 §14 `context` amendment).",
    ],
  },
  workflowNodes: {
    spec: (value) => value?.workflowNodes?.load?.$lazy,
    constName: "MODULE_WORKFLOW_NODES",
    type: "ModuleWorkflowNodesEntry",
    reader: [
      "// Every module's `workflowNodes`: the node executors it registers, read by",
      "// the workflow engine before it looks one up (`lib/workflow/nodes/module-nodes.ts`).",
    ],
  },
  builtinSkills: {
    spec: (value) => value?.builtinSkills?.load?.$lazy,
    constName: "MODULE_BUILTIN_SKILLS",
    type: "ModuleBuiltinSkillsEntry",
    reader: [
      "// Every module's `builtinSkills`: the skill families it registers, read by the",
      "// built-in skill tier before its registry is (`lib/skills/built-in/module-skills.ts`).",
    ],
  },
  builtinSeeds: {
    spec: (value) => value?.builtinSeeds?.load?.$lazy,
    constName: "MODULE_BUILTIN_SEEDS",
    type: "ModuleBuiltinSeedsEntry",
    reader: [
      "// Every module's `builtinSeeds`: the built-in rows it writes at boot, read by the",
      "// data layer's seeder (`lib/db/module-seeds.ts`, `lib/db/seed.ts`).",
    ],
  },
}

/** The modules that contribute to `registry`, in module id order. */
export function lazyRegistryEntries(registry, modules) {
  const { spec } = LAZY_REGISTRIES[registry]
  return [...modules]
    .sort((a, b) => a.id.localeCompare(b.id))
    .filter(({ value }) => typeof spec(value) === "string")
    .map(({ id, file, value }) => ({
      module: id,
      stage: value.stage,
      load: adapterImport(file, spec(value)),
    }))
}

/** The modules that declare tools, in module id order, with their declarations. */
export function toolEntries(modules) {
  return [...modules]
    .sort((a, b) => a.id.localeCompare(b.id))
    .filter(({ value }) => typeof value?.tools?.load?.$lazy === "string")
    .map(({ id, file, value }) => ({
      module: id,
      stage: value.stage,
      ...(value.tools.when ? { when: value.tools.when } : {}),
      declare: value.tools.declare ?? {},
      load: adapterImport(file, value.tools.load.$lazy),
    }))
}

/**
 * The tool registry: each module's declarations as data, which the satellite
 * lists and the dispatcher read without loading anything, and one lazy import
 * of its family.
 */
function renderTools(modules) {
  const rows = toolEntries(modules).map((entry) =>
    [
      "  {",
      `    module: ${JSON.stringify(entry.module)},`,
      `    stage: ${JSON.stringify(entry.stage)},`,
      ...(entry.when ? [`    when: ${JSON.stringify(entry.when)},`] : []),
      `    declare: ${JSON.stringify(entry.declare)},`,
      `    load: () => import(${JSON.stringify(entry.load)}),`,
      "  },",
    ].join("\n")
  )
  return [
    `${HEADER("lib/<id>/module.ts")}`,
    "//",
    "// Every module's `tools`: the declarations as data and a lazy import of the",
    "// family, read by the send resolver and the tool dispatcher",
    "// (`lib/ai/agent/execution/contributions/tool-contributions.ts`) and by the derived name lists",
    "// (`lib/modules/tool-declarations.ts`).",
    "",
    'import type { ModuleToolsEntry } from "@/lib/modules/manifest-types"',
    "",
    rows.length
      ? `export const MODULE_TOOLS: readonly ModuleToolsEntry[] = [\n${rows.join("\n")}\n]`
      : "export const MODULE_TOOLS: readonly ModuleToolsEntry[] = []",
    "",
  ].join("\n")
}

/** The modules that contribute prompts, in module id order. */
export function promptEntries(modules) {
  return lazyRegistryEntries("prompts", modules)
}

/**
 * The registries that name what each module owns before its file loads: the
 * manifest field, the list of owned keys inside it, and the generated
 * constant. One lazy import per module, in module id order.
 */
const KEYED_REGISTRIES = {
  taskExecutors: {
    keys: "types",
    constName: "MODULE_TASK_EXECUTORS",
    type: "ModuleTaskExecutorsEntry",
    comment: [
      "// Every module's `taskExecutors`: the scheduled task types it owns, and the file",
      "// that exports their executors, loaded by the scheduler when one of them",
      "// comes due (`lib/scheduler/module-executors.ts`).",
    ],
  },
  syncHandlers: {
    keys: "tables",
    constName: "MODULE_SYNC_HANDLERS",
    type: "ModuleSyncHandlersEntry",
    comment: [
      "// Every module's `syncHandlers`: the companion sync tables it owns, and the",
      "// file that exports their pull and host-side reader, loaded when a sync first",
      "// needs one (`lib/sync/module-handlers.ts`).",
    ],
  },
  pluginApi: {
    keys: "namespaces",
    extraKeys: ["bridges"],
    constName: "MODULE_PLUGIN_API",
    type: "ModulePluginApiEntry",
    comment: [
      "// Every module's `pluginApi`: the plugin `ctx.<namespace>` objects and module",
      "// bridges it builds, and the file that exports them, loaded by the plugin host",
      "// before it builds a plugin's context (`lib/plugin/core/module-plugin-api.ts`).",
    ],
  },
  hostWriteCommands: {
    keys: "commands",
    constName: "MODULE_HOST_WRITE_COMMANDS",
    type: "ModuleHostWriteCommandsEntry",
    comment: [
      "// Every module's `hostWriteCommands`: the paired-device write commands it",
      "// answers, and the file that exports their handlers, loaded when one first",
      "// arrives (`lib/companion/module-write-commands.ts`).",
    ],
  },
}

function keyedEntries(field, modules) {
  const { keys, extraKeys = [] } = KEYED_REGISTRIES[field]
  const list = (value) => (Array.isArray(value) ? value : [])
  return [...modules]
    .sort((a, b) => a.id.localeCompare(b.id))
    .filter(({ value }) => typeof value?.[field]?.load?.$lazy === "string")
    .map(({ id, file, value }) => ({
      module: id,
      stage: value.stage,
      [keys]: list(value[field][keys]),
      ...Object.fromEntries(extraKeys.map((key) => [key, list(value[field][key])])),
      load: adapterImport(file, value[field].load.$lazy),
    }))
}

/** The modules that own scheduled task executors, in module id order, with their task types. */
export function taskExecutorEntries(modules) {
  return keyedEntries("taskExecutors", modules)
}

/** The modules that own companion sync tables, in module id order, with their tables. */
export function syncHandlerEntries(modules) {
  return keyedEntries("syncHandlers", modules)
}

/** The modules that answer paired-device write commands, in module id order, with their commands. */
export function hostWriteCommandEntries(modules) {
  return keyedEntries("hostWriteCommands", modules)
}

/** The modules that contribute plugin host API, in module id order, with their namespaces and bridges. */
export function pluginApiEntries(modules) {
  return keyedEntries("pluginApi", modules)
}

function renderKeyedRegistry(field, modules) {
  const { keys, extraKeys = [], constName, type, comment } = KEYED_REGISTRIES[field]
  const rows = keyedEntries(field, modules).map((entry) =>
    [
      "  {",
      `    module: ${JSON.stringify(entry.module)},`,
      `    stage: ${JSON.stringify(entry.stage)},`,
      ...[keys, ...extraKeys].map((key) => `    ${key}: ${JSON.stringify(entry[key])},`),
      `    load: () => import(${JSON.stringify(entry.load)}),`,
      "  },",
    ].join("\n")
  )
  return [
    `${HEADER("lib/<id>/module.ts")}`,
    "//",
    ...comment,
    "",
    `import type { ${type} } from "@/lib/modules/manifest-types"`,
    "",
    rows.length
      ? `export const ${constName}: readonly ${type}[] = [\n${rows.join("\n")}\n]`
      : `export const ${constName}: readonly ${type}[] = []`,
    "",
  ].join("\n")
}

function renderLazyRegistry(registry, modules) {
  const { constName, type, reader } = LAZY_REGISTRIES[registry]
  const rows = lazyRegistryEntries(registry, modules).map((entry) =>
    [
      "  {",
      `    module: ${JSON.stringify(entry.module)},`,
      `    stage: ${JSON.stringify(entry.stage)},`,
      `    load: () => import(${JSON.stringify(entry.load)}),`,
      "  },",
    ].join("\n")
  )
  return [
    `${HEADER("lib/<id>/module.ts")}`,
    "//",
    ...reader,
    "",
    `import type { ${type} } from "@/lib/modules/manifest-types"`,
    "",
    rows.length
      ? `export const ${constName}: readonly ${type}[] = [\n${rows.join("\n")}\n]`
      : `export const ${constName}: readonly ${type}[] = []`,
    "",
  ].join("\n")
}

/**
 * The generated registries for a set of manifests, keyed by path. `host.ts`
 * and `ui.ts` hold the manifests themselves — data plus lazy entries — so
 * importing a registry loads no feature code.
 *
 * `host.ts` is host-neutral: every field it carries applies on every host,
 * and `runtimes` keeps it so, because a manifest names its adapters by
 * specifier. Each host's adapters go into that host's own registry,
 * `{brain,desktop,mobile}.ts`, which is where a lazy import of one is written.
 *
 * `host` entries carry the manifest's `value` (as `readManifest` returns it)
 * for the runtime and prompt registries; without one a module contributes
 * neither.
 */
export function renderRegistries({ host, ui }) {
  return {
    [GENERATED_TABLE_OWNERS]: renderTableOwners(host),
    [GENERATED_DEV_IMPORTS]: renderDevImports(host, ui),
    [GENERATED_HOST]: `${HEADER("lib/<id>/module.ts")}\n//\n// Host-neutral: per-host runtime adapters are in ./brain.ts, ./desktop.ts and ./mobile.ts.\n\n${renderList("HOST_MODULES", host, "Module")}\n`,
    ...Object.fromEntries(
      Object.entries(GENERATED_RUNTIMES).map(([name, file]) => [file, renderRuntimes(name, host)])
    ),
    [GENERATED_PROMPTS]: renderLazyRegistry("prompts", host),
    [GENERATED_CAPABILITIES]: renderLazyRegistry("capabilities", host),
    [GENERATED_TOOLS]: renderTools(host),
    [GENERATED_CONTEXT]: renderLazyRegistry("context", host),
    [GENERATED_WORKFLOW_NODES]: renderLazyRegistry("workflowNodes", host),
    [GENERATED_BUILTIN_SKILLS]: renderLazyRegistry("builtinSkills", host),
    [GENERATED_BUILTIN_SEEDS]: renderLazyRegistry("builtinSeeds", host),
    [GENERATED_TASK_EXECUTORS]: renderKeyedRegistry("taskExecutors", host),
    [GENERATED_SYNC_HANDLERS]: renderKeyedRegistry("syncHandlers", host),
    [GENERATED_HOST_WRITE_COMMANDS]: renderKeyedRegistry("hostWriteCommands", host),
    [GENERATED_PLUGIN_API]: renderKeyedRegistry("pluginApi", host),
    [GENERATED_UI]: `${HEADER("components/<id>/module.ui.ts")}\n\n${renderList("UI_MODULES", ui, "Ui")}\n`,
  }
}
