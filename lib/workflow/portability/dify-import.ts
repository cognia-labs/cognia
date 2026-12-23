/**
 * Dify YAML DSL workflow preflight and import (`preflightDifyDslImport`,
 * `importDifyDsl`).
 *
 * Parses Dify workflow exports, binds the models, tools and knowledge bases
 * they use, translates nodes and edges into a Cognia `VisualWorkflow`, and
 * reports blockers and warnings. A Dify setting is carried over or reported,
 * never dropped silently.
 */

import { parse as parseYaml } from "yaml"

import { getDb } from "@/lib/db/schema"
import { validateWorkflow } from "@/lib/workflow/definition/validate"
import { supportsErrorHandling } from "@/lib/workflow/editor/node-handles"
import { validateNodeParams } from "@/lib/workflow/nodes/validate-params"
import { createAuthoredWorkflow } from "@/lib/workflow/remote/host-writes"
import {
  defaultDifyImportResolver,
  pluginIdentity,
  requestedDatasets,
  requestedModel,
  requestedTool,
  resolveDifyBindings,
  type DifyBindings,
} from "./dify-bindings"
import { difyHttpParams } from "./dify-http-request"
import { createDifyReport, type DifyReport } from "./dify-issues"
import {
  classifierRouteId,
  createDifyReferences,
  difyOutputSchema,
  type DifyReferences,
  type DifyReferenceSite,
  type DifySourceNode,
} from "./dify-references"
import type {
  DifyImportPreflight,
  DifyImportResolver,
  DifyImportWarning,
  DifyModelTarget,
} from "@/types/workflow/dify-import"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowNodeErrorHandling,
} from "@cognia/plugin-contract/types/workflow/visual"

const PROFILE = "dify-1.16" as const
const CURRENT_DSL_VERSION = [0, 7, 0] as const
const SYNTHETIC_START_TYPES = new Set(["iteration-start", "loop-start"])

type JsonRecord = Record<string, unknown>

interface ParsedDifyDsl {
  version: string
  app: JsonRecord
  workflow: JsonRecord
  graph: JsonRecord
  dependencies: JsonRecord[]
}

interface ImportContext {
  references: DifyReferences
  nodes: ReadonlyMap<string, DifySourceNode>
  bindings: DifyBindings
  chatflow: boolean
  report: DifyReport
  /** Nodes with something connected to their fail branch. */
  failBranches: ReadonlySet<string>
  questionRoutes: Map<string, string>
  ifElseIds: Set<string>
}

const asRecord = (value: unknown): JsonRecord | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : undefined

const asRecords = (value: unknown): JsonRecord[] =>
  Array.isArray(value) ? value.map(asRecord).filter((item): item is JsonRecord => !!item) : []

const stringValue = (value: unknown): string => (typeof value === "string" ? value : "")

