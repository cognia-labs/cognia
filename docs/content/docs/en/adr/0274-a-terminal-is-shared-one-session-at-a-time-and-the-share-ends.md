---
title: "0274 — A terminal is shared one session at a time, and the share ends"
description: "Amends ADR-0133 and ADR-0245. Sharing a terminal used to mean granting a device every hosted terminal, with no end. An owner can now share one session with one paired device, view only unless they choose otherwise, for at most seven days. The Host's terminal adapter enforces it on every frame and rechecks it every second. The device-wide grant stays as a separate, named choice."
---

# ADR 0274 — A terminal is shared one session at a time, and the share ends

**Status:** Accepted (Implemented 2026-12-23)
**Date:** 2026-12-22
**Amends:** [ADR-0133](./0133-terminal-session-sharing) (per-session scoping was a non-goal), [ADR-0245](./0245-a-paired-device-is-granted-workspaces-not-a-host) (terminal access was only a Host-level grant)

## Context

The Share dialog on a terminal tab switched on `terminal.open` for a device. That grant is device-wide and has no end, so sharing one tab to show a build log let the device attach to, type into and open any terminal on the machine until someone remembered to switch it off. A device paired through a restricted invitation could not be shown a terminal at all, because the dialog had nothing smaller to give.

## Decision

1. **A share names a device, a session, a mode and an end.** It is a row in `terminal_session_grants` in the Host's security store. The mode is `view` or `control`. The end is required and at most seven days away; the dialog offers 15 minutes, 1 hour, 8 hours, 1 day and 7 days. Longer access is the device-wide grant.
2. **View is the default.** A viewer may list, attach, detach and acknowledge output. `control` adds input, resize and the controller lease of ADR-0133. Neither may open or end a terminal, read history, use SFTP or forward a port. Control still means running commands as the person who owns the terminal, and the dialog says so.
3. **The limit is applied in the adapter that owns the socket** (`crates/cognia-companion/src/terminal_scope.rs`), for WebSocket and DataChannel alike, not in the durable terminal host. That process outlives upgrades, and one started by an older build would not know the limit existed. Frames for a session that was not shared answer `session_not_found`, the same as for one that does not exist, and the session list holds only what was shared.
4. **It is rechecked every second.** When a share is revoked or lapses, its attachment is dropped and the socket closed. A share that turns from control to view loses the controller lease.
5. **A share does not outlive the trust it was made under.** Revoking or suspending the device ends it, and so does a change of the person the Host answers to. Rows are deleted when they end; the audit log keeps the history.
6. **Restricted devices may be given a share.** A browser extension may not.
7. **Shares are made on the Host's own desktop.** `companion_terminal_share_{list,set,revoke}` are desktop IPC commands and no paired device can call them.

## Consequences

- The dialog lists this terminal's shares first and keeps "every terminal on this computer" as a separate switch.
- A Host without a desktop app has no way to make a share. Its terminals are reached with the device-wide grant only.
- A device with a share can see that session's output from its retained buffer, so whatever is already on screen is shared too.
- An input frame already accepted when a share ends is not recalled; the bound is the one-second recheck.

## Considered options

- **Enforce it in the terminal host.** Rejected for the reason in §3.
- **An invite link.** Rejected, as in ADR-0133: a secret in a URL, for people who are not paired.
- **A default end on the device-wide grant.** Rejected: it would still open every terminal while it lasted.
