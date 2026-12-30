# @cognia/agent-cli — `cognia-agent`

A standalone, desktop-independent Cognia coding agent for the terminal.

With the default `builtin` backend, it runs the **same** agent loop and option assembly as the Cognia desktop app
(`resolveSendOptions` + `runAndCaptureAssistantReply`), driven through a
`StdioTransport` that spawns the Node sidecar (`sidecar/claude-host.mjs`)
directly. Config comes from `~/.cognia/` + env + flags — never the desktop's
IndexedDB or OS keyring — so behaviour is identical without the desktop running.

## Install

```bash
npm install -g @cognia/agent-cli
```

It needs Node 26. The package carries its sidecar, and npm adds the native parts
that fit the machine. npm 12 runs no install scripts unless a package is named,
and `node-pty`, which opens terminals, has no prebuilt binary for Linux: install
with `--allow-scripts=node-pty` there, on a machine with a C++ toolchain.

## Commands

```bash
# One-shot, headless (CI-friendly)
cognia-agent run "create hello.txt with the text hi" --cwd . --allow write --yes
cognia-agent -p "summarize the repo"                 # -p == run, no keyword
echo "context body" | cognia-agent -p "summarize this"   # piped stdin merges into the prompt

# Output formats (pi / Claude-Code aligned)
cognia-agent -p "list TODOs" --output-format text         # default: final text
cognia-agent -p "list TODOs" --output-format json         # one {type:"result"} object
cognia-agent -p "list TODOs" --output-format stream-json   # JSONL events + final result
cognia-agent -p "list TODOs" --json                        # alias of stream-json
cognia-agent -p "do a quick fix" --max-turns 4 --yes       # bound the agentic loop

# In-tree plugins (off by default)
cognia-agent -p "search the web for X" --plugin-tools --yes   # expose first-party plugin tools
cognia-agent chat --dev-plugins                               # dev: load repo plugins/<id> live
cognia-agent chat --dev-plugins --dev-plugins-dir ./plugins   #   …from an explicit directory

# Credentials (stored in ~/.cognia/credentials.json, 0600)
cognia-agent auth login --provider anthropic --api-key sk-...
cognia-agent auth login --provider openai --name work --api-key sk-...   # a second, named account
cognia-agent auth status
cognia-agent auth logout --provider anthropic
cognia-agent -p "…" --provider openai --provider-account work            # pick it for one run

# Config (~/.cognia/config.json)
cognia-agent config path
cognia-agent config get [key]
cognia-agent config set model claude-opus-4-8

# Tab completion: commands, Host commands, their fields and allowed values
cognia-agent completions zsh  > "${fpath[1]}/_cognia-agent"
cognia-agent completions bash > ~/.local/share/bash-completion/completions/cognia-agent
```

`run` ends with 0 when the agent answered, 1 when the turn failed or ran out of
time, 2 when the command line, the prompt or the config cannot be used (nothing
is sent), and 3 when the agent answered but `--handoff` did not reach the
desktop. SIGINT and SIGTERM end it with 130 and 143 after its processes are
stopped; a second signal ends it at once. With `--output-format json` or
`stream-json`, every one of these ends with a `{"type":"result"}` line, which
carries `is_error` and `subtype` for a failure and `handoff` for the delivery.

`--timeout` counts from the start of the turn, start-up included. It takes
`500ms`, `30s` or `2m`; a bare number is milliseconds. `--max-turns` limits the
agent loop on every engine, sub-agents included, and only ever lowers a limit
that is already set.

`cognia-agent <command> --help` prints that command's own usage. On every
command except `run`, `--json` means one JSON answer on stdout, and a failure is
one JSON object on stderr; a command that has no JSON answer refuses the flag
instead of ignoring it. The completion script holds the commands of the version
that wrote it, so write it again after an upgrade.

One provider can keep several named accounts, for example a personal and a
work key. A run uses the account named by `--provider-account`, then
`COGNIA_PROVIDER_ACCOUNT`, then `providers.<id>.account` in the project config,
then the same key in `~/.cognia/config.json`. A named account wins over keys
from config and the environment, so a project that sets
`"providers": { "openai": { "account": "work" } }` always runs on the work key.
With nothing named, a run uses the `default` account (what `auth login` saves
without `--name`), or the only one stored. A provider with several named
accounts and no `default` uses none until one is chosen. The provider id stays
the same, so the subscription path, models, limits and usage still treat the
accounts as one provider; `provider limits` names the account it measured.

## Local workflow chat

