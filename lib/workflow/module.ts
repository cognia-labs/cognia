import { defineHostModule } from "@/lib/modules/define"

// Visual workflows (ADR-0011): the graph model, the editor and its Copilot,
// the engine (orchestrator, step executor, triggers, deployments and apps)
// and the built-in node families. Node families a feature module owns are that
// module's `workflowNodes` contribution, loaded by the engine
// (`./nodes/module-nodes.ts`), so the engine imports none of them.
export default defineHostModule({
  id: "workflow",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  // The published-app portal route and the app, conversation, invocation and
  // stats data files only workflow reads.
  owns: [
    "app/(app)/portal/",
    "lib/db/workflow-apps.ts",
    "lib/db/workflow-conversations.ts",
    "lib/db/workflow-invocations.ts",
    "lib/db/workflow-stats.ts",
  ],
  // What the engine, the editor and the built-in node families build on (G4
  // checks this equals what they import).
  dependsOn: [
    "ai",
    "automation",
    "browser",
    "capture",
    "chat",
    "codeserver",
    "context-workbench",
    "device",
    "durable",
    "git",
    "governance",
    "icons",
    "images",
    "issues",
    "media",
    "memory",
    "modules",
    "playbooks",
    "plugin",
    "retrieval",
    "router-fusion",
    "scheduler",
    "share",
    "stack",
    "twin",
    "webhooks",
  ],
  // What other modules may import: the engine's entry points (starting,
  // cancelling and resuming runs, triggers, deployments), the node registry
  // and the helpers node families share, the editor's store and Copilot
  // commands, and the widgets other screens embed.
  api: [
    "components/workflow/editor/chat/workflow-proposal-card.tsx",
    "components/workflow/editor/inspector/data/data-json-view.tsx",
    "components/workflow/editor/inspector/forms/shared/entity-picker.tsx",
    "components/workflow/editor/inspector/forms/shared/multi-entity-picker.tsx",
    "components/workflow/runs/run-status-pill.tsx",
    "hooks/workflow/use-debounced-callback.ts",
    "hooks/workflow/use-raf-throttle.ts",
    "lib/workflow/api/workflow-api-service.ts",
    "lib/workflow/apps/result-sharing-service.ts",
    "lib/workflow/copilot-templates/index.ts",
    // The chat's `/workflow` reads and asks for a workflow's start inputs.
    "lib/workflow/definition/input-args.ts",
    "lib/workflow/definition/published-interface.ts",
    "lib/workflow/definition/read-only.ts",
    "lib/workflow/editor/copilot-slash-commands.ts",
    "lib/workflow/editor/store.ts",
    "lib/workflow/editor/use-mentionable-workflow-elements.ts",
    "lib/workflow/editor/workflow-editor-context.tsx",
    "lib/workflow/knowledge/access.ts",
    "lib/workflow/knowledge/artifacts.ts",
    // A run outside the editor reads a draft through the `fresh-workflows`
    // port, so a playbook-derived row is never run stale (ADR-0254 §2).
    "lib/workflow/library/fresh-workflow.ts",
    "lib/workflow/library/lookup.ts",
    "lib/workflow/node-groups/materialize.ts",
    "lib/workflow/nodes/ai/ai-prompt-routed.ts",
    "lib/workflow/nodes/ai/pii-gate.ts",
    "lib/workflow/nodes/ai/schema-validate.ts",
    "lib/workflow/nodes/catalog.ts",
    "lib/workflow/nodes/plans/run-recovery.ts",
    "lib/workflow/nodes/registry.ts",
    "lib/workflow/nodes/shared/executor-support.ts",
    "lib/workflow/nodes/teams/team-runtime-port.ts",
    "lib/workflow/publish/publication-lifecycle.ts",
    // Host-side RPC handlers for paired-client workflow runs/edits and the
    // sync-pull guard that prevents stale pulls from overwriting queued edits.
    // The template library stores and compares a workflow as the Host receives it.
    "lib/workflow/remote/definition.ts",
    "lib/workflow/remote/host-commands.ts",
    "lib/workflow/remote/host-writes.ts",
    "lib/workflow/runs/human-input-source.ts",
    "lib/workflow/runs/run-href.ts",
    "lib/workflow/runs/run-inputs-request.ts",
    "lib/workflow/runs/step-breakdown.ts",
    "lib/workflow/runs/usage-aggregate.ts",
    "lib/workflow/runs/workflow-push-tap.ts",
    "lib/workflow/runtime/approval-registry.ts",
    "lib/workflow/runtime/cancel-run.ts",
    "lib/workflow/runtime/companion-run-events.ts",
    "lib/workflow/runtime/concurrency-controller.ts",
    "lib/workflow/runtime/egress-guard.ts",
    "lib/workflow/runtime/event-cause.ts",
    "lib/workflow/runtime/event-log.ts",
    "lib/workflow/runtime/execution-authority.ts",
    "lib/workflow/runtime/local-host-ref.ts",
    "lib/workflow/runtime/model-preference-controller.ts",
    "lib/workflow/runtime/orchestrator.ts",
    "lib/workflow/runtime/resume-controller.ts",
    // Stopping a conversation's or a Bot's work asks which runs have not ended.
    "lib/workflow/runtime/run-admission.ts",
    "lib/workflow/runtime/run-lease.ts",
    "lib/workflow/runtime/run-resources.ts",
    // A step whose change went out and whose answer was lost says so.
    "lib/workflow/runtime/run-stop.ts",
    "lib/workflow/runtime/start-from-im.ts",
    "lib/workflow/runtime/trigger-bridge.ts",
    // The host's write commands check a trigger payload without the engine behind the bridge.
    "lib/workflow/runtime/trigger-event.ts",
    "lib/workflow/runtime/trigger-subscriptions.ts",
    "lib/workflow/runtime/webhook-bridge.ts",
    "lib/workflow/triggers/registry.ts",
  ],
  // The OCR node reads through the `ocr` port; pinning a deployment to
  // knowledge-base generations goes through `knowledge-base-revisions`, which
  // fails the deployment when no module provides it. A run's interactive page
  // opens through `interactive-page`; without it the run detail offers none.
  // Desktop events and finished runs reach the bots through `bot-dispatch`;
  // without it there are no bots to tell. A draft run outside the editor reads
  // through `fresh-workflows`; without it a playbook-derived row cannot be
  // checked against its playbook and is refused.
  requires: [
    "ocr",
    "workflow-evaluation",
    "knowledge-base-revisions?",
    "interactive-page?",
    "bot-dispatch?",
    "fresh-workflows?",
    // The Squad nodes' pickers list Squads through it; without one the
    // field still takes an expression.
    "squad-directory?",
    // The imported-API steps' form lists the APIs; without it, it takes the ids.
    "openapi-directory?",
    // "Use" on a plugin's template; without it the template library opens.
    "workflow-from-template?",
  ],
  // What an open editor holds and has not saved (`./editor/unsaved-edits.ts`), and
  // the targets published versions may act on (`./runtime/target-grants.ts`).
  tables: ["workflowTargetGrants", "workflowUnsavedEdits"],
  // The companion pulls of the definitions and folders a paired client mirrors,
  // which hold back a row the client's queued Host write has not landed for yet.
  syncHandlers: {
    tables: ["workflows", "workflowFolders"],
    load: () => import("./sync/sync-handlers"),
  },
  // The built-in workflow templates the data layer seeds at boot, and the
  // publication reconciliation it runs after every seeding pass (ADR-0250 §14
  // `builtinSeeds`).
  builtinSeeds: { load: () => import("./definition/seed") },
  // The Workflow Copilot a conversation in the editor runs as, which the send
  // resolver asks for by the session kind.
  // The `wf_*` tools of a remote workflow lease read and propose through the
  // second port; the plugin tool bridge keeps the lease. A plan saved as a
  // workflow is created through the third.
  provides: [
    { port: "workflow-editor-session", load: () => import("./ports/editor-session") },
    { port: "remote-workflow-tools", load: () => import("./ports/remote-workflow-tools") },
    { port: "workflow-authoring", load: () => import("./ports/workflow-authoring") },
  ],
  // The AI nodes' prompts and the editor Copilot's identity, quick actions and
  // slash-command turns.
  prompts: () => import("./prompts"),
  // The typed runner (`./agent-tools.ts`), offered to a run with a
  // graph-bodied skill or at the ultracode tier. It stands in for the
  // `cognia-workflow-ai` plugin's own registration, which answers first when
  // it exists (`precedence: "fallback"`). It never had a tier of its own, so
  // the run's approval decides; it starts a workflow run and takes no cancel
  // signal.
  tools: {
    declare: {
      wf_run_workflow_typed: {
        consent: "default",
        effect: "write",
        cancellable: false,
        precedence: "fallback",
      },
    },
    load: () => import("./agent-tools"),
  },
})
