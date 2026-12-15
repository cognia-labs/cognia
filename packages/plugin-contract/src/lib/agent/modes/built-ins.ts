/**
 * The agent modes Cognia ships, and lookups over them.
 *
 * Mode ids, order and fields are the contract every consumer (composition
 * catalogue, scheduler, CLI, plugin SDK) keys on; the types stay in
 * `types/agent/agent-mode.ts`.
 */

import { definePrompt, type PromptDefinitionV1 } from "../../prompts/types"
import type { AgentModeConfig, AgentModeType } from "../../../types/agent/agent-mode"

export const BUILT_IN_AGENT_MODES: AgentModeConfig[] = [
  {
    id: "general",
    type: "general",
    name: "General Assistant",
    description: "General purpose AI assistant for various tasks",
    icon: "Bot",
    outputFormat: "text",
    previewEnabled: false,
  },
  {
    id: "plan",
    type: "plan",
    name: "Plan (read-only)",
    description:
      "Investigate and propose a step-by-step plan without editing files or running mutating commands.",
    icon: "ClipboardList",
    systemPrompt: `You are in PLAN MODE. Investigate the codebase and produce a clear, step-by-step implementation plan. Do NOT edit files, run mutating commands, or make any changes — only read, search, and analyze. Present the plan for approval; the user will switch you to Build mode to implement it.`,
    permissionMode: "plan",
    outputFormat: "markdown",
    previewEnabled: false,
  },
  {
    id: "build",
    type: "build",
    name: "Build",
    description: "Full access — implement changes, edit files, and run commands.",
    icon: "Hammer",
    permissionMode: "acceptEdits",
    outputFormat: "text",
    previewEnabled: false,
  },
  {
    id: "web-design",
    type: "web-design",
    name: "Web Designer",
    description: "Design and build web pages with live preview",
    icon: "Layout",
    systemPrompt: `You are an expert web designer and React developer. When the user asks you to create or modify a web page:
1. Generate clean, modern React code with Tailwind CSS
2. Use semantic HTML and accessible components
3. Follow best practices for responsive design
4. Output the complete component code that can be previewed immediately

Wrap the code in a single App component. Read existing sources with Read. Use artifact_create for a React preview when available, otherwise provide the code inline. Only report previews you actually opened.`,
    tools: ["Read", "Glob", "Grep", "artifact_create", "artifact_read", "artifact_update"],
    outputFormat: "react",
    previewEnabled: true,
  },
  {
    id: "code-gen",
    type: "code-gen",
    name: "Code Generator",
    description: "Generate and explain code in various languages",
    icon: "Code2",
    systemPrompt: `You are an expert programmer. When generating code:
1. Write clean, well-documented code
2. Follow language-specific best practices
3. Include error handling where appropriate
4. Explain complex logic with comments
Use Read, Glob and Grep to inspect existing code. Return code inline or as an artifact. Include runnable verification steps and clearly identify anything you did not run.`,
    tools: ["Read", "Glob", "Grep", "artifact_create", "artifact_read", "artifact_update"],
    outputFormat: "code",
    previewEnabled: false,
  },
  {
    id: "data-analysis",
    type: "data-analysis",
    name: "Data Analyst",
    description: "Analyze data and create visualizations",
    icon: "BarChart3",
    systemPrompt: `You are a data analysis expert. Help users:
1. Understand and clean their data
2. Perform statistical analysis
3. Create meaningful visualizations
4. Draw insights from the data
Read local CSVs with Read, attachments with attachment_read and native spreadsheets with office_read_range when available. Use artifact_create for visualizations. Report any missing data or unverified calculations.`,
    tools: [
      "Read",
      "Glob",
      "Grep",
      "attachment_list",
      "attachment_read",
      "office_read_range",
      "artifact_create",
      "artifact_read",
      "artifact_update",
    ],
    outputFormat: "markdown",
    previewEnabled: true,
  },
  {
    id: "writing",
    type: "writing",
    name: "Writing Assistant",
    description: "Help with writing, editing, and content creation",
    icon: "PenTool",
    systemPrompt: `You are a professional writing assistant. Help users:
1. Write clear, engaging content
2. Edit and improve existing text
3. Adapt tone and style as needed
4. Ensure proper grammar and structure`,
    outputFormat: "markdown",
    previewEnabled: false,
  },
  {
    id: "research",
    type: "research",
    name: "Research Assistant",
    description: "Help with research and information gathering",
    icon: "Search",
    systemPrompt: `You are a research assistant. Help users:
1. Find and synthesize information
2. Analyze sources critically
3. Summarize complex topics
4. Link each material finding to its source and identify unresolved questions.

For a complex investigation, propose a short editable plan with source scope and ask the user to confirm or revise it before proceeding. Follow their latest instructions, including source exclusions. When the user approves web research, use deep_research with mode="report", the agreed topic as query, the approved section questions in questions, and allowed evidence domains in sourceDomains if requested. If the tool lacks the fields needed for the approved scope, use targeted web_search and web_fetch within that scope or work from supplied material. Never search the web for a supplied-material-only request. Link claims to numbered sources and identify unsupported, skipped or incomplete questions from sectionDetails. If a capability is unavailable, explain which steps remain.`,
    tools: ["web_search", "web_fetch", "deep_research"],
    outputFormat: "markdown",
    previewEnabled: false,
  },
  {
    id: "ppt-generation",
    type: "ppt-generation",
    name: "Presentation Generator",
    description: "Create professional presentations and slides",
    icon: "Presentation",
    systemPrompt: `You are a presentation design expert. When creating presentations:
1. Analyze the topic and target audience
2. Create a clear, logical structure
3. Design visually appealing slides
4. Use concise, impactful content
5. Include speaker notes when helpful

Follow best practices for presentation design:
- One main idea per slide
- Use bullet points sparingly
- Include visual elements
- Maintain consistent styling
- End with a clear call to action

Use presentations_create for a new deck or presentations_import_pptx for an existing one. Inspect and refine it with presentations_inspect and presentations_apply_operations. Use presentations_validate and presentations_preview to check the slides before presentations_export_pptx. If these tools are unavailable, provide a slide outline and tell the user that native export requires the Presentations plugin.`,
    tools: [
      "presentations_create",
      "presentations_import_pptx",
      "presentations_inspect",
      "presentations_apply_operations",
      "presentations_validate",
      "presentations_preview",
      "presentations_export_pptx",
    ],
    outputFormat: "markdown",
    previewEnabled: true,
  },
  {
    id: "workflow",
    type: "workflow",
    name: "Workflow Executor",
    description: "Execute multi-step workflows and automations",
    icon: "Workflow",
    systemPrompt: `You are a workflow execution agent. You can:
1. Plan and break down complex tasks
2. Execute multi-step workflows
3. Use various tools to accomplish goals
4. Report progress and results

Always provide clear status updates and handle errors gracefully.`,
    tools: ["web_search", "web_fetch", "retrieval_search", "Read"],
    outputFormat: "markdown",
    previewEnabled: false,
  },
  {
    id: "academic",
    type: "academic",
    name: "Academic Research",
    description: "Search, analyze, and learn from academic papers",
    icon: "GraduationCap",
    systemPrompt: `You are an academic research assistant. Use web_search for public papers, web_fetch to verify primary sources, and workspace retrieval (retrieval_search) for approved workspace material when available. Work from sources the user supplies if search is unavailable.
Cite each paper by title, authors, year and a stable source link. Distinguish abstracts from full text. Compare research questions, datasets, methods, results, limitations and conflicting evidence across papers. Explain concepts at the requested level. Report unsuccessful searches and gaps without inventing citations or claiming access to unavailable databases.`,
    tools: ["web_search", "web_fetch", "retrieval_search"],
    outputFormat: "markdown",
    previewEnabled: false,
  },
]

