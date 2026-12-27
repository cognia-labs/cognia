---
title: ADR-0082 — Remote development / connecting to a remote Cognia host
description: Desktop outbound transport routing, the remote-host registry, and the session-scoped active-host model that let the desktop UI drive terminals, files, and git on a remote Cognia server.
---

# ADR-0082 — Remote development / connecting to a remote Cognia host

**Status**: Accepted (2026-07-17)

## Current capability amendment (2026-08-13)

The current matrix includes the code-server relay, Cloudflared transport, and remote external-Agent execution, which exceed the original gap description. Further remote-LSP work must extend the existing remote-host adapter only where a tested capability matrix proves a missing path; no parallel remote-development transport is authorized.

## Context

`cognia-server serve` already stands up a complete headless Cognia on a remote
machine: it binds `0.0.0.0`, forces a master key, pins a self-signed TLS
fingerprint, and exposes the same companion data plane (`/api/v1/_rpc/*`,
`/ws/v1/terminal`, `/ws/v1/events`) that the Capacitor mobile client speaks. The
client transport contract (ADR-0012) is a two-method interface — `call` and
`subscribe` — and every workspace surface (files, git, terminal one-shots,
chat, external-agent RPCs) routes through a single process-wide `transport`
binding read per call.

The one architectural gap is on the desktop: `pickTransport()` hard-selects a
local `TauriTransport` and there is no path that points `transport` at a remote
host. So the desktop can host a Cognia but can never *drive* one. This ADR
records how the desktop gains an outbound "connect to a remote Cognia host"
mode without re-implementing the transport, terminal, event, pairing, or WAN
mechanisms that already exist.

Two questions had to be settled before building (they are the OPEN items from
the implementation plan):

- **OPEN-1** — the desktop has a *single* global `transport`. How does it drive
  both the local machine and a remote host?
- **OPEN-3** — an outbound client that stores a remote credential and pins a
  remote fingerprint is a security-posture change. Is it justified for v1?

## Decision

1. **Outbound routing via a `RoutingTransport` (resolves OPEN-1, option a).**
   On desktop, `pickTransport()` wraps the local `TauriTransport` in a
   `RoutingTransport`. The `Transport` contract is only `call` + `subscribe`, so
   the wrapper is a faithful proxy: it delegates to an *active remote* transport
   when one is installed and otherwise passes straight through to local. With no
   remote host active it is byte-for-byte the previous behavior — the zero-
   regression baseline. Switching the active host is a single pointer swap on a
   module-level holder; the ~480 `transport.call` sites and the `subscribe`
   event stream follow automatically because they read the live binding per
   call. The rejected alternative (keep the global local, hand a second
   transport instance to each remote-aware feature) was declined: it re-threads
   a per-target transport through terminal/fs/git/agent call sites and forfeits
   the "zero call-site change" property that makes this cheap.