`cognia-agent workflow-chat --trust-frontend <plugin-id>` explicitly trusts
one reviewed frontend installed under `<COGNIA_HOME>/.cognia/plugins/`.
Use a private profile with a configured AI SDK provider. Grant targets in
an owner-only `workflow-workspaces.json` array as documented by the installed
workspace plugin. Keep credentials and signed URLs out of this file.

Guarded chat profiles can set `providerBinding` to the lowercase SHA-256
hex digest of a private UTF-8 JSON file, including any trailing newline.
Store the file at `<COGNIA_HOME>/workflow-bindings/<digest>.json` with
exactly two fields. Set `pluginId` to the profile's plugin ID and `binding`
to the object documented by that plugin. The Host checks the digest and
owner at selection time. Use an owner-only directory (0700) and a regular
file (0600, at most 16 KiB) with no symlinks or additional hard links.
This option requires POSIX ownership checks, `guardedWrites: true`,
`propose: true`, and a `coordinationDirectory`. Use a separate unbound
profile for a read-only Squad. Changing the digest invalidates the existing
session's selection pin.

The Host owns execution, local SQLite state, permissions and writes. The
child renderer receives one session over inherited IPC. Treat its JSON lines
as private conversation data. Save the session ID from `paired`. Select an
advertised workspace and wait for `ready` before sending a plain text turn.

```jsonl
{"kind":"select","id":"example"}
{"kind":"turn","text":"Read the current workflow graph"}
```

For a pending permission, inspect the tool and arguments before sending
`permit` with its current `id` and a boolean `approved`. For a proposed
change, send `review` with the advertised action. Compare the path, commit,
before and after snapshots and hashes. Answer using `decision` with the
review's `reviewId` and a boolean `approved`. Apply and rollback each
require a separate decision. A command acknowledgment confirms receipt.
Check the following state or run event for its actual outcome.

Use `--create-squad <file>` for a read-only Squad. The file is a JSON object
with `name`, `objective` and 1–16 `members`, each with `name`, `task` and
`instructions`. Members run in order. Use `--squad <id>` for an existing
Squad in this profile. Send `control` with the current `runId` and an
advertised action (`pause`, `resume` or `stop`). Check child tool results
before treating a completed run as a successful read.

Send `{"kind":"close"}` to close the local connection. Use `--resume <session-id>`
with the same profile and provider to restore persisted messages and the
selected workspace. Use a fresh conversation to change targets.

## Signing in

`cognia-agent logto login` signs in to the official Cognia account (or, with
`--issuer --client-id --resource`, a self-hosted Logto). Each sign-in belongs to
a local account: `--account <id>`, else `COGNIA_LOCAL_ACCOUNT_ID`, else
`local_acct_a`, the same account `serve`, `account-sync` and `host login` act
for. The account binds to the person who signs in first; signing in as anyone
else is refused unless `--rebind` hands the account over, and `logout` keeps
the binding.

```bash
cognia-agent logto login                      # the default local account
cognia-agent logto login --account work       # a second person keeps their own account
cognia-agent logto status                     # every account, and whom it acts for
cognia-agent logto login --account work --rebind   # make `work` act for someone else
```

Sessions live in `~/.cognia/accounts/<id>/` at 0600. The single
`~/.cognia/logto.json` of earlier versions is no longer read: sign in again,
then delete it.

## Calling a Cognia Host

Beyond running an agent, the CLI is a complete client for a Host's command
plane. The surface is generated from the frozen protocol contract
(`protocol/companion-commands.json` plus the two Companion OpenAPI specs), so
every command the Host exposes is reachable without the CLI growing a
hand-written verb for each one.

```bash
# Where to call. Records live in ~/.cognia/hosts.json at 0600.
cognia-agent host add local --endpoint https://127.0.0.1:27890 --token "$COGNIA_SERVICE_TOKEN"
cognia-agent host login desktop --endpoint https://127.0.0.1:27890 --pair-code ABC123
cognia-agent host login team --endpoint https://host.example --account work  # multi-tenant Host
cognia-agent host show          # every value, and where it came from
cognia-agent host use local

# Discover.
cognia-agent api groups --wire http
cognia-agent api list --group plugin --search install
cognia-agent api describe scheduled_task_create
cognia-agent api schema adapter_update_policy --template > body.json   # required fields only

# Call. Flags come from the request schema.
cognia-agent api call adapter_update_policy --id bot_1 --default-mode auto
cognia-agent api call agent_send --data @body.json --wait
cognia-agent api request GET /api/devices

# Derived resource commands mirror the wire names.
cognia-agent plugin list
cognia-agent adapter update-policy --id bot_1 --muted
cognia-agent plugin list --help   # describes that command's own fields
```

