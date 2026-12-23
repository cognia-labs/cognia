---
title: "0260 — A crash-looping Host boots safe and skips the suspect before it loads"
description: "Every installation keeps one native startup policy that the plugin manager and every boot replay consult before they run anything. A plugin that was activating when a boot failed is skipped once on the next boot, and a second time within seven days holds it until an admin decides. A boot whose cause is unknown, once the restart budget is spent, starts in safe boot: user plugins and boot replays stay paused, conversations and new work are served, and the state persists until an admin leaves it. The desktop tray, launch arguments and an offline CLI, and on a headless Host a cognia-server recovery command over a local socket, write the same policy while the WebView or the Brain is down."
---

# ADR 0260 — A crash-looping Host boots safe and skips the suspect before it loads

**Status:** Accepted, implemented (2026-12-13): milestone M1 slices S0–S7; the real-environment acceptance (S8) has not run.
**Date:** 2026-11-23

**Related:**
- [ADR-0102](./0102-unified-observability-crash-diagnostics): the native recovery controller, `recovery-state.json`, the safe shell and the child restart budgets. This ADR decides the startup policy and safe boot that sit on top of them.
- [ADR-0224](./0224-an-always-on-host-is-a-peer-the-user-brings): the headless Host, its Brain supervisor and the exit-78 park this ADR extends with a restart budget.
- [ADR-0258](./0258-every-environment-replaces-a-plugin-package-under-one-contract): replacing a plugin package. Skipping and quarantining never touch the package, its row or its install origin.
- [ADR-0125](./0125-durable-work-submission): durable work submission, one of the boot replays this ADR gates.

**Evidence:** plan `docs/plans/2026-11-23-host-plugin-agent-recovery-implementation.md` (milestone M1, its §2 lists the code facts below with line references).

## Context

When a plugin or an agent run takes the main service down, the next boot runs the same code again.

On the desktop, the native recovery controller enters safe mode after two unhealthy starts of one build within ten minutes (`crates/cognia-observability/src/recovery.rs`). `RecoveryBootGate` then renders the safe shell instead of the app. Nothing narrows what loads when the user leaves the shell: every plugin starts as before. Frontend plugins are evaluated on the WebView main thread, so a plugin that hangs freezes the window; the webview watchdog reloads it and the same plugin hangs again. The enabled state of a plugin lives only in Dexie, which only the running WebView can read or write. There is no tray item, launch argument or CLI command that skips plugins. `disabledSubsystems` is read only by the Rust sidecar supervisors; no plugin path and no boot replay consults it.

On a headless Host, three layers restart and none of them stops. systemd restarts `cognia-server` with `Restart=always` and no start limit, launchd keeps it alive with no throttle, and the Brain supervisor inside `cognia-server` respawns the Brain with a backoff that tops out at 30 seconds and no count. A Brain whose event loop hangs keeps its socket open; its pongs only go stale, and nothing kills it. Runtimes start after the Brain's `hello`, with no deadline, so a plugin that hangs during start leaves `/readyz` at 503 and nobody acts. The plugin runtime is a required runtime, so a Host without user plugins also reads as not ready.

Both hosts replay interrupted work at boot with no gate: in-flight workflow runs (no attempt cap), queued connector inbound jobs, stale bot deliveries, scheduler catch-up and accepted-but-unstarted runs, the work-submission outbox, squad runs with a safe checkpoint, and opted-in background tasks. A crash caused by one of these runs is replayed on the next boot.

A paired client's plugin toggle falls back, when the Host's plugin manager is unavailable or does not know the plugin, to writing `plugins.enabled`. The authoritative value is `lifecycle.intent`, so the client is told the toggle succeeded while nothing changed.

## Decision

### 1. One native startup policy per installation