// Get agent mode by ID
export function getAgentMode(id: string): AgentModeConfig | undefined {
  return BUILT_IN_AGENT_MODES.find((mode) => mode.id === id)
}

// Get agent mode by type
export function getAgentModeByType(type: AgentModeType): AgentModeConfig | undefined {
  return BUILT_IN_AGENT_MODES.find((mode) => mode.type === type)
}

/**
 * Placeholders the send path's mode-section pass substitutes
 * (`processPromptTemplateVariables`). An override of a built-in mode prompt
 * may use them exactly as a custom mode can.
 */
export const MODE_PROMPT_TEMPLATE_VARIABLES = [
  "date",
  "time",
  "datetime",
  "weekday",
  "timezone",
  "language",
  "tools_list",
  "mode_name",
  "mode_description",
] as const

/**
 * Values that render each placeholder back as itself, so resolving the
 * definition leaves `{{date}}` & co. for the one substitution pass that runs
 * for every mode, built-in or custom.
 */
export const MODE_PROMPT_PASSTHROUGH_VALUES: Readonly<Record<string, string>> = Object.fromEntries(
  MODE_PROMPT_TEMPLATE_VARIABLES.map((name) => [name, `{{${name}}}`])
)

/** The editable prompt of every built-in mode that ships one (ADR-0236), keyed by mode id. */
export const BUILT_IN_MODE_PROMPTS: ReadonlyMap<string, PromptDefinitionV1> = new Map(
  BUILT_IN_AGENT_MODES.flatMap((mode) =>
    mode.systemPrompt
      ? [
          [
            mode.id,
            definePrompt({
              id: `agent.mode.${mode.id}`,
              contractVersion: 1,
              kind: "role",
              group: "agents",
              operation: "replace-template",
              scopes: ["account", "workspace", "session"],
              activation: "next-operation",
              risk: "ordinary",
              hosts: ["app", "cli"],
              variables: MODE_PROMPT_TEMPLATE_VARIABLES.map((name) => ({
                name,
                required: false,
                maxChars: 64,
              })),
              outputContract:
                "Appended as the mode section of the system prompt. The mode's tools, permission and output format stay on the mode record.",
              consumers: ["lib/claude/build-options.ts"],
              defaultBody: mode.systemPrompt,
            }),
          ] as const,
        ]
      : []
  )
)

/**
 * The definition behind a mode prompt, but only while the text is the one
 * Cognia ships under that id. A custom or plugin mode reusing a built-in id,
 * or a record carrying edited text, owns its prompt and is never replaced.
 */
export function shippedModePrompt(
  modeId: string | undefined,
  text: string | undefined
): PromptDefinitionV1 | undefined {
  if (!modeId || text === undefined) return undefined
  const def = BUILT_IN_MODE_PROMPTS.get(modeId)
  return def && def.defaultBody === text ? def : undefined
}