### Two wires

The Host admits exactly two authority modes, and the CLI speaks both.

| Wire       | Route                        | Credential             | Reach                                                      | Capability check   | Approval check               |
| ---------- | ---------------------------- | ---------------------- | ---------------------------------------------------------- | ------------------ | ---------------------------- |
| `internal` | `POST /internal/_rpc/{name}` | loopback service token | every Headless command                                     | bypassed by design | bypassed by design           |
| `http`     | `POST /api/_rpc/{name}`      | DPoP device session    | the `execution` / `host-admin` subset paired devices reach | per-device grant   | admin lease or signed policy |

`cognia-agent api groups --wire internal|http` counts the commands each wire
carries. A paired host's own catalog
(`api list --live`) is the authority for what it admits: it narrows that list
by the device's grants and its deployment mode, and the payload, approval and
partition checks at dispatch can still refuse a listed command.

A loopback service principal is the policy authority for the Brain plane, which
is why the internal wire carries everything unchecked. On the device wire the
CLI is a device like any other: the owner grants and revokes it in the Device
Console, and an `interactive` command needs a lease a human granted on the host.

The desktop is reached through the device wire, by pairing with its Companion
API. Its CLI bridge (ADR-0078) carries 18 routes and does not dispatch
commands.

### Output and failures

```
--format raw|json|pretty   compact JSON | indented JSON | rendered
-o, --output <dir>         write into <dir> instead of stdout (implies raw)
--timeout 30s|1m|500ms     budget of each request, and of --wait
--total-timeout 5m         budget of the whole command, every page and poll included
--all [--jsonl]            follow a paged list; --jsonl writes each item as it arrives
--debug                    log the request envelope to stderr
--json                     alias for --format raw
```

An explicit `--format` always wins. Otherwise `-o` implies `raw` and a bare
terminal gets `pretty`.

Failures print a block on stderr:

```
Error: adapter_update_policy has no field for --muted-x
Details: --muted-x is not a field of adapter_update_policy (did you mean --muted?)
Cause: invalid-request
Fix: cognia-agent api describe adapter_update_policy
Fix: the host rejects unknown fields outright, so this would have failed on the wire
```

Because the index carries the whole request shape, a bad call fails locally.
Unknown fields, missing required fields and out-of-range enums are refused
before anything is sent, rather than arriving as the 422 that
`additionalProperties: false` guarantees. Exit codes are 0 for success, 2 for a
line that was not understood, with nothing sent, and 1 for everything the host
or the network refused.

A command the Host accepted keeps running when `--wait` gives up. The failure
then names its `operationId` and how to read it; do not send the command again.

### Regenerating the index

```bash
pnpm cli:api:gen     # rebuild cli/src/api/generated/command-index.ts
pnpm cli:api:check   # fail if it drifts from the protocol contract
```

Run it after changing `protocol/companion-commands.json` or regenerating the
Companion specs with `pnpm companion-api:gen`.

## Running a worker

A worker is this machine offered to a Cognia Host as a place to run agent work.
Enroll it once with a one-time enrollment from the Host, bind the repositories
it may work in, then keep it connected:

```bash
cognia-agent worker enroll --help
cognia-agent worker bind --help

cognia-agent worker daemon start        # in the background, until stop or sign-out
cognia-agent worker service install     # at every login instead (launchd / systemd / schtasks)
```

`start` answers once the worker has claimed its profile and tried its Host, and
exits non-zero with the reason when it could not start.

| Command                     | What it does                                                             |
| --------------------------- | ------------------------------------------------------------------------ |
| `worker daemon status`      | Phase, last contact, tasks in flight, and why it cannot take work if so  |
| `worker daemon pause`       | Take no new work, let the work in flight finish, then disconnect         |
| `worker daemon resume`      | Take work again                                                          |
| `worker daemon restart`     | Stop, then start                                                         |
| `worker daemon stop`        | Stop it, and its service until the next login, and confirm it is gone    |
| `worker daemon diagnose`    | Recent runs: time to ready, outages with their cause, and how each ended |
| `worker daemon logs [-n N]` | The latest log lines                                                     |
| `worker daemon gc`          | Remove old logs and reclaim finished task workspaces                     |

`--profile <name>` on any worker command selects another device: a named profile
has its own identity, repositories and log, and is enrolled on its own with
`worker enroll --profile <name>`. `--json` prints the machine-readable form.

A Host restart or a lost network is retried with backoff for as long as the
daemon runs. A revoked device is not: the daemon ends and `status` says why.

