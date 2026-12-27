---
title: "0159 — Selection Action Platform: one host, explicit text release, validated replacement"
description: "The selection capsule becomes an extensible host-rendered action surface while native perception, plugin privacy, preview-first replacement, and short-lived undo remain authoritative."
---

# ADR 0159 — Selection Action Platform

**Status:** Accepted  
**Date:** 2026-08-30  
**Builds on:** [ADR-0093](./0093-selection-toolbar-content-hugging-window), [ADR-0095](./0095-desktop-selection-perception), [ADR-0153](./0153-the-host-obtains-the-confirmation)

## Context

ADR-0093 and ADR-0095 established a reliable native selection observer, a
content-hugging non-activating window, OCR trust provenance, secure-field and URL
gates, ten built-in actions, and stable action shortcuts. Several implemented
paths had no active user path: classification did not sharpen composer
prompts, source provenance was dropped, native health was not shown, contextual
and search preferences had no Settings UI, long selections could not use action
shortcuts, and plugin quick actions had no selection surface.

Running the authenticated plugin runtime inside the overlay would solve discovery
but violate its least-privilege design. Letting renderer or plugin code replace
foreign application text would also turn a stale preview into an unaudited input
primitive.

## Decision

### The main window owns execution

The native overlay receives serializable, host-renderable descriptors and
normalized results only. The main window owns plugin enumeration, localization,
permission consent, execution, AI clients, PII gates, timeouts, and registry
revalidation. Plugin disable/uninstall invalidates an in-flight result.

Built-ins, Cognia Rewrite, and plugin actions resolve through one layout model:
six capsule slots at most, retained ordering/hidden/pinned ids, and one
host-rendered More panel. Plugins never render arbitrary overlay UI.

### Selected text is released explicitly

`selection` is opt-in on a quick action. Metadata actions receive source facts
without text. Text actions must declare `selection:read`, a dangerous permission,
and pass the tier-aware consent broker on every invocation. The host sanitizes URL
metadata again and rejects malformed or oversized results.

### Preview is the default; replacement is native authority

Generated text and variants render with original/result comparison, attribution,
origin warning, Copy, Open in Cognia, Replace, and Cancel. Replacement is offered
only for a fresh, editable accessibility selection. Native code re-focuses the
source, rereads the selection, requires exact equality, pastes through the
existing clipboard-restoring helper, and never falls through to typing.

Direct replacement requires both an action declaration and a per-action user
allowlist entry. It remains behind `COGNIA_SELECTION_REPLACE=1` until the native
application matrix passes.

### Undo is a lease, not history

Successful replacement creates a short-lived lease bound to candidate id and the
physical-input generation. Timeout, unrelated input, focus/source loss, candidate
change, or a second use invalidates it. Undo sends only the native application's
undo chord.

### Modes, exclusions, and shortcuts are native concerns

`off`, `automatic`, and `manual` replace the boolean preference. Hostname rules
are reduced to exact or explicit-wildcard hostnames and checked before candidate
text publication. Selection chords remain persisted/reserved while off but their
OS registrations exist only while the selection scope is active. Action chords
capture the live selection on demand, including selections above the automatic
4,000-character threshold.

## Consequences

- The overlay stays lightweight and usable while the main window is hidden, but
  plugin descriptors/results require the main renderer to be alive.
- Permission probes are non-prompting; opening a system pane is an explicit user
  action. Screen Recording is never requested implicitly.
- OCR, clipboard, stale, changed, read-only, and unavailable sources degrade to
  Copy/Open rather than a weaker replacement path.
- Plain text is the only replacement claim. Rich-text preservation is explicitly
  unsupported.
- Contract 1.2.0 and SDK 0.3.0 are additive; older plugins retain their original
  palette/composer/tray behavior.

## Amendment (2026-12-28): one request, one owner, one place to look

The parts above decide who may do what. In use, the gaps were between them: an
answer that arrived for a request that was over, a button that moved while the
user aimed at it, a toolbar that was on but heard nothing.

### Every action is a request

The overlay gives each action an id and runs one at a time. Everything that comes
back carries that id, and an answer, a timer or a cancellation only counts for the
request it names. The main window reports twice before it answers
(`selection://accepted`): `received` when it has taken the request, and
`committed` when it can no longer be undone. Until `committed` the user can
cancel; after it the overlay only says that it is taking long. A request the main
window never took fails after 8 seconds, one it took after its own 60-second
limit. Playback is separate: it is answered by the first sound and lasts until it
ends, the user stops it, or its heartbeat is missed.

A handoff to the chat is finished when the conversation holds the text, not when
the window is in front. This replaces the `handoff` row of ADR-0093 §6: the
toolbar stays until the main window says so and shows why when it could not.

### Generated text is a draft, not a quotation

A result opened in Cognia is staged with who generated it, so the prompt does not
present it as something the user selected. A rewrite is made from the whole
selection or refused: text that would not fit is never sent back cut. A result
that is copied automatically is only copied within three seconds of the user's
last action, because the clipboard may hold something else by then.

### The row is settled before it is shown

Everything available competes for the six slots in one pass: Copy first, then
pins, then what this selection calls for, then the user's order. Whatever does not
fit is in More, so nothing available is unreachable. The overlay keeps the plugin
catalog between selections and asks for a newer revision, and once the row is
visible it does not change. What turns up later goes to More. Turning an action
off turns off its button, its submenu and its chord.

Cards are bounded by the screen, never by the window they are resizing. Their
text scrolls and their buttons stay in view.

### Perception is separate from Computer Use

Reading a selection for the toolbar is admitted as a read-only observation, also
while Computer Use is off, with its own queue budget. The emergency stop revokes a
read that is running. Input requests are refused on this path.

A chord reads the selection again before it acts, unless the toolbar has the
focus or the text came from OCR or the clipboard, where there is nothing to read
again. An activation the user asked for that finds nothing takes the old
candidate away and says why (`selection://capture-failed`). Clipboard text never
claims the application in front as its source.

### Status describes what runs, not what was saved

`selection_toolbar_status` reports whether the monitor is alive, whether selection
events arrive, which chords the system refused, whether the window is still being
removed, the last source with the rule that kept it out, and the last failure.
Asking for it also repairs what an earlier start could not get, such as a
permission granted since. Settings shows this next to the saved mode. A stop
succeeds when nothing is observed any more, whatever becomes of the hidden window.

### Not included

The toolbar still translates in the chat, has no action groups, and cannot undo a
layout change. Replacement in other applications stays unavailable in every
shipped build (see "Preview is the default"), and the result card says so.
