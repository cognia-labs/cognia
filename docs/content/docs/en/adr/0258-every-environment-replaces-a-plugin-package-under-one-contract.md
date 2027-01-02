---
title: "0258 — Every environment replaces a plugin package under one contract"
description: "Installing over, updating and rolling back a plugin is one operation, replacing an installed package, and every environment that performs it (the desktop updater and rollback, the CLI, the VS Code extension install, the headless Host, paired clients) follows the same five clauses: it installs only what was reviewed, honours a cancel until the commit, returns the runtime to the state it was in, keeps the package, the runtime entry, the Dexie row and the install origin in agreement, and after a failure leaves one of two named recoveries. The clauses are data in lib/plugin/lifecycle/contract.ts, each environment runs them through its own test harness, and the gaps it has not closed are listed and pinned."
---

# ADR 0258 — Every environment replaces a plugin package under one contract

**Status:** Accepted
**Date:** 2026-11-18

**Related:**
- [ADR-0209](./0209-a-cogpack-pins-plugins-and-a-cogset-owns-what-runs): install origins. The reconcile clause includes keeping the origin current.
- [ADR-0145](./0145-python-plugin-runtime-alignment): the Python runtime whose environment preparation the readiness states describe.
- [ADR-0224](./0224-an-always-on-host-is-a-peer-the-user-brings): the headless Host, one of the environments this contract covers.

**Evidence:** audit `docs/evidence/2026-11-08-plugin-support-audit.md` (findings PL01–PL19, gaps ENV01–ENV07). Fixes `de7889b157..81c5c55bc4` aligned the desktop updater and rollback, the CLI and the VS Code extension install. Plan: `docs/plans/2026-11-18-plugin-environment-readiness.md`.

## Context

A plugin's package is replaced in several places, each written separately:

- the desktop registry updater (`lib/plugin/lifecycle/updater.ts`) and explicit rollback (`rollback.ts`);
- the CLI's GitHub install and update (`cli/src/plugin/install.ts`, `cli/src/plugin/host.ts`, `cli/src/tui/runtime/plugin-controller.ts`);
- the VS Code extension install (`lib/plugin/vscode-shim/install-vscode-extension.ts`) and the Open VSX graph that drives it;
- the headless Host's reconcile after a native install (`cli/src/serve/plugin-runtime-adapter.ts`);
- paired clients, whose installs and staged updates run on the Host over companion RPC (`crates/cognia-companion-rpc/src/rpc/plugins.rs`).

The audit found the same defects in different combinations across them. Some installed bytes other than the reviewed ones (PL02, PL03, PL12, PL14, PL15). Some kept going after a cancel (PL16). Some activated a plugin that had only been loaded, or that the user had disabled (PL07, PL18). Some left the row, the store entry or the origin describing another version than the one on disk (PL04, PL05, PL10). Some left a stopped runtime, or a half-replaced package, after a failure (PL08, PL09, PL13). Each fix was local, so nothing stopped the next environment from repeating the mistake.

## Decision

### 1. One operation, five clauses

Install over an existing copy, update, and rollback are all one operation: **replacing an installed package**. Every environment that performs it meets these clauses:

