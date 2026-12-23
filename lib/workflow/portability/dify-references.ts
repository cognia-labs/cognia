/**
 * Translates Dify variable references into Cognia workflow expressions.
 *
 * A Dify reference (`["llm", "text"]`, written `{{#llm.text#}}` inside text)
 * names an output field of the Dify node. The Cognia node it is imported as
 * returns other names, so a field is translated by the type of the node it
 * points at. The Dify names are those of Dify 1.16 (graphon 0.6.0).
 *
 * A reference with no counterpart is a blocker: it would resolve to nothing
 * and the run would still report success. One whose counterpart holds
 * something slightly different is translated with a warning.
 */

import type { DifyToolBinding } from "@/types/workflow/dify-import"
import type { DifyReport, DifyWarningReason } from "./dify-issues"

type JsonRecord = Record<string, unknown>

export interface DifySourceNode {
  type: string
  data: JsonRecord
  /** The iteration the node sits in. */
  parentId?: string
}

export interface DifyReferenceScope {
  /** Every node of the Dify graph, keyed by id. */
  nodes: ReadonlyMap<string, DifySourceNode>
  /** What each resolved tool node is bound to. */
  toolKinds: ReadonlyMap<string, DifyToolBinding["kind"]>
  /** Environment variables carried over to `$vars`. */
  variables: ReadonlySet<string>
  chatflow: boolean
  report: DifyReport
}

/** Where a reference is read. */
export interface DifyReferenceSite {
  path: string
  /** The iteration whose `item` and `index` are in scope there. */
  iterationId?: string
}

interface Target {
  /** The expression, without its braces. */
  path: string
  /**
   * `always`: Cognia returns text too. `dify`: text in Dify, but Cognia may
   * return something else, such as a parsed JSON body. Otherwise not text.
   */
  text?: "always" | "dify"
  /** Set when Dify writes 1 / 0 and Cognia true / false. */
  boolean?: true
  /** The warning that says how the counterpart differs. */
  differs?: DifyWarningReason
}

interface Field extends Omit<Target, "path"> {
  to: readonly (string | number)[]
}

/**
 * Output fields that map one to one, by Dify node type. A sub-field is written
 * `usage.total_tokens`. Types missing here cannot be imported at all, and
 * their node is already reported.
 */
const FIELDS: Record<string, Record<string, Field>> = {
  start: {},
  tool: {},
  answer: {},
  end: {},
  "if-else": {},
  llm: {
    text: { to: ["completion"], text: "always" },
    usage: { to: ["usage"], differs: "usageDiffers" },
    "usage.prompt_tokens": { to: ["usage", "inputTokens"] },
    "usage.completion_tokens": { to: ["usage", "outputTokens"] },
    "usage.total_tokens": { to: ["usage", "totalTokens"] },
  },
  "knowledge-retrieval": {
    result: { to: ["hits"], differs: "hitsDiffer" },
  },
  "question-classifier": {
    class_name: { to: ["label"], text: "always" },
  },
  "http-request": {
    body: { to: ["body"], text: "dify" },
    status_code: { to: ["status"] },
    headers: { to: ["headers"] },
  },
  "template-transform": {
    output: { to: ["rendered"], text: "always" },
  },
  "parameter-extractor": {
    __is_success: { to: ["valid"], boolean: true },
    __reason: { to: ["parseError"], differs: "extractReasonDiffers" },
  },
  "human-input": {
    __action_id: { to: ["actionId"], text: "always" },
  },
  iteration: {
    output: { to: ["items"] },
  },
}

/** What a node on its fail branch holds instead of its own outputs. */
const ERROR_FIELDS: Record<string, Field> = {
  error_message: { to: ["error"], text: "always", differs: "errorTextDiffers" },
  error_type: { to: ["errorType"], text: "always", differs: "errorTextDiffers" },
}

const TEXT_INPUTS = new Set(["text-input", "paragraph", "select"])

