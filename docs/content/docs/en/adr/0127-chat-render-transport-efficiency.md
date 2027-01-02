---
title: ADR-0127 — Chat rendering and transport efficiency, and the message customization contract
description: "Defines one coalescing policy for every chat rail, batches Companion frames, and extends the message-display contract. Records the audited disposition of every dormant chat and transport feature."
---

# ADR-0127 — Chat rendering and transport efficiency, and the message customization contract

| Field | Value |
| --- | --- |
| Status | Accepted |
| Date | 2026-08-16 |
| Builds on | ADR-0114 — Unified chat message presentation; ADR-0090 — Unified agent execution; ADR-0027 — Mobile sync orchestrator; ADR-0021 — WebRTC WAN transport |
| Scope | Main app (browser / Tauri / Capacitor) and the public share view. **Not** the CLI TUI (`cli/src/tui/`), which owns a separate Ink renderer. |

## Context

An audit of the chat rendering path, the message-customization surface, and the four transport rails (local sidecar, Companion WS/WebRTC, external agents, standalone CLI) established the following facts:

- **Rendering is mature but rail-asymmetric.** The sidecar rail commits React state at most once per animation frame and persists streaming deltas behind a 250 ms debounce (`hooks/chat/stream-coalescing.ts`). The **external-agent rail** does neither: `writeAssistant()` runs a full `replaceSessionMessages` per delta and persists only at turn end, so a crash mid-turn loses the partial. Closed-pane (background) sessions write Dexie per event with no throttle.
- **Nothing coalesces before the wire.** The sidecar emits one JSON line per token; Rust forwards one Tauri event per line; the Companion `EventBus` publishes one seq'd frame per event; WS and WebRTC ship one frame per event, uncompressed. A slow subscriber is closed on `broadcast::Lagged` (`ws.rs`) or told to resync (`signaling/dispatch.rs`). The only bandwidth lever is the all-or-nothing `streamPartialMessages` toggle.
- **Virtualization is count-based only.** `VIRTUALIZE_THRESHOLD = 40` messages; a 39-message session of 200 KB code blocks renders in document flow.
- **The presentation contract (ADR-0114) is fully wired**, but nine renderer capabilities (`enableMath/Mermaid/Diff`, `showLineNumbers`, code wrap, `mathFontScale/Alignment/ShowCopyButton`, serif body font) exist only as props with hard defaults — no setting, no UI. `messageDisplay` itself is missing from `SECTION_OWNED_KEYS` and `APPEARANCE_CONFIG_KEYS`, so "reset section", the changed-settings review, and appearance export silently skip it.
- **A dormant inventory** of 20 items was produced (see *Dispositions*). Each is now either wired, deleted, or explicitly recorded as inert.

## Decision

### 1. One coalescing policy for every rail that reaches the renderer

`SessionCoalescingRegistry` (rAF-throttled store commit + 250 ms debounced `persistStreamingMessages`, sealed by a synchronous commit + full `persistMessages` at turn end) is the **only** streaming write policy. The external-agent rail adopts it unchanged; the closed-pane branch adopts the same debounce for its direct Dexie writes. A rail that bypasses the registry is a bug, pinned by tests that assert ≤ 1 store commit per frame under a synthetic 100 tok/s stream.

### 2. Batched Companion frames, at the send loop only

Frame batching lives in the per-subscriber send loops of `companion_api/ws.rs` and `companion_api/signaling/dispatch.rs`, **not** in `EventBus` (the in-process A2A consumer keeps per-frame semantics). Rules:

- Window: **50 ms**, fixed. An idle subscriber's first frame is sent immediately (first-token latency unchanged); subsequent frames accumulate for the window. (Decided at 33 ms during the grill; raised to 50 ms during implementation because 33 ms yields ~31 sends/s at 100 tok/s, −69 %, and cannot meet the §5 −80 % bar — 50 ms gives ≤ 20 sends/s in steady state.)
- Consecutive frames are batched **across channels**, in bus order (`seq` strictly increasing). A control frame (`stream_ready`, `resync_required`, `ping`), the frame or byte cap, or the window expiring flushes. (Amended 2026-11-16: the original rule batched only same-channel runs, but the sidecar sends each token twice, raw on `claude://message` and as its canonical envelope on `agent://message`, for different consumers, so every alternation flushed and a streamed reply went out one frame per send. Every client already routed each inner frame by its own channel; the envelope's `channel` / `event` is the first frame's.)
- Replay bursts are batched too.
- Envelope — WS: `{ "type": "event_batch", "channel", "seq_from", "seq_to", "frames": [EventFrame…] }` (safe because real channel names always contain `://`); RTC: `{ "kind": "event-batch", "event", "seq_from", "seq_to", "frames": [...] }`.
- Clients (`lib/tauri/transport-companion.ts`, `lib/tauri/transport-rtc.ts`) expand a batch into the existing per-channel monotonic seq cursor path; single frames remain valid forever (older servers).
- `Lagged` handling is unchanged.
- The `agent://message` parallel canonical stream is **out of scope**; its retirement stays with ADR-0090 Phase 9 and is recorded here only as a known transport cost.