## Configuration

Layered, low → high precedence for model providers:

1. defaults

2. `~/.cognia/config.json`
3. `~/.cognia/credentials.json` (api keys)
4. `./.cognia/config.json` (project)
5. env (`ANTHROPIC_API_KEY`, `COGNIA_PROVIDER`, `COGNIA_MODEL`, …)
6. CLI flags

A provider's address (`baseURL`) and its key are not taken field by field. The
highest layer that names an address sets it, and a key is only sent to the
address it was entered for:

- A key kept with an address in `~/.cognia/config.json` or `credentials.json`
  is used there, over `OPENAI_API_KEY` and the like from the shell. The shell
  supplies the key when none is stored.
- An address from a project's `./.cognia/config.json` gets a key from that file
  or from the shell, never the one you stored. To use yours, set the same
  address in your own config:
  `cognia-agent config set providers.<id>.baseURL <url>`.
- A key synced from the desktop brings its address and headers with it
  (`baseURL` and `headers` in `credentials.json`). They replace the address of
  `config.json`.

`cognia-agent auth status` names a key that is left out for this reason.

Tool discovery is enabled by default. Core file reading, editing, writing and shell tools stay resident; other permitted tools remain available through `ToolSearch`. Set `"toolSearchRuntime": { "enabled": false }` in `config.json` to load every tool up front. With discovery enabled, `alwaysLoadTools` (bare tool names) and `alwaysLoadServers` can pin additional tools or MCP servers; this changes presentation only and never grants permissions. Text reads return at most 50 KiB of body per page; follow the returned continuation offset when more content is needed.

Provider routing mirrors the sidecar dispatch router: `anthropic` uses the
native claude-agent-sdk path (auth via `ANTHROPIC_API_KEY`); any other provider
uses the ai-sdk path (auth via the resolved provider credentials).

Web search is configured under `search` and projected into the same shared
search executor used by the desktop app:

```json
{
  "webTools": true,
  "search": {
    "defaultProvider": "tavily",
    "maxResults": 8,
    "fallbackEnabled": true,
    "safeSearch": "moderate",
    "providers": { "tavily": { "enabled": true, "priority": 1 } }
  }
}
```

Search secrets live in `credentials.json` under
`searchProviders.<provider>.apiKey` (Google may also carry `cx`). Their
precedence is env → credentials → project config → user config. Environment
keys are `COGNIA_SEARCH_<PROVIDER>_API_KEY` with `-` changed to `_`, for example
`COGNIA_SEARCH_GOOGLE_AI_API_KEY`; Google CX uses
`COGNIA_SEARCH_GOOGLE_CX`.

## Development

```bash
pnpm cli:test      # jest cli/
pnpm cli:dev ...   # run from source (requires tsx)
pnpm cli:build     # bundle to cli/dist/cognia-agent.mjs (requires esbuild)
```

The sidecar is located via `$COGNIA_SIDECAR_SCRIPT` or by walking up to
`sidecar/claude-host.mjs`.

### Dev plugins (`--dev-plugins`)

`--dev-plugins` discovers the repo's in-tree `plugins/<id>/plugin.json` and loads
each `type: "frontend"` plugin as a **live** disk plugin (hot-reloadable via
`/plugin reload`), supplementing the compiled-in builtin registry. It implies
`--plugin-tools`. The directory is auto-located by walking up to the repo root
(nearest ancestor with both `plugins/` and `package.json`), or set explicitly with
`--dev-plugins-dir <dir>`. A plugin's `main` must be runnable under the active
loader — under `pnpm cli:dev` (tsx) the `@/` aliases in-tree plugins use resolve
via tsconfig paths; the packaged binary cannot resolve them, so this is a
dev-from-source feature. Ids already in the static builtin registry are skipped
(no duplicate-registration noise). Loaded dev plugins appear in `/plugin list`.

## Interactive TUI

Beyond the headless `run`, `cognia-agent` ships a full **interactive terminal UI**
(`cli/src/tui/`) — an Ink/React app with a slash-command system, runtime
controllers (goal / workflow / team / mcp / memory / plugins / skills / …),
overlays, and a readline-style composer (`/`-palette, `@`-mentions, history,
rebindable editing chords). It reuses the same agent loop and option assembly as
the desktop app. See the subsystem docs:
[Agent CLI TUI](../docs/content/docs/en/subsystems/cognia-agent-tui.mdx) and
[ADR-0050](../docs/content/docs/en/adr/0050-cli-tui-operation-experience.md).

### Controlling a conversation

