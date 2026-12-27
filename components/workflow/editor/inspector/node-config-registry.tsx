"use client"

/**
 * Per-kind inspector config component registry.
 *
 * Each entry takes a `params` object + `onChange` callback. The inspector
 * shell handles form state via react-hook-form; this registry just maps a
 * kind to the component that renders fields. Kinds without a registered
 * component fall back to a generic JSON editor.
 */

import { memo, useMemo, type ComponentType } from "react"
import { useTranslations } from "next-intl"
import { ComputerUseTargetPicker } from "@/components/chat/composer/computer-use-target-picker"
import { computerUseTargetSchema } from "@/lib/automation/sandbox-target"
import type { WorkflowNodeKind } from "@cognia/plugin-contract/types/workflow/visual"
import type { NodeCatalogEntry } from "@/lib/workflow/nodes/catalog"
import { nodeSchemaMessages } from "@/lib/workflow/i18n/node-translate"
import { BrowserFormKeys, BrowserReplayKeys } from "./forms/browser-key-fields"
import { FileWatchStatusNote } from "./forms/file-watch-status-note"
import { SchemaForm } from "./forms/schema-form"
import {
  GitStageConfig,
  GitCommitConfig,
  GitPushConfig,
  GitBranchConfig,
  OcrExtractConfig,
} from "./forms/git-ocr-forms"
import {
  SiteBuildConfig,
  SiteDeployConfig,
  SiteRollbackConfig,
  SiteStatusConfig,
} from "./forms/site-forms"
import {
  ArtifactCreateConfig,
  ArtifactExportConfig,
  ArtifactGetConfig,
  ArtifactUpdateConfig,
  CanvasCreateConfig,
  CanvasGetConfig,
} from "./forms/artifact-forms"
import {
  StackListConfig,
  StackParentConfig,
  StackPushConfig,
  StackRestackConfig,
  StackValidateConfig,
} from "./forms/stack-forms"
import {
  EditorApplyEditConfig,
  EditorOpenConfig,
  EditorReadActiveConfig,
  EditorRevealConfig,
  EditorSaveAllConfig,
  EditorShowDiffConfig,
} from "./forms/editor-forms"
import { EvalRunConfig, EvalGateConfig } from "./forms/eval-forms"
import { WebCloneConfig } from "./forms/web-clone-form"
import {
  AgentTurnConfig,
  ApprovalRequestConfig,
  HumanInputRequestConfig,
  MobileCameraConfig,
  MobileScanBarcodeConfig,
  MobileLocationConfig,
  MobileShareConfig,
  MobileNotifyConfig,
  AiClassifyConfig,
  AiEmbedConfig,
  BrowserModelConfig,
  AiExtractConfig,
  AiPromptConfig,
  BranchConfig,
  CatchConfig,
  CharacterCreateConfig,
  CharacterSendConfig,
  CharacterUpdateConfig,
  ChatMessageTriggerConfig,
  CodeConfig,
  ConnectorDeleteConfig,
  ConnectorDraftConfig,
  ConnectorForwardConfig,
  ConnectorInboundConfig,
  ConnectorSystemTriggerConfig,
  ConnectorReactionConfig,
  ConnectorSendConfig,
  ConnectorWaitReplyConfig,
  CronConfig,
  DesktopEventTriggerConfig,
  GenericJsonConfig,
  GoalAnalyticsConfig,
  GoalCompletedTriggerConfig,
  GoalCreateConfig,
  GoalEventsConfig,
  GoalListConfig,
  GoalTemplateCreateGoalConfig,
  GoalTemplateDeleteConfig,
  GoalTemplateFavoriteConfig,
  GoalTemplateListConfig,
  GoalTemplateUpsertConfig,
  PlanCreateConfig,
  PlanEventsConfig,
  PlanListConfig,
  PlanRejectConfig,
  PlanRefineConfig,
  PlanSetStepStatusConfig,
  PlanStepDispatchConfig,
  PlanTransitionConfig,
  PlanUpdateDraftConfig,
  SchedulerExecutionGetConfig,
  SchedulerEventTriggerConfig,
  SchedulerExecutionsRecentConfig,
  SchedulerStatisticsConfig,
  SchedulerStatusConfig,
  SchedulerTaskBackfillConfig,
  SchedulerTaskCreateConfig,
  SchedulerTaskExecutionsConfig,
  SchedulerTaskExportConfig,
  SchedulerTaskIdConfig,
  SchedulerTaskImportConfig,
  SchedulerTaskListConfig,
  SchedulerTaskUpdateConfig,
  SchedulerUpcomingConfig,
  GoalToggleSubgoalConfig,
  GoalTransitionConfig,
  GoalUpdateConfigConfig,
  GoalUpdateObjectiveConfig,
  GroupAnnotationConfig,
  HttpRequestConfig,
  IntegrationEventTriggerConfig,
  JoinConfig,
  LoopConfig,
  BreakConfig,
  ContinueConfig,
  ManualTriggerConfig,
  McpInvokeToolConfig,
  MemoryStoreConfig,
  NoteConfig,
  PluginInvokeConfig,
  SetVariableConfig,
  SkillInvokeConfig,
  SkillUpsertConfig,
  SplitConfig,
  SubworkflowConfig,
  SwitchConfig,
  SystemTerminalConfig,
  TerminalCommandTriggerConfig,
  TerminalReadRecentConfig,
  TerminalScriptConfig,
  TerminalSessionCloseConfig,
  TerminalSessionOpenConfig,
  TerminalSessionRunConfig,
  TerminalWaitForExitConfig,
  TeamComposeConfig,
  TeamCreateConfig,
  TeamDelegateConfig,
  TeamMessageConfig,
  TeamReconcileConfig,
  TeamRunConfig,
  TeamStatusConfig,
  TeamTaskDispatchConfig,
  TeamTriggerConfig,
  TeamUpdateConfig,
  TemplateConfig,
  TransformConfig,
  AggregateConfig,
  TwinIngestConfig,
  RetrievalSearchConfig,
  WaitConfig,
  WebhookRespondConfig,
  WebhookTriggerConfig,
  WorkflowCompletedTriggerConfig,
  OutputConfig,
  AnswerConfig,
} from "./forms"
import {
  IssueAssignConfig,
  IssueCommentConfig,
  IssueCreateConfig,
  IssueEventTriggerConfig,
  IssueLabelConfig,
  IssueListConfig,
  IssueRefConfig,
  IssueUpdateConfig,
} from "./forms/issue-forms"

