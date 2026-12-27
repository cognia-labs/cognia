# The Host runs long-lived local processes for plugins

| Field   | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status  | All packages are built, WP9 and the Python API included, but no released plugin uses them yet. Checked in the real app on macOS, and on Linux in a small app that is built from the same parts (section 13). Not checked: the whole app on Linux, an AppImage, and a real update                                                                                                                                                                                                                                                                                                                     |
| Depth   | Heavy: native process supervision, a public plugin contract, a permission, a security boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Scope   | `crates/cognia-net`, `crates/cognia-jobs`, `crates/cognia-plugin-runtime`, `src-tauri`, `packages/plugin-contract`, `packages/plugin-ui`, `lib/plugin`, `lib/jobs`, `lib/updates`, `components/shell`, `components/plugins`                                                                                                                                                                                                                                                                                                                                                                          |
| Source  | A plugin needed a server that outlives its panel. The capability asked for is a general one, for every plugin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Related | [ADR-0083](../content/docs/en/adr/0083-context-workbench.md) side panels, [ADR-0214](../content/docs/en/adr/0214-the-chat-dock-is-a-tabbed-browser-that-remembers-each-task.md) chat dock, [ADR-0229](../content/docs/en/adr/0229-per-workspace-port-leases.md) port leases, [ADR-0231](../content/docs/en/adr/0231-sandbox-snapshots-join-rootfs-and-workspace.md) sandbox previews, [ADR-0249](../content/docs/en/adr/0249-a-background-jobs-completion-reaches-the-agent.md) background jobs, [ADR-0196](../content/docs/en/adr/0196-a-library-crate-links-tauri-only-when-asked.md) crate layers |
| Next    | A first released plugin that uses it. The changes made while building are in section 12, the checks in the real app in section 13                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

> **Executive summary**
>
> - **Change.** A plugin declares a long-lived process in its manifest: a dev server, a local model server, a database, a file watcher. The Host starts it, assigns ports, checks its health, shows it and stops it. The plugin asks for it by name and never holds the process.
> - **Reason.** `ctx.shell.spawn` ends every child after 10 minutes and ties it to the plugin's own lifetime. Other plugins ask the user to start a server by hand and paste its address.
> - **How.** The job supervisor in `crates/cognia-jobs` gains one more owner and a small state machine above it. There is no second supervisor. The time limit is gone for these processes, not raised, and nothing restarts them on a timer.
> - **Interface.** The Host draws a panel for the process in the side bar of a conversation. A plugin with its own React panel can place the same view inside it.
> - **General by construction.** No Host code names a framework, a tool or a device. Four different kinds of process are the acceptance test, and none of them is a mobile tool.

## Decisions

|     | Question                                   | Decision                                                                                                                                                                                                                                                         |
| --- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | What happens when the app quits?           | A restart and an update keep the processes. The new app takes them over. If none does within 10 minutes, they are stopped. On macOS, where the user replaces the app by hand, the app asks when it quits after an update was opened. Every other quit stops them |
| Q2  | Who draws the panel?                       | The Host, through the existing side panel registration. Plugins may embed the same view in their own React panel. The global CSP stays as it is                                                                                                                  |
| Q3  | A process that listens on every interface? | Allowed when the manifest declares it, with its own warning before the start and a permanent mark in the Job Center. Without the declaration it is stopped                                                                                                       |
| Q4  | Processes driven over stdin?               | A package of its own, WP9. Built                                                                                                                                                                                                                                 |
| Q5  | Which plugins?                             | Every plugin that has the new permission. Marked experimental                                                                                                                                                                                                    |

## Terms

| Term                   | Meaning                                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Persistent process** | A long-lived process that the Host runs for a plugin                                                                   |
| **Declaration**        | The manifest entry that describes it: program, arguments, scope, ports, readiness                                      |
| **Scope**              | `workspace`: one per workspace root. `app`: one for this installation                                                  |
| **Instance**           | One running or ended persistent process: account, plugin, declaration, scope root and optional key                     |
| **Key**                | The value of one declared parameter. It allows several instances in one scope, for example one per device or per model |
| **Handover**           | The passage of running instances from a quitting app to the next one                                                   |

"Service" and "managed process" are avoided. `PluginServiceDef` means an external service, and `src-tauri/src/process_registry` calls every OS process a managed process.

## 1. Plugins have no way to keep a process running

- **Situation.** A plugin starts a program with `ctx.shell.spawn`. That is right for a build or a one-off command.
- **Complication.** A server or a watcher has a different life. It should outlive the panel, a plugin reload and 10 minutes. Someone must assign its port, see it and stop it.
- **Question.** How does any plugin get such a process without holding a process, a port or a socket itself?
- **Answer.** The Host owns the process. The plugin supplies the declaration, the workflow and the interface around it.

### What has to fit

The design is measured against these kinds and not against one plugin. The right column shows where the need exists today.

| Kind                                                                                                        | Scope              | Ports           | Ready when               | Today                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------- | ------------------ | --------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web dev server                                                                                              | workspace          | leased          | HTTP answer              | Site previews (`lib/sites/preview.ts`) and `launch.json` type a command into a terminal                                                                  |
| Backing server for the whole machine: model server, database, sandbox server, browser with a debugging port | app                | leased or fixed | HTTP answer or open port | `playwright-mcp` and `zhihu-content-pipeline` tell the user to start a browser on port 9222. `e2b-sandbox` asks for the address of a server on port 8000 |
| Watcher or worker                                                                                           | workspace          | none            | a line of output         | Only `shell.spawn`, for 10 minutes                                                                                                                       |
| Several of one kind: one per device or per model                                                            | either, with a key | leased          | HTTP answer              | A mobile development plugin in progress                                                                                                                  |
| Driven over stdin                                                                                           | workspace          | own             | a line of output         | The same plugin. WP9                                                                                                                                     |

### Goals