- During a reply, **Ctrl+X Ctrl+N** sends a message on the next turn. Enter
  can steer a running backend that supports it. Inspect queued messages with
  `/queue`.
- **Ctrl+X Ctrl+K** stashes the current draft in its pane. Use the chord again
  to restore it, including the cursor, folded pastes, images and input mode.
- After `/rewind`, use `/redo` before sending another message to recover the
  conversation, files or both. Resolve conflicts with intervening edits first.
- On a live AI SDK session, use `/rewind` to find a checkpoint number, then
  `/compact --from 2 keep the API decisions` to summarize that turn and all
  later turns. The focus text is optional. Earlier messages and workspace
  files stay intact. A missing or unsupported checkpoint leaves context
  unchanged. Plain `/compact` uses the backend's usual compaction strategy.

### Session sidebar

Press **Ctrl+X Ctrl+E** to open or focus the sidebar. Repeat while focused to
hide it, or press Escape to return to the conversation. The same control is
available in `/settings` and through `/sidebar [on|off|toggle|focus]`. Visibility
is saved in the `sidebar` preference, initially off. The panel needs fullscreen
mode and at least 96 columns by 10 rows. It returns when the terminal grows.

- Press `?` for shortcuts. Use Up/Down, Page Up/Down or Home/End to browse.
  Left/Right folds or expands a project. Press `z` to fold or expand all projects
  in the current filter and `c` for a compact one-line list.
- Press Enter to switch, `n` for a new session and `b` to alternate between
  the last two local sessions. Search by title, project, branch or session ID
  with `/`. Search temporarily shows matches inside folded projects.
- Tab and Shift+Tab cycle through All, Needs you, Running, Archived, Unread,
  Pinned and Open here. Open here includes archived sessions still running
  in this terminal. Pinned excludes archived sessions.
- A ◆ marks results or errors that arrived in the background. Press `u` to
  switch between Unread and All. Visiting a session clears its mark. Unread
  marks and compact mode last for the current terminal session.
- Press `s` or click the sidebar title to show recent activity across projects.
  This view sorts by update time, including pinned sessions. Switch back to
  restore project grouping, folds and pin order.
- Press `i` to inspect the selected session's title, status, ID, update time,
  branch and project. Scroll with the arrows or mouse wheel, press Enter to
  open the session, or Escape to return. Press `y` in either view to copy its ID.
- Press `w` to switch to another local session waiting for input. The request
  remains pending until you answer it. If none is waiting locally, the sidebar
  shows the Needs you filter, including requests in other terminals.
- Press `r` to rename, `p` to pin, `a` to archive or restore, and `q` to hide.
  With `/mouse scroll`, click a row or scroll over the list.
- Switching preserves live agents, pending approvals, drafts and scroll positions.
  Archiving organizes the list and leaves running work intact. Quitting closes
  all local agents. Opening past history uses the same replay path as `/resume`.
- Other terminals sharing the CLI home publish their status. Continue a live
  session in the terminal that owns it. The list refreshes every three seconds
  while visible. Sidebar metadata and local presence live under
  `$COGNIA_HOME/tui-sidebar/` separately from conversation transcripts.

### Reviewing work and finding commands

- In an approval, press `v` to read the full command, parameters and proposed diff.
  Use arrows, Page Up/Down or `g`/`G` to navigate. Enter or Escape returns to the
  decision without approving or denying it. Short terminals give the approval
  the available screen so its decision and return controls remain visible.
- `/diff` lists staged, unstaged and untracked files, including empty and binary
  files. `/diff main` reviews changes against a Git reference. Wide terminals
  show a file sidebar; narrow terminals open each file in a pager. Ctrl+arrows
  switch scope, Tab changes focus, and `r` refreshes the review.
- `/menu` shows the active backend and relevant actions, with explanations for
  unavailable actions. The slash palette still searches the complete catalog.
  `/help` follows configured shortcuts. The default workflow inspection shortcut
  also accepts `Ctrl+X Ctrl+G` when that sequence has not been rebound, because
  many terminals send the same byte for `Ctrl+I` and Tab.
- Notifications keep their remaining display time while an overlay hides them;
  errors also remain in the conversation transcript.

### Settings navigation and layout

In `/settings`, Left/Right or Tab/Shift+Tab switch sections while browsing;
`[` and `]` also switch sections. Up/Down select a row. Enter starts editing
an enum value: Left/Right preview a choice, Enter saves it, and Escape cancels.
Moving to another row or section discards an unconfirmed edit. Space toggles
boolean settings, and Enter opens nested settings.