function parseVersion(value: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

function compareVersion(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

function parseDifyDsl(source: string, report: DifyReport): ParsedDifyDsl | undefined {
  let value: unknown
  try {
    value = parseYaml(source, { uniqueKeys: true })
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n")[0] : String(error)
    report.block("yamlUnreadable", "dsl", { detail })
    return undefined
  }
  const envelope = asRecord(value)
  const app = asRecord(envelope?.app)
  const workflow = asRecord(envelope?.workflow)
  const graph = asRecord(workflow?.graph)
  if (
    !envelope ||
    envelope.kind !== "app" ||
    typeof envelope.version !== "string" ||
    !app ||
    !workflow ||
    !graph ||
    !Array.isArray(graph.nodes) ||
    !Array.isArray(graph.edges)
  ) {
    report.block("notWorkflowApp", "dsl")
    return undefined
  }
  return {
    version: envelope.version,
    app,
    workflow,
    graph,
    dependencies: asRecords(envelope.dependencies),
  }
}

async function sha256(value: string): Promise<string> {
  const result = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return Array.from(new Uint8Array(result), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

function inputSchema(data: JsonRecord): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const variable of asRecords(data.variables)) {
    const id = stringValue(variable.variable)
    if (!id) continue
    const type = stringValue(variable.type)
    properties[id] =
      type === "number"
        ? { type: "number", title: stringValue(variable.label) || id }
        : type === "file"
          ? { type: "string", format: "file-ref", title: stringValue(variable.label) || id }
          : type === "file-list"
            ? {
                type: "array",
                items: { type: "string", format: "file-ref" },
                title: stringValue(variable.label) || id,
              }
            : type === "select"
              ? {
                  type: "string",
                  enum: Array.isArray(variable.options) ? variable.options : [],
                  title: stringValue(variable.label) || id,
                }
              : { type: "string", title: stringValue(variable.label) || id }
    if (variable.required === true) required.push(id)
  }
  return { type: "object", properties, ...(required.length > 0 ? { required } : {}) }
}

function outputValue(
  data: JsonRecord,
  references: DifyReferences,
  site: DifyReferenceSite
): Record<string, unknown> {
  return Object.fromEntries(
    asRecords(data.outputs)
      .map((output) => [
        stringValue(output.variable),
        references.value(output.value_selector, site),
      ])
      .filter(([key]) => key.length > 0)
  )
}

/** A default value as Dify reads it: everything but text is written as JSON. */
function defaultValue(type: string, value: unknown): unknown {
  return typeof value === "string" && type !== "string" ? JSON.parse(value) : value
}

/** Retries come before the error strategy, in Dify as here. */
function errorHandling(
  node: WorkflowNode,
  data: JsonRecord,
  site: DifyReferenceSite,
  { failBranches, references, report }: ImportContext
): WorkflowNodeErrorHandling | undefined {
  const handling: WorkflowNodeErrorHandling = {}
  const retry = asRecord(data.retry_config)
  if (retry?.retry_enabled === true) {
    handling.retry = {
      maxRetries: Math.max(0, Number(retry.max_retries ?? 0)),
      retryIntervalMs: Math.max(0, Number(retry.retry_interval ?? 0)),
      backoff: "fixed",
    }
  }
  const strategy = stringValue(data.error_strategy)
  if (strategy === "fail-branch" && supportsErrorHandling(node.type)) {
    handling.onError = "errorBranch"
    if (!failBranches.has(node.id)) report.warn("failBranchOpen", site.path)
  } else if (strategy === "default-value" && supportsErrorHandling(node.type)) {
    const defaults = new Map<string, unknown>()
    for (const { key, type, value } of asRecords(data.default_value)) {
      try {
        defaults.set(stringValue(key), defaultValue(stringValue(type), value))
      } catch {
        report.block("defaultValueUnsupported", site.path, { field: stringValue(key) })
      }
    }
    handling.onError = "defaultValue"
    handling.defaultValue = references.fallback(node.id, defaults, site)
  } else if (strategy) {
    report.block("errorStrategyUnsupported", site.path, { strategy })
  }
  return Object.keys(handling).length > 0 ? handling : undefined
}

function nodeBase(
  raw: JsonRecord,
  data: JsonRecord,
  type: WorkflowNode["type"],
  typeVersion = 1
): WorkflowNode {
  const position = asRecord(raw.position)
  return {
    id: stringValue(raw.id),
    type,
    typeVersion,
    position: { x: Number(position?.x ?? 0), y: Number(position?.y ?? 0) },
    ...(typeof raw.parentId === "string" ? { parentId: raw.parentId } : {}),
    ...(typeof raw.width === "number" ? { width: raw.width } : {}),
    ...(typeof raw.height === "number" ? { height: raw.height } : {}),
    data: {
      label: stringValue(data.title) || type,
      notes: stringValue(data.desc) || undefined,
      params: {},
      importedFrom: { profile: PROFILE, nodeType: stringValue(data.type) },
    },
  }
}

/** The model that stands in for the node's, or the requested one while it is unresolved. */
function modelForNode(
  data: JsonRecord,
  path: string,
  { bindings, report }: ImportContext
): DifyModelTarget {
  const requested = requestedModel(data)
  if (!requested.provider || !requested.model) {
    report.block("modelUnnamed", path)
    return requested
  }
  const target = bindings.model(requested)
  if (!target) report.block("modelUnresolved", `${path}.model`, { ...requested })
  return target ?? requested
}

const completionParameters = (data: JsonRecord): JsonRecord =>
  Object.fromEntries(
    Object.entries(asRecord(asRecord(data.model)?.completion_params) ?? {}).filter(
      ([, value]) => value !== null && value !== undefined
    )
  )

/** The model parameters `ai.prompt` takes. The others are reported by name. */
function modelParameters(
  data: JsonRecord,
  path: string,
  report: DifyReport
): { temperature?: number; responseFormat?: "json" } {
  const { temperature, response_format: format, ...rest } = completionParameters(data)
  const names = Object.keys(rest)
  const json = format === "json_object"
  if (format !== undefined && format !== "text" && !json) names.push("response_format")
  if (names.length > 0) report.warn("modelParameters", path, { names: names.join(", ") })
  return {
    ...(temperature === undefined ? {} : { temperature: Number(temperature) }),
    ...(json ? { responseFormat: "json" } : {}),
  }
}

/** What a model node reads besides its prompt, none of which Cognia's steps take. */
function reportModelInputs(data: JsonRecord, path: string, report: DifyReport): void {
  if (asRecord(data.memory)) report.warn("memory", path)
  if (asRecord(data.vision)?.enabled === true) report.warn("vision", path)
}

/** `ai.classify` and `ai.extract` choose their own model parameters. */
function reportFixedParameters(data: JsonRecord, path: string, report: DifyReport): void {
  const names = Object.keys(completionParameters(data))
  if (names.length > 0) report.warn("modelParametersFixed", path, { names: names.join(", ") })
}

function mappedCondition(
  value: JsonRecord,
  references: DifyReferences,
  site: DifyReferenceSite
): { left: string; operator: string; right?: string } | undefined {
  const operators: Record<string, string> = {
    is: "eq",
    "is not": "neq",
    "=": "eq",
    "≠": "neq",
    contains: "contains",
    "not contains": "notContains",
    "start with": "startsWith",
    "end with": "endsWith",
    ">": "gt",
    "≥": "gte",
    "<": "lt",
    "≤": "lte",
    empty: "isEmpty",
    "not empty": "isNotEmpty",
  }
  const operator = operators[stringValue(value.comparison_operator)]
  const { left, right } = references.operands(value.variable_selector, value.value, site)
  if (!operator || !left) return undefined
  return {
    left,
    operator,
    ...(operator === "isEmpty" || operator === "isNotEmpty" ? {} : { right }),
  }
}

function humanInputFields(data: JsonRecord): JsonRecord[] {
  return asRecords(data.inputs).flatMap((field) => {
    const id = stringValue(field.output_variable_name)
    if (!id) return []
    const type = stringValue(field.type)
    const common = { id, label: id, required: false }
    if (type === "select") {
      const source = asRecord(field.option_source)
      const options = Array.isArray(source?.value)
        ? source.value.filter((item): item is string => typeof item === "string")
        : []
      return [
        {
          ...common,
          type: "single-select",
          options: options.map((value) => ({ value, label: value })),
        },
      ]
    }
    if (type === "file") {
      return [{ ...common, type: "file", accept: field.allowed_file_extensions }]
    }
    if (type === "file-list") {
      return [
        {
          ...common,
          type: "file-list",
          accept: field.allowed_file_extensions,
          maxFiles: Math.max(1, Number(field.number_limits ?? 1)),
        },
      ]
    }
    return [{ ...common, type: type === "paragraph" ? "long-text" : "short-text" }]
  })
}

function timeoutMs(data: JsonRecord): number {
  const amount = Math.max(1, Number(data.timeout ?? 3))
  const unit = stringValue(data.timeout_unit)
  const multiplier = unit === "minute" ? 60_000 : unit === "hour" ? 3_600_000 : 86_400_000
  return Math.min(30 * 86_400_000, Math.max(60_000, amount * multiplier))
}

/**
 * The type hint `ai.extract` coerces a parameter by. A hint naming the element
 * type of an array would coerce the whole array to it.
 */
function extractedType(parameter: JsonRecord): string {
  const type = stringValue(parameter.type)
  if (type.startsWith("array")) return "array"
  if (type === "bool") return "boolean"
  return type === "number" || type === "boolean" ? type : "string"
}

function describeParameter(parameter: JsonRecord): string {
  const type = stringValue(parameter.type)
  const options = Array.isArray(parameter.options) ? parameter.options : []
  return [
    `${stringValue(parameter.name)}: ${stringValue(parameter.description)}`,
    type.startsWith("array[") ? `Type: ${type}.` : "",
    options.length > 0 ? `One of: ${options.join(", ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ")
}

/** A tool argument: `{ type, value }`, or a bare template in older exports. */
function toolArgument(
  argument: unknown,
  references: DifyReferences,
  site: DifyReferenceSite
): unknown {
  if (typeof argument === "string") return references.template(argument, site)
  const input = asRecord(argument)
  if (input?.type === "variable") return references.value(input.value, site)
  if (input?.type === "constant") return input.value
  return input?.type === "mixed" ? references.template(stringValue(input.value), site) : argument
}

/** The nodes a Dify node becomes; the first one keeps its id. */
function mapNode(raw: JsonRecord, index: number, context: ImportContext): WorkflowNode[] {
  const data = asRecord(raw.data)
  const nodeId = stringValue(raw.id)
  const path = `workflow.graph.nodes[${index}]`
  if (!data || !nodeId) {
    context.report.block("nodeInvalid", path)
    return []
  }
  const parentId = context.nodes.get(nodeId)?.parentId
  const site: DifyReferenceSite = {
    path: `${path}.data`,
    ...(parentId ? { iterationId: parentId } : {}),
  }
  const mapped = translateNode(raw, data, path, site, context)
  const handling = mapped[0] && errorHandling(mapped[0], data, site, context)
  if (handling) mapped[0].data.errorHandling = handling
  return mapped
}

function translateNode(
  raw: JsonRecord,
  data: JsonRecord,
  path: string,
  site: DifyReferenceSite,
  context: ImportContext
): WorkflowNode[] {
  const { bindings, references, report } = context
  const nodeId = stringValue(raw.id)
  const difyType = stringValue(data.type)
  if (difyType === "custom-note") {
    report.warn("noteSkipped", path)
    return []
  }
  if (SYNTHETIC_START_TYPES.has(difyType)) return []

  if (difyType === "start") {
    const node = nodeBase(raw, data, "trigger.manual")
    node.data.params = { inputSchema: inputSchema(data) }
    return [node]
  }
  if (difyType === "end") {
    const node = nodeBase(raw, data, "io.output")
    node.data.params = { value: outputValue(data, references, site) }
    return [node]
  }
  if (difyType === "answer") {
    const node = nodeBase(raw, data, "io.answer")
    node.data.params = { text: references.template(stringValue(data.answer), site) }
    return [node]
  }
  if (difyType === "llm") {
    const model = modelForNode(data, path, context)
    // A completion model has one prompt object instead of a list of messages.
    const completionPrompt = asRecord(data.prompt_template)
    const prompts = completionPrompt
      ? [{ ...completionPrompt, role: "user" }]
      : asRecords(data.prompt_template)
    if (prompts.some((prompt) => prompt.role === "assistant")) {
      report.warn("assistantPrompt", site.path)
    }
    const jinjaVariables = asRecords(asRecord(data.prompt_config)?.jinja2_variables)
    const grounding = asRecord(data.context)
    const contextText =
      grounding?.enabled === true ? references.context(grounding.variable_selector, site) : ""
    const promptText = (isSystem: boolean) =>
      prompts
        .filter((prompt) => (prompt.role === "system") === isSystem)
        .map((prompt) =>
          prompt.edition_type === "jinja2"
            ? references.jinja(stringValue(prompt.jinja2_text), jinjaVariables, site)
            : stringValue(prompt.text)
                .split("{{#context#}}")
                .map((part) => references.template(part, site))
                .join(contextText)
        )
        .filter(Boolean)
        .join("\n\n")
    const systemPrompt = promptText(true)
    const userPrompt = promptText(false)
    // Dify also takes a prompt with system messages only. In a chat it then
    // sends the visitor's message; elsewhere the instructions are the prompt.
    const systemOnly = !userPrompt && !context.chatflow
    const outputSchema = difyOutputSchema(data)
    reportModelInputs(data, site.path, report)
    const node = nodeBase(raw, data, "ai.prompt", 2)
    node.data.params = {
      mode: "explicit",
      ...model,
      systemPrompt: systemOnly ? "" : systemPrompt,
      userPrompt:
        userPrompt || (systemOnly ? systemPrompt : references.text(["sys", "query"], site)),
      ...modelParameters(data, site.path, report),
      ...(outputSchema ? { responseFormat: "json", outputSchema } : {}),
      piiGate: "redact",
    }
    return [node]
  }
  if (difyType === "http-request") {
    const node = nodeBase(raw, data, "io.http")
    node.data.params = difyHttpParams(data, references, site, report)
    return [node]
  }
  if (difyType === "template-transform") {
    const node = nodeBase(raw, data, "data.template")
    node.data.params = {
      template: references.jinja(stringValue(data.template), asRecords(data.variables), site),
    }
    return [node]
  }
  if (difyType === "if-else") {
    const cases = asRecords(data.cases).map((candidate, caseIndex) => {
      const conditions = asRecords(candidate.conditions).flatMap((condition) => {
        const known = report.blockers.length
        const mapped = mappedCondition(condition, references, site)
        if (mapped) return [mapped]
        // An unsupported reference has already been reported as such.
        if (report.blockers.length === known) {
          report.block("conditionUnsupported", `${path}.data.cases[${caseIndex}]`, {
            operator: stringValue(condition.comparison_operator) || "?",
          })
        }
        return []
      })
      const id = stringValue(candidate.case_id) || stringValue(candidate.id) || `case-${caseIndex}`
      return {
        id,
        label: id,
        when: {
          combinator: candidate.logical_operator === "or" ? "any" : "all",
          conditions,
        },
      }
    })
    const node = nodeBase(raw, data, "flow.switch", 2)
    node.data.params = { cases }
    context.ifElseIds.add(nodeId)
    return [node]
  }
  if (difyType === "question-classifier") {
    const model = modelForNode(data, path, context)
    const instruction = references.template(stringValue(data.instruction), site)
    reportModelInputs(data, site.path, report)
    reportFixedParameters(data, site.path, report)
    const classes = asRecords(data.classes)
    const labels = classes.map((item) => stringValue(item.name)).filter(Boolean)
    if (labels.length === 0) report.block("classifierEmpty", `${path}.data.classes`)
    const classify = nodeBase(raw, data, "ai.classify")
    classify.data.params = {
      ...model,
      input: references.text(data.query_variable_selector, site),
      labels,
      labelsRaw: labels.join("\n"),
      ...(instruction ? { hint: instruction } : {}),
      piiGate: "redact",
    }
    const routeId = classifierRouteId(nodeId)
    const route = nodeBase(
      {
        ...raw,
        id: routeId,
        position: {
          x: Number(asRecord(raw.position)?.x ?? 0) + 280,
          y: Number(asRecord(raw.position)?.y ?? 0),
        },
      },
      { title: `${stringValue(data.title) || "Classifier"} routes`, type: "if-else" },
      "flow.switch",
      2
    )
    route.data.params = {
      cases: classes.map((item, classIndex) => ({
        id: stringValue(item.id) || `class-${classIndex}`,
        label: stringValue(item.label) || stringValue(item.name) || `Class ${classIndex + 1}`,
        when: {
          combinator: "all",
          conditions: [
            {
              left: `{{ $node[${JSON.stringify(nodeId)}].label }}`,
              operator: "eq",
              right: stringValue(item.name),
            },
          ],
        },
      })),
    }
    context.questionRoutes.set(nodeId, routeId)
    return [classify, route]
  }
  if (difyType === "parameter-extractor") {
    const model = modelForNode(data, path, context)
    const instruction = references.template(stringValue(data.instruction), site)
    reportModelInputs(data, site.path, report)
    reportFixedParameters(data, site.path, report)
    const parameters = asRecords(data.parameters)
    const schema = Object.fromEntries(
      parameters.map((parameter) => [stringValue(parameter.name), extractedType(parameter)])
    )
    const node = nodeBase(raw, data, "ai.extract")
    node.data.params = {
      ...model,
      input:
        references.text(data.query, site) || references.text(data.query_variable_selector, site),
      schema,
      schemaJson: JSON.stringify(schema, null, 2),
      hint: [instruction, ...parameters.map(describeParameter)].filter(Boolean).join("\n"),
      required: parameters
        .filter((parameter) => parameter.required === true)
        .map((parameter) => stringValue(parameter.name)),
      piiGate: "redact",
    }
    return [node]
  }
  if (difyType === "knowledge-retrieval") {
    const datasetIds = requestedDatasets(data)
    if (datasetIds.length === 0) report.block("knowledgeEmpty", `${path}.data.dataset_ids`)
    const knowledgeBaseIds = datasetIds.flatMap((dataset) => {
      const target = bindings.knowledge(dataset)
      if (!target) report.block("knowledgeUnresolved", `${path}.data.dataset_ids`, { dataset })
      return target ? [target] : []
    })
    const query = references.text(data.query_variable_selector, site)
    if (!query) report.block("knowledgeQuery", `${path}.data.query_variable_selector`)
    const retrievalMode = stringValue(data.retrieval_mode)
    const multiple = asRecord(data.multiple_retrieval_config)
    const metadataMode = stringValue(data.metadata_filtering_mode) || "disabled"
    if (
      metadataMode !== "disabled" ||
      (Array.isArray(data.query_attachment_selector) && data.query_attachment_selector.length > 0)
    ) {
      report.block("knowledgeFilters", path)
    }
    if (
      retrievalMode === "multiple" &&
      (multiple?.reranking_enable === true || multiple?.reranking_model || multiple?.weights)
    ) {
      report.block("knowledgeRerank", `${path}.data.multiple_retrieval_config`)
    }
    if (retrievalMode === "single" && datasetIds.length > 1) report.warn("knowledgeSingle", path)
    // One ranked search over the knowledge bases (ADR-0115 §12): Dify's
    // `top_k` bounds the whole ranking, as it does in Dify.
    const node = nodeBase(raw, data, "retrieval.search")
    node.data.params = {
      query,
      domains: ["kb"],
      // Two Dify knowledge bases may stand for the same one here.
      knowledgeBaseIds: [...new Set(knowledgeBaseIds)],
      topK:
        retrievalMode === "multiple"
          ? Math.min(50, Math.max(1, Math.floor(Number(multiple?.top_k ?? 4)) || 4))
          : 4,
      tokenBudget: 4000,
    }
    if (retrievalMode === "multiple" && typeof multiple?.score_threshold === "number") {
      report.warn("scoreThreshold", `${path}.data.multiple_retrieval_config.score_threshold`)
    }
    return [node]
  }
  if (difyType === "tool") {
    const binding = bindings.tool(data)
    if (!binding) {
      const { providerId, toolName } = requestedTool(data)
      report.block("toolUnresolved", path, { provider: providerId, tool: toolName })
      return []
    }
    const node = nodeBase(
      raw,
      data,
      binding.kind === "plugin" ? "action.plugin.invoke" : "action.mcp.invokeTool"
    )
    const args = Object.fromEntries(
      Object.entries(asRecord(data.tool_parameters) ?? {}).map(([key, value]) => [
        key,
        toolArgument(value, references, site),
      ])
    )
    node.data.params =
      binding.kind === "plugin"
        ? {
            pluginId: binding.pluginId,
            mode: "tool",
            toolName: binding.toolName,
            args,
            piiGate: "redact",
          }
        : { serverId: binding.serverId, toolName: binding.toolName, args, piiGate: "redact" }
    return [node]
  }
  if (difyType === "human-input") {
    const actions = asRecords(data.user_actions)
      .map((action) => ({
        id: stringValue(action.id),
        label: stringValue(action.title),
        tone: action.button_style === "danger" ? "destructive" : "primary",
      }))
      .filter((action) => action.id && action.label)
    if (actions.length === 0) report.block("humanInputEmpty", `${path}.data.user_actions`)
    const node = nodeBase(raw, data, "action.humanInput.request")
    node.data.params = {
      title: stringValue(data.title) || "Human input",
      // `{{#$output.name#}}` marks where Dify draws an input; ours follow the message.
      message: references.template(
        stringValue(data.form_content).replace(/\{\{#\$output\.\w+#\}\}/g, ""),
        site
      ),
      fields: humanInputFields(data),
      actions,
      assignees: [{ kind: "initiator" }],
      completionPolicy: { mode: "any" },
      timeoutMs: timeoutMs(data),
    }
    return [node]
  }
  if (difyType === "iteration") {
    const source = references.value(data.iterator_selector, site)
    if (!source) report.block("iterationSource", `${path}.data.iterator_selector`)
    const errorMode = stringValue(data.error_handle_mode)
    const node = nodeBase(raw, data, "flow.loop", 2)
    node.data.params = {
      mode: "forEach",
      source,
      output: references.value(data.output_selector, { ...site, iterationId: nodeId }),
      iterationConcurrency:
        data.is_parallel === true ? Math.max(1, Number(data.parallel_nums ?? 10)) : 1,
      onItemError:
        errorMode === "continue-on-error"
          ? "continue-with-null"
          : errorMode === "remove-abnormal-output"
            ? "remove-failed"
            : "fail",
    }
    return [node]
  }

  report.block("nodeUnsupported", path, { type: difyType || "?" })
  return []
}

function mapEdges(
  values: JsonRecord[],
  nodeIds: Set<string>,
  syntheticIds: Set<string>,
  context: ImportContext
): WorkflowEdge[] {
  const edges: WorkflowEdge[] = []
  for (const [index, raw] of values.entries()) {
    const originalSource = stringValue(raw.source)
    const target = stringValue(raw.target)
    if (syntheticIds.has(originalSource) || syntheticIds.has(target)) continue
    let sourceHandle =
      typeof raw.sourceHandle === "boolean"
        ? String(raw.sourceHandle)
        : stringValue(raw.sourceHandle)
    const failed = sourceHandle === "fail-branch"
    // A classifier fails in the step that asks the model, not in the one that routes.
    const source =
      (failed ? undefined : context.questionRoutes.get(originalSource)) ?? originalSource
    if (!nodeIds.has(source) || !nodeIds.has(target)) {
      if (
        !context.report.blockers.some(
          (item) => item.code === "unsupported_node" || item.code === "missing_tool"
        )
      ) {
        context.report.block("edgeDangling", `workflow.graph.edges[${index}]`, { source, target })
      }
      continue
    }
    if (failed) sourceHandle = "error"
    const sourceType = context.nodes.get(originalSource)?.type
    if (sourceType === "human-input" && sourceHandle === "__timeout__") sourceHandle = "timeout"
    if (context.ifElseIds.has(originalSource) && sourceHandle === "false") sourceHandle = "default"
    if (sourceHandle === "source") sourceHandle = ""
    edges.push({
      id: stringValue(raw.id) || `dify-edge-${index}`,
      source,
      target,
      ...(sourceHandle ? { sourceHandle } : {}),
    })
  }
  for (const [source, route] of context.questionRoutes) {
    edges.push({ id: `${source}__to_route`, source, target: route })
  }
  return edges
}

async function resolveTopLevelDependencies(
  parsed: ParsedDifyDsl,
  resolver: DifyImportResolver,
  { bindings, report }: ImportContext
): Promise<void> {
  for (const [index, dependency] of parsed.dependencies.entries()) {
    const value = asRecord(dependency.value)
    const uniqueIdentifier =
      stringValue(value?.plugin_unique_identifier) ||
      stringValue(value?.marketplace_plugin_unique_identifier) ||
      stringValue(value?.github_plugin_unique_identifier)
    if (!uniqueIdentifier) {
      report.block("dependencyUnnamed", `dependencies[${index}]`)
      continue
    }
    if (bindings.covers(pluginIdentity(uniqueIdentifier).id)) continue
    const resolved = await resolver.resolvePlugin({
      uniqueIdentifier,
      currentIdentifier: stringValue(dependency.current_identifier) || undefined,
    })
    if (!resolved) {
      report.block("pluginUnresolved", `dependencies[${index}]`, { plugin: uniqueIdentifier })
    }
  }
}

function sourceNodes(rawNodes: JsonRecord[]): Map<string, DifySourceNode> {
  return new Map(
    rawNodes.flatMap((raw): [string, DifySourceNode][] => {
      const id = stringValue(raw.id)
      const data = asRecord(raw.data)
      if (!id || !data) return []
      const parentId = stringValue(raw.parentId) || stringValue(data.iteration_id)
      return [[id, { type: stringValue(data.type), data, ...(parentId ? { parentId } : {}) }]]
    })
  )
}

function importedVariables(workflow: JsonRecord, report: DifyReport): Record<string, string> {
  const variables: Record<string, string> = {}
  for (const [index, variable] of asRecords(workflow.environment_variables).entries()) {
    const name = stringValue(variable.name) || stringValue(variable.variable)
    const value = variable.value
    if (!name) continue
    if (variable.value_type === "secret" && typeof value === "string" && value.length > 0) {
      report.block("secretVariable", `workflow.environment_variables[${index}]`, { name })
      continue
    }
    if (typeof value === "string" || typeof value === "number") variables[name] = String(value)
  }
  return variables
}

/** Names the Dify node each issue concerns, so a reader can find it. */
function withNodeTitles<T extends { path: string; node?: string }>(
  issues: T[],
  rawNodes: JsonRecord[]
): T[] {
  return issues.map((issue) => {
    const index = /^workflow\.graph\.nodes\[(\d+)\]/.exec(issue.path)?.[1]
    const data = index === undefined ? undefined : asRecord(rawNodes[Number(index)]?.data)
    const node = stringValue(data?.title) || stringValue(data?.type)
    return node ? { ...issue, node } : issue
  })
}

export interface DifyImportOptions {
  workflowId?: string
  resolver?: DifyImportResolver
  now?: number
}

export async function preflightDifyDslImport(
  source: string,
  options: DifyImportOptions = {}
): Promise<DifyImportPreflight> {
  const report = createDifyReport()
  const { blockers, warnings } = report
  const parsed = parseDifyDsl(source, report)
  if (!parsed) return { profile: PROFILE, ok: false, bindings: [], blockers, warnings }

  const version = parseVersion(parsed.version)
  if (!version || version[0] !== 0 || compareVersion(version, CURRENT_DSL_VERSION) > 0) {
    report.block("versionUnsupported", "version", { version: parsed.version })
  } else if (compareVersion(version, CURRENT_DSL_VERSION) < 0) {
    report.warn("olderVersion", "version", { version: parsed.version })
  }

  const rawNodes = asRecords(parsed.graph.nodes)
  const rawEdges = asRecords(parsed.graph.edges)
  const resolver = options.resolver ?? defaultDifyImportResolver
  const appMode =
    parsed.app.mode === "advanced-chat" || parsed.app.mode === "chatflow" ? "chatflow" : "workflow"
  const chatflow = appMode === "chatflow"
  const variables = importedVariables(parsed.workflow, report)
  const nodes = sourceNodes(rawNodes)
  const bindings = await resolveDifyBindings(nodes, resolver)
  const toolKinds = new Map(
    [...nodes].flatMap(([id, node]) => {
      const binding = node.type === "tool" ? bindings.tool(node.data) : undefined
      return binding ? [[id, binding.kind] as const] : []
    })
  )
  const context: ImportContext = {
    references: createDifyReferences({
      nodes,
      toolKinds,
      variables: new Set(Object.keys(variables)),
      chatflow,
      report,
    }),
    nodes,
    bindings,
    chatflow,
    report,
    failBranches: new Set(
      rawEdges
        .filter((edge) => edge.sourceHandle === "fail-branch")
        .map((edge) => stringValue(edge.source))
    ),
    questionRoutes: new Map(),
    ifElseIds: new Set(),
  }
  await resolveTopLevelDependencies(parsed, resolver, context)
  /** Where each imported node comes from. */
  const paths = new Map<WorkflowNode, string>()
  for (const [index, raw] of rawNodes.entries()) {
    for (const node of mapNode(raw, index, context)) {
      paths.set(node, `workflow.graph.nodes[${index}].data`)
    }
  }
  const mappedNodes = [...paths.keys()]
  const syntheticIds = new Set(
    rawNodes
      .filter((node) => SYNTHETIC_START_TYPES.has(stringValue(asRecord(node.data)?.type)))
      .map((node) => stringValue(node.id))
  )
  const nodeIds = new Set(mappedNodes.map((node) => node.id))
  const edges = mapEdges(rawEdges, nodeIds, syntheticIds, context)
  const workflowId = options.workflowId ?? `wf_dify_${(await sha256(source)).slice(0, 24)}`
  const now = options.now ?? Date.now()
  const start = [...nodes.values()].find((node) => node.type === "start")
  const settings = structuredClone(DEFAULT_WORKFLOW_SETTINGS)
  const workflow: VisualWorkflow = {
    id: workflowId,
    schemaVersion: 2,
    name: stringValue(parsed.app.name) || "Imported Dify workflow",
    description: stringValue(parsed.app.description) || undefined,
    icon: stringValue(parsed.app.icon) || undefined,
    tags: ["dify-1.16", appMode],
    createdAt: now,
    updatedAt: now,
    nodes: mappedNodes,
    edges,
    // Dify runs a step once unless its own retry is on.
    settings: { ...settings, retryDefaults: { ...settings.retryDefaults, attempts: 1 } },
    variables,
    interface: { inputSchema: inputSchema(start?.data ?? {}) },
  }
  if (await getDb().workflows.get(workflowId)) {
    report.block("workflowExists", "workflow.id", { id: workflowId })
  }
  if (blockers.length === 0) {
    for (const [node, path] of paths) {
      const { summary } = validateNodeParams(node.type, node.data.params)
      if (summary.length > 0) report.block("paramsInvalid", path, { detail: summary.join("; ") })
    }
    const validation = validateWorkflow(workflow)
    if (!validation.ok) {
      report.block("graphInvalid", "workflow.graph", { detail: validation.errors.join("; ") })
    }
  }
  return {
    profile: PROFILE,
    ok: blockers.length === 0,
    workflow,
    appMode,
    bindings: bindings.list,
    blockers: withNodeTitles(blockers, rawNodes),
    warnings: withNodeTitles(warnings, rawNodes),
  }
}

export async function importDifyDsl(
  source: string,
  options: DifyImportOptions & { folderId?: string } = {}
): Promise<{
  workflowId: string
  appMode: "workflow" | "chatflow"
  warnings: DifyImportWarning[]
}> {
  const preflight = await preflightDifyDslImport(source, options)
  if (!preflight.ok || !preflight.workflow || !preflight.appMode) {
    throw new Error(
      `Dify DSL preflight failed: ${preflight.blockers.map((item) => item.message).join("; ")}`
    )
  }
  const { id, ...draft } = preflight.workflow
  const { folderId } = options
  await createAuthoredWorkflow({ ...draft, ...(folderId ? { folderId } : {}) }, { id })
  return { workflowId: id, appMode: preflight.appMode, warnings: preflight.warnings }
}