### 3. Dual-threshold virtualization

`MessageList` virtualizes when **either** the message count ≥ 40 **or** the total text length of all parts > 256 KB. Sessions below both thresholds keep the zero-ResizeObserver flow path.

### 4. Widened message-display contract

`MessageDisplayPreferences.overrides` gains:

```ts
markdown?: {
  math?: boolean; mermaid?: boolean; diff?: boolean;
  codeLineNumbers?: boolean; codeWrap?: boolean;
  mathFontScale?: 0.8 | 1 | 1.2; mathAlign?: "center" | "left"; mathCopy?: boolean;
};
bodyFont?: "sans" | "serif";
```

Every preset supplies defaults. Resolution stays in `resolveMessageDisplayOptions` (ADR-0114 precedence: session override → global → preset). **Both** renderers (Streamdown streaming branch, react-markdown finalized branch) and the code-block renderer read the resolved values; per-block toolbar toggles remain ephemeral overrides on top of the resolved default. The controls appear in `MessageDisplayControls` (desktop appearance tab, session sheet, and the mobile settings panel). The share view reads global settings only. The Shiki theme stays hard-coded (`lib/chat/code-theme.ts`) — both renderers must agree, and a picker is not worth that coupling.

`@theme --font-serif` is declared in `globals.css`; `bodyFont: "serif"` applies it to message prose, giving `typographyExt.serifFamily` its first consumer.

Per-surface density (`density.chat / .table / .sidebar`) becomes real: `densitySurfaceProps("chat")` on the message-list container, `("sidebar")` on the conversation list, and `("table")` on the `Table` root, whose cells read `--density-row-padding`.

### 5. Measurable acceptance

| Scenario | Bar |
| --- | --- |
| 2000-message session, 40 images, 12 mermaid | TTI < 800 ms; longTask total < 1.5 s |
| Single 200 KB code block | no main-thread block > 100 ms after finalization |
| 100 tok/s stream for 60 s | ≤ 1 store commit and ≤ 1 React commit per frame; no longTask > 50 ms |
| Companion at 100 tok/s | frames over the wire − ≥ 80 %; first-token latency + ≤ 50 ms |

Deterministic count assertions (commits/frame, batches, Dexie writes) run in Jest and gate CI. Timing bars live in the `@perf`-tagged Playwright suite (`tests/e2e/mobile/chat-render-perf.spec.ts`), opt-in as before.

### 6. Dispositions for the dormant inventory

| Item | Disposition |
| --- | --- |
| Read-aloud button unreachable under `focused`/`balanced` (only the `actions: "all"` branch rendered it) | **Fixed** — rendered in the core/hover branch too |
| Desktop `MessageList` omitted `directCharacter` | **Fixed** |
| `MessageRenderer` memo comparator omitted `onRewindFiles` | **Fixed** |
| `messageDisplay` + 6 siblings absent from `SECTION_OWNED_KEYS` / `DEFAULTS` | **Fixed** — owned by Appearance/Conversation; completeness guard now covers them |
| `APPEARANCE_CONFIG_KEYS` exported `agentFlowMode` but not `messageDisplay` | **Fixed** |
| `DEFAULT_APPEARANCE_SLICE` had zero consumers | **Wired** into `getSettings()` as the single default source |
| `AgentFlowDisplayToggle` + `chat.header.flowDisplay.*` keys | **Deleted** — superseded by `MessageDisplayControls` |
| Test-only exports (`parseShortcut`, `KeyboardShortcut`, `DetailsGroup`, `computeTimelineGeometry`) | **Deleted / internalized** |
| `ChatHeaderPresetPill` (system-prompt preset switcher) | **Wired** into the chat-header center chip cluster |
| `density.chat/.table/.sidebar` dead knobs | **Wired** (§4) |
| `typographyExt.serifFamily` dead knob | **Wired** (§4) |
| Hidden markdown/math/code renderer props | **Promoted** to settings (§4) |
| Plugin tool-result renderer registry (0 production registrations) | **Populated** — `web-tools`, `screenshot`, `clipboard-history` register cards |
| `command_ack` (emitted, unconsumed) | **Consumed** — duplicate command ⇒ no re-inserted user message, no re-entered streaming state |
| `session_closed` (AI-SDK rail) | **Correction, no change** — the audit reported it as forwarded-and-dropped; `makeWrappedEmit` in `sidecar/agent-host.mjs` intercepts it before the wire (it only retires the multi-turn session entry) and `sidecar/claude-host.test.mjs` pins that it is never forwarded. A renderer case would be dead code. |
| `companion://device-paired` (listened, never emitted) | **Emitted** from device registration, mirroring `device-seen` |
| `browser://console`, `browser://network`, `browser://snapshot` (declared, never emitted) | **Emitted** — push-on-append via the overlay sentinel channel (drain commands kept), consumed by a DevTools drawer (console/network) and an agent-engine snapshot cache keyed by generation; Companion forwarding **off** by default |
| `gateway://decide` renderer round-trip (flag-off by default) | **Inert, unchanged** — ADR-0090 Phase 9 |
| `agent://message` parallel canonical stream | **Unchanged** — ADR-0090 Phase 9 |
| `http` / `websocket` / `custom` / `sse` external-agent protocols (type-level only) | **Inert, unchanged** |
| `Transport.readBinary` absent on `TauriTransport` | **Inert by design** (desktop reads Dexie blobs) |

