/**
 * Everything the Dify importer can report, with its English text.
 *
 * The UI translates an issue by its `reason`
 * (`workflows.library.difyImport.issues.<reason>`); `message` is the same
 * English text for errors and logs. `dify-issues.test.ts` keeps the two equal.
 */

import type {
  DifyImportBlockerCode,
  DifyImportIssue,
  DifyImportWarning,
} from "@/types/workflow/dify-import"

export const DIFY_BLOCKERS = {
  yamlUnreadable: { code: "invalid_yaml", text: "The file is not valid YAML: {detail}" },
  notWorkflowApp: {
    code: "invalid_envelope",
    text: "The file is not a Dify workflow or chatflow export",
  },
  versionUnsupported: {
    code: "unsupported_version",
    text: "Dify DSL {version} is newer than the supported 0.7.0",
  },
  workflowExists: { code: "workflow_conflict", text: "Workflow {id} already exists" },
  graphInvalid: { code: "invalid_graph", text: "The imported workflow is not valid: {detail}" },
  edgeDangling: {
    code: "invalid_graph",
    text: "An edge connects a step that is not in the file: {source} -> {target}",
  },
  nodeInvalid: { code: "invalid_node", text: "A step has no id or no settings" },
  nodeUnsupported: {
    code: "unsupported_node",
    text: "Dify node type {type} has no counterpart in Cognia",
  },
  paramsInvalid: {
    code: "invalid_node",
    text: "Cognia does not accept these settings: {detail}",
  },
  dependencyUnnamed: { code: "invalid_envelope", text: "A plugin dependency has no identifier" },
  pluginUnresolved: { code: "missing_plugin", text: "Plugin {plugin} is not installed" },
  secretVariable: {
    code: "secret_value_present",
    text: "Secret environment variable {name} has a value in the file. Export without secrets",
  },
  referenceUnsupported: {
    code: "unsupported_reference",
    text: "Dify reference {reference} has no counterpart in Cognia",
  },
  jinjaUnsupported: {
    code: "unsupported_reference",
    text: "Only plain variables of a Jinja template can be imported, not filters, loops or conditions",
  },
  modelUnnamed: { code: "invalid_node", text: "No model is chosen in Dify" },
  modelUnresolved: { code: "missing_model", text: "Model {provider}/{model} is not installed" },
  conditionUnsupported: {
    code: "invalid_node",
    text: "Condition {operator} has no counterpart in Cognia",
  },
  classifierEmpty: { code: "invalid_node", text: "The classifier has no classes" },
  knowledgeEmpty: { code: "invalid_node", text: "No knowledge base is chosen in Dify" },
  knowledgeUnresolved: {
    code: "missing_knowledge",
    text: "Knowledge base {dataset} is not available",
  },
  knowledgeQuery: { code: "invalid_node", text: "The knowledge search has no query" },
  knowledgeFilters: {
    code: "unsupported_node",
    text: "Attachments and metadata filters of a knowledge search have no counterpart in Cognia",
  },
  knowledgeRerank: {
    code: "unsupported_node",
    text: "Reranking of a knowledge search has no counterpart in Cognia",
  },
  toolUnresolved: { code: "missing_tool", text: "Tool {provider}/{tool} is not available" },
  humanInputEmpty: { code: "invalid_node", text: "The human input step has no action" },
  iterationSource: { code: "invalid_node", text: "The iteration has no list to go through" },
  errorStrategyUnsupported: {
    code: "unsupported_setting",
    text: "Error handling {strategy} has no counterpart on this step",
  },
  defaultValueConflict: {
    code: "unsupported_setting",
    text: "The default values of text and json differ, and Cognia returns a single result for a plugin tool",
  },
  defaultValueUnsupported: {
    code: "unsupported_setting",
    text: "The default value of {field} has no counterpart in Cognia",
  },
  httpMethod: {
    code: "unsupported_setting",
    text: "HTTP method {method} has no counterpart in Cognia",
  },
  httpSecret: {
    code: "secret_value_present",
    text: "The request holds a key or personal data that Cognia removes before sending it. In Dify, move a key to the authorization of the request",
  },
  httpBody: {
    code: "unsupported_setting",
    text: "Request body type {type} has no counterpart in Cognia",
  },
  httpHeaderName: {
    code: "unsupported_setting",
    text: "Header names cannot be filled in from a reference in Cognia",
  },
} as const satisfies Record<string, { code: DifyImportBlockerCode; text: string }>