| Goal                                            | Today                                                               | Target                                                                      | Accepted when                                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| G1. No time limit                               | Killed after 600 000 ms                                             | No limit, and no restart to work around one                                 | A fixture keeps its pid for 24 h of fake time and for a real run longer than 10 minutes                                           |
| G2. Independent of the interface                | Disposed with the plugin context                                    | Survives a closed panel, a closed chat, a plugin reload and a window reload | One test per event: same pid, and `list()` finds the instance again                                                               |
| G3. An update does not end the work             | Everything stops when the app quits                                 | A restart or an update hands the instances over                             | Same pid and a working log before and after a real restart                                                                        |
| G4. Ports without collisions                    | The plugin picks from a fixed list                                  | Assigned by the Host and stable per instance                                | Two worktrees run the same declaration at once                                                                                    |
| G5. The Host proves the server is the right one | The plugin compares pids from `lsof`                                | `ready` needs a listener in the instance's process group                    | Another program on the port never yields `ready`                                                                                  |
| G6. One panel for every process                 | Each plugin builds its own                                          | A panel kind drawn by the Host                                              | A Python plugin gets start, output, preview and errors from the manifest alone                                                    |
| G7. No leftovers                                | By the code, a child outlives a window reload until its own timeout | Every instance ends with its owner                                          | Tests for disable, uninstall, update of the plugin, revoke, lock, workspace removal, quit, crash and a handover that nobody takes |
| G8. General                                     | -                                                                   | No framework, tool or device name in Host code                              | The four fixture declarations of section 10 pass, and a review rule covers later changes                                          |

### Scope

- ✅ **In scope:** the desktop app on macOS and Linux, all plugin runtimes, both scopes.
- ⏭️ **Deferred, with room left in the contract:**
  - Phones, paired browsers and a headless `cognia-server` (P2, section 7).
  - Windows. The supervisor cannot prove there that a process group is empty or owns a listener (`cfg!(unix)` in `JobSupervisor::new`). The capability reports `false` until spike S3 shows a method.
  - Automatic restart after a failure. It hides the error. The panel offers Restart.
  - Start order between several processes. The plugin starts them in order today.
  - Moving Site previews and `launch.json` to this layer. The layer takes any owner, so nothing stands in the way.
- ❌ **Not supported:**
  - Conversations in a sandbox or on a remote Host. The process would run outside that sandbox. `start` refuses.
  - Containers. They do not belong to the process group, so ownership cannot be shown. The sandbox pool runs containers.
  - Programs that move themselves into the background. The declaration must use the foreground form.
  - Taking over a process the user started. The Host never stops what it did not start.
  - A free command line at run time. That stays with `ctx.shell.spawn`.

## 2. Most of the machinery exists

Checked in the working tree at `1f861b7738`.