## Consequences

- Every rail that reaches the renderer now has identical write cadence; mid-turn crashes on the external-agent rail no longer lose the partial.
- Companion consumers receive far fewer, larger frames; older clients that do not understand `event_batch` must be upgraded before a server that emits it — the WS/RTC contract version is bumped accordingly.
- New presentation options must be added to `resolveMessageDisplayOptions` **and** both renderers before they are user-visible; the tests enforce Streamdown/react-markdown parity.
- Enabling per-surface density and serif body font makes previously inert UI live; users who had set them will see the change on upgrade.
- The browser push channels add a Rust → renderer event volume that only exists while the embedded browser is open, and only locally.

## Amendment — 2026-11-17: one Markdown configuration, a fixed settled prefix

Recorded by the chat-surface overhaul (`docs/plans/2026-11-16-chat-surface-overhaul.md`, D7–D9). The cross-channel frame batching recorded in §2 on 2026-11-16 is the same overhaul's step 4.5.

### Two engines, one configuration (D7)

The finished renderer (react-markdown, `MarkdownRenderer`) and the streaming renderer (Streamdown) both stay, behind one configuration:

- `resolveChatMarkdownConfig` (`components/chat/markdown/chat-markdown-config.ts`) turns the resolved display settings and the text's trust into the remark and rehype lists, the URL transform, LaTeX preprocessing and the setting classes.
- `resolveChatStreamdownConfig` derives Streamdown's plugin set from the same object, with the app's fence renderers ([ADR-0218](./0218-chat-reading-surface-links-blocks-and-charts) amendment).
- `MarkdownRenderer`, `StreamingTextPart`, reasoning, the pet chat and the skill editor's AI popup all read it.