Compact panels sit directly above the status bar. Longer settings lists use
the available terminal height and scroll around the selected row. Narrow
terminals keep the active section visible and shorten keyboard hints.

### Language and screen readers

In `/settings` → Display, choose `en` or `zh-CN`. Startup, approvals, command
help and settings use the selected language; command identifiers, paths, model
names and backend diagnostics retain their original text. Language changes
apply immediately. Screen-reader mode is saved for the next launch.

```bash
COGNIA_LOCALE=zh-CN cognia-agent chat
COGNIA_SCREEN_READER=true cognia-agent chat
```

The corresponding persisted config keys are `locale` and `screenReader`.
`INK_SCREEN_READER=true` is also recognized when loading CLI configuration.
Reader mode uses Ink accessibility rendering and native scrollback, disables
alternate-screen mouse capture, rotating status text, elapsed-time updates and
stream reveal, and omits the decorative input cursor. Keyboard editing,
approvals and diff review remain available.

The TUI can also host executable external agents directly, without a running
desktop app. This path reuses the desktop external-agent presets, manager, ACP /
Codex adapters, permissions, and event contracts, while a CLI-native Node host
launches the selected process through a strict native sandbox:

```bash
cognia-agent chat --backend codex
cognia-agent chat --backend codex-app-server  # native Codex, explicitly
cognia-agent chat --backend codex-acp         # ACP adapter, explicitly
cognia-agent chat --backend claude-code
cognia-agent config set agentBackend codex   # persist the default
```

`codex` prefers the installed native app-server and otherwise selects the ACP
adapter. The explicit engine names keep that choice stable. The ACP route launches
`@zed-industries/codex-acp` through `npx`, which may download the adapter on first
use. Native reasoning and extra skill roots are forwarded only to the native
engine. ACP model and mode controls use the options advertised by that adapter.

macOS uses Seatbelt and Linux requires bubblewrap; unsupported platforms or a
missing launcher fail closed, with no unsandboxed fallback. Cognia credentials,
plain provider environment variables, and the external CLI's own native login
are supported. See [Agent CLI External Hosting](../docs/content/docs/en/subsystems/cognia-agent-external-hosting/)
and [ADR-0077](../docs/content/docs/en/adr/0077-tui-external-agent-hosting.md).

### Sandbox on Windows

The built-in agent's OS sandbox is on by default and never falls back to running
a tool outside it. Windows has no sandbox for tools that start their own program
(git, structural code search, language servers, background processes), so those
are refused. Sandboxed commands and file edits work there only when WSL2 has
bubblewrap and python3-seccomp. Reading and searching files always works.

To work without a sandbox, use `/sandbox off` for one session or keep it off:

```bash
cognia-agent config set sandbox.enabled false
```

Programs then run with all of your own permissions. A trusted folder's own
configuration cannot turn the sandbox off.

### Bypass confirmation

The bypass warning offers **Enable for this session only**, **Enable and don't
ask again**, and **Cancel**. Use Up/Down and Enter to choose; Escape cancels.
Page Up/Down scroll the explanation. Confirming enables bypass in this session;
remembering also saves the warning preference in the user config, without
making bypass the default permission mode. The warning still applies to the
external agent hosting the session.

To restore the warning, run `cognia-agent config set bypassConfirmation ask`.
Project config cannot suppress this warning.

### Guided slash commands

Commands with subcommands open a second palette level. For example, type
`/skil` and press Enter to browse `/skill` actions, then type `en` to filter
`enable` and `enable-all`. Tab inserts the selected command without running it;
Enter selects the action. Escape returns from the submenu to the root command.

Actions with structured parameters open the existing form when required input
is missing. Skill actions such as `show`, `enable`, and `delete` collect a skill
ID there. Complete command lines such as `/skill enable my-skill` still run
directly; typing an argument closes the submenu and shows its usage hint.

### Output speed

After a turn reports usage, the token status segment also shows its average
output rate, for example `40.0 tok/s avg`. The usage panel shows the same value
as **Output rate (turn avg)**. It divides the latest turn's reported output tokens
by its reported duration, including tool and waiting time; it is not an estimate
of live model decoding speed. Missing or invalid telemetry leaves the rate hidden.

Interactive `!` commands such as `!top` temporarily own the terminal. Ctrl+C
interrupts that program and returns to the Cognia composer; it does not close
the CLI. The normal CLI interrupt/exit shortcuts resume after the program exits.

### Browsing skill files