Each installation keeps `startup-policy.json` next to `recovery-state.json` (desktop: `<dataLocalDir>/Cognia/diagnostics/recovery/`; headless: the server data directory's `diagnostics/recovery/`). The recovery module of `cognia-observability` owns its type, its store and its transitions. Writers take a file lock, write a temporary file and rename it, and bump a `revision` counter. The file has no schema version field.

It holds:

- **safe boot**: whether it is on, why, when it was entered and by whom;
- **plugin entries** keyed by plugin ID: `skipOnce`, `pendingQuarantine` or `quarantined`, the version and package digest seen at the time, a reason code, and the times the plugin was judged a suspect;
- **paused replays**: whether boot replays are held, and when an admin last resumed them;
- a bounded **audit** list: what changed, from which entry (shell, tray, launch argument, CLI, socket, automatic) and by which local user.

Unlike `recovery-state.json`, which starts over for each build, the startup policy survives builds: an operator's decision outlives the update that may or may not have fixed the plugin.

A missing file means a normal boot. A file that exists but cannot be read, does not parse, or has the wrong owner or permissions starts minimal diagnostics with every user plugin and every boot replay paused.

The policy never edits a person's own intent. Dexie's `lifecycle.intent` on the desktop and `plugin-state.json` on a headless Host stay as they were; releasing a plugin from the policy lets that intent apply again. The plugin page shows the policy state beside the intent.

JavaScript never writes the file. The desktop reads it through `recovery_boot_get` and changes it through native commands; the Brain receives it when `cognia-server` spawns it and rereads it when the server tells it to.

### 2. What is skipped, and who decides

- **`skipOnce`** is set automatically for a suspect (§3) or by an admin. It is consumed when the boot reaches the point where every admitted plugin has finished activating.
- **`pendingQuarantine`** is set automatically when the same plugin is judged a suspect a second time within seven days. The plugin is skipped on every boot until an admin confirms it (it becomes `quarantined`) or releases it. The audit records that the system set it.
- **`quarantined`** is set only by an admin. It is keyed by plugin ID. Installing a newer version does not release it; the plugin page says a newer version exists and offers to release it and try.

"Skip user plugins" covers every plugin whose `source` is not `builtin`, `dev` plugins included. A built-in plugin is never skipped in bulk, but it can be skipped once, held pending or quarantined on its own. A feature that depends on a held built-in is labelled inert in the UI.

One admission check in the plugin manager decides every path that runs plugin code: startup activation and state restore, a manual enable, dependency activation, hot reload, restore after an update, activation events, and the VS Code extension host's activation triggers. The headless plugin runtime adapter calls the same check. A plugin that is not admitted keeps its manifest, settings and logs readable.

### 3. A suspect is the plugin that started and did not finish

Before a plugin's code runs, the plugin manager records a durable "activation started" marker for it through the native recovery controller, and waits for the write. After activation returns or times out, it records "activation finished". The markers belong to the current boot and live in `recovery-state.json`.

When a boot is judged unhealthy (the process exited, the Brain was killed for a missed heartbeat or deadline, or the WebView watchdog fired), a plugin with a started marker and no finished marker is the suspect. The next boot skips it once, the audit records why, and the person sees a notice. The suspect history moves into the startup policy so it outlives the build.

When no plugin is a suspect, the cause is unknown. On the desktop the safe shell lets the person choose. On a headless Host, once the restart budget (§5) is spent, the next Brain starts in safe boot.

### 4. Safe boot pauses user plugins and boot replays and keeps serving

Safe boot skips every user plugin and pauses every boot replay. Conversations, attachments, new chats, new inbound messages and new scheduled slots are served as usual.

Every boot replay entry waits on one gate before it replays anything: workflow resume, connector inbound job resume, bot stale-delivery recovery and the delivery runner's first flush, scheduler catch-up and pending-start recovery, the work-submission outbox's first pass, squad recovery, and background-task auto-resume. The gate is published as a retained typed topic (`recovery.boot`) so these modules read it without importing the recovery module. While it is closed, each entry leaves its rows as they are, reports how many it holds, and shows them as paused. Only work accepted before this start is held; work that arrives since flows as usual. A Host that cannot read its policy holds replays as well. "Resume automatic tasks" opens the gate, and the held entries replay at once without a restart. Deciding which single task caused a crash is not part of this decision.

On the desktop, the safe shell adds "Skip user plugins and start", "Quarantine this plugin", "Leave safe boot", "Resume automatic tasks" and the audit list. Skipping starts the normal app with user plugins skipped and replays paused, under a banner that says so. When no cause is known, the shell waits for this choice instead of starting on its own. Keeping the plugins subsystem off in the shell holds user plugins the same way, on every start, until its check is retried.

Safe boot entered because the restart budget ran out is written into the policy and persists across restarts until an admin leaves it. A headless Host can stay in safe boot for days; it keeps alerting while it does.

### 5. `cognia-server` owns the Brain's restart budget

A Brain start is unhealthy when any of these happens:

- the Brain exits with any code other than 78;
- its `hello` does not arrive within 90 seconds (today's deadline);
- three heartbeats in a row get no pong (75 seconds), and the server kills it;
- its required runtimes have not finished starting 120 seconds after `hello`, and the server kills it.

Two unhealthy starts within ten minutes make the next spawn follow the policy: a suspect is skipped once, and with no suspect the Brain starts in safe boot. If a safe-boot Brain is also unhealthy and the budget is spent again within the window, the supervisor parks it the way it parks a refused Brain today; a single safe-boot crash long after the last one starts a new window instead. `cognia-server` stays up as the minimal diagnostic surface.

The service manager catches only `cognia-server` itself: systemd units get `StartLimitIntervalSec=600` and `StartLimitBurst=9` (five starts of the service's own, plus the four a failed self-update takes), launchd plists get `ThrottleInterval=10`. Compose's `restart: unless-stopped` and the Kubernetes probes stay as they are; the in-process budget is the same inside a container.

On the desktop, the existing budgets stand: two unhealthy starts in ten minutes for the safe shell, and one automatic renderer reload in five minutes with a 15-second watchdog heartbeat.

### 6. Readiness reports safe boot as ready

In safe boot `/readyz` returns 200 with `mode: "safe"`, the number of skipped plugins and held replays, and the reason. A plugin runtime held by the policy is not a failed required runtime. A boot that only skips a suspect returns `mode: "normal"` and lists the skipped plugin. A parked Brain is not ready (503, reason `brainParked`). `/livez` is unchanged. A low-cardinality `cognia_host_safe_boot` gauge, named like the Host's other metrics, carries the mode and reason class for alerting.

### 7. Entries that work while the WebView or the Brain is down

The local admin is the operating system user who can write the installation's data directory.

On the desktop:

- the tray's **Restart in safe mode** writes "skip user plugins once" and relaunches the whole process, plugin subprocesses included;
- launch arguments `--disable-plugins` (skip every user plugin this boot) and `--disable-plugin <id>` (repeatable) apply to that boot only;
- `cognia recovery` writes the policy offline: status, skip, quarantine, release, safe boot on or off, resume tasks. While the app runs, a change takes effect at its next start; the tray restart makes it take effect now.

On a headless Host, `cognia-server recovery` offers `status`, `safe-boot on|off`, `quarantine <id>`, `release <id>`, `resume-tasks` and `restart-brain`. With the server stopped it writes the file. With the server running it writes the file, then tells the server over a Unix socket in the data directory with mode 0600; the server rereads the policy, respawns the Brain if asked, and answers with the revision it applied and the new Brain generation. Access is the file permission: the service account or root, or `docker exec` into the container.

### 8. Paired clients do not pretend

The `plugin_set_enabled` fallback that writes `plugins.enabled` is deleted. When the Host's plugin manager is unavailable or does not know the plugin, the call fails with an explicit error: `plugin_manager_unavailable` (retryable), `plugin_not_found`, or `plugin_startup_held` when this start holds the plugin (the intent is kept for the next start). Paired clients show safe boot, pending quarantine and quarantine read-only. The hold state does not ride on the synced `plugins` rows: the Host answers a read-only `recovery_startup_status` command from its own startup policy (the desktop's recovery controller, or the headless server's Brain supervisor, which still answers while the Brain is parked) and publishes `recovery://startup-changed` after every change, so an open plugin page reads it again. What it returns is trimmed to what the page shows: no boot ids, package digests, operator names, untrusted-file reasons or audit trail. Releasing a plugin from a paired client is not part of this decision.

## Consequences

- Plugin admission becomes one function. A new path that starts plugin code must call it; a test enumerates the paths and fails when one bypasses it.
- Every boot replay waits on one gate. A new replay entry that does not is a defect, pinned the same way.
- Attribution costs one awaited native write before and after each plugin activation. The baseline measures it before the policy ships.
- A headless Host can sit in safe boot until someone acts. That is deliberate: an unknown crash cause needs a person, and the alert carries the state.
- A task that crashed the Host is still replayed when an admin resumes tasks, and the Host returns to safe boot. Attributing a crash to one task, receipts for paired and remote operations, the Ops Controller's remote rescue, execution identity isolation and quotas, a browser-only plugin runtime, automatic rollback of a failed update, resource reclaim, new-volume disaster recovery and a diagnosis agent are decided in later plans.
- Existing systemd and launchd units pick up the start limit when `cognia-server service install` rewrites them.

## Alternatives rejected

- **Writing quarantine into the enable intent.** The desktop CLI cannot reach Dexie, and a person's own "off" would be indistinguishable from a fault hold.
- **Letting the service manager own the budget.** When it runs out, the whole Host goes offline with no diagnostic surface, launchd has no count, and containers have no such layer.
- **Quarantining a version and releasing it on update.** A newer version with the same fault would take an unattended Host down again.
- **A read-only viewer inside the safe shell.** A second UI to build and keep, and no agent while in safe mode.
- **Reporting safe boot as not ready.** Kubernetes would pull the Host from its Service, and paired clients could not read the conversations safe boot exists to keep reachable.
- **Leaving safe boot after a stable period.** A crash of unknown cause would come back on a schedule, and held work would replay unattended.

## Implementation record

Milestone M1 slices S0–S7 have landed, following `docs/plans/2026-11-23-host-plugin-agent-recovery-implementation.md`. The real-environment acceptance (S8) has not run.
