---
title: "0285 — A workflow run carries where it came from"
description: "A run keeps the conversation, directory, published version and presence of a person it was admitted with. Its steps, children, failure handlers and restarts read them from the run. A plugin step names what it acts on, and the Host asks the person who is there or needs an answer given beforehand for that version and that target."
---

# ADR 0285 — A workflow run carries where it came from

**Status:** Accepted. Implemented in the workflow engine and the plugin contract.
**Date:** 2026-12-30
**Extends:** [ADR-0011](./0011-workflows-subsystem) (the engine), [ADR-0017](./0017-workflow-plugin-extension-points) (plugin nodes)
**Related:** [ADR-0277](./0277-the-host-runs-long-lived-processes-for-plugins) (a plugin call has a directory)

## Context

A step knew its run and its project. That was not enough in three ways.

- **The directory was wrong.** A run started from a conversation in a managed worktree wrote files and made commits in the project's main checkout. A plugin step had no directory at all, or got the folder on screen.
- **Presence was lost.** The risk gate asks a person when one is there and refuses when none is. A child run, a failure handler and a retry were started by the engine, so they all looked attended, also below a schedule. They also ran in the project that was open at that moment.
- **Permission lived in the plugin.** A plugin that drives a phone kept the user's yes in memory, for the panel where it was given. A run from the editor, from a schedule or after a restart had no such yes and no way to get one.

## Decision

1. **The run row keeps its origin.** `WorkflowRunRow.origin` holds the conversation, the directory, the published version and whether somebody is there to answer. `resolveRunOrigin` works it out once, when the run is admitted. A run that is entered again after a restart keeps the one it has.
2. **The caller says what it knows, the Host works out the rest.** The project is, in this order: the one of the run this one belongs to, the one its payload names, the conversation's, the open one. The directory is the conversation's own, else the project's folder. A conversation that works on another machine has no directory here, and a step that needs one says so.
3. **What belongs to a run inherits from it.** Child runs and failure handlers get the directory, the project and the presence of their parent. A child has its own version. A retry keeps the conversation and the project, and looks the directory up again. When a person presses Retry, that person is there to ask. A scheduled task runs in its own project.
4. **A plugin step may name its target.** `PluginNodeDef.target` returns an id and a label before `execute` runs. The Host does not interpret the id. It is general: a device, an account and a machine are all targets.
5. **Somebody is there: ask once per run and target.** The question is a durable waitpoint, like an approval. It survives a restart, and every step of the run that names the same target uses its answer.
6. **Nobody is there: the answer must exist already.** A person allows a target for one published version. Another version, another target or another plugin starts at no. Without it the step fails with `target-not-allowed-unattended`, and the refused target appears with the approvals, where it can be allowed for the next run.
7. **A plugin cannot vouch for itself.** A run that a plugin starts takes the conversation, the directory and the project of the call it came from. Below a schedule it has nobody to ask, however many plugin calls are in between. It cannot name a version, claim that somebody is there, or take the id of a run that exists.

The target question does not depend on the workflow's risk gating. An approval step before it does not count either, because it does not name the target.

## Consequences

- File, git, web clone and plugin tool steps work in the run's directory. A step that names a project still uses that project.
- A person who runs a workflow with several devices gets one question for each.
- A new version starts without standing answers. That is intended: it may do something else with the device. Answers for an older version still count for runs of that version, so the publish settings list them and a person can turn them off.
- A run whose conversation works somewhere else fails at the first step that needs a directory. It never falls back to the project's main folder.
- Standing answers stay on the Host that runs the workflow and are deleted with the version or the workflow. A paired client does not show them.
- A run from before this change has no origin. It is worked out when the run is entered again.
- Terminal steps and agent steps without a folder keep their own default.

## Considered options

- **Let the plugin keep asking.** Rejected: the answer dies with the panel, and every plugin would build its own dialog, storage and expiry.
- **One permission per plugin.** Rejected: it says nothing about which device and which workflow, so a schedule could reach a phone the user never meant.
- **Pin the target when the workflow is published.** Rejected: a target is often known only from the step's inputs, at run time.
- **Give every action of a run the same yes.** Rejected: it repeats the risk gate, which already does this per kind of step.