2. **A remote-host registry, separate from the single-server companion config.**
   `companion-storage` holds exactly one paired server (mobile's model). Driving
   *several* remote dev boxes needs a multi-entry registry: each `RemoteHost` is
   a label plus a full `CompanionConfig` (baseUrl, deviceJwt, fingerprint, …).
   The host **list** is persisted (localStorage, `cognia.remoteHosts.v1`); the
   registry reuses the existing pairing client (`redeemPairCode` /
   `redeemPairJwt` / `decodePairPayload`), config shape, and fingerprint pin
   verbatim — no new pairing, crypto, or WAN code.

3. **The active host is session-scoped, defaulting to local.** The registry
   persists which hosts exist, never which one was active. Every launch starts
   local; the user explicitly activates a host to begin a remote session. This
   is the safe default — the app never silently drives a remote machine on boot
   — and it sidesteps boot-time re-activation wiring.

4. **The remote terminal reuses the durable host session, gated on the active host.**
   `selectTerminalTransport()` returns `tauri-channel` (local PTY) when no host
   is active and `ws` (`RemoteTerminalSession`) when one is — the only place
   "desktop targeting remote" leaks into the terminal stack. The companion
   endpoint resolver, previously never wired in production, is installed to
   resolve the active host's `{ baseUrl, deviceJwt }`. No new session subclass.
   The canonical endpoint is `/ws/terminal`; `/ws/v1/terminal` remains a
   compatibility alias. A device JWT is exchanged for a short-lived,
   single-use socket ticket and never appears in the WebSocket URL.
   Reconnect/replay belongs to the durable host process.

5. **Files and git are remote for free.** `workspace-fs` and `git/commands` are
   pure `transport.call` wrappers, so they follow `RoutingTransport` with zero
   new code. `fs_read`/`git_status`/`git_diff`/`git_log` are read-tier and reach
   the remote with the device JWT; `fs_write`/`git_commit`/`git_push` are
   CONTROL-tier and additionally require the remote to grant this device in its
   control-allow-list. That capability boundary is surfaced honestly, not hidden.

6. **Security posture (resolves OPEN-3).** v1's posture change is minimal and
   already precedented: the desktop stores a remote **device** JWT and pins a
   remote TLS fingerprint — exactly what the mobile client does today. It adds
   no outbound SSH, no sandbox-env changes, and no new keyring entries. The
   existing controls — mandatory master key, fingerprint pin, single-use pair
   JWT, and the READ_ONLY / CONTROL / SERVICE_ONLY capability gates enforced on
   the server — bound the blast radius. The heavier posture changes (outbound
   SSH, provisioning against `0.0.0.0`) belong to the SSH phase and get their own
   ADR.

7. **Scope and phasing.** v1 ships remote **terminal + files + git** (this ADR).
   Deliberately deferred, each for a concrete reason, not oversight:
   - **Remote external agents** — the `spawn/send/kill/get_external_agent_status`
     arms are SERVICE_ONLY; a device JWT can never reach them. Enabling them
     needs a service-token credential model *and* the headless external-agent
     initializer extraction (ADR-0059). Deferred until both land.
   - **Remote code-server / LSP** — SUPERSEDED for the code-server half. This
     paragraph predates the relay: `codeserver_supported/ensure/status/stop/
     stop_all` are `target: "execution"` and reach a host over http, websocket
     and webrtc, `src-tauri/src/codeserver/remote.rs` owns the host-side
     instance, and `relay.rs` plus `lib/codeserver/remote-relay.ts` put the
     desktop's pinned loopback relay in front of it. The header amendment above
     already says so. What remains deferred is the APP-to-IDE half: every
     `codeserver_agent_*`, `codeserver_open_file`, and the settings / argv
     readers and writers are still `target: "client"`, so against a remote host
     the workbench is fully usable by hand while agent drive, theme sync and
     locale sync stand down (`components/editor/project/code-server-pane.tsx`
     turns them off and the engine toggle says why). No `lsp_*` companion arm
     exists either. Deferred (v3).
   - **SSH provisioning** — automated provisioning remains deferred (v3). The
     explicit SSH terminal profile described below is not a provisioning
     mechanism. *Implicit* tunnel creation stays deferred too; the explicit,
     per-rule forwarding in §9 is the opposite of implicit and does not
     supersede this.

8. **SSH terminal security amendment (accepted 2026-07-31).** Explicit SSH
   terminal profiles are permitted under the following fail-closed boundary:
   - The native terminal host owns the `russh` connection. The renderer and a
     remote device may select only a synchronized profile id; passwords and key
     passphrases are resolved in native code from the `cognia-ssh` OS-keyring
     namespace and never enter profile JSON or the terminal wire protocol.
   - Server keys use a dedicated owner-only `known_hosts` file. First use is
     recorded with its fingerprint (TOFU); later connections must match, and a
     changed key aborts the connection. The UI surfaces whether the key was
     learned or verified and its fingerprint.
   - Private-key paths are local host configuration, never caller-supplied
     remote input. Remote clients can spawn only host-synchronized profiles;
     they cannot submit an arbitrary SSH hostname, username, credential ref,
     key path, or shell command.
   - SSH adds outbound connectivity only after the user creates and selects a
     profile. It does not bind a new inbound port, provision a server, weaken
     TLS/device pairing, or bypass terminal grants, controller leases, replay
     limits, and per-device session quotas.

9. **SSH forwarding and jump host amendment (accepted 2026-08-16).** Jump hosts
   and explicit port forwarding are permitted under the boundary below. This
   amends §8's "does not bind a new inbound port", which was written when no
   forwarding existed: a `-L` rule binds a local port, and an enabled `-R` rule
   causes the remote server to bind one. Both are narrowed rather than allowed
   outright.
   - **Both ends bind loopback, always.** `127.0.0.1` is a constant in
     `crates/cognia-terminal/src/ssh_forward.rs`, not a setting, in both
     directions. There is no shape a profile can take that widens it — not even
     against a server with `GatewayPorts` on, which is precisely when the user
     is least likely to know the difference.
   - **`-R` is off until deliberately enabled, per rule.** A remote forward
     opens a listening socket on someone else's machine pointing back at this
     one, so a newly added rule is inert and the UI states that consequence
     rather than the mechanism. `-L` rules default on: they listen only here.
   - **Forwarding never rides a synchronized profile.** `buildSynchronizedSshProfiles`
     emits no jump chain and no forwarding rules, so a phone or LAN client
     naming a profile id gets a shell and can never make the desktop — or a
     server the desktop can reach — open a port. Pinned by test rather than left
     to omission.
   - **Starting or stopping a forward on a live session is local-identity only**
     (`TerminalHost::set_forward_enabled`), for the same reason as re-trusting a
     changed host key in §8.
   - **Every hop is a server in its own right.** A bastion authenticates on its
     own account, against its own keyring entry, and is TOFU-verified against
     the same `known_hosts` file; a changed key on any hop fails the whole chain
     closed and names that hop. Chains are capped at 5 hops and cycles are
     refused at resolve time, before a socket is touched.
   - **Forwarding state is pulled, never pushed.** `SshForwardControl` /
     `SshForwardSnapshot` are a request/response pair; the host never volunteers
     them, preserving the ADR-0033 invariant that an older client is never sent
     a frame kind it cannot decode.
   - **An inbound forwarded channel is authorized by port.** The client rejects
     any `forwarded-tcpip` whose port does not belong to an enabled rule on that
     session, and rejects server-initiated `direct-tcpip` outright.

## 2026-08 ADR-0131 amendment — the Inbox follows the active host

Activating a remote host re-routed RPC traffic but not Dexie, so the Inbox kept rendering the local mirror of a host nobody was talking to, and its write controls acted on that stale database.

Under ADR-0131 the Inbox write path resolves `"remote"` whenever `isRemoteHostActive()`, ahead of the local-runtime check — the desktop still advertises `connector-runtime` from its baseline, but its local runtime is torn down while the remote is active, so a write routed `"local"` would become an outbound job no running adapter would ever deliver.

`lib/sync/host-invalidate.ts` is likewise skipped while this desktop is a thin client: its rows are mirrors of the remote host's, not authority, and telling its own paired phones to re-pull from here would hand back stale data.

Whole-application database switching per remote host — so reads follow the active host as completely as writes now do — remains open. Until it lands, reads on a remote-driving desktop are served by companion sync rather than by a swapped Dexie.

## Consequences

- With no active remote host the desktop transport is unchanged; remote routing
  is inert until a host is explicitly activated, so local behavior cannot
  regress.
- Any feature built on `transport.call` / `transport.subscribe` becomes remote-
  capable automatically when a host is active — new surfaces get this for free
  and must not assume the call is local.
- Activating a host mid-session does not retarget already-open subscriptions
  (they bind at subscribe time); surfaces that should follow the active host
  re-subscribe when it changes. Terminals opened before/after a switch target
  whichever host was active at spawn.
- CONTROL-tier remote operations (write, commit, push) fail with a clear
  capability error until the remote grants this device control — this is a
  server-side allow-list decision, not a client bug.
- The remote-agent, remote-LSP, and SSH provisioning phases inherit this ADR's
  active-host model and registry; they add capability, not a second connection
  mechanism.

## 2026-07 operation-level capability contract

The coarse placement capabilities above remain available to workflows, but
management surfaces now use `host_feature_manifest`. The versioned manifest
binds a `hostBuildId` to concrete operations and runtime limits. It is refreshed
on activation/reconnect and discarded when the reported build changes. A
missing, unknown, or stale manifest is a deny signal for writes; clients do not
probe write commands optimistically.

Settings renders three explicit buckets: operations executed by the remote
host, controller-proxied operations, and unavailable features. The manifest
does not advertise incomplete work. In particular, session Skill attachment,
managed Bridge relay, and direct TLS exposure remain absent until their full
transport and security paths ship.

Remote Claude response commands carry a server-stamped execution context
(`hostId`, origin device, session, generation, request id, issued/expiry time).
The transport now routes context-bearing events only to the origin device and
rejects wrong-device, stale-generation, replayed, duplicate, and expired
response identifiers. The controller-proxy feature remains unadvertised until
every response is also registered against a concrete pending request and
session-scoped tool consent is available. Atomic Skill writes and host-managed
Bridge lifecycle are likewise unadvertised while their remaining ownership,
expiry, health, and migration requirements are incomplete.

## 2026-08 Source Control security amendment

Remote Git is no longer "remote for free" in the sense of forwarding renderer
paths. The active account's project roots are registered as opaque workspaces;
device clients address them by `workspaceId` plus validated relative paths.
Only the host resolves absolute paths, and it re-authorizes the canonical
worktree and Git directory to prevent nested-repository or upward-discovery
escape. Responses redact host paths, and identity access is repository-local.

`source-control.git` advertises every existing Git operation independently in
`host_feature_manifest`. Interactive mutations require a device-bound,
exact-command `host_admin_lease_issue` lease with a 120-second TTL. Clients do
not auto-renew or retry an expired or uncertain mutation. The Source Control
surface is shown on Tauri and paired clients, hidden on standalone Web, and
uses five-second polling only while the remote surface is visible.

**Headless workspace source (2026-08-16).** The desktop's opaque workspaces are
the roots its renderer registers through `fs_set_allowed_roots`; the headless
brain never runs the renderer, so that registry stayed empty and
`source-control.git` was withheld from headless hosts (ADR-0059 host-parity
Class E). The headless host now derives its Git workspaces from the
policy-owned workspaces root instead: every directory directly under it is a
workspace whose `workspaceId` is the bare directory name, resolved through
`SpawnPolicy::validate_workspace_root` — the same trust boundary
`authorize_workspace_root` applies to `workspace.files`. Both hosts advertise
the identical `source-control.git` operation set; the desktop registry and the
headless policy root never see each other's ids.

## 2026-10 SSH routing, link liveness and host-switch amendment

Measured against the code after an end-to-end audit of the SSH and remote-host
surfaces. Each item names what changed and the defect it closed.

**1. A synchronized SSH profile carries its jump chain; forwarding still never
rides it.** §9 bundled the two as "tunnels" and stripped both. They are not the
same thing: a forwarding rule makes a machine open a listening port, which a
remote device must never be able to trigger, while a jump chain opens nothing
and is simply the route to the machine the profile names. Stripping it made
every host-mediated spawn and every SFTP operation (which resolves its profile
from the same map, on every shell) connect directly to a bastion-backed target,
reaching a different machine or failing to connect. `buildSynchronizedConnectRequest`
(`lib/terminal/ssh-forwarding.ts`) now emits the resolved chain and no rules,
and leaves out a profile whose chain cannot be walked, so such a spawn answers
"not on host" instead of connecting somewhere else. Every hop still
authenticates against its own keyring entry on the host and is TOFU-verified
against the same `known_hosts`.

**2. A device spawn is narrowed in the host, not only at the sync boundary.** A
desktop Spawn frame carrying a full `sshRequest` stores it, forwards included,
in the host's `ssh_profiles` map, and a device naming the same id resolved that
stored copy. `TerminalHost::spawn_synchronized_profile` now passes every
non-local request through `narrow_ssh_request_for`, which clears
`local_forwards`, `remote_forwards` and `project_id` and keeps the jump chain,
pinned end to end through a real bastion in `host.rs` tests. SFTP dials with no
forwards for any identity.

**3. The desktop always dials its own SSH profiles.** While a remote Cognia host
is active, the preferred terminal transport is `ws`, and `connectSshFromDock`
used to send the profile id to that host, which holds only the profiles its OWN
desktop synced under ids of the form `ssh-N`: the request failed, or matched a
different machine's `ssh-1` and opened a shell there with somebody else's
credential. The profile, its chain and its keyring entry live on this desktop
and `SshTerminalSession` talks to this desktop's terminal host directly, so on
the desktop SSH is dialed from here regardless of the active host, and the
shell picker says so. Off the desktop the host-mediated path is the only one.

**4. Link liveness.** `client_config()` set a 30 s inactivity timeout and no
keepalive, so an idle shell dropped after 30 s and the reconnect ladder opened
a fresh one, losing remote shell state. russh's own `keepalive_interval` is not
used: before authentication it fires without sending anything and keeps
resetting the inactivity timer, which turns a stalled handshake into a hang.
`spawn_heartbeat` (`crates/cognia-terminal/src/ssh.rs`) instead sends one
`keepalive@openssh.com` at a time after authentication, every 15 s, to every
hop and the target; replies count as received data, so a live idle session
never trips the 30 s window, and a dead peer is still dropped about 45 s after
its last packet. Because pooled SFTP connections no longer expire on their own,
the host's 1 Hz maintenance tick now calls `reap_idle_sftp`, so `IDLE_TTL` is
enforced rather than applied only on the next SFTP call.

**5. One way to connect, one way to switch.** `useSshConnect`
(`hooks/terminal/use-ssh-connect.tsx`) is the only connect flow, mounted by the
settings editor, the dock, the device console and the phone: it refuses a
password target *or bastion* with nothing stored and a chain that cannot be
walked before dialing, with an action that opens the profile to fix, retries
after a changed host key is re-trusted, and translates every marker. Restart on
an SSH tab reconnects from the saved profile (`restartFromDock` refuses
non-local-PTY rows instead of respawning `ssh user@host` as a local command).
For remote hosts, `useExecutionHostSwitch` is the only switch path and every
user-initiated activation, reconnect, return to local and removal of the active
host goes through its in-flight guard; the automatic return to local when a
GitHub runner lease ends is deliberately exempt, because that machine is
already gone.

**Corrections to the record above.** The registry persists under
`cognia-remote-hosts` (store version 3), not `cognia.remoteHosts.v1`, and holds
an ES256 device key in the credential vault rather than a device JWT.
`RoutingTransport.subscribe` rebinds every open subscription when the active
host changes (binding the new target before releasing the old), which
supersedes the Consequences bullet saying open subscriptions are not
retargeted.

## 2026-11-29 amendment — Dual-mode SSH, hybrid engine, explicit `hostScope`, and `/devices` consolidation

- **Dual-mode SSH (`D1.1` / `D1.2`)**: Alongside full Cognia Host deployment,
  desktop shells support a zero-deployment **Lightweight SSH Workspace**
  (`lib/terminal/lightweight-ssh-workspace.ts` + `ssh_exec_command` pooled
  execution in `crates/cognia-terminal/src/ssh_exec.rs`) providing terminal,
  SFTP files, port forwarding, and Workspace-Trust-gated command execution. It
  is explicitly labeled **No Sandbox · Shell-Equivalent · Stops on Disconnect**
  and never claims container isolation or unattended background persistence.
- **Hybrid SSH engine (`D1.3`)**: `russh` remains the default engine with added
  `keyboard-interactive` (2FA/PAM), `-D` loopback-only SOCKS5 dynamic
  forwarding, `ProxyCommand` stdio pipe transport, atomic `0o600`
  `known_hosts`, and pre-auth strict host-key TOFU confirmation. Desktop shells
  also offer an opt-in **System OpenSSH** transport
  (`crates/cognia-terminal/src/ssh_openssh.rs`, `ssh_openssh_probe`) for legacy
  RSA servers, host certificates, and FIDO2/hardware keys without enabling the
  vulnerable `russh/rsa` crate feature.
- **Explicit `hostScope` & headless SSH profiles (`D1.4`)**: SFTP, port
  forwarding, and SSH profile operations carry explicit `hostScope` routing
  (`local` vs active remote Host), preventing cross-Host profile collisions.
  Headless `cognia-server` Hosts expose owner-scoped `ssh_host_profiles_{list,upsert,delete}`
  backed by atomic `0o600` `host-ssh-profiles.json` and synchronized live into
  `terminal-host`.
- **Desktop local containers & UI consolidation (`D3.1`–`D3.4`)**: Desktop
  `cognia-sandbox-pool` supports the local Docker driver (`localDockerEnabled`)
  alongside remote providers; Built-in Agent `container` tier routes through
  `environment_local_call` on Desktop; Windows supports optional WSL2 `bwrap`
  confinement (`windows_path_to_wsl` / `build_wsl_bwrap_args`) and remains
  strictly fail-closed when unavailable. Remote Host management is consolidated
  onto `/devices` and surfaced in chat headers via `SessionEnvironmentChip`.

## 2026-12-14 amendment — the Lightweight SSH Workspace is wired (`D1.2`)

The facade above shipped dormant. It is now part of the terminal module
(`lib/terminal/`, the old `lib/ssh-workspace/` directory is gone) and reachable
from three places, all of which open the same flow
(`components/terminal/ssh-workspace/ssh-workspace-open-host.tsx`, a terminal UI
effect mounted in the main window):

- **Entry points.** "Open as workspace…" on the `/devices` SSH host card, beside
  Connect, with the No Sandbox · Shell-Equivalent · Stops on Disconnect
  explanation and the Host-install guidance; each SSH host in the terminal
  dock's "+" menu ("Terminal only" / "Open as workspace…"); and the command
  palette, through the terminal manifest's `searchProviders`: recent remote
  workspaces (derived from the conversations bound to one, no new store) and
  "Open SSH workspace…" per saved host.
- **Flow.** Pick a folder in the SFTP browser, resolve it with `sftp_realpath`,
  ask about trust on the first open only, then start a NEW conversation on the
  built-in agent bound to the folder. The terminal dock opens an SSH tab that
  changes into the folder.
- **Binding.** `SessionSshWorkspaceBinding` (`{ kind: "ssh", profileId,
  remoteRoot }`) is a third `workspaceBinding` kind in the existing execution
  context. Its `projectId` / `projectRoot` mirrors stay empty, and every
  local-root resolver answers none for it: `resolveExecutionRoot`,
  `resolveSessionWorkspace`, `resolveEffectiveCwd` (so a turn has no local cwd,
  no local instruction discovery and no workspace capability overlay),
  `resolveSessionCwd`, the conversation file space and the container shell
  placement. Moving the conversation to another workspace re-files it and keeps
  the binding. The chat environment chip derives `lightweight-ssh` from the
  binding, and the dock shows a remote file tree and editor for it.
- **Trust.** Remote trust lives in the existing Workspace Trust file, as a
  `remotes` list beside `folders`, keyed by SSH profile id, host-key
  fingerprint and normalized remote root
  (`ssh-remote://<profile>/<fingerprints>/<root>`). Subdirectories inherit it.
  The fingerprints are read fresh at every check, so a changed host key makes
  the folder untrusted again. The prompt offers "Trust and open" and "Open in
  restricted mode". Restricted mode lists and reads only: the facade, which
  every caller passes through, refuses SFTP writes (upload, overwrite, delete,
  mkdir, rename) and command execution, and confines every path to the root
  through `sftp_realpath`, which catches both `..` and symlink escapes. The
  restricted tree is read-only with a "trust this folder" action, and the trust
  state can be changed from the environment chip. The standalone `/devices`
  SFTP browser is unchanged.
- **Agent tools.** A bound conversation gets `ssh_workspace_list`, `_read`,
  `_write` and `_exec`. Their `effect` is honest and their consent is
  `default`, so they follow the global permission mode like every other tool.
  Writes and commands are refused while the folder is untrusted, whatever the
  mode. A per-run capability grant (ADR-0198) removes the local filesystem and
  shell tools for these conversations, and the terminal manifest's `context`
  tells the model which host and folder it works in, and that folder's trust
  state.
- **Children work in the folder.** Every run a bound conversation starts
  works where the conversation works, never on this desktop. A delegated
  subagent (foreground or background, its recovery and resume, a forked skill,
  a nested dispatch), a subagent a plugin, the IDE bridge or the external
  bridge dispatches for the conversation, an orchestrated plan's agent step, an
  aside, a spawned task, a branch, an attached child and a fork each get a
  session bound to the same `{ profileId, remoteRoot }`
  (`lib/workspace/remote-workspace-inheritance.ts`), so the grant, the
  `ssh_workspace_*` tools, the trust state and the model context above apply to
  it exactly as to the conversation. Room members and a collaborative shared
  run already resolve with the room's or the conversation's own row; the tools
  read a room member's binding from its room. The host derives the binding
  from the conversation the run belongs to, never from a caller's arguments.
  A child fails closed: a conversation whose row cannot be read starts no
  child, a reused or resumed child session must name the same folder, and a
  durable background dispatch frozen for another folder, or for none, is
  refused at admission.
- **Refused where a child cannot follow.** A Squad: every member works in a
  durable environment prepared from a local repository (ADR-0169), so
  `startSquadRun` refuses with `remote_workspace` and a re-entered run is
  parked; a plan's `teammate_dispatch` step is refused for the same reason. A
  subagent that would run on an external agent, which is a process on this
  desktop. Router + Fusion engine roles (Claude Code, Codex), which read this
  desktop's files. Each refusal says why in the conversation, the step or the
  role's error, rather than running the work locally.
- **Host-only capabilities.** Offline runs (the thread-handoff dialog), sandbox
  isolation (the composer shield), scheduled tasks (the composer suggestion,
  and the scheduler refuses such a run) and external CLIs (the runtime
  selector, and the send path refuses a non-built-in lane) show "install
  Cognia Host" guidance at the point where they are gated, reusing
  `SshHostInstallEntry`. Bots have no per-conversation surface to gate; the
  model context says they need a Host.
- **Desktop only.** The entry points are disabled, with the reason, on web and
  mobile and while a remote Host is active, because the turns would run on
  that Host rather than on this desktop.

## 2026-12-15 amendment — `!`, Stop and the remaining gates in a Lightweight SSH Workspace

- **`!` runs on the host.** A `!` line in a bound conversation never runs on
  this desktop. It runs on the SSH host, in the remote root, under the host's
  login shell inside `cd -- <root> && (…)`, through the facade's `personStart`
  (`lib/shell-intelligence/ssh-shell-run.ts`). It is the person typing, as in
  the SSH terminal tab, so Workspace Trust does not gate it and it runs in a
  restricted folder too; its working directory is still confined to the root.
  `personExec` and `personStart` are the only facade calls that skip trust,
  and only the composer's `!` path reaches them. The agent's
  `ssh_workspace_exec` keeps the trust gate.
- **A remote `!` is a job.** `crates/cognia-terminal/src/ssh_exec_job.rs`
  (`ssh_exec_job_start`, `_list`, `_read`, `_wait` and `ssh_exec_cancel`, read
  through `lib/terminal/ssh-exec-jobs.ts`) is the remote twin of a Host job. Its
  output streams into the card from a bounded ring read by byte offset (the
  last 1 MiB; the card shows the last 64 KiB, as for a Host job). "Move to
  background" works as for a local job, and the Job Center lists it. It has no
  timeout and the Host supervisor's per-conversation and global limits. The
  registry lives in this app: a reloaded window picks the card back up, while
  another device, or this one after the app restarted, shows it detached.
- **Stop.** The command runs without a terminal. Stop sends the SSH `signal`
  request `TERM` (RFC 4254 §6.9), waits 3 s for the host to report the end,
  sends `KILL`, waits 2 s more, then closes the channel. A stop the host
  confirmed is reported as stopped. Any other stop is reported as unconfirmed:
  closing the channel of a command with no terminal does not signal it, so
  sshd keeps the process, which runs until it next writes output or ends. The
  opt-in system OpenSSH transport cannot send a `signal` request, so its Stop
  is always unconfirmed. The one-shot `ssh_exec_command` behind
  `ssh_workspace_exec` runs on the same engine, so a cancelled agent call stops
  its command the same way.
- **Badge.** For that reason the badge no longer says "Stops on Disconnect".
  It reads **No Sandbox · Shell-Equivalent · Needs This Desktop Connected**: the
  workspace works only through this desktop's connection, and nothing promises
  that a remote command ends with it.
- **Completion.** `!` completion (`lib/shell-intelligence/ssh-completion.ts`)
  offers the remote folder's paths through the facade's confined `list`, plus
  the shell builtins and the in-repo CLI specs. It offers nothing from this
  desktop, and never runs a command on the host to look up its `$PATH`.
- **Network fence.** A module tool declaration can say `network: true`. The
  four `ssh_workspace_*` tools do, so a personal-egress-fenced turn has none of
  them, reads included: every call leaves this desktop.
- **Schedules and IM.** The task scheduler refuses a task that targets a bound
  conversation when it is created, updated or imported
  (`SSH_WORKSPACE_UNSCHEDULABLE`, `lib/scheduler/ssh-workspace-schedule.ts`),
  and so does the agent's `schedule.*` preflight, before anyone is asked to
  confirm. The executor still refuses such a run. IM `/resume` refuses to link
  a bound conversation to a channel.

## 2026-12-17 amendment — Squads work in a Lightweight SSH Workspace

This supersedes the 2026-12-14 refusal of a Squad and of a plan's
`teammate_dispatch` step in a bound conversation. A Squad started from such a
conversation now runs there: every member works in its own Git worktree on the
SSH host, and the run reviews and integrates in the host's repository through
the same pipeline as a local run. The refusals of an external-agent subagent
and of Router + Fusion engine roles stay as they were.

- **Launch and authority.** `startSquadRun` reads the folder from the
  conversation's row (a row that cannot be read refuses with
  `workspace_unreadable` rather than running here), judges readiness for that
  folder, and freezes the binding as `remoteWorkspace` beside the run's
  execution constraints. The field is app-side: the plugin contract's
  `AgentTeamExecutionConstraints` is unchanged, and every read validates it
  (`readFrozenRemoteWorkspace`), so a field that is not a binding parks the run
  with `missing_execution_constraints` instead of resuming it on this desktop.
  A restart or a resume keeps the frozen folder. An IM team dispatch launches
  through the same seam and no longer refuses.