| Fact                                                                                                                                                        | Source                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `ctx.shell.spawn` is limited to 10 minutes, 4 per plugin and 16 in total. A kill reaches the direct child only                                              | `MAX_SHELL_TIMEOUT_MS` in `api_bridge.rs`; `process_ops.rs`                                        |
| The job supervisor starts each job in its own session, stops the whole group and proves that it is empty. It stores jobs in SQLite                          | `spawn_attributed`, `stop_job` in `crates/cognia-jobs/src/supervisor.rs`                           |
| It has no readiness, health check, port or plugin owner. A session job ends 30 s after its chat closes, an app job after 24 h                               | `JobOwner`, `limits.rs`                                                                            |
| It reads the output through a pipe. A Node 26 server died after its parent exited when its output was a pipe, and kept answering when its output was a file | `spawn_attributed`; measured with a two-file experiment on macOS                                   |
| It can take over a process of an earlier app run by pid and start time. It leaves a job alone while the earlier Host still runs                             | `reconcile_on_boot`, `adopt`                                                                       |
| A restart asked for by the app has its own exit code. Its cleanup runs before the new app starts. Safe mode uses the same code                              | `handle_run_event` in `src-tauri/src/shutdown.rs`; `restart_in_safe_mode`                          |
| On macOS an update opens the download page. The user quits and replaces the app, and for the app that is an ordinary quit                                   | `withMacHandoff` in `lib/updates/adapters/desktop-adapter.ts`                                      |
| Every workspace root has a durable block of 10 ports. A lease does not reserve the socket                                                                   | ADR-0229; `crates/cognia-core/src/workspace_env.rs`                                                |
| The Host can list listening sockets with address and pid. One lookup took 0.06 s, or 0.04 s for one process group (three runs each, macOS)                  | `list_listeners` in `crates/cognia-local-browser/src/dev_servers.rs`                               |
| The plugin program allowlist compares the file stem only: `/tmp/x/tool` matches `tool`                                                                      | `program_in_allowlist` in `crates/cognia-plugin-runtime/src/lib.rs`                                |
| `cliTools` already describes programs and arguments safely: a named requirement or a file in the plugin, and one argument per parameter                     | `PluginCliBinaryRef`, `PluginCliArgvToken`                                                         |
| A plugin can already register a tab in the side bar of a conversation, with four kinds of body: `module`, `webview`, `a2ui`, `chat`                         | `plugin-context-panel.ts`, `context-panels-bridge.ts`                                              |
| The dock keeps the panels of a conversation mounted when it is closed or an artifact is in front                                                            | `concealed` in `context-workbench.tsx`                                                             |
| A plugin panel cannot say why it does not work here. Host panels can                                                                                        | `HostContextPanelDefinition.unavailable` in `panel-availability.ts`                                |
| Suspending an idle plugin removes its panels                                                                                                                | `suspendPluginInner`, `unregisterPluginContributions` in `manager.ts`                              |
| Native code cannot tell a disabled plugin from a suspended one, and the native disable command has no caller                                                | `writeBackendStatus` in `manager.ts`                                                               |
| The app CSP allows frames from `http://127.0.0.1:*`, and one such sandboxed frame already ships                                                             | `tauri.conf.json`; `sandbox-desktop-viewer.tsx`                                                    |
| Tauri before 2.0.0-beta.20 let a framed page call commands. 2.12.2 is installed                                                                             | [GHSA-57fm-592m-34r7](https://github.com/tauri-apps/tauri/security/advisories/GHSA-57fm-592m-34r7) |

## 3. A thin layer on the job supervisor is enough

| Option                                            | Result                                                                                       | Decision  |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------- |
| A. Raise or renew the `shell.spawn` limit         | The process still belongs to the plugin context, stays invisible and keeps its port problem  | Rejected  |
| B. A second supervisor in `cognia-plugin-runtime` | Repeats group stop, stop proof, logs, takeover and quit handling                             | Rejected  |
| C. **A layer inside `cognia-jobs`**               | Reuses all of that. Plugin rules stay in `cognia-plugin-runtime`                             | ✅ Chosen |
| D. A terminal tab per server                      | Right for the user's own commands. No health, no ownership, no result for the plugin         | Rejected  |
| E. A daemon outside the app                       | Nobody would see it or stop it. The handover gives the useful part of this with a time limit | Rejected  |

```mermaid
flowchart LR
  UI["Process panel, plugin panel,<br/>plugin tool"] -->|"start(id, params)"| Api["ctx.persistentProcesses"]
  Api --> Gate["cognia-plugin-runtime<br/>declaration, grant, approval, arguments"]
  Gate --> Layer["cognia-jobs: persistent processes<br/>instances, ports, state, checks"]
  Layer --> Super["JobSupervisor<br/>process group, stop"]
  Layer --> Lease["cognia-core<br/>port lease"]
  Layer --> Sockets["cognia-net<br/>listeners"]
  Super --> Child["Process"]
  Child --> Log["Log file"]
  Layer -->|"changed"| UI
  Layer -->|"changed"| Center["Job Center"]
```

> Figure 1: the plugin names a declaration, and every step from the command line to the socket belongs to the Host.

| Concern                                                | Owner                                                          | Why there                                                                                   |
| ------------------------------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Listing sockets, bind address, filter by group         | `cognia-net`, moved from `cognia-local-browser`                | `cognia-jobs` may not depend on a domain crate                                              |
| Instances, ports, states, checks, limits, handover     | `cognia-jobs`, new module `persistent`                         | Next to the supervisor and its store. It knows an opaque owner id and nothing about plugins |
| Declarations, grant, approval, arguments, network rule | `cognia-plugin-runtime`, new module                            | It owns grants. The new dependency points down, so the layer map needs no exception         |
| Contract and API                                       | `packages/plugin-contract`, `lib/plugin`                       | As for every plugin API                                                                     |
| Panel, view, approval, Job Center rows                 | `components/plugins`, `components/shell`, `packages/plugin-ui` | Where panels and running processes are already drawn                                        |

**Rule for later changes.** A need that only one tool has is solved in its declaration or its plugin. If the declaration cannot express it, the contract gets a general option, or the need stays out.

## 4. Contract

### Manifest: `persistentProcesses`

```typescript
interface PluginPersistentProcessDef {
  id: string
  label: string
  labelKey?: string
  scope: "workspace" | "app"
  program:
    | PluginCliBinaryRef //                             requires.binaries, or a file in the plugin
    | { kind: "workspace"; relPaths: string[] } //      first existing file in the start directory
    | { kind: "plugin-python"; module: string } //      the plugin's own Python environment
  /** The cliTools tokens, plus an assigned port. */
  argv: Array<PluginCliArgvToken | { port: string; prefix?: string }>
  /** JSON Schema, same rules as cliTools. Shown to the user, so never a secret. */
  parameters?: Record<string, unknown>
  keyParam?: string
  /** 0 to 4 ports. */
  ports?: Array<{
    name: string
    /** Tried first, then a leased port. */
    preferred?: number
    /** For a program whose port cannot be changed. No other port is tried. */
    fixed?: number
  }>
  /** Default "loopback". "network" needs its own approval. */
  exposure?: "loopback" | "network"
  env?: Record<string, string | { port: string }>
  /** Names of Host variables to pass on. */
  passEnv?: string[]
  ready:
    | { kind: "http"; port: string; path: string; status?: number; bodyIncludes?: string }
    | { kind: "listen"; port: string }
    | { kind: "output"; pattern: string }
    | { kind: "alive"; afterMs: number }
  /** Default 60 s, at most 300 s. */
  startTimeoutMs?: number
  /** Default SIGTERM and 3 s, at most 10 s. */
  stop?: { signal?: "SIGTERM" | "SIGINT"; timeoutMs?: number }
  preview?: { port: string; path?: string }
  /** "open": the plugin writes to the process, and it ends with the app. Default "closed". */
  stdin?: "closed" | "open"
}
```

The field needs the new permission `process:persistent`. The program is always resolved by the Host. The stem comparison of `shellCommands` is not used, and a workspace file must resolve to a real path inside the workspace.

An `app` process runs in a directory of its own under the plugin's data. That directory has no lease, so a port that is neither declared nor known from before is any free one.

### Runtime API: `ctx.persistentProcesses`

```typescript
interface PluginPersistentProcessesAPI {
  start(
    id: string,
    options?: {
      /** Workspace scope only. Required outside a tool call. */
      workspace?: PluginWorkspaceHandle | { sessionId: string }
      /** Directory inside the workspace. Default: its root. */
      directory?: string
      /** The id that the Host gave the tool call. */
      invocationId?: string
      params?: Record<string, unknown>
    }
  ): Promise<PersistentProcessSnapshot>
  get(instanceId: string): Promise<PersistentProcessSnapshot | null>
  list(): Promise<PersistentProcessSnapshot[]>
  stop(instanceId: string): Promise<PersistentProcessSnapshot>
  /** No longer `starting`, or still so after `timeoutMs` (default 25 s). */
  waitUntilReady(
    instanceId: string,
    options?: { timeoutMs?: number }
  ): Promise<PersistentProcessSnapshot>
  readOutput(
    instanceId: string,
    options?: {
      fromOffset?: number
      maxBytes?: number
      /** "stdout" only with an open input. Default "log": both streams together. */
      stream?: "log" | "stdout"
      /** Wait for text, up to 30 s. Default 0. */
      waitMs?: number
    }
  ): Promise<{
    text: string
    fromOffset: number
    nextOffset: number
    hasMore: boolean
    /** The process has ended, and nothing follows. */
    ended: boolean
    /** Offsets begin at 0 with every start. */
    startedAt: number
  }>
  /** Only with an open input. Up to 1 MiB. `end` closes the input afterwards. */
  write(instanceId: string, text: string, options?: { end?: boolean }): Promise<void>
  onChange(listener: (snapshot: PersistentProcessSnapshot) => void): () => void
  openPreview(instanceId: string): Promise<boolean>
}

interface PersistentProcessSnapshot {
  instanceId: string
  declarationId: string
  scope: "workspace" | "app"
  key?: string
  root?: string
  state: "starting" | "ready" | "unhealthy" | "stopping" | "stopped" | "exited" | "failed"
  reason?: PersistentProcessReason
  /** Technical text that explains the reason. Not translated. */
  detail?: string
  ports: Record<string, number>
  exposure: "loopback" | "network"
  startedAt: number
  readyAt?: number
  endedAt?: number
  /** Unknown after a handover. */
  exitCode?: number
}
```

Inside a tool call the workspace may be left out. The Host then uses the root that is fixed for that call (`resolveInvocationRoot`). The project that happens to be on screen is never used. `start` returns as soon as the process exists, so a tool call does not wait for a slow first build.

A Python plugin has the same API without `onChange`, because a callback cannot cross its stdio. It waits with `waitUntilReady` instead. Its tool calls carry the invocation id of the Host, which comes back with every `ctx` call, so two tool calls at once start their processes in their own workspaces. A Python tool call has 120 seconds, and its process is ended after that. The question before a start therefore stays on screen for 90 seconds, and `waitUntilReady` waits for 25 by default.

### Standard input

A process with `stdin: "open"` is talked to. Its input and its standard output are pipes that the Host holds:

- **Input.** Writes keep their order. A write resolves when the pipe has taken the text, so a process that does not read holds its writer back. After the end of the process, or of its input, a write is refused with `input_closed`.
- **Standard output** is kept apart in memory, the last 8 MiB of it, because a line of standard error in between would break a protocol. It is also written to the log, so the user sees both streams as with every other process.
- **Handover.** There is none. The pipes end with the app, so a restart or an update stops the process.
- **Approval.** The dialog says that the plugin will send input that is not shown.

### State

```mermaid
stateDiagram-v2
  [*] --> starting: approved, ports assigned, spawned
  starting --> ready: ownership and readiness shown
  starting --> failed: deadline, wrong listener, exit
  ready --> unhealthy: 3 checks failed
  unhealthy --> ready: check passed
  ready --> exited: process ended
  unhealthy --> exited: process ended
  starting --> stopping: stop
  ready --> stopping: stop
  unhealthy --> stopping: stop
  stopping --> stopped: group is empty
  stopping --> failed: group not proven empty
```

> Figure 2: only the Host's own proof leads to `ready`, and no edge leads from an ended state back to a running one.

| Rule           | Detail                                                                                                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same request   | A second `start` with the same parameters returns the running instance. Other values give `running_with_other_options`                                                                          |
| Order          | One lock per instance. `start` during `stopping` waits. `stop` during `starting` cancels                                                                                                        |
| Grant          | Checked again after the spawn. The supervisor starts asynchronously, so no permission lock can be held across it. A grant that was revoked meanwhile stops the process                          |
| Checks         | While starting: a connect every 500 ms, then the listener lookup and the declared check. When ready: the check every 10 s, the lookup every 60 s. Each has 2 s                                  |
| Without a port | `output` and `alive` are checked once. After that the instance is `ready` until it ends. It is never `unhealthy`                                                                                |
| Sleep          | A gap of more than 30 s between two checks resets the failure count                                                                                                                             |
| Unhealthy      | Is shown. The Host does not stop or restart the process                                                                                                                                         |
| Port lost      | If another program takes the port after the spawn, the Host stops its own child and tries the next port, at most twice and only before `ready`. A `fixed` port fails at once with `port_in_use` |

Reasons are a closed list that the interface translates: `not_supported`, `permission_denied`, `approval_declined`, `program_not_found`, `directory_outside_workspace`, `sandboxed_session`, `limit_reached`, `ports_exhausted`, `port_in_use`, `running_with_other_options`, `start_timeout`, `exited_before_ready`, `exposed_without_declaration`, `listener_not_owned`, `listener_tool_missing`, `check_failed`, `output_flood`, `interrupted`, `handover_expired`, `stop_unconfirmed`, `owner_removed`.

### Ports

1. An instance that ran before gets its old port if that is free.
2. Otherwise `preferred`, then the lease from its last port downward. The first port stays free for the project's own dev server, which reads it from `PORT`. Without a lease it is any free port.
3. A port given to one instance is not given to another one in the same scope, also when the first is not running.

The child receives `COGNIA_PORT` and `COGNIA_PORT_COUNT` unchanged. Its `PORT` is its own first port. ADR-0229 sets `PORT` to the first port of the block for every process, so ADR-0277 names this exception.

### Network access of the plugin

A plugin cannot know a leased port in advance. `networkAccess` gets a second list, `processes`, next to `rules`:

```json
{ "process": "api", "port": "http", "methods": ["GET"], "paths": ["/status"] }
```

It admits `http://127.0.0.1:<assigned port>` while an instance of that declaration, owned by the same plugin, is `ready` or `unhealthy`. The TypeScript check and the Rust check share one fixture file, and both apply it to redirects.

### Storage and output

Two tables in `jobs.sqlite`: `persistent_processes` with identity, declaration digest, parameters, job, state, reason, ports and a revision that only grows, and `persistent_process_approvals` with account, plugin, declaration digest and scope root. The last ended row of an instance stays for its port and its error. Uninstalling the plugin, deleting the account or removing the workspace deletes the rows.

The process writes to its log file directly, and the Host reads the file. That is what lets it survive a handover. The limiter that sits in the pipe today does not apply. The Host therefore checks the size every second, cuts the file at 64 MiB and stops a process that writes more than that between two checks (`output_flood`).

## 5. Every ending has one owner

| Event                                                  | What happens                                                                        | Signal                                                                                              |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Panel or chat closed, window reloaded, plugin reloaded | Keeps running                                                                       | After a reload the manager declares again. Same digest, same instance                               |
| Plugin idle                                            | A plugin with a live instance is not suspended. Otherwise its panel would disappear | New condition in `suspendIdlePlugins`                                                               |
| Stop by the user or the plugin                         | Stopped                                                                             | `stop`                                                                                              |
| Plugin disabled, uninstalled or updated                | Stopped                                                                             | **New:** the manager calls a native release with the reason                                         |
| Permission revoked or expired                          | Stopped                                                                             | Next to `release_shell_processes`, plus a timer                                                     |
| Account locked, signed out or switched                 | Stopped, as plugin processes are today                                              | `activate_account`, `teardown_account_runtimes`                                                     |
| Workspace archived or deleted                          | Its instances are stopped before the port lease is released                         | Before `require_idle`                                                                               |
| Restart or update of the app                           | Handed over                                                                         | Below                                                                                               |
| Any other quit                                         | Stopped                                                                             | `JobSupervisor::shutdown`, now also where macOS ends the app without asking it first (Dock, logout) |
| Crash of the app                                       | Stopped at the next start, with the reason `interrupted`                            | `reconcile_on_boot`                                                                                 |

### Handover

```mermaid
sequenceDiagram
  participant A as Quitting app
  participant W as Watcher
  participant P as Process
  participant B as New app
  A->>A: restart or update wanted
  A->>W: start with instances, deadline and marker file
  A->>A: mark instances as released
  A-->>P: exit without stop
  Note over P: keeps running, writes to its log file
  alt new app starts in time
    B->>B: take over by pid and start time
    B->>P: check group, listener, readiness
    B->>W: remove the marker, watcher ends
  else nobody within 10 minutes
    W->>P: stop the group
    W->>W: record handover_expired
  end
```

> Figure 3: from the moment the app quits until the next one has taken over, there is always someone who can stop the process.

| Point          | Rule                                                                                                                                                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Intent         | `relaunchApp` announces it before the restart, and takes it back if the app is still there. The announcement holds for 60 s. It is not read from the exit code, because safe mode uses the same code, starts without plugins and must stop everything               |
| macOS          | If the user opened an update in this run and an instance is live, quitting asks whether to keep the processes for the update. Closing the question means stop, and so does no answer within 2 minutes. Quitting through the Dock and a logout cannot ask            |
| Overlap        | The new app can start before the old one is gone. The supervisor would then leave the jobs to the old Host. The release mark overrides that                                                                                                                         |
| Watcher        | A detached shell loop that waits for a marker file to go. It is not part of the app, because an update may replace the app's files. Before every signal it compares pid and start time. If it cannot be started, there is no handover and the processes are stopped |
| Locked account | The new app takes the process over before the unlock and shows it afterwards. If nobody unlocks before the same deadline, it is stopped                                                                                                                             |
| Changed plugin | After the unlock the plugin must be enabled, hold its grant and have the same declaration digest. Otherwise the instance is stopped                                                                                                                                 |
| Exit code      | Unknown for a process that was handed over, because it is no longer a child. The row says so                                                                                                                                                                        |

A crash is not a handover. There is no watcher in that case, and Q1 keeps processes only for a restart and an update.

### Failures

| Failure                                            | What the user sees                                                | Way out                                        |
| -------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------- |
| Program missing                                    | The name and the PATH that the Host uses                          | The help link of the requirement, then Restart |
| Listens on every interface without the declaration | Stopped, `exposed_without_declaration`                            | The plugin author fixes the declaration        |
| Moved itself into the background                   | `listener_not_owned`. The Host does not touch the unknown process | Foreground form in the declaration             |
| `lsof` and `ss` missing                            | `failed`, never `ready`                                           | Install one of them                            |
| Stop not proven                                    | `stop_unconfirmed` with the pid. The port stays blocked           | Try again or use the OS                        |
| Old app, new plugin                                | The plugin says that the app is too old                           | `engines.cognia`                               |

## 6. The Host draws the panel in the side bar

Plugins already register side panels with `contextPanels`. A fifth kind joins `module`, `webview`, `a2ui` and `chat`:

```json
{
  "id": "server",
  "kind": "process",
  "process": "api",
  "resourceKinds": ["session"],
  "activity": "preview-run",
  "label": "API server",
  "labelKey": "panel.server",
  "startTool": "start_api"
}
```

The Host renders the whole body: start, state, ports, output, preview, errors, restart and stop. Its Start button starts the process itself, or calls `startTool` if the panel names one: a tool of the plugin that chooses the values, in the same way as `activateTool` of the `a2ui` kind. A process with required parameters needs one. A panel for the scope `workspace` accepts only what belongs to a conversation: `session`, `artifact` and `canvas-document`. The panel works for every plugin runtime, because nothing in it is plugin code.

A plugin with its own React panel places `<PersistentProcessView instanceId />` from `@cognia/plugin-ui` inside it. It is the same component with the same rules.

| Situation                                        | Behaviour                                                                                        | Built on                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| Another tab in front, dock closed                | The panel stays mounted. The frame is unloaded after 60 s out of sight                           | `concealed`, `retention: "stateful"`                                  |
| Another conversation                             | The panel is unmounted and the process keeps running. Coming back loads the page again           | Resource scope of the workbench                                       |
| Artifact in front                                | The panel stays with the conversation                                                            | `scope: "session"`, which the bridge sets for this kind               |
| Two conversations, one workspace                 | Both show the same instance. Nothing starts twice                                                | Instance identity                                                     |
| Several keys in one scope                        | The one this conversation used last. If there is none, a list to choose from                     | A record in memory, per conversation                                  |
| `app` scope                                      | The same instance in every conversation                                                          | Instance identity                                                     |
| No workspace, or no folder in it                 | The reason, and the way to add one                                                               | `unavailable` with the reasons `no-project`, `no-project-root`        |
| Sandboxed or remote conversation, phone, browser | The reason. No dead button                                                                       | Two new unavailable reasons                                           |
| Started by an agent                              | A badge on the tab until the panel is seen, also when the process ends. The panel in front stays | `getBadge(resource)`. `setBadge` counts for all conversations at once |
| Starting, failed, exited, unhealthy              | State, reason, last output, Restart                                                              | Snapshot                                                              |
| No port, or no `preview`                         | Output fills the panel                                                                           | Declaration                                                           |
| Page refuses to be framed                        | "Open in the side browser"                                                                       | As `code-server-web-frame.tsx`                                        |
| After an update                                  | The tab is remembered. The view returns after the takeover                                       | `dock-tabs-store`, handover                                           |
| Plugin disabled                                  | The tab goes and the process stops                                                               | Existing unregister                                                   |
| Second window                                    | Its own frame, the same instance                                                                 | Event with a revision                                                 |

### The frame

`sandbox="allow-scripts allow-same-origin allow-forms"`, `referrerPolicy="no-referrer"`, no `allow`. The address comes from the instance and never from the plugin. The page has another origin than the app, so `allow-same-origin` gives it its own storage and nothing of the app's.

**Difference from ADR-0231.** Sandbox previews get their own `p-<id>.localhost` name and refuse `127.0.0.1`, because ports share cookies. This design uses `127.0.0.1`:

- The app CSP admits only that host for frames, and it must not be widened.
- A sandbox runs content that must not reach the Host. A persistent process runs on the Host as the user, after an approval. Cookie isolation in the browser takes nothing away from it.
- What remains is practical: two previews of the same app share a login cookie, as they do in a browser.

ADR-0277 names this difference, so that nobody reads it as a change to the sandbox rule.

## 7. Remote clients come later, on the existing gateway

P2 extends the preview gateway of ADR-0231. It already has a grant per paired device, the route `/api/sandbox/previews/<id>/` with device authentication, and the desktop relay that signs each request. P2 adds a grant whose target is a persistent process. The contract hands out an instance and a component and never promises that an address works elsewhere, so no plugin changes for it.

A headless Host needs one more thing. It updates itself only while no job runs, and a server that never ends would block that for good. Persistent processes are therefore counted separately from the start.

## 8. Security

| Threat                                                      | Control                                                                                                                                                                                                                                |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A plugin, or a prompt that steers it, starts something else | Program and argument template come from the manifest. One parameter fills one argument. Rust renders the command line from the declaration id and the values                                                                           |
| Code runs without the user knowing                          | The first start per plugin, declaration and scope root shows the full command, folder, ports and names of passed variables, and says that it keeps running. A changed declaration asks again                                           |
| Exposure to the network                                     | `exposure: "network"` has its own warning at every start, which cannot be stored, and a permanent mark in the panel and the Job Center. Without it, a listener outside loopback stops the process. The Host does not open any firewall |
| Another program answers on the port                         | The listener must belong to the instance's process group, before `ready` and every 60 s                                                                                                                                                |
| The framed page attacks the app                             | Other origin, sandbox attribute, no Tauri commands in frames. S2 tests this in the real shell, and the test stays                                                                                                                      |
| The framed page reads other loopback servers                | It reaches no more than the same page in a browser. No Cognia server on `127.0.0.1` may use a cookie as its only credential. WP6 checks the existing ones, above all the relay for a remote IDE                                        |
| Secrets                                                     | `env` is static, `passEnv` holds names only, values are neither stored nor logged. Output stays on the machine. When a plugin tool gives it to a model, the usual redaction applies                                                    |
| Personal egress is blocked                                  | `start` goes through `runPersonalEgressOperation`, and the instance is registered with `trackPersonalEgressProcess`, as `shell.spawn` does                                                                                             |
| Use of resources                                            | 4 per plugin and 8 per Host, inside the 32 jobs of the supervisor, so agent jobs keep their slots                                                                                                                                      |

## 9. What can be observed

| Signal                                                                                            | Where            |
| ------------------------------------------------------------------------------------------------- | ---------------- |
| Name, plugin, scope, ports, exposure, state, reason, age. Actions: preview, output, restart, stop | Job Center       |
| Declarations and stored approvals, with a button to withdraw them                                 | Plugin details   |
| Start, stop and refusal with the rendered command and ports, without variable values or output    | `pluginAuditLog` |
| Every change of state and every step of a handover                                                | Host log         |
| Row in the process list                                                                           | Performance page |

There are no new metrics. Eight instances cost at most one loopback request per second and one listener lookup of about 0.05 s every 7 seconds.

## 10. Delivery

### Spikes (WP0)

| Id  | Question                                                                                                                      | If the answer is no                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| S1  | Does the desktop shell show a framed `http://127.0.0.1:<port>` page with a WebSocket and an image stream, on macOS and Linux? | The preview uses the side browser. The panel keeps everything else           |
| S2  | Is a Tauri command called from inside that frame refused?                                                                     | No frame at all                                                              |
| S3  | Can Windows prove that a listener belongs to the child's tree?                                                                | Windows stays unsupported                                                    |
| S4  | Does the watcher survive when the app is replaced: by hand on macOS, by the updater on Linux?                                 | No longer a question: the watcher is a shell loop and has no file of the app |

S1 and S2 were answered with yes on macOS and Linux. Section 13 has the results.

### Fixture declarations

They ship in one test plugin and stand for the kinds in section 1. None of them is a mobile tool.

| Fixture   | Shows                                                              |
| --------- | ------------------------------------------------------------------ |
| `web`     | workspace scope, leased port, HTTP check, preview with a WebSocket |
| `backing` | app scope, fixed port, `listen`, SIGINT and a slow stop            |
| `watcher` | no port, ready by a line of output, long output                    |
| `keyed`   | two keys in one workspace, `exposure: "network"`                   |

### Work packages

| WP  | Content                                                                                                                                    | Needs       | Done when                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| WP1 | Listener lookup in `cognia-net`, strict loopback check, filter by group                                                                    | -           | The dev server list behaves as before. Wildcard, IPv4, IPv6 and mapped addresses are covered                             |
| WP2 | `cognia-jobs`: owner, tables, ports, state machine, checks, output to a file, limits, separate count                                       | WP1         | All four fixtures pass from start to stop with real processes                                                            |
| WP3 | `cognia-plugin-runtime`: declarations, permission, approvals, programs, arguments, network rule                                            | WP2         | A revoke at each step leaves no process. TypeScript and Rust agree on the fixtures                                       |
| WP4 | Contract, catalog, API for TypeScript, capability flag, release reason, no suspend while live                                              | WP3         | A reload keeps the pid. Disable, update and uninstall end it                                                             |
| WP5 | Approval dialogs, Job Center, plugin details, both locales                                                                                 | WP4         | Keyboard and screen reader checks pass. Long names and paths fit                                                         |
| WP6 | Panel kind `process`, `PersistentProcessView`, the situations of section 6                                                                 | WP5, S1, S2 | One test per row of that table. A Python plugin has a working panel from its manifest alone. Both CSPs are unchanged     |
| WP7 | Handover, watcher, question on macOS                                                                                                       | WP2, WP5    | A real restart keeps pid, port and log. Without a new app nothing is left after the deadline. Safe mode stops everything |
| WP8 | ADR-0277, `CONTEXT.md`, `SUBSYSTEMS.md`, developer page with one example per kind, changeset, authoring kit                                | WP6, WP7    | Two consumers of different kinds use it: one with workspace scope and one with app scope                                 |
| WP9 | Processes driven over stdin (Q4): open input, stdout apart from the log. They cannot be handed over, because their input ends with the app | WP8         | A fixture answers commands after more than 10 minutes                                                                    |

WP1 and the types of WP4 can start at the same time. Until WP4 no plugin can reach the new code. Each package lands with its tests and can be reverted alone. There is no data to migrate, and `ctx.shell.spawn` does not change.

### Verification

| Layer      | Check                                                                                                                                                     |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rust       | `cargo test --locked -p cognia-net -p cognia-jobs -p cognia-plugin-runtime`, and the plugin runtime once more with `--features tauri-host`                |
| TypeScript | `pnpm test -- <changed files>`                                                                                                                            |
| Gates      | `pnpm audit:modules`, `pnpm audit:rust-architecture`, `pnpm audit:colocated-tests`, `pnpm lint:i18n`, `node scripts/plugin/generate-contract.mjs --check` |
| Real shell | The fixture plugin runs for 11 minutes, the window reloads, the app restarts, then quits, and no process is left. S2 is part of the script                |

The 11 minutes are on purpose. They are the only check of G1 against the real limit.

## 11. Risks

| Risk                                                        | Effect                     | Answer                                                                                         |
| ----------------------------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------- |
| Forgotten processes use memory                              | A slow machine             | Age in the Job Center, 8 per Host, ended by an ordinary quit                                   |
| Automatic lock ends a server                                | Work stops after a break   | The rule for all plugin processes today. Off by default. The panel says why and offers Restart |
| The handover leaves something behind                        | A hidden process           | The watcher, the deadline and a check at the next start. Any doubt means stop                  |
| A `fixed` port is taken                                     | The process does not start | The error names the port and, if known, the program that holds it                              |
| The contract does not fit the next kind                     | A breaking change          | Four kinds from the start, experimental mark, and WP9 as a fifth                               |
| Other work in progress touches `manager.ts` and the runtime | Merge conflicts            | New code in new modules, one commit per package                                                |

## 12. What changed while building

| Subject                     | Change                                                                                                                 | Reason                                                                                                                                                                                |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lease subject `plugin-data` | Dropped                                                                                                                | A process that keeps its earlier port needs no block of ten for one directory                                                                                                         |
| Network rule                | Own list `networkAccess.processes`                                                                                     | A rule for a port that is not known yet shares no field with a rule for a host                                                                                                        |
| Watcher                     | Shell loop with a marker file                                                                                          | Nothing of it can be replaced by an update, and it works the same on macOS and Linux                                                                                                  |
| Quit on macOS               | The menu and the tray quit through the app, and the cleanup also runs at the last event                                | Cmd+Q ended the app without any cleanup before, for every kind of child process                                                                                                       |
| Values that begin with `-`  | Refused for text parameters                                                                                            | A value must not become a flag of the program                                                                                                                                         |
| Restart in the panel        | The Host stores the options of the last start with the instance                                                        | A digest alone could not repeat a start with parameters after a window reload                                                                                                         |
| Python                      | The runtime API came after WP8, with `waitUntilReady` in place of `onChange`                                           | It needed the invocation id in the calls of the plugin's process                                                                                                                      |
| A port that is lost         | The instance stays `starting` while the Host tries another one                                                         | A `failed` in between told whoever followed the start that it was over                                                                                                                |
| SIGINT                      | Reset to its default in the child                                                                                      | An app that a script starts in the background passes on that it is ignored                                                                                                            |
| Free ports                  | Asked by connecting only. Without a lease: a random port from 20000 to 31999                                           | A listener of the Host is copied into every child that is forked at that moment, so the port looked taken. System ports could be given to an outgoing connection                      |
| A process that ends itself  | A stop that comes just after it is no error                                                                            | Its group was proven empty and retired between two looks, and the Host showed `failed` with `stop_unconfirmed`                                                                        |
| Fixture plugin              | The four kinds are test processes of the Rust suite, not a shipped plugin                                              | They run with every test and need no app                                                                                                                                              |
| Tool names                  | `startTool` and `activateTool` take the name a tool is declared with                                                   | The Host registers the tools of a Python plugin under the plugin's id, so the declared name was not found                                                                             |
| A click in a panel          | The call names its conversation as `surfaceSessionId`                                                                  | `sessionId` asks for a turn that runs, and a click belongs to none                                                                                                                    |
| Argument `resource`         | Handed only to a tool that declares it                                                                                 | A Python function fails on an argument it does not name                                                                                                                               |
| `workspace: { root }`       | Also the root of a process that the plugin started before                                                              | A snapshot has the root, and what the Host handed out in memory is gone after a reload                                                                                                |
| Jobs                        | Not in the list of background jobs and not in their "ended" event                                                      | Every process was shown twice in the Job Center, and its end could start a scheduled task that waits for jobs                                                                         |
| Ports on Linux              | The Host also reads the system's table of connections, before it picks a port and when a process ends during its start | A machine can hand out ports from 10000 on to outgoing connections. Nothing answers on such a port, but a server cannot listen on it, and the start failed with `exited_before_ready` |
| Age of a process on Linux   | One second more tolerance when the Host asks whether a listener descends from its process                              | Linux rounds the start time twice, so a child could look older than its parent and end as `listener_not_owned`                                                                        |

## 13. Checks in the real app

Run on 2026-12-24 on macOS, in a sandboxed instance with a JavaScript and a Python test plugin that are not part of the repository.

| Check                                                                      | Result                                                                                                                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Question before a start: command, folder, ports, input, network            | As in section 6. An open port is asked about at every start                                                                                       |
| Two conversations with two workspaces                                      | One process and one question each                                                                                                                 |
| Unhealthy and back, exit by itself, restart, stop                          | State and reason in the panel. A restart keeps the port                                                                                           |
| Window reload                                                              | Same pids, and the panels came back                                                                                                               |
| Restart of the app as an update does it                                    | Same pids and ports. The process that is driven over stdin had stopped                                                                            |
| App killed, then started again                                             | The leftovers were stopped, and the panel says why                                                                                                |
| Quit                                                                       | No process was left after one second                                                                                                              |
| Plugin switched off, approvals withdrawn                                   | Its processes stopped, and those of the other plugin did not. The next start asked again                                                          |
| S1: frame in a page of `tauri://localhost` with the release policy         | Page, WebSocket, image stream and storage work. Reading the app's page and navigating it are refused. Without the `frame-src` entry nothing loads |
| S2: `plugin:window\|set_title` from inside the frame, in the desktop shell | Refused, because a frame does not have the invoke key. The title did not change                                                                   |

S1 used a `WKWebView` with the origin and the policy of the release build, not a release build itself.

### Linux

Run on 2026-12-24 on x86_64 with kernel 5.4, in a private Ubuntu 24.04 with WebKitGTK 2.52.6 and a virtual display. The machine had too little memory to compile the whole app. The checks ran in a small Tauri app instead. It contains `src-tauri/src/shutdown.rs` as it is, the plugin runtime with its commands, the job host, the single-instance plugin, and the page origin and policy of the release build. It has no React page, so the panels and the start question were not part of it.

| Check                                                        | Result                                                                                                                                 |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Rust suites of `cognia-jobs` and `cognia-net`                | Pass, after the two Linux fixes at the end of section 12                                                                               |
| Start without an agreement, start, second start, stop, input | Refused, ready, same pid, stopped, answered                                                                                            |
| Unhealthy and back                                           | Shown with its reason, and the server was left running                                                                                 |
| Restart after the program file was replaced                  | Same pids and ports, output still readable, and the watcher ended by itself. The process that is driven over stdin had stopped         |
| Restart that was not announced, as safe mode does it         | Nothing was left                                                                                                                       |
| App killed, then started again                               | The leftovers were stopped with the reason `interrupted`                                                                               |
| Quit through the app and by `SIGTERM`                        | Nothing was left                                                                                                                       |
| Quit after an opened update                                  | The question is shown. With "keep" the servers went on, and the replaced app took them back. With "stop" and by `SIGTERM` nothing left |
| S1: frame in a page of `tauri://localhost`                   | Page, WebSocket, image stream and storage work. Reading and navigating the app's page are refused. Without `frame-src` nothing loads   |
| S2: `plugin:window\|set_title` from inside the frame         | Refused. The frame can reach the message handler and `ipc://localhost`, but it does not have the invoke key                            |

## Review record

| Date       | Result                                                                                                                                                                                                                                                                |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-24 | First draft, written around one plugin                                                                                                                                                                                                                                |
| 2026-12-24 | Q1 to Q5 decided with the user. Redesigned as a general capability: two scopes, processes without a port, three sources of programs, a panel drawn by the Host, handover across an update                                                                             |
| 2026-12-24 | Built WP1 to WP8. Section 12 lists what differs from the plan above it                                                                                                                                                                                                |
| 2026-12-24 | Built WP9 and the Python API. A process answered commands for 11 minutes with the same pid                                                                                                                                                                            |
| 2026-12-24 | Checked in the real app on macOS. Fixed what it showed (end of section 12), and three older defects: locally installed plugins were not found, panels of Python plugins were not registered, and a plugin that is switched off broke the page when its panel was open |
| 2026-12-24 | Checked on Linux with a small app. Fixed ports that an outgoing connection holds, and the rounded start time                                                                                                                                                          |
