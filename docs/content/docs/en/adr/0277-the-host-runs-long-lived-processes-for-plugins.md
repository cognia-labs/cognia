---
title: "0277 — The Host runs long-lived processes for plugins"
description: "A plugin declares a long-lived local process in its manifest, and the Host starts it, assigns its ports, checks its health, shows it in the conversation's side bar and stops it. Processes have a workspace or an app scope, survive the plugin's interface and an app restart or update, and end with every other quit. Amends ADR-0083 with a fifth panel kind and ADR-0229 with the meaning of PORT."
---

# ADR 0277 — The Host runs long-lived processes for plugins

**Status:** Accepted. Implemented for the desktop app on macOS and Linux. Plan `docs/plans/2026-12-24-persistent-plugin-processes.md`.
**Date:** 2026-12-24
**Amends:** [ADR-0083](./0083-context-workbench) (a fifth kind of plugin panel), [ADR-0229](./0229-per-workspace-port-leases) (what `PORT` holds in one case)
**Related:** [ADR-0231](./0231-sandbox-snapshots-join-rootfs-and-workspace) (sandbox previews), [ADR-0249](./0249-a-background-jobs-completion-reaches-the-agent) (background jobs), [ADR-0196](./0196-a-library-crate-links-tauri-only-when-asked) (crate layers), [ADR-0214](./0214-the-chat-dock-is-a-tabbed-browser-that-remembers-each-task) (chat dock)

## Context

A plugin starts programs with `ctx.shell.spawn`. Such a child ends after 10 minutes and belongs to the plugin's own lifetime. That fits a build. It does not fit a dev server, a local model server, a database or a file watcher.

Plugins work around this. One restarts its server every 10 minutes and compares pids to find out whether the port is really its own. Others tell the user to start a program by hand and to paste its address.

The job supervisor in `crates/cognia-jobs` already starts processes in their own group, stops the whole group with proof, and finds them again after a crash. It has no readiness, no health, no ports, and no owner that fits a plugin.

A small experiment decided one point. A Node server whose output went into a pipe of its parent died when the parent exited. The same server with its output in a file kept answering.

## Decision

1. **The Host owns the process, the plugin declares it.** The manifest field `persistentProcesses` names the program, its arguments, scope, ports, readiness and preview. The plugin starts a declaration by its id. It never supplies a command line at run time and never holds the process.
2. **The capability is general.** No Host code names a framework, a tool or a device. What only one tool needs is solved in its declaration or its plugin.
3. **There are two scopes.** `workspace` gives one instance per workspace root, `app` one for the installation. A key parameter allows several instances in one scope.
4. **It is a layer inside `cognia-jobs`,** above the existing supervisor. The layer knows an opaque owner. Declarations, grants, approvals and argument rendering stay in `cognia-plugin-runtime`.
5. **Ports are optional and assigned by the Host.** An instance gets its earlier port back, then the declared one, then one from the lease of its workspace. An `app` process has no workspace and so no lease. It gets any free port. The child's `PORT` is its own first port. `COGNIA_PORT` and `COGNIA_PORT_COUNT` keep the meaning of ADR-0229.
6. **`ready` is the Host's own finding.** For a process with ports, the listener must belong to the instance's process group and pass the declared check. An unhealthy process is shown and left alone. The Host never restarts a process on its own.
7. **A listener outside loopback stops the process,** unless the declaration says `exposure: "network"`. That needs a warning at every start and leaves a permanent mark.
8. **A restart or an update of the app hands the processes over.** They write to their log file directly, so they do not depend on the app that started them. A small watcher stops them when no new app takes over within 10 minutes. It is a shell loop and not a part of the app, because an update may replace the app's own files meanwhile. On macOS the user replaces the app by hand, so the app asks when it quits after an update was opened. Every other quit stops everything. After a crash, survivors are stopped at the next start.
9. **The Host draws the panel.** `contextPanels` gets the kind `process`, which needs no plugin code. A plugin with its own React panel embeds the same view. A plugin with a live process is not suspended as idle, because that would remove its panel.
10. **The preview is a sandboxed frame on `127.0.0.1`.** The global CSP and the CSP of plugin webviews do not change.
11. **It needs the new permission `process:persistent`,** which any plugin may ask for, and an approval of the full command per plugin, declaration and scope root. The contract is marked experimental.
12. **A plugin may talk to its process through standard input,** when the declaration says `stdin: "open"`. The Host then holds both ends of the pipes: it hands over what the plugin writes, and keeps standard output apart from the log. The approval says so before the start, because a program such as an interpreter does what it is told. Such a process cannot outlive the app, so a restart or an update stops it.

## Difference from ADR-0231

Sandbox previews get a host name of their own and refuse `127.0.0.1`, because ports on one host share cookies. This decision does not change that rule. A sandbox runs content that must not reach the Host. A persistent process runs on the Host as the user, after an approval, so cookie isolation in the browser takes nothing away from it. The app CSP admits only `127.0.0.1` for frames and must not be widened. What remains is that two previews of the same app share a login cookie, as they do in a browser.

## Consequences

- A plugin gets a server, its output, its preview and its error handling from the manifest alone, in every plugin runtime. JavaScript and Python plugins also start and stop it from code. A callback cannot cross to Python, so a Python plugin waits for a start with `waitUntilReady` instead of listening to changes.
- `ctx.shell.spawn` keeps its limit and its meaning.
- Agent jobs keep their slots: at most 4 persistent processes per plugin and 8 per Host.
- A persistent process does not count as running work when a Host asks whether it may update itself. Otherwise one server would block updates for good.
- The rate limit on job output does not apply, because the output no longer passes through the Host. The Host cuts the file by size and stops a process that floods it.
- Every instance keeps the parameters of its last start in the Host's database, so that the user can start it again, also after the app did. They are shown in the command line anyway and are never secrets.
- What a plugin writes to a process is not shown and not logged. What the process answers is in its log.
- A process that was handed over is no longer a child of the app, so its exit code is unknown.
- A quit through the Dock or a logout on macOS does not pass the point where an app can ask or wait. The app's cleanup now runs there too, so the processes stop, but there is no question.
- Forgotten processes hold memory until they are stopped or the app quits. The Job Center shows their age. There is no time limit, because that is the problem being solved.
- Not in the first version: Windows, where the supervisor cannot prove who owns a listener; sandboxed and remote conversations; phones and browsers.

## Considered options

- **Raise the limit of `ctx.shell.spawn`.** Rejected: the process stays invisible, tied to the plugin context and without a port of its own.
- **A second supervisor for plugins.** Rejected: it repeats group stop, stop proof and recovery.
- **A daemon outside the app.** Rejected: nobody would see it or stop it. The handover gives the useful part with a time limit.
- **Previews through the sandbox gateway.** Rejected for the first version: its host names would need a wider app CSP to be embedded. Remote clients will use that gateway later.
- **Plugins draw their own panels only.** Rejected: every plugin would handle the same dozen situations again, and plugins without React could not take part.