1. **Identity binding.** The package committed is the one that was reviewed: same plugin id, same version, and the same digest where the source has one (a VSIX sha256, a GitHub commit, a bundled catalog's file inventory). A mismatch is refused before anything installed is touched.
2. **Cancellation.** A cancel is honoured until the commit, the moment the package on disk changes. After the commit the operation finishes its records and does not report success.
3. **Runtime state restoration.** The runtime returns to the state it was in, one of `enabled`, `suspended`, `loaded` or `stopped` (`lib/plugin/lifecycle/runtime-state.ts`). A replacement is never a reason to activate a plugin that was loaded, wake one that was suspended, or start one that was stopped or disabled.
4. **Reconcile.** Afterwards the package on disk, the runtime store entry, the Dexie row and the install origin describe the same version, and the plugin's data is at a data version that package can read. The data version is the package's major version. The check covers a plugin that is stopped or disabled as well, and a row that could not be saved counts as a failure after the commit. A rollback past a data migration brings the data back from the snapshot taken before that migration, after the user has confirmed what is discarded. With no snapshot, it refuses before touching anything.
5. **Recovery acceptance.** A failure is never reported as success. A failure before the commit leaves everything as it was, runtime included. A failure after the commit leaves one of two recoveries:
   - the previous package is back, and the runtime is either in its prior state or stopped with a restart requested;
   - the new package stays, its records describe it, its runtime is stopped, and the caller is told it must be restarted.

   Nothing in between is acceptable: a new package running on old records, old bytes with a new row, or a runtime left running on a half-finished replacement.

### 2. Readiness is part of the contract

Preparing a plugin's environment (Python dependencies today) is its own operation with its own consent. It is not hidden inside install. Its result is a readiness state the Host computes from what it recorded when it built the environment, never from guessing import names:

| State | Meaning |
| --- | --- |
| `not-required` | The plugin declares no environment. |
| `not-prepared` | The environment was never built for this package. |
| `needs-uv` | The plugin is locked (`uv.lock`) and uv is not installed; there is no fallback to an unlocked install. |
| `stale` | The environment was built for other requirements, another lock, or another interpreter. |
| `preparing` | Preparation is running. |
| `ready` | The environment matches the package. |
| `failed` | The last preparation failed. |
| `user-managed` | The user runs their own interpreter without a managed environment; readiness is not checked. |

An interpreter that does not meet the plugin's requirement adds a warning (`interpreterWarning`) and does not block. Implementing these states is step P3 of the plan; this ADR fixes the vocabulary.

### 3. The clauses are data, run by each environment's harness

`lib/plugin/lifecycle/contract.ts` holds the contract as data:

- `REPLACEMENT_SCENARIOS`: every prior runtime state, plus an identity mismatch, a failure before the commit, a failure after it, and a cancel;
- `contractViolations(scenario, versions, observed)`: the clauses an observation breaks, the data clause included when the harness reports a `dataVersion`;
- `CONTRACT_GAPS`: the clauses an environment has not closed, each with its reason;
- `MIRROR_CLAUSES` and `mirrorViolations(observed)`: what a client that mirrors a Host's plugins must hold to. It replaces no package, runs no plugin itself, reports a toggle it sent as queued until the Host answers, and reads its rows back from the Host once it has.

Each environment runs `scenariosFor(environment)` through the test harness it already has, observing the outcome, the package on disk, its records and the runtime afterwards. This keeps the adapters next to the code they exercise. A shared harness would have had to mock every environment's world again. `contract.test.ts` pins the gaps and the mirror clauses, so closing a gap or adding an environment means editing this ADR, the module and the test together.

Every environment that replaces a package runs one implementation of the steps, `lib/plugin/lifecycle/replace-package.ts`. It reserves the plugin's graph, stops what was running, commits under the package lock, registers the manifest now on disk, and brings each plugin back to the state it was in. A plugin whose durable intent is `disabled` stays stopped, and a plugin new to the host comes up in the state its caller names. The CLI update, the headless reconcile, a device's package change on a Host and a cogpack carried to a Host all call it.

### 4. Where each environment stands

| Environment | Identity | Cancel | Runtime state | Reconcile | Recovery | Runs the suite |
| --- | --- | --- | --- | --- | --- | --- |
| Desktop registry update (`updater.ts`) | yes | yes: `cancelUpdate`, last checked just before the recovery marker is written | yes | yes | previous package back, runtime stopped, restart requested | `updater.test.ts` |
| Desktop rollback (`rollback.ts`) | yes: the Host refuses a backup that holds another version before its swap; a registry release is verified while staged | yes: `RollbackOptions.signal`, last checked before the restore or the install commit | yes | yes, data included | safety snapshot restores the previous package, stopped, restart requested | `rollback.test.ts` |
| CLI update (`plugin-controller.ts`) | yes | yes | yes | yes | new package kept, runtime stopped, restart requested | `plugin-lifecycle.integration.test.ts` |
| VS Code extension install | yes | yes: `signal`, last checked before the host unpacks; staged downloads are dropped by not committing them | yes | yes | previous package, row, entry and origin back, runtime in its prior state | `install-vscode-extension.test.ts` |
| Headless Host reconcile (`plugin-runtime-adapter.ts`) | n/a: the command that changed the package checked it | n/a: the package changed before the event | yes, and a plugin whose intent is disabled stays stopped | yes; an event for a change the Host's own arm applied is skipped | new package kept, runtime stopped, `restartRequired` recorded | `plugin-runtime-adapter.test.ts` |
| Package change a device asks a Host for (`host-package-change.ts`) | yes: a staged update commits only at the reviewed `expectedVersion`, checked again in Rust before the swap; a manifest install only under its own id; a GitHub install is staged first | yes: the caller names the change with `execution.id` and sends the command again with `cancel: true`; last checked just before the native commit, and what the Host staged is discarded. An uninstall takes none | yes | yes: the Host refuses a version that cannot read the plugin's data before the native commit, and confirms a staged package only once discovery registered it | a package discovery refuses is rolled back; otherwise new package kept, runtime stopped, `plugin_restart_required` answered | `host-package-change.test.ts` |
| Desktop local files: Load unpacked and cogpack embedded members (`replaceLocalPluginPackages`) | yes: the host refuses a directory or tree whose manifest names another plugin or changed since the review, and a receipt for another plugin is refused | yes: `signal`, last checked before each package is written; those written by then stay, the rest keep their old package and runtime | yes | yes: discovery must register the new version before the runtime resumes | a refused write puts the previous runtime back; a failure after the files changed keeps them, runtime stopped, `plugin_restart_required` | `plugin-tree.test.ts`, `install-from-directory.test.ts` |
| Cogpack carried to a Host (`transfer-install.ts`) | yes: manifest hash and member list, plus the Host's own signature and policy checks | — | yes, members this Host already runs included | yes | a member that cannot start is reported as not installed | `transfer-install.test.ts` |
| Paired client: a phone or a web page (`paired-host-packages.ts`, `paired-host-updater.ts`, `plugin-transfer.ts`) | the Host installs the commit that was reviewed, and its answer is held to the reviewed id | yes: `signal`, sent as the Host's own cancel | Host-side | a toggle is queued until the Host answers; after a change its rows are read back | Host-side; no rollback from a device | `paired-host-packages.test.ts`, `paired-host-updater.test.ts`, `plugin-transfer.test.ts`, `mirrored-toggle-receipt.test.ts`, `uninstall-plugin.test.ts` |

### 5. A chat on a paired device uses the Host's plugins

A phone or a web page assembles its own turn, from its own plugin manager. The plugins it installs run on the Host, so without help its chats never see their tools or skills.

- **Reading.** `plugin_agent_catalog_get` (feature `plugins.agent`) answers the Host's plugin tools and skills with a revision, and only to the owner's devices. A member's device gets empty lists. Tools that act on the Host's own screen, clipboard or browser windows are left out, and so are names an app or module tool already owns. The device keeps the answer in `lib/plugin/agent-catalog/paired-catalog.ts` and reads it again when it connects, when a plugin changes and when the copy is old.
- **Offering.** The device adds each Host tool to the turn with `runsOnHost: true`. Its own tools win a name clash, except for the sandboxed tools: a sandbox is bound on the machine that runs the turn, so the Host puts its own there. An agent's plugin-tool switch and allow-list apply as they do to local tools.
- **Admission.** The Host does not trust the entry it receives. `admitHostTools` replaces each one with the Host's current entry, drops what the Host does not offer or the caller may not use, and recomputes the permission classes, so a device cannot relabel a tool to avoid an approval.
- **Execution.** One rule, `ownsProxiedToolCall`, decides who runs a call the sidecar hands out: the Host's runtime for `runsOnHost`, the device that sent the turn for everything else. The event bus addresses the frame accordingly, and an answer is accepted only from the side the call was addressed to. Before this rule a Host also ran the tools a device's turn addressed to that device, so `ask_user`, `dispatch_agent` and plugin tools could run twice.
- **Placement.** The Host places these tools by its own rules (`lib/sandbox/paired-turn-placement.ts`): in a container on an always-on Host (ADR-0224), else by what the conversation, the character and the app settings chose. The placement the device named belongs to the device's process and is dropped. A placement the Host cannot give makes the sandboxed commands refuse, not the turn. On an always-on Host the turn's built-in shell and file tools follow the same rule (`lib/sandbox/container-turn.ts`).
- **Private content.** A turn may use the network only when the device and the Host both find no private content in the run (ADR-0243). The Host reads its own run records, because the device's answer alone proves nothing. A member's turn stays fenced. On the device, `bindToolCallEgressRun` names the run whose content a call carries, so the approval step can check it. It gives the call no authority.
- **Turn id.** The Host runs the turn under its own id. It keeps the device's id as `clientTurnId`, the sidecar repeats that on every frame of the turn, and the device's transport reads it back as `turnId`. Without this the device dropped the frames as another turn's: no live reply and no approval card.
- **Workspace.** The first message binds a conversation to the Host without changing the folder the person chose. The folder of the automatic workspace is made and trusted on the Host, not on the device.
- **Limits.** Chats that do not run on the Host's built-in agent (an external agent, a direct provider connection on the device) do not get Host tools. Context providers, hooks, slash commands and message renderers of a Host plugin do not reach a device's chat either.

## Consequences

- A new environment that replaces packages, or a new failure mode, starts by adding a scenario or a gap to `contract.ts`. Code review then sees a contract change instead of a local fix.
- The gaps are explicit. What is left: a headless reconcile starts after the commit, so it has nothing to check, fail or cancel before it. Closing one means adding the check or cancel point before the commit, then deleting the gap entry.
- A cancel of a Host change is a second request, so the two may arrive in either order and from any device. The Host remembers a cancel that came first for 30 seconds, and it matches one only to a change of the same authenticated device, command and id. The cancelled change itself answers `plugin_change_cancelled`; the cancel only confirms it was delivered, so a caller waits for the change to learn what became of it. `cognia-agent api call` does this on Ctrl-C.
- A cogpack import cancelled halfway keeps the members it installed and records them, with the rest listed as cancelled, the way it records a partial failure. Cancelled before the first one, it records nothing.
- A package that was kept while its runtime could not come back is recorded as `restartRequired` on the plugin's lifecycle record by the shared replacement, whoever ran it. The plugin pages show it, paired clients receive it with the row, and `plugin_list` reports the status `restart_required`. It is cleared when the plugin runs again, is switched off, or its Host has restarted.
- Plugin data takes part in the contract (plan P1). Before a data migration, the plugin's rows are copied into a snapshot in the same transaction. A failed update and a crash recovery undo the migration that update ran from that snapshot. An explicit rollback restores it only after confirmation. When the copy will not fit, the user chooses between migrating without one and cancelling the upgrade. A headless Host, with nobody to ask, migrates without one. Either way, the plugin's page shows which data version has no snapshot.
- The headless Host and paired clients were aligned last (plan P5), and the list of environments that did not run the suite is gone. A package change a paired device or a remote API caller asks a Host for no longer runs in Rust first. The RPC arm hands every caller other than the Host's own service principal to the Host's plugin manager, on the desktop and on a headless Host alike. The manager stops the runtime, calls the native command back as the service principal, and restores the runtime. A desktop Host therefore applies such a change at once instead of on its next reload.
- A phone or a web page installs, updates and uninstalls plugins on the Host it is paired with, so a Host without a desktop needs nobody sitting at it. `plugin_install_from_github` and `plugin_uninstall` take an interactive approval from a device that administers the Host: the owner's device has it at once, another shows a code to approve there. A Host that accepts them advertises `plugins.packages`; an older one demanded a signed policy no client can present, and the device says it is too old.
- The trust boundary for unsandboxed JavaScript (ADR 0013) is the Host's. A plugin's page on a paired device shows whether the Host trusts it, through `plugin_frontend_trust_get`, and changes that through `plugin_frontend_trust_set`, which takes the same interactive approval as an install. This is the only way to trust a plugin that was placed in the folder of a Host nobody sits at. The Host answers only for a plugin it has installed. An install is trusted at the same time: the review on the device says that the code runs unsandboxed on the Host, and approving it sends `trustFrontend`. The Host records the trust once the package is confirmed and before it starts it, and withdraws it when the plugin is uninstalled, on any host. A server Host keeps its trust in `plugin-state.json`, so the plugin also starts after a restart. In the terminal it lasts for the session. Without the field, such a plugin is installed and stays stopped.
- From a device a plugin starts with its default settings, and missing dependencies, conflicts and command-line tools are the Host's to resolve: the review names a missing dependency instead of installing it.
- A server Host copies each plugin's lifecycle record into its row, because the row is all a paired device sees. Without the copy every running plugin read as switched off there.
- Whether a plugin may run on a Host without a screen is decided once, from its manifest, before it loads. A manifest that leaves `headless` out inherits from `browser` or `tauri`. An earlier version decided it a second time at each call and refused the registrations of a plugin that had only inherited support, so `cognia-ocr`, `cognia-screenshot` and `cognia-prompt-templates` were offered on such a Host and then failed to start.
- What only a screen shows is skipped on a runtime without that part, for every plugin. The entry modules of declared views, panels, renderers and looks are not loaded. Quick actions, menus, shortcuts, panels and listeners to them do nothing and return a disposer, so the tools and jobs beside them still start. A call that acts on a screen, or whose absence would go unnoticed, is refused. A test makes every registration and listener in the API catalog take one of the two sides.
- A plugin with a front and a back stays one package. A main entry that cannot be imported without a page is replaced on such a Host by `runtimeCompatibility.headless.entrypoint`, and a contribution that names `main` follows it.
- What is left: a headless reconcile of a change the Host did not make itself still stops the plugin only after the package changed, because the event arrives after the commit. A GitHub install a device asks for binds the repository and ref it named. A device that wants a reviewed version bound stages the install with `deferCommit` and commits it with `expectedVersion`.
- The contract is about the host's behaviour. It does not change the plugin contract (`@cognia/plugin-contract`), so the authoring kit pin is unaffected.