const REFERENCE = /\{\{#([A-Za-z0-9_-]+)((?:\.[A-Za-z0-9_-]+)+)#\}\}/g
const ONE_REFERENCE = /^\{\{#[^{}]+#\}\}$/
const JINJA_VARIABLE = /\{\{\s*([A-Za-z_]\w*)((?:\.[A-Za-z_]\w*)*)\s*\}\}/g
const ONE_JINJA_VARIABLE = /^\{\{[^{}]+\}\}$/

const asRecord = (value: unknown): JsonRecord | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : undefined

const recordNamed = (list: unknown, key: string, name: string): JsonRecord | undefined =>
  Array.isArray(list) ? list.map(asRecord).find((item) => item?.[key] === name) : undefined

const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined

const access = (root: string, path: readonly (string | number)[]): string =>
  path.reduce<string>((expression, part) => `${expression}[${JSON.stringify(part)}]`, root)

const outputOf = (nodeId: string, path: readonly (string | number)[]): string =>
  access(`$node[${JSON.stringify(nodeId)}]`, path)

const isEmpty = (value: unknown): boolean =>
  !value || (typeof value === "object" && Object.keys(value).length === 0)

const lowerCaseKeys = (value: unknown): unknown =>
  asRecord(value)
    ? Object.fromEntries(Object.entries(value!).map(([key, item]) => [key.toLowerCase(), item]))
    : value

const isSelector = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length >= 2 && value.every((part) => typeof part === "string")

/** The switch that routes a classifier's classes; its cases carry the class ids and labels. */
export const classifierRouteId = (nodeId: string): string => `${nodeId}__route`

/** The JSON schema an LLM node's structured output follows, when it is on. */
export function difyOutputSchema(data: JsonRecord): JsonRecord | undefined {
  return data.structured_output_enabled === true
    ? asRecord(asRecord(data.structured_output)?.schema)
    : undefined
}

export function createDifyReferences(scope: DifyReferenceScope) {
  const pointsAtHits = (selector: unknown): selector is string[] =>
    isSelector(selector) &&
    selector.length === 2 &&
    scope.nodes.get(selector[0])?.type === "knowledge-retrieval" &&
    selector[1] === "result"

  function itemTarget(source: DifySourceNode, rest: string[]): Target | undefined {
    if (rest.length === 0 || !pointsAtHits(source.data.iterator_selector)) {
      return { path: access("$item", rest) }
    }
    const field = rest.join(".")
    if (field === "content" || field === "title")
      return { path: access("$item", rest), text: "always" }
    return field === "metadata.score" ? { path: access("$item", ["score"]) } : undefined
  }

  function toolTarget(nodeId: string, [field, ...rest]: string[]): Target | undefined {
    if (field === "files") return undefined
    if (scope.toolKinds.get(nodeId) === "mcp") {
      if (field === "text") {
        return {
          path: outputOf(nodeId, ["content", 0, "text"]),
          text: "always",
          differs: "mcpTextDiffers",
        }
      }
      const path = field === "json" ? rest : [field, ...rest]
      return {
        path: outputOf(nodeId, ["structuredContent", ...path]),
        differs: "toolResultDiffers",
      }
    }
    const whole = field === "text" || field === "json"
    return {
      path: outputOf(nodeId, ["data", ...(whole ? rest : [field, ...rest])]),
      ...(field === "text" ? { text: "dify" as const } : {}),
      differs: "toolResultDiffers",
    }
  }

  /** Fields whose names come from the node's own settings. */
  function configuredTarget(
    nodeId: string,
    source: DifySourceNode,
    path: string[],
    site: DifyReferenceSite
  ): Target | undefined {
    const [field, ...rest] = path
    const { data } = source
    switch (source.type) {
      case "start": {
        const type = String(recordNamed(data.variables, "variable", field)?.type ?? "")
        // Files arrive as a reference string, so their attributes are not there to read.
        if (!type || (rest.length > 0 && type.startsWith("file"))) return undefined
        return {
          path: access("$trigger.payload", path),
          ...(TEXT_INPUTS.has(type) ? { text: "always" as const } : {}),
        }
      }
      case "llm":
        return field === "structured_output" && difyOutputSchema(data)
          ? { path: outputOf(nodeId, ["structured", ...rest]) }
          : undefined
      case "question-classifier": {
        const route = classifierRouteId(nodeId)
        if (field === "class_id") return { path: outputOf(route, ["decision"]), text: "always" }
        return field === "class_label"
          ? { path: outputOf(route, ["matchedLabel"]), text: "always" }
          : undefined
      }
      case "http-request":
        // Header names arrive in lower case.
        return field === "headers" && rest.length === 1
          ? { path: outputOf(nodeId, ["headers", rest[0].toLowerCase()]), text: "always" }
          : undefined
      case "parameter-extractor":
        return recordNamed(data.parameters, "name", field)
          ? { path: outputOf(nodeId, ["extracted", ...path]) }
          : undefined
      case "human-input":
        return recordNamed(data.inputs, "output_variable_name", field)
          ? { path: outputOf(nodeId, ["values", ...path]) }
          : undefined
      case "tool":
        return toolTarget(nodeId, path)
      case "iteration":
        // Inside a nested iteration `$item` is the inner one's.
        if (site.iterationId !== nodeId) return undefined
        if (field === "item") return itemTarget(source, rest)
        return field === "index" && rest.length === 0 ? { path: "$loop.index" } : undefined
      default:
        return undefined
    }
  }

  function systemTarget(field: string): Target | undefined {
    if (field === "workflow_id") return { path: "$trigger.workflowId", text: "always" }
    // What a published chat app passes to each run (`sendChatflowMessage`).
    if (!scope.chatflow) return undefined
    if (field === "query") return { path: "$trigger.payload.message.text", text: "always" }
    return field === "conversation_id"
      ? { path: "$trigger.payload.conversation.id", text: "always" }
      : undefined
  }

  function find(selector: string[], site: DifyReferenceSite): Target | undefined {
    const [nodeId, ...path] = selector
    const source = scope.nodes.get(nodeId)
    if (source) {
      const name = path.join(".")
      const field =
        own(own(FIELDS, source.type) ?? {}, name) ??
        (source.data.error_strategy === "fail-branch" ? own(ERROR_FIELDS, name) : undefined)
      if (!field) return configuredTarget(nodeId, source, path, site)
      const { to, ...rest } = field
      return { path: outputOf(nodeId, to), ...rest }
    }
    if (nodeId === "sys") return systemTarget(path.join("."))
    return nodeId === "env" && path.length === 1 && scope.variables.has(path[0])
      ? { path: access("$vars", path), text: "always" }
      : undefined
  }

  function resolve(selector: unknown, site: DifyReferenceSite): Target | undefined {
    if (!isSelector(selector)) return undefined
    const source = scope.nodes.get(selector[0])
    if (source && !own(FIELDS, source.type)) return undefined
    const target = find(selector, site)
    const name = selector.join(".")
    if (!target) {
      scope.report.block("referenceUnsupported", site.path, { reference: name })
    } else if (target.differs) {
      scope.report.warn(target.differs, site.path, { reference: name })
    }
    return target
  }

  /**
   * A string that is one expression resolves to the value itself, not to text.
   * A second, empty segment makes the engine join them into text.
   */
  const asText = ({ path, text }: Target): string =>
    text === "always" ? `{{ ${path} }}` : `{{ ${path} }}{{}}`

  /** The referenced value, with its type. */
  function value(selector: unknown, site: DifyReferenceSite): string {
    const target = resolve(selector, site)
    if (!target) return ""
    return target.text === "dify" ? asText(target) : `{{ ${target.path} }}`
  }

  /** The referenced value as text, for a setting that has to be text. */
  function text(selector: unknown, site: DifyReferenceSite): string {
    const target = resolve(selector, site)
    return target ? asText(target) : ""
  }

  /** `source` with its `{{#node.field#}}` references translated. */
  function template(source: string, site: DifyReferenceSite): string {
    const whole = ONE_REFERENCE.test(source)
    const translated = source.replace(REFERENCE, (_match, nodeId: string, tail: string) => {
      const target = resolve([nodeId, ...tail.slice(1).split(".")], site)
      if (!target) return ""
      return whole ? asText(target) : `{{ ${target.path} }}`
    })
    for (const [left] of translated.matchAll(/\{\{#[^{}]*#\}\}/g)) {
      scope.report.block("referenceUnsupported", site.path, { reference: left.slice(3, -3) })
    }
    return translated
  }

  /** A Jinja template, given the selectors its variables stand for. */
  function jinja(source: string, variables: JsonRecord[], site: DifyReferenceSite): string {
    const whole = ONE_JINJA_VARIABLE.test(source)
    const selectorOf = (name: string) =>
      recordNamed(variables, "variable", name)?.value_selector as string[] | undefined
    const unread = source.replace(JINJA_VARIABLE, (match, name: string) =>
      isSelector(selectorOf(name)) ? "" : match
    )
    if (/\{\{|\{%|\{#/.test(unread)) {
      scope.report.block("jinjaUnsupported", site.path)
      return source
    }
    return source.replace(JINJA_VARIABLE, (_match, name: string, tail: string) => {
      const target = resolve([...selectorOf(name)!, ...tail.split(".").slice(1)], site)
      if (!target) return ""
      return whole ? asText(target) : `{{ ${target.path} }}`
    })
  }

  /** The text an LLM node's `{{#context#}}` stands for. */
  function context(selector: unknown, site: DifyReferenceSite): string {
    return pointsAtHits(selector)
      ? `{{ ${outputOf(selector[0], ["context"])} }}`
      : text(selector, site)
  }

  /** The two sides of a condition; the right one may hold references too. */
  function operands(
    selector: unknown,
    right: unknown,
    site: DifyReferenceSite
  ): { left: string; right: string } {
    const target = isSelector(selector) ? find(selector, site) : undefined
    const left = value(selector, site)
    if (typeof right !== "string") return { left, right: JSON.stringify(right) }
    if (target?.boolean && /^[01]$/.test(right)) return { left, right: String(right === "1") }
    return { left, right: template(right, site) }
  }

  /**
   * What a step returns when it fails and Dify falls back to default values:
   * those values, under the names Cognia's references read them by.
   */
  function fallback(
    nodeId: string,
    defaults: ReadonlyMap<string, unknown>,
    site: DifyReferenceSite
  ): Record<string, unknown> {
    const type = scope.nodes.get(nodeId)?.type ?? ""
    const text = defaults.get("text")
    const json = defaults.get("json")
    if (type === "tool") {
      if (scope.toolKinds.get(nodeId) === "mcp") {
        return { content: [{ type: "text", text: text ?? "" }], structuredContent: json ?? null }
      }
      if (text && !isEmpty(json)) scope.report.block("defaultValueConflict", site.path)
      scope.report.warn("defaultValueShared", site.path)
      return { data: text || (json ?? "") }
    }
    const output: Record<string, unknown> = {}
    for (const [key, value] of defaults) {
      const to = own(own(FIELDS, type) ?? {}, key)?.to
      if (to?.length === 1) {
        output[to[0]] = key === "headers" ? lowerCaseKeys(value) : value
      } else if (key === "structured_output") {
        output.structured = value
      } else {
        scope.report.block("defaultValueUnsupported", site.path, { field: key })
      }
    }
    return output
  }

  return { value, text, template, jinja, context, operands, fallback }
}

export type DifyReferences = ReturnType<typeof createDifyReferences>