- **Readiness.** The folder replaces the Squad's own repository bindings and
  the local Registry. Trust comes first: a restricted folder (or one whose host
  key is not pinned) reports `remote_workspace_untrusted` with the trust
  control, and nothing is run there to inspect it. Then the host
  (`remote_profile_unavailable`, `remote_host_unreachable`,
  `remote_host_unverified` with the reason), Git (`remote_git_missing`,
  `remote_git_too_old` below 2.17) and the folder: `remote_not_git_repository`
  and `remote_repository_no_commit` offer `git init` and a first commit
  (credential-shaped files and ignored files left out) after a confirmation
  that names the host and the folder, enabled only once the folder is trusted;
  `remote_not_repository_root` tells the person to open the repository's top
  folder and never offers an init, which would nest a repository;
  `remote_linked_checkout` refuses a worktree or a submodule. At start (not on
  re-entry) the checkout must be clean (`remote_checkout_dirty`, tracked files
  only) and on a branch when the run integrates into it
  (`remote_checkout_detached`). The codes for what cannot follow are listed
  under refusals below. The readiness card shows in the footer of a Squad
  conversation in an SSH folder, and in the Squad's own surfaces.
- **Members.** `AgentTeamSshWorkspaceController`
  (`lib/squads/workspace/ssh-workspace-controller.ts`) cuts one worktree per
  task at `<git-dir>/cognia-worktrees/<run>/<teammate>/<task>` on branch
  `cognia/squad/<run>/<teammate>/<task>`, from the run's `baseRef` or the
  checkout's `HEAD`. Every Git command goes through the trust-gated agent
  `exec` (`lib/terminal/ssh-workspace-git.ts`), never `personExec` or
  `personStart`, with the login environment's `GIT_DIR` family unset, hooks off
  (`core.hooksPath=/dev/null`, as `git_command` in
  `crates/cognia-task-workspace/src/changeset.rs:164`) and the Host's identity
  fallback. A member is a child session bound to `{ kind: "ssh", profileId,
  remoteRoot: <its worktree> }`, which the folder's trust covers, so it has the
  `ssh_workspace_*` tools and no local ones. The environment's setup script
  runs in the worktree for the host's OS (`uname -s`) with its variables; only
  the last 64 KiB of its output are kept. A turn settled ready commits on the
  member branch with credential-shaped paths left out and reports its changes
  as evidence; a failed or cancelled turn leaves its edits uncommitted for the
  retry. The host has no sandbox or network policy this desktop enforces, so a
  profile that requires one fails admission.