Opening a disk-backed skill with `/skill show <id>` or `/skill files <id>`
keeps its nested file tree available beside the preview on wide terminals.
`SKILL.md` opens first. Use ↑/↓ to select, ←/→ to collapse or expand folders,
and Enter to open a file. Click or Tab switches focus between the tree and preview.
The mouse wheel scrolls the pane under the pointer; on narrow
terminals it switches the visible pane. Esc returns from the preview to the
tree, then closes the browser. Text previews are bounded to 256 KB; binary
files show an explanatory message.

### Pasting images

Ctrl+V reads the native image clipboard. On macOS, Cmd+V is handled by the
terminal: it can paste text or file paths, but an image-only clipboard may
produce no input for the CLI. Use Ctrl+V for clipboard images. macOS capture
reads the original copied file before bitmap representations to avoid importing
a Finder file icon, and normalizes PNG, TIFF, and JPEG images to PNG. Linux
uses `wl-paste` on Wayland and `xclip` on X11; the matching helper must be installed.

Paste an image with Ctrl+V, or paste/drag local image file paths into the
composer. Images appear as `[Image 1]`, `[Image 2]`, and so on at the cursor.
Click a label to open the image with the system viewer; terminals using native
hyperlinks may require their usual modifier key. Labels remain clickable in
sent messages. Backspace removes the whole attachment, undo restores it, and
history recall retains the image reference. Paths with spaces can be quoted or
shell-escaped. The existing model attachment pipeline still controls image
support and OCR fallback.

### MCP configuration and agent status

`/mcp` and `/mcp list` distinguish **Cognia connectivity checks** from
**agent-reported availability**. A successful local probe does not mean the
current external agent can use that server. Rows identify Cognia configuration,
agent-native inventory, and internal bridges; same-name entries remain separate
when effective configuration identity cannot be confirmed. Agent-wide inventory
is labeled separately from session-scoped evidence.

Use Ctrl+R or `/mcp refresh` to refresh the agent inventory. Use Ctrl+A or
`/mcp apply` to apply configuration to the active agent. If the agent requires a
new protocol session, a confirmation explains the conversation-context impact.
The existing transcript remains visible. The `reconnect` command checks Cognia's
own connection only; it does not reconnect the external agent. Native inventory
and bridge entries are read-only. Local diagnostic tool lists for external
agents do not claim those tools are available to the agent.

Unsupported protocols are reported explicitly. In particular, the current Pi RPC
adapter does not consume supplied MCP server configuration. Agents without
runtime telemetry show unconfirmed status instead of a successful connection.
Cognia OAuth credentials are not automatically shared with an external agent.
Local probe caches expire and are invalidated when server configuration changes.

### Workspace directories

Open **Settings → Workspace → Working directory** or run `/cwd` (`/cd`) to
browse directories. Clicking the working-directory segment in the footer opens
the same browser. `/cd <path>` also accepts relative paths and `~/` paths.

Use ↑/↓ to select, →/← to expand/collapse, Enter to choose, Backspace to browse
the parent, `.` to show hidden directories, and `r` to refresh. Escape cancels;
when opened from settings it returns to the same settings row. Directory
symlinks are included, and unreadable or deleted targets are rejected.

Switching waits for agent teardown and clears workspace-scoped approvals.
Finish or stop the current response before switching. It starts a new session
in the selected workspace: the screen clears, and the previous conversation
stays in `/sessions`. Nothing from it carries over to the new workspace's
agent.

**Additional roots** opens the browser to add a directory. Each existing root
has a removal row. These settings apply on the next turn; actual access depends
on the active backend and its permissions. A failed config write is reported as
a session-only change. **Custom limits sources** remains a read-only summary of
`customLimitsSources` in `config.json`; the `/limits` view consumes those sources.

### Several inputs in one session

`run` takes one input. A script that sends more, or that needs the event stream
beside the answers, talks to `cognia-agent rpc`: JSON-RPC 2.0, one message per
line, over stdin and stdout.

```js
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"

const rpc = spawn("cognia-agent", ["rpc"], { stdio: ["pipe", "pipe", "inherit"] })
const waiting = new Map()
createInterface({ input: rpc.stdout }).on("line", (line) => {
  const message = JSON.parse(line)
  if (!waiting.has(message.id)) return // an agent/event notification
  const { resolve, reject } = waiting.get(message.id)
  waiting.delete(message.id)
  if (message.error) reject(new Error(message.error.message))
  else resolve(message.result)
})
const send = (message) => rpc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
let id = 0
const call = (method, params) =>
  new Promise((resolve, reject) => {
    waiting.set(++id, { resolve, reject })
    send({ id, method, params })
  })

await call("initialize", {
  client: { name: "my-pipeline", version: "1.0.0" },
  protocolVersions: [2],
  capabilities: [],
  limits: {},
})
send({ method: "initialized", params: {} })
const { sessionId } = await call("session/create", {})
for (const input of ["List the TODOs in src/", "Fix the first one"]) {
  const turn = await call("turn/run", { sessionId, input })
  console.log(turn.result.text)
}
await call("shutdown", {})
```

