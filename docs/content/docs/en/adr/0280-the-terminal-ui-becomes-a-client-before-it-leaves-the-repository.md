---
title: "0280 — The terminal UI becomes a client before it leaves the repository"
description: "The terminal UI of cognia-agent stays in this repository and first gets a boundary: a package of terminal primitives and a check that only lets outside imports fall. A separate repository is considered only when measured conditions hold. Local conversations will later go through the Agent RPC and one session writer, but that move has no date."
---

# ADR 0280 — The terminal UI becomes a client before it leaves the repository

**Status:** Proposed. Waiting for the owner's review, nothing is built. Decisions 1 to 3 can start after approval. Decisions 4 to 11 are the agreed direction and have no date. The plan is `docs/plans/2026-12-27-tui-client-boundary.md`.
**Date:** 2026-12-27
**Amends, once accepted:** [ADR-0250](./0250-the-runtime-is-a-headless-kernel-the-desktop-embeds) §5 (the terminal UI does not wait for the shared chat engine), [ADR-0116](./0116-host-authoritative-session-state) (a standalone terminal session is no longer its own JSONL file), [ADR-0142](./0142-agent-sdk-two-layer-product) (what `workspace-checkpoint-v1` has to do before a host may declare it)
**Related:** [ADR-0077](./0077-tui-external-agent-hosting) (external agents in the terminal), [ADR-0217](./0217-agent-integrations-are-packages-behind-host-ports) (packages behind ports)

## Context

The question was whether the terminal UI (`cli/src/tui`) should get its own repository. It has 406 source files and about 98,000 lines. The measurements below were taken at `017d1fff4f`, with the uncommitted changes of the working tree.

**The code does not separate today.**
- 168 of the 406 files import a value from outside the directory, in 559 places. 281 of those places are in `tui/runtime/`.
- 91 commits changed the terminal UI in 60 days. 73 of them (80%) also changed other code, not counting docs, translations and changesets. 49 changed `lib/`, `packages/`, `sidecar/` or `stores/`. In two repositories, most changes would need two pull requests and two releases.
- 11 files outside the terminal UI import from it, in 16 places. One of them is the entry point. Three name `TuiAction`, the type of the reducer.

**The runtime contract exists but does not cover the terminal.**
- The CLI has two turn loops. `cognia-agent chat` drives `AgentSession` itself. `run`, the SDK and the RPC host share `runUnifiedTurn`.
- It also has two session formats. The terminal writes `sessions/<id>.jsonl`. The RPC host writes an event log with a manifest and reads the old file with `contextual` fidelity.
- `@cognia/agent`, `@cognia/agent-cli` and the host package for macOS are not on npm. A separate repository would have nothing to install.

**A second process is not free.** A host package built in August answered its first handshake after 3.2 s and later ones after about 1 s. It used about 370 MB while idle, without the terminal process. The build is old, so these numbers only show the order of magnitude.

**Some parts are ready.** 18 modules for text, input, selection and layout (about 4,450 lines) compiled in an isolated folder once five shared definitions came along. All 362 of their tests passed.

## Decision

1. **The boundary comes first, and data decides about the repository.** The terminal UI stays here. A move is discussed only when all three hold, and reaching them starts a question, not a move:
   - no import reaches past the boundary;
   - over 60 days in a row, at most 25% of the commits that change the terminal UI also change other code;
   - it installs, builds and passes its tests from published packages, without a checkout of this repository.
2. **The terminal primitives become a package now.** `packages/terminal-core` holds the 18 modules. It imports no React, no Ink, no configuration and nothing from the app or the CLI.
3. **The rest is tightened in place.** `cli/src/tui` keeps its path while a check counts the imports that leave it. The count may only fall. At zero, the directory moves once, to `packages/tui`.
4. **Two protocols stay, behind one interface.** Local conversations use the Agent RPC. Sessions taken over from a desktop or a remote Host keep using HostState. The screens see one client interface and do not know which is behind it.
5. **The CLI gets one turn loop, without waiting for the chat engine.** Local conversations go through the RPC service to `runUnifiedTurn`, and the loop in the terminal UI is deleted. When the engine of ADR-0250 exists, it replaces the implementation behind the RPC service and the terminal UI does not change.
6. **The host runs in the terminal's process by default.** Client and host talk over in-memory streams with the same frames as over stdio. The tests also run the host as a child process, so that the boundary stays real.
7. **Only the host writes a session.** The canonical session store is the single format. The import of old JSONL files must first keep the structured parts they hold, such as tool calls. Old files are never changed.
8. **Fork, rewind, redo and file checkpoints belong to the host.** They become methods of the public RPC. A host declares `workspace-checkpoint-v1` only when it restores files and the conversation as one operation.
9. **Everything else reaches the host through injected interfaces.** Settings, workflows, plugins, MCP, skills and similar features get interfaces that the terminal UI defines and the CLI implements. They carry only serializable data, so that a group can become RPC later. They may not write a session or restore files.
10. **`/goal`, `/loop` and `/fix` stay in the client.** Their turns use the ordinary queue and carry the task and the session they belong to. The host refuses a turn of a task that has ended or belongs to another session.
11. **The switch is short.** Both paths run the same terminal tests behind a hidden setting. The default changes only when startup, memory and input echo are each at most 10% worse than before. The old path and the setting are deleted in the same phase.

## Consequences

- The terminal primitives can be tested and reused without the CLI, and new coupling fails a check.
- No separate repository appears soon. The terminal UI keeps importing `AgentSession` until decisions 4 to 8 are built, so the first condition cannot be met before that.
- Until then the CLI keeps two turn loops and two session formats, and fixes to sessions and checkpoints will partly be written again. Their regression tests move with them.
- A host in the same process can still block the screen with heavy work. The child-process mode exists for tests, not as a setting for users.
- The public RPC grows by the checkpoint and rewind methods and has to keep them compatible. Methods that only the terminal needs stay out of it.
- `/goal`, `/loop` and `/fix` still stop when the terminal closes.
- Both packages keep the licence of the CLI, AGPL-3.0-only. Publishing them is a separate decision.

## Alternatives considered

- **Move `cli/src/tui` to a new repository now.** Rejected: at 80% shared commits, two repositories would have to fetch each other's source and release together.
- **Run the host as a child process by default.** Rejected for now: every terminal would pay about a second and several hundred MB. The protocol is the same, so the default can change later.
- **Use HostState for local conversations as well.** Rejected: a complete Host would have to run before a local terminal could answer.
- **Wait for the shared chat engine of ADR-0250.** Rejected: it has no code yet. The desktop turn logic is about 15,800 lines in 18 files, 13 of which use React.
- **Turn every feature into an RPC method now.** Rejected: that designs dozens of methods for a repository that may never exist. Interfaces with serializable data keep the option open.
