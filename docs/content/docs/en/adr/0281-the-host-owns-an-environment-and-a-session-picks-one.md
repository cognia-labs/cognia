---
title: "0281 — The Host owns an environment, a session picks one, and a run records what it got"
description: "Environment definitions live on the Host that runs the work, and devices edit that copy one environment at a time. A session's choice is committed by the Host. One setting says where the work runs. An unavailable environment stops the run instead of being replaced."
---

# ADR 0281 — The Host owns an environment, a session picks one, and a run records what it got

**Status:** Accepted. Being built in five steps; the ledger says what is done. The plan is `docs/plans/2026-12-27-environment-binding.md`.
**Date:** 2026-12-27
**Amends:** [ADR-0224](./0224-an-always-on-host-is-a-peer-the-user-brings) (devices no longer send their own set of environments, and a project without a default uses none), [ADR-0147](./0147-repository-declared-workspace) (every entry point runs the same merged configuration), [ADR-0182](./0182-a-project-names-the-image-it-runs-in) (`localContainer` and `hostProcess` are replaced, and a repository may offer several Dev Containers), [ADR-0221](./0221-a-remote-sandbox-is-a-provider-behind-the-same-seam) (the target becomes the only setting for where work runs)
**Related:** [ADR-0111](./0111-managed-workspace-registry) (worktrees), [ADR-0116](./0116-host-authoritative-session-state) (the Host commits session state), [ADR-0244](./0244-a-remote-run-has-stopped-only-when-its-worker-says-so) (the states of a stop)

## Context

A project environment says how work is set up and where it runs. Two reviews in December 2026 left 71 open points. They share one cause: the definition, the choice a conversation made and the instance that ran had no single owner, so each entry point worked it out again.

- **Every device kept a copy.** A save sent the whole set to the Host. A device with an old copy that changed environment B put back the old version of A. A desktop Host ignored the save, and the device still showed it as saved.
- **The choice got lost.** Changing the environment of a paired conversation changed only the device. A conversation continued on another Host arrived without its choice.
- **No default did not mean none.** Where the work ran came from the environment edited last, while its setup and variables were not used. Recording a setup run changed which one was last.
- **Three settings answered one question.** `target`, `localContainer` and `hostProcess` could contradict each other. `localContainer` did nothing except refuse a run on a machine without Docker.
- **The same action ran in different places.** A worktree conversation's action ran in the source checkout, and its script ignored the operating system.

## Decision

1. **The Host that runs the work owns the definition.** A connected device lists the Host's environments and edits that copy. It keeps no copy of its own and shows the last list read-only while it is offline. A device that is its own Host owns its environments as before. Environments still do not sync between Hosts.
2. **A save names one environment and the version it started from.** The Host writes the definition, the default and the project in one transaction and answers with the new state. When the version is stale, the device keeps the draft, shows the fields that differ and lets the person choose. Fields are not merged automatically, because nobody would have seen the result. Setup results are stored apart from the definition, so a run never makes a save stale.
3. **A device may edit everything, and each save needs approval.** Scripts run as the owner, so the existing rule stays: the requesting device never approves itself, even when it is the only one. The approval shows the change and is valid for that change only. The owner's device starts a setup or an action without asking. Any other device needs an approval for that as well, which is valid for at most half an hour. Secret values never leave the Host. Members of a shared Host may choose an environment but not edit one.
4. **A choice has three forms: the project's default, none, or one environment.** The Host commits it, and a change takes effect with the next turn. "None" is a value of its own and never an environment id.
5. **Nothing is chosen out of sight.** A project without a default uses no environment. The first environment becomes the default. Disabling or deleting the default asks for a new one.
6. **An environment that is disabled or gone stops the work.** The conversation asks for another one, and a scheduled run fails with the reason. Work never goes on without the variables or the isolation it was given.
7. **Environments travel once.** They go along when a Host first creates the project. After that the Host's set counts. When the chosen environment is missing, the person decides before any code is uploaded: one of the Host's, a copy of this one, none, or cancel. When the folder already belongs to another project on that Host, the conversation joins that project and changes nothing in it.
8. **One setting says where work runs.** It has five values: follow the Host, a sandbox chosen automatically, a container on this Host, a named remote provider, or a Host process. "Follow the Host" names its result: a Host process on a desktop, a container on an always-on Host. A sandbox that somebody chose is binding, so a run that cannot get it stops. An always-on Host that only follows its own default goes on as a Host process after a fault, unless the project requires isolation or an organization shares the Host. A project that requires isolation and names no place gets an automatic sandbox, and is refused when there is none. A Host process is refused when the project requires isolation or an organization shares the Host. The Host answers what a run would do with the code that places the run, so a preview has no rules of its own. The old fields are converted once in a database upgrade and then removed.
9. **A run holds its own target.** Project, Host, directory and environment version are fixed before the first asynchronous step and passed on. A run that finds its target changed ends instead of moving. Exclusion follows the directory or the remote instance, so two worktrees with the same environment run side by side. A setup keeps its turn from `mise install` to the end of its script. When an equal setup of that directory has just succeeded, the next one reads the directory again and takes that result if nothing changed. A Squad runs the version it froze.
10. **The executing Host decides what a setting leaves open.** That covers the network and the sandbox of a setup and the script for its operating system. The same project gives the same result from every device.
11. **One operation can be stopped from queue to hand-over.** Waiting, setup and hand-over share one cancel signal. A Host that lost its lease starts no further step. A stop that the Host did not confirm is shown as unconfirmed, and a real failure or timeout keeps its name. Waiting for another script counts neither against the script's time nor against the run's remote context.
12. **A repository may offer several Dev Containers.** An environment may name one. Cognia looks in the places of the Dev Container specification and one level below `.devcontainer/`. Each file is approved by its path and content. The automatic image uses only the fixed places of the specification: a file one level below counts only for an environment that names it. An environment whose file is missing, changed or not approved stops, and never takes the default image. The Host states which repository and commit a checkout is at, so an approval given on any device names them as the run does.

## Consequences

- Two devices can edit different environments without losing anything, and a save that fails leaves nothing behind.
- A device cannot edit environments offline. On an always-on Host with one paired device, each edit has to be approved at the Host's console.
- A project that relied on an environment being picked silently gets that environment as its default in the upgrade, if it says where work runs. New conversations then also run its setup.
- An older app and a newer Host do not exchange environments. The device asks for an update; there is no conversion of the earlier formats, which were never released. Work with a workspace cannot be continued on or moved to a Host that is older than this decision.
- An always-on Host runs the setup of its environments itself, as a desktop does.
- Tools inside a container still need a sandbox on the Host itself. The setting says so before a remote provider is chosen.

## Alternatives considered

- **Keep a copy on each device and merge.** Rejected: it needs merge rules, deletion markers and a conflict view anyway, and devices could still disagree for a while.
- **Sync environments with the account.** Rejected: scripts, folders and secret references belong to one machine.
- **Merge different fields automatically.** Rejected: a script and a location that nobody saw together could run together.