### Optional verification budget

With a finite `run --timeout`, `verificationRuntime.enabled: true`
adds host-clock remaining-time feedback and the deferred `verification_batch`
tool. The feedback is a temporary user message at the current request tail;
system instructions, tool definitions and prior history stay unchanged. Previous
feedback is replaced without being saved to conversation history. This protects
the reusable prompt prefix; actual provider cache utilization still requires
measurement. The default remains off. Example config:

```json
{
  "verificationRuntime": {
    "enabled": true,
    "maxBatchMs": 15000,
    "verificationFraction": 0.5,
    "completionReserveMs": 15000
  }
}
```

Discover `verification_batch` through ToolSearch. Supply up to four named
foreground commands per batch. Every command retains Bash authorization,
sandboxing and cancellation. Approval cannot substitute a different command or
working directory; submit an explicit new batch instead. Pending, timed-out and
failed checks remain incomplete. This bounds this tool's verification work;
ordinary Bash remains available under its existing policy. A batch result does
not certify the task or remove any acceptance requirement. Per-turn budgets
share the original host deadline across retries and clear on turns without a
budget. No automatic summary or answer to an unattended question is added.

### Non-interactive Host automation

`api call` chooses the request schema for the configured Host wire. For offline
inspection use `api schema git_status --wire http --json` (device workspace
coordinates) or `--wire internal` (service paths). `api schema` exports complete
JSON Schema; add `--output-schema` for the domain response contract. `api
describe` says whether a command pages and how much of its result the contract
types; `--strict-output` can only check the typed part, and says so.

A yes-or-no field may stand alone (`--muted`) or take its value either way
(`--muted false`, `--muted=false`). Any other field needs a value.

```bash
cognia-agent api call adapter_update_policy --id bot_1 --muted=false --a2ui-enabled=null
cognia-agent api call execution_run_create --mode cascade --text "test" \
  --body-idempotency-key intent_1 --idempotency-key 11111111-1111-4111-8111-111111111111
cognia-agent api call session_list --all --max-pages 100 --json
cognia-agent api call session_list --all --jsonl > sessions.jsonl
cognia-agent api list --live --risk low --json
cognia-agent api call session_list --live --total-timeout 30s --json
cognia-agent api request GET /export --response bytes --save export.bin
cognia-agent api request POST /upload --multipart '{"file":"@./report.pdf","label":"report"}'
cognia-agent api request GET /events --response stream --max-bytes 10485760
cognia-agent api events --channels 'claude://message' --cursor-file events.cursor.json \
  --max-events 100 --timeout 5m
```

Use channel identifiers allowed by the Host event catalog and the paired device grants. Event output is JSONL. A cursor file holds one Host's position in one
`--channels` set and is refused for any other; a retention gap is an explicit failure that requires refreshing authoritative
state. Without `--since`, watch starts at the live boundary. Current Hosts support
atomic relay subscription/replay, device-owned operation observation and reading
the live catalog (`api list --live`, `api call --live`) through the relay room;
older Hosts that lack these controls cannot provide those relay features, and
say so instead of failing as unreachable.
Raw file/HTTP routes need a direct address. `--save` keeps the answer itself:
bytes and streams go to disk as they arrive, and an existing file is replaced
only by a complete answer. `--json` and `--format raw|json` also produce structured
failures on stderr. Debug logs contain field names, not credential values.

The isolated Host smoke uses the current server and JavaScript CLI builds to
test real owner pairing, DPoP RPC and live catalog reads, event replay with a
persisted cursor, pinned stream saving and cancellation:

```bash
cargo build -p cognia-server --bin cognia-server
node scripts/build/build-cli.mjs --js-only --outdir .cache/cli-api-host/dist
pnpm cli:test:api:host --cli .cache/cli-api-host/dist/cognia-agent.mjs
```

It binds a private Host to loopback, disables signaling and execution, and uses
synthetic keys under `.cache/diagnostics/cli-api-host/`. User credentials,
Host profiles and proxies are excluded. Child processes and temporary data are
removed on completion, failure, SIGINT and SIGTERM. This checks native Host APIs;
remote relay services, model execution and cross-platform release packages need
separate acceptance.