interface NodeConfigProps {
  params: Record<string, unknown>
  onChange: (next: Record<string, unknown>) => void
}

export type NodeConfigComponent = ComponentType<NodeConfigProps>

const DesktopConfig: NodeConfigComponent = ({ params, onChange }) => {
  const target = computerUseTargetSchema.safeParse(params.target)
  return (
    <GenericJsonConfig
      params={params}
      onChange={onChange}
      renderHeader={(invalid) =>
        target.success && (
          <ComputerUseTargetPicker
            workflow
            disabled={invalid}
            value={target.data}
            onChange={(next) => onChange({ ...params, target: next })}
          />
        )
      }
    />
  )
}

const REGISTRY: Partial<Record<WorkflowNodeKind, NodeConfigComponent>> = {
  // Triggers
  "trigger.manual": ManualTriggerConfig,
  "trigger.cron": CronConfig,
  "trigger.connector.inbound": ConnectorInboundConfig,
  "trigger.connector.system": ConnectorSystemTriggerConfig,
  "trigger.chat.message": ChatMessageTriggerConfig,
  "trigger.goal.completed": GoalCompletedTriggerConfig,
  "trigger.workflow.completed": WorkflowCompletedTriggerConfig,
  "trigger.webhook": WebhookTriggerConfig,
  "trigger.integration.event": IntegrationEventTriggerConfig,
  "trigger.team": TeamTriggerConfig,
  "trigger.desktop.event": DesktopEventTriggerConfig,
  "trigger.issue.event": IssueEventTriggerConfig,
  // Actions: characters
  "action.character.send": CharacterSendConfig,
  "action.character.create": CharacterCreateConfig,
  "action.character.update": CharacterUpdateConfig,
  // Actions: agent
  "action.agent.turn": AgentTurnConfig,
  // Actions: human-in-the-loop (ADR 0061 P2)
  "action.approval.request": ApprovalRequestConfig,
  "action.humanInput.request": HumanInputRequestConfig,
  // Actions: remote device steps (ADR 0061 P3)
  "action.mobile.camera": MobileCameraConfig,
  "action.mobile.scanBarcode": MobileScanBarcodeConfig,
  "action.mobile.location": MobileLocationConfig,
  "action.mobile.share": MobileShareConfig,
  "action.mobile.notify": MobileNotifyConfig,
  // Actions: goals
  "action.goal.create": GoalCreateConfig,
  "action.goal.get": GoalTransitionConfig,
  "action.goal.list": GoalListConfig,
  "action.goal.events": GoalEventsConfig,
  "action.goal.updateObjective": GoalUpdateObjectiveConfig,
  "action.goal.pause": GoalTransitionConfig,
  "action.goal.resume": GoalTransitionConfig,
  "action.goal.stop": GoalTransitionConfig,
  "action.goal.preempt": GoalTransitionConfig,
  "action.goal.updateConfig": GoalUpdateConfigConfig,
  "action.goal.decomposeSubgoals": GoalTransitionConfig,
  "action.goal.toggleSubgoal": GoalToggleSubgoalConfig,
  "action.goal.clearSubgoals": GoalTransitionConfig,
  "action.goal.delete": GoalTransitionConfig,
  "action.goal.analytics": GoalAnalyticsConfig,
  "action.goal.template.list": GoalTemplateListConfig,
  "action.goal.template.createGoal": GoalTemplateCreateGoalConfig,
  "action.goal.template.upsert": GoalTemplateUpsertConfig,
  "action.goal.template.favorite": GoalTemplateFavoriteConfig,
  "action.goal.template.delete": GoalTemplateDeleteConfig,
  "action.issue.create": IssueCreateConfig,
  "action.issue.get": IssueRefConfig,
  "action.issue.list": IssueListConfig,
  "action.issue.update": IssueUpdateConfig,
  "action.issue.assign": IssueAssignConfig,
  "action.issue.comment": IssueCommentConfig,
  "action.issue.label": IssueLabelConfig,
  "action.plan.create": PlanCreateConfig,
  "action.plan.get": PlanTransitionConfig,
  "action.plan.list": PlanListConfig,
  "action.plan.events": PlanEventsConfig,
  "action.plan.updateDraft": PlanUpdateDraftConfig,
  "action.plan.approve": PlanTransitionConfig,
  "action.plan.reject": PlanRejectConfig,
  "action.plan.refine": PlanRefineConfig,
  "action.plan.pause": PlanTransitionConfig,
  "action.plan.resume": PlanTransitionConfig,
  "action.plan.cancel": PlanTransitionConfig,
  "action.plan.delete": PlanTransitionConfig,
  "action.plan.run": PlanTransitionConfig,
  "action.plan.setStepStatus": PlanSetStepStatusConfig,
  // Synthesizer-emitted, but `/plan to-workflow` hands the author a durable
  // workflow full of these, so it needs a real form and not the JSON fallback.
  "action.plan.step.dispatch": PlanStepDispatchConfig,
  "action.scheduler.task.create": SchedulerTaskCreateConfig,
  "action.scheduler.task.get": SchedulerTaskIdConfig,
  "action.scheduler.task.list": SchedulerTaskListConfig,
  "action.scheduler.task.update": SchedulerTaskUpdateConfig,
  "action.scheduler.task.pause": SchedulerTaskIdConfig,
  "action.scheduler.task.resume": SchedulerTaskIdConfig,
  "action.scheduler.task.delete": SchedulerTaskIdConfig,
  "action.scheduler.task.runNow": SchedulerTaskIdConfig,
  "action.scheduler.task.executions": SchedulerTaskExecutionsConfig,
  "action.scheduler.task.backfill": SchedulerTaskBackfillConfig,
  "action.scheduler.task.export": SchedulerTaskExportConfig,
  "action.scheduler.task.import": SchedulerTaskImportConfig,
  "action.scheduler.status": SchedulerStatusConfig,
  "action.scheduler.statistics": SchedulerStatisticsConfig,
  "action.scheduler.upcoming": SchedulerUpcomingConfig,
  "action.scheduler.executions.recent": SchedulerExecutionsRecentConfig,
  "action.scheduler.execution.get": SchedulerExecutionGetConfig,
  "action.scheduler.event.trigger": SchedulerEventTriggerConfig,
  // Actions: teams
  "action.team.run": TeamRunConfig,
  "action.team.task.dispatch": TeamTaskDispatchConfig,
  "action.team.create": TeamCreateConfig,
  "action.team.update": TeamUpdateConfig,
  "action.team.reconcile": TeamReconcileConfig,
  "action.team.compose": TeamComposeConfig,
  "action.team.status": TeamStatusConfig,
  "action.team.delegate": TeamDelegateConfig,
  "action.team.message": TeamMessageConfig,
  // Actions: skills
  "action.skill.invoke": SkillInvokeConfig,
  "action.skill.upsert": SkillUpsertConfig,
  // Actions: twins
  "action.twin.ingest": TwinIngestConfig,
  // One ranked search over workspace knowledge, knowledge bases, a twin and code
  "retrieval.search": RetrievalSearchConfig,
  // Actions: memory
  "action.memory.store": MemoryStoreConfig,
  // Actions: connectors
  "action.connector.send": ConnectorSendConfig,
  "action.connector.draft": ConnectorDraftConfig,
  "action.connector.reaction": ConnectorReactionConfig,
  "action.connector.delete": ConnectorDeleteConfig,
  "action.connector.forward": ConnectorForwardConfig,
  "action.connector.waitReply": ConnectorWaitReplyConfig,
  // Actions: extensibility
  "action.mcp.invokeTool": McpInvokeToolConfig,
  "action.plugin.invoke": PluginInvokeConfig,
  // Actions: revision-bound desktop UI automation. These intentionally use the
  // canonical JSON envelope instead of maintaining a second set of form-only
  // coordinate and action types.
  "action.desktop.listApps": DesktopConfig,
  "action.desktop.getAppState": DesktopConfig,
  "action.desktop.queryElements": DesktopConfig,
  "action.desktop.expandElement": DesktopConfig,
  "action.desktop.performAction": DesktopConfig,
  // Actions: system (Wave 3 — integrated terminal)
  "action.system.terminal": SystemTerminalConfig,
  "action.terminal.session.open": TerminalSessionOpenConfig,
  "action.terminal.session.run": TerminalSessionRunConfig,
  "action.terminal.session.close": TerminalSessionCloseConfig,
  "action.terminal.script": TerminalScriptConfig,
  "action.terminal.readRecent": TerminalReadRecentConfig,
  "action.terminal.waitForExit": TerminalWaitForExitConfig,
  "trigger.terminal.command": TerminalCommandTriggerConfig,
  // Actions: local Git (ADR-0038)
  "action.editor.open": EditorOpenConfig,
  "action.editor.reveal": EditorRevealConfig,
  "action.editor.showDiff": EditorShowDiffConfig,
  "action.editor.readActive": EditorReadActiveConfig,
  "action.editor.applyEdit": EditorApplyEditConfig,
  "action.editor.saveAll": EditorSaveAllConfig,
  "action.git.stage": GitStageConfig,
  "action.git.commit": GitCommitConfig,
  "action.site.build": SiteBuildConfig,
  "action.site.deploy": SiteDeployConfig,
  "action.site.rollback": SiteRollbackConfig,
  "action.site.status": SiteStatusConfig,
  "action.artifact.create": ArtifactCreateConfig,
  "action.artifact.update": ArtifactUpdateConfig,
  "action.artifact.get": ArtifactGetConfig,
  "action.artifact.export": ArtifactExportConfig,
  "action.canvas.create": CanvasCreateConfig,
  "action.canvas.get": CanvasGetConfig,
  "action.git.push": GitPushConfig,
  "action.git.branch": GitBranchConfig,
  // Stacked branches
  "action.stack.list": StackListConfig,
  "action.stack.parent": StackParentConfig,
  "action.stack.validate": StackValidateConfig,
  "action.stack.restack": StackRestackConfig,
  "action.stack.push": StackPushConfig,
  // Data: OCR extraction (ADR-0024)
  "ocr.extract": OcrExtractConfig,
  // Eval nodes
  "eval.run": EvalRunConfig,
  "eval.gate": EvalGateConfig,
  // AI
  "ai.prompt": AiPromptConfig,
  "ai.classify": AiClassifyConfig,
  "ai.extract": AiExtractConfig,
  "ai.embed": AiEmbedConfig,
  "ai.browserModel": BrowserModelConfig,
  // Flow
  "flow.branch": BranchConfig,
  "flow.switch": SwitchConfig,
  "flow.split": SplitConfig,
  "flow.join": JoinConfig,
  "flow.loop": LoopConfig,
  "flow.break": BreakConfig,
  "flow.continue": ContinueConfig,
  "flow.wait": WaitConfig,
  "flow.set": SetVariableConfig,
  "flow.subworkflow": SubworkflowConfig,
  "flow.catch": CatchConfig,
  // Data
  "data.transform": TransformConfig,
  "data.aggregate": AggregateConfig,
  "data.code": CodeConfig,
  "data.template": TemplateConfig,
  // I/O
  "io.http": HttpRequestConfig,
  "io.webhook.respond": WebhookRespondConfig,
  "io.output": OutputConfig,
  "io.answer": AnswerConfig,
  "io.webClone": WebCloneConfig,
  // Annotations
  "annotation.note": NoteConfig,
  "annotation.group": GroupAnnotationConfig,
}