Streaming therefore has heading ids, LaTeX preprocessing, single-dollar inline math (Streamdown's stock math plugin turns it off), the `diff` fence and project-file links, as finished text does. Mentions render inside Markdown (`rehypeMarkdownMentions`). Heading ids stay unique across a message's separately rendered blocks: one pure rehype step takes what earlier blocks consumed through its options. Streamdown caches a processor per plugin name and JSON options, so a per-block closure would share block 0's processor. A long finished reply keeps lazy sections, but one with link or footnote definitions renders as one tree, so its references resolve.

The parity test checks a feature matrix, not shared semantics alone: `tests/integration/fixtures/markdown-renderer-matrix.tsx` renders heading ids, math, diff and mermaid fences, links, references, footnotes and mentions on the finished, sectioned and streaming paths with the real engines.

### A fixed settled prefix while streaming (D8, D9)

- **Remend on the tail only.** Streamdown closes open markers before it parses. The incremental block parser reuses every block before the tail when only the tail changed, so the closers it adds no longer force a full reparse. Settled blocks are never rewritten.
- **Large fences are throttled.** An open fence past 4,000 characters advances at most every 200 ms, so a large code block is not re-highlighted on every delta.
- **Ink on the trailing block only.** Blocks before the tail render once, without the animation plugin. Ink is off past 12,000 characters and under reduced motion.

Measured on a 50 KB reply (Node bench, step 4.4): streaming DOM 4.38 MB to 1.15 MB, per-delta p95 7.8–14.1 ms to 6.0–8.8 ms; a 20 KB fence's p95 5.8–9.5 ms to 1.9–2.0 ms.

The Consequences line "the tests enforce Streamdown/react-markdown parity" now means the feature matrix above. A new Markdown feature is added to `resolveChatMarkdownConfig` and to the matrix, not to one engine.

## Amendment — 2026-11-23: chat turn phases and the workload a bar holds

Recorded by the performance evidence correction (`docs/plans/2026-11-23-performance-evidence-correction.md`, decisions P13, P14; audit F01, F16, A13).

### Phase boundaries (P13, P14)

A chat turn's clock starts when the user submits, so time waiting for admission counts. The first response is the first frame that can show the reply's text: a tool call, reasoning or an empty part arriving first does not end it. `lib/perf/chat-turn-performance.ts` holds one table, `CHAT_TURN_PHASES`, read by the recorder, the Renderer collector and the metric catalog:

| Phase | From → to |
| --- | --- |
| admission | submit → admitted |
| dispatch | admitted → handed to the provider or agent |
| first chunk | submit → first body text received |
| first visible text | submit → the animation frame after the first text, skipped when the document was hidden in between |
| response stream | first text → stream end; the final save is no longer part of it |
| persistence | final save start → end |
| turn | submit → settled, also written as `chat:turn:<outcome>`, one terminal state per turn |

Each phase is a `workflow-ai:chat:*` User Timing measure. The Renderer collector drains them into per-frame distributions (`renderer.chat.<phase>.ms`), so captures compare and budget each phase's p95 (ADR-0035, 2026-11-23).

### The workload a bar holds (§5)

The `@perf` suite's results name their dataset (fixture version, tier, sizes), the trigger (local, CI event, gated) and the workload the seeded conversation actually carries: text, code and image bytes, code blocks, charts, table rows and tool calls (`measurePerfWorkload`, `lib/dev/chat-perf-fixtures.ts`). A named tier fails a run whose workload fell below the tier's own, so an override can no longer shrink the 200 KB code block and keep the bar; `CHAT_PERF_TIER=custom` runs any size without a bar. Long tasks and layout shift are recorded as unsupported where the engine lacks them, and a gated bar on them fails instead of passing on 0.

## Amendment — 2027-01-01: math is syntax, anchors belong to a message, code is drawn in view

### LaTeX delimiters are parsed, not replaced

Rewriting `\(…\)` to `$…$` before parsing also rewrote code: a fence, its copy button and its download carried text the author never wrote. `remarkChatMath` (`components/chat/markdown/latex-math.ts`) reads `$…$`, `$$…$$`, `\(…\)` and `\[…\]` as Markdown syntax in both engines. Code, escapes and unclosed delimiters stay literal. A formula alone on its line is display math. There is no `preprocess` step in the configuration any more.

### One name space per message

Every id in a message (headings, footnotes, anchors its author wrote) carries the message's scope, and a name is given once, in one pass over the message's source, whichever section or block mounts first (`message-anchors.ts`). Links inside the message are followed by the app, which mounts a deferred section when the target is in one. The streaming engine hands each block the link definitions it refers to, so a reference resolves the same way before and after the reply ends.

### Code blocks

One highlighting pass colours both themes: a token carries its two colours as CSS variables, so there is one tree instead of two. A block is tokenized in chunks of 50 lines, only as far as somebody is looking, and hands the thread back after every step; chunks off screen are plain text of the same size (`lib/shiki/highlight-cache.ts`, `CodeBlock`).

### A streamed frame does not read the history

`useTranscriptShape` separates the rows to draw, which are new on every frame, from their order and structure, which hold still while a reply only grows. Virtualizer keys, the timeline, agent names and unread markers hang off the latter. The find bar re-reads only the messages that changed.

### The first screen goes first

Everything a start does on the page's thread before the first row delays the row. So a start brings up the chat alone. `lib/boot/startup-content.ts` says when the first screen has read what it was opened for, and the other boot capabilities (plugins, workflows, integrations, knowledge, desktop tools) and the saved model catalogue wait for it, five seconds at most. Whatever needs one of them sooner calls `ensureBootCapability`. The password check runs in a worker. What the first screen needs next, the shell's code and the link handler, loads beside it and not before it. The parts of the first screen are drawn with `loadedComponent` instead of `next/dynamic`, because React holds a finished Suspense reveal back until 300 ms after the last fallback.

A link to a message shows the newest rows first and jumps once they are painted, because a jump above the opening window mounts every row down to its target. Fenced code over 4,000 characters passes the Markdown and HTML parsers as one line (`components/chat/markdown/long-code.ts`): both only hand it back, at 20 ms for 2,600 lines.

### What the opening bar measures

The `@perf` suite records when the message the link names is visible, when the rows stop moving, when the Composer takes input and when code on screen is coloured, each with its long tasks. `openMs` is the page's own clock on the first frame that shows a row, counted from the navigation. The bar for a 2000-message session is also read from the sidebar of a running app (`sidebarOpen`): a cold start takes the same time for 20 messages as for 2000, so `openMs` alone says little about the conversation. The scroll sweep begins once the app has finished starting. The streamed reply goes through the adapter, the coalescer, the message table and completion, and must land byte for byte. The `agent` tier carries ten tool calls a turn with long output, failures and images.
