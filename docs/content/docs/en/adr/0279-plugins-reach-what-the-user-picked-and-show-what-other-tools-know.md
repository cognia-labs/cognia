---
title: "0279 — Plugins reach what the user picked and show what other tools know"
description: "A plugin declares the programs, HTTP addresses and MCP services it wants to use. The user picks where each one is, the Host keeps that in one record and makes every call. Discovery sources are read through these endpoints and shown on the device page of the Host that ran them, without giving anyone a new right."
---

# ADR 0279 — Plugins reach what the user picked and show what other tools know

**Status:** Accepted. Experimental contract. The plan is `docs/plans/2026-12-24-device-environment-discovery.md`, the measurements are in `docs/evidence/2026-12-24-device-environment-discovery.md`.
**Date:** 2026-12-25
**Related:** [ADR-0143](./0143-device-console) (device page), [ADR-0153](./0153-the-host-obtains-the-confirmation) (interactive approval), [ADR-0155](./0155-plugins-reach-the-host-through-one-door) (one door for plugins), [ADR-0246](./0246-a-business-plugin-reaches-a-service-through-a-granted-connection) (granted connections), [ADR-0277](./0277-the-host-runs-long-lived-processes-for-plugins) (persistent processes)

## Context

People already use tools that know their machines: Orca keeps hosts and worktrees, T3 Code keeps projects and environments, a local model server lists its models. Cognia shows none of it, and a plugin could not add it.

- `ctx.shell` runs a command that the manifest names. It finds the program only on `PATH`, and the plugin decides which one.
- `ctx.network` reaches only the hosts that the manifest names. The address of a server on the user's own machine is not known when a plugin is written.
- MCP servers live in the user's server list. Everything there is offered to the chat and the agent.
- No plugin contribution returns "things that exist on this Host".

Three real tools were run to find out what a contract has to express. Each needed one thing the others did not: Orca answers on the command line, a model server answers over HTTP and refuses unknown `Origin` headers, T3 Code answers over MCP after a sign-in.

## Decision

1. **A plugin declares endpoints, the user picks them.** `manifest.endpoints[]` names a program, an HTTP address or an MCP service, and how far the plugin may go: which requests, which tools, which scopes. The path or address comes from the user, in a dialog of the Host.
2. **The Host keeps one record per endpoint.** It lives in the native state directory, by account and plugin. It is not in the database, is not synced and is not backed up, because a path or `localhost` means nothing on another machine.
3. **The plugin gets an id.** `ctx.endpoints` never returns the path, the address or a token. The Host takes the target from its record, so a plugin cannot send a call elsewhere.
4. **The native layer decides for all three kinds.** It runs programs and sends HTTP requests itself. For MCP it checks the tool and hands the address to the existing gateway.
5. **Access changes only when the user agrees again.** A new path, a new address or a wider declaration sets the endpoint to `needs-confirmation`. An ordinary upgrade of the tool does not, because the record keeps the entry path and not the version behind it.
6. **Risk needs an action.** Requests and tools above `read` need a run id. The Host issues it for one action, bound to the plugin, the endpoint and the risk that the user confirmed.
7. **A discovery source is code that reads one endpoint.** `manifest.discoverySources[]` names the reads and actions, and a factory returns an adapter. Each adapter handles its own output format. There is no rule language in the manifest.
8. **The Host treats records as data.** It checks every row, removes control characters, limits the number and drops what it does not know. Failure reasons come from a fixed list. A plugin cannot write the error text.
9. **A found thing is not a permission.** A record is not a device, not a workspace, not a schedule target and not part of a prompt. Opening or connecting uses the existing entry points, which check on their own.
10. **Reads run on the Host that the page is about.** A phone or browser sends `discovery_read` and sees what that Host found. Reading needs `process.spawn`, because it can start a program there.
11. **A read that contacts other machines runs only on a click.** The source declares it, and the page says so first.
12. **Sign-in works from any paired client.** The PKCE verifier stays on the Host. The client opens the browser and returns the one-time code, bound to the device that started it.

## Consequences

- A new tool needs a plugin, not a change in the Host. The Host code names no tool.
- Endpoints are useful without discovery. A plugin can call a local server that the user picked.
- The dialog for a program says that the plugin can run it with any arguments, because the Host cannot tell what an argument does. The declared risk of a command-line action is the plugin's word.
- On the desktop, plugin code runs in the page of the app. A malicious plugin can still reach the app's own commands, as with every other plugin permission. The signature and the trust at installation remain the defence there.
- Local network addresses work only when the user types them. Cloud metadata addresses are always refused.
- For MCP, only the confirmed origin is exempt from the check on private addresses. Sign-in addresses that a server names are still checked as public ones.
- An older Host refuses a plugin with an unknown capability, so discovery ships in plugins of its own.
- Windows Hosts are not supported in the first version.

## Alternatives considered

- **Rules in the manifest that map JSON to records.** Rejected: Orca needs the answers of two commands joined and T3 Code needs paging. A rule language for that is a worse programming language.
- **Widen `ctx.shell` and `ctx.network`.** Rejected: their limits come from the manifest. An address that the user types belongs to the user, and a plugin that can name any address can scan a network.
- **Add the MCP service to the server list.** Rejected: the chat and the agent would get all its tools, and removing the source would leave the server behind.
- **Build the three tools into the Host.** Rejected: each would tie the release of Cognia to the release of another product.
- **A database table of found devices.** Rejected: the tool stays the owner of its data. A copy would be out of date and would look like a Cognia device.