/** What a schema-driven form shows below its fields and no param holds. */
const BELOW_FIELDS: Partial<
  Record<WorkflowNodeKind, ComponentType<{ params: Record<string, unknown> }>>
> = {
  "action.browser.fillForm": BrowserFormKeys,
  "action.browser.replayFlow": BrowserReplayKeys,
  "trigger.file.watch": FileWatchStatusNote,
}

export interface NodeConfigFormProps extends NodeConfigProps {
  /** The step's catalog entry: what its form is made from. */
  entry: Pick<NodeCatalogEntry, "kind" | "paramsSchema" | "pluginId">
}

/**
 * The form for one step: its kind's own component, else one generated from the
 * entry's JSON Schema, else the raw JSON editor, so params can always be
 * edited. A component, not a lookup that returns one: a form type made while
 * rendering is a new form on every keystroke, and typing loses its focus.
 */
export const NodeConfigForm = memo(function NodeConfigForm({
  entry,
  params,
  onChange,
}: NodeConfigFormProps) {
  const Own = REGISTRY[entry.kind]
  if (Own) return <Own params={params} onChange={onChange} />
  if (entry.paramsSchema) {
    return (
      <SchemaConfig
        kind={entry.kind}
        pluginId={entry.pluginId}
        schema={entry.paramsSchema}
        params={params}
        onChange={onChange}
      />
    )
  }
  return <GenericJsonConfig params={params} onChange={onChange} />
})