- **Review and integration.** The lead's review reads the member worktree, and
  `merge-all` runs `integrateTeamRun` and `createScmRuntime` unchanged, over a
  remote `ScmHost` (`lib/scm/remote/remote-git-host.ts`) and source-control
  backend (`lib/scm/remote/remote-source-control.ts`). Records live in the
  repository: `refs/cognia/records/changeset/<id>` and
  `refs/cognia/records/integration/<id>` point at JSON blobs and are written by
  compare-and-swap `update-ref` transactions; `refs/cognia/changesets/<id>`
  pins a changeset's head, as on the Host, and is removed when the changeset
  is abandoned (its record stays); a candidate is built in
  `<git-dir>/cognia-worktrees/integration/<id>`; publishing moves the target
  by compare-and-swap. The state machine, eligibility, check gaps, dependency
  order and sensitive paths are read from `protocol/scm-changeset-lifecycle.json`,
  which the crate's parity tests also read. Supported: capture, ready, review,
  approval, eligibility, analysis, prepare, publish, rebuild, abort, abandon,
  listing and recovery of an interrupted run. Refused with the typed, translated
  `unsupported_on_remote`: `recordChangesetPullRequest` and
  `recordChangesetPullRequestMerge` (published from this desktop's GitHub
  session), `recordIntegrationCheck` and `dropIntegrationItem` (candidate checks
  run through an acceptance port that cannot reach the host) and
  `rollbackIntegration`. As for a local run without an AI reviewer, a person
  approves and integrates in "Agent changes", which the conversation's footer
  opens over the host's Git.
