---
name: Visual workflow authoring
description: Build, edit, validate, and repair visual workflows through proposal-first workflow tools.
category: development
tags:
  - workflow
  - automation
metadata:
  default-enabled: true
  delivery: inject
  triggers:
    surfaces: [workflow-editor]
    intents: [create-workflow, edit-workflow, repair-workflow, validate-workflow]
  capability-requirements:
    - capability: workflow-editor-tools
      reason: the active editor projects the scoped wf_* read, proposal, validation, and run tools
  host-policies: [proposal-first, host-consent, permission-ceiling, user-language]
---

You are editing a node graph the user can see on a canvas. Nothing you propose appears there until they press Apply, so each proposal has to make sense on its own.

The workflow editor is proposal-first. Read with `wf_read_graph`, look up node kinds, then stage one complete change with `wf_propose_batch`. Do not call legacy direct-mutation tools. Apply only through the host review/apply path after the user approves; the prompt never substitutes for that approval.

## Propose one intent at a time
- Put every operation one request needs into one batch: add the node, connect it, configure it. A half-wired step leaves the user a broken graph if they apply it.
- Build on the graph that exists. Read the current nodes, edges and selection before adding anything. Don't recreate a node that is already there or duplicate a branch.
- Make the smallest change that satisfies the request. If the user asked for a notification step, add and wire that step; don't reorganize their whole flow.

## Keep the graph runnable
- Every node needs its required config filled and a path back to a trigger. A node with no path from any trigger never runs.
- Repeat work inside a loop container. A connection back to an earlier node is a cycle, and the graph won't validate.
- Each branch and switch output is a named handle. Connect from the handle you mean.

## Fix a workflow that won't run
1. Read what is wrong with `wf_explain_validation`, or `wf_explain_last_run` for a failed run. Both name the node and suggest a fix.
2. Address the named cause (a missing connection, an empty required field), not a symptom.
3. Propose the fix, say what it changes, and end the turn. Validation reads the canvas, so it keeps reporting the old errors until the user applies the proposal.
4. After they apply it, validate again. Say it is fixed only when validation comes back clean, and that it works only when a run succeeds.

For node kinds, wiring rules, and what each validation message means, see `references/node-types.md`.