/**
 * A schema's form. Its field text is localized like the node's own label: a
 * built-in node's under `workflows.nodes.<kind>.fields`, a plugin node's under
 * its `plugin.<pluginId>.workflow.nodes.<rawKind>.fields` overlay, with the
 * schema's text as the fallback.
 */
function SchemaConfig({
  kind,
  pluginId,
  schema,
  params,
  onChange,
}: NodeConfigProps & {
  kind: WorkflowNodeKind
  pluginId?: string
  schema: Record<string, unknown>
}) {
  const tRoot = useTranslations()
  const messages = useMemo(
    () => nodeSchemaMessages(tRoot, { kind, ...(pluginId ? { pluginId } : {}) }),
    [tRoot, kind, pluginId]
  )
  const Below = BELOW_FIELDS[kind]
  return (
    <>
      <SchemaForm schema={schema} params={params} onChange={onChange} messages={messages} />
      {Below ? <Below params={params} /> : null}
    </>
  )
}

/** Whether a registered (non-fallback) component exists. */
export function hasDedicatedConfig(kind: WorkflowNodeKind): boolean {
  return REGISTRY[kind] !== undefined
}

/**
 * Whether the inspector has a structured form (built-in OR schema-driven)
 * for this entry. Used to suppress the "no dedicated config yet" hint when
 * a plugin author provides a `paramsSchema`.
 */
export function hasDedicatedConfigForEntry(
  entry: Pick<NodeCatalogEntry, "kind" | "paramsSchema">
): boolean {
  if (REGISTRY[entry.kind] !== undefined) return true
  return Boolean(entry.paramsSchema)
}