export const DIFY_WARNINGS = {
  olderVersion: {
    code: "older_dsl_version",
    text: "Dify DSL {version} is older than 0.7.0 and is read as 0.7.0",
  },
  noteSkipped: { code: "feature_not_ported", text: "Notes on the canvas are not imported" },
  scoreThreshold: {
    code: "feature_not_ported",
    text: "The score threshold is not imported: Cognia scores results on another scale. The number of results is kept",
  },
  knowledgeSingle: {
    code: "feature_not_ported",
    text: "In Dify a model picks one knowledge base for each query. Cognia searches all of them",
  },
  usageDiffers: {
    code: "reference_differs",
    text: "{reference} is imported with other names: inputTokens, outputTokens and totalTokens",
  },
  hitsDiffer: {
    code: "reference_differs",
    text: "{reference} is imported, but each result has only content, title and score",
  },
  extractReasonDiffers: {
    code: "reference_differs",
    text: "{reference} is only set when the model's reply cannot be read, not when a parameter is missing",
  },
  toolResultDiffers: {
    code: "reference_differs",
    text: "{reference} holds what the chosen Cognia tool returns, which may be shaped differently",
  },
  mcpTextDiffers: {
    code: "reference_differs",
    text: "{reference} is the first text block the MCP tool returns",
  },
  errorTextDiffers: {
    code: "reference_differs",
    text: "{reference} holds Cognia's own error names and wording, which differ from Dify's",
  },
  failBranchOpen: {
    code: "feature_not_ported",
    text: "Nothing is connected to the fail branch. Dify ends the branch there, Cognia fails the run",
  },
  defaultValueShared: {
    code: "feature_not_ported",
    text: "Cognia returns a single result for a plugin tool, so the default values of text and json are read as one",
  },
  modelParameters: {
    code: "feature_not_ported",
    text: "Model parameters without a counterpart are not imported: {names}",
  },
  modelParametersFixed: {
    code: "feature_not_ported",
    text: "Cognia always runs this step at temperature 0. Not imported: {names}",
  },
  assistantPrompt: {
    code: "feature_not_ported",
    text: "Assistant messages of the prompt are sent as part of the user message",
  },
  memory: {
    code: "feature_not_ported",
    text: "The conversation memory is not imported: the model does not see earlier messages",
  },
  vision: {
    code: "feature_not_ported",
    text: "Vision is not imported: the model does not receive the files",
  },
  httpStatus: {
    code: "feature_not_ported",
    text: "A response outside 200-299 fails this step in Cognia. Dify passes it on",
  },
  httpEncoding: {
    code: "feature_not_ported",
    text: "References in the query parameters or form fields are filled in as they are. Characters such as & and # are not encoded",
  },
  httpJson: {
    code: "feature_not_ported",
    text: "Dify repairs a JSON body that is not valid, for example when a filled-in value has quotes or line breaks. Cognia sends it as it is",
  },
  httpBodyUnsent: {
    code: "feature_not_ported",
    text: "The request body is not sent with {method}",
  },
  httpKeyNotImported: {
    code: "feature_not_ported",
    text: "The API key of this request is not imported. Enter it in the step before the first run",
  },
  httpCredential: {
    code: "feature_not_ported",
    text: "Cognia removes keys from HTTP requests, so header {name} may arrive without its value",
  },
  httpTimeout: { code: "feature_not_ported", text: "The request timeouts are not imported" },
  httpCertificate: {
    code: "feature_not_ported",
    text: "Cognia always checks the server's certificate",
  },
} as const satisfies Record<string, { code: DifyImportWarning["code"]; text: string }>

export type DifyBlockerReason = keyof typeof DIFY_BLOCKERS
export type DifyWarningReason = keyof typeof DIFY_WARNINGS
export type DifyIssueValues = Record<string, string>

const fill = (text: string, values: DifyIssueValues): string =>
  text.replace(/\{(\w+)\}/g, (placeholder, name: string) => values[name] ?? placeholder)

/** Collects what an import cannot carry over; the same problem at one place counts once. */
export function createDifyReport() {
  const blockers: DifyImportIssue[] = []
  const warnings: DifyImportWarning[] = []

  function add<T extends { path: string; message: string }>(list: T[], issue: T): void {
    if (!list.some((item) => item.path === issue.path && item.message === issue.message)) {
      list.push(issue)
    }
  }

  return {
    blockers,
    warnings,
    block(reason: DifyBlockerReason, path: string, values: DifyIssueValues = {}): void {
      const { code, text } = DIFY_BLOCKERS[reason]
      add(blockers, { code, reason, path, message: fill(text, values), values })
    },
    warn(reason: DifyWarningReason, path: string, values: DifyIssueValues = {}): void {
      const { code, text } = DIFY_WARNINGS[reason]
      add(warnings, { code, reason, path, message: fill(text, values), values })
    },
  }
}

export type DifyReport = ReturnType<typeof createDifyReport>