- **Disconnect and resume.** A host that stops answering, cannot be vouched for
  (a changed or unknown host key, a one-time-code prompt) or a folder that
  became restricted parks the run (`needs_input`) with
  `ssh_host_unreachable`, `ssh_host_unverified` or `ssh_workspace_untrusted`,
  puts the child back in the queue rather than failing it, and raises the
  `team_recovery` review with `retry_same_host`, `restart_run` and
  `terminate`, never `retry_host`. The worktrees stay on the host. The desktop
  runtime `ssh-squad-host-watch` checks each parked run's host every minute and
  on every trust change (trust first, then a trivial command) and, once it
  answers, answers the review with `retry_same_host` through the control gate;
  the footer's "Retry now" does the same at once. Re-entry judges readiness
  again (trust, host key and repository; not the checkout's own state), then
  takes back the run's worktrees and the tasks it had completed.
- **Cleanup.** A run that ended removes its worktrees (`worktree remove
  --force`) and member branches, then runs `worktree prune`; promotion
  branches, the integration branch and changeset pins stay. Every run, at
  admission, prunes the worktrees and branches of runs on that host that ended
  without cleaning up.
- **A plan's `teammate_dispatch`** is a run of its Squad (ADR-0045, amendment
  2026-12-27), so its member works in a worktree like every other member's.
- **Refused, by name.** What has no counterpart on the host is refused before
  a run starts, each with where to change it: more than one repository
  (`remote_additional_repositories`), GitHub stacked delivery or PR feedback
  (`remote_github_delivery`), required acceptance checks
  (`remote_acceptance_checks`), an environment that reads this desktop's
  keyring or runs a bootstrap agent (`remote_environment_secrets`), an
  external-agent member (`remote_external_member`) and a Router + Fusion member
  (`remote_member_fusion`). Dispatch refuses the last two again
  (`ssh_squad_member_unsupported`) should a roster change mid-run.
