# React audit guide

Start with the actual report and the live owner. Rule IDs below are examples.
Use the installed version's rule explanations when needed. A rule match is a
candidate. Check adjacent tests, the runtime call path and counterevidence
before including it. Respect the exceptions in `eslint.config.mjs`.

## Correctness and state

- For `exhaustive-deps`, stale closures and effects that update state, trace
  which event owns the change. Check cleanup, asynchronous arrival order,
  cancellation, session switches and optimistic rollback. External store
  synchronization can legitimately require an effect.
- For index or random keys, reproduce inserting, removing and reordering rows.
  Check selection, draft text and focus against stable identities.
- Exercise loading, empty, retry and error boundaries in the relevant host.

## Render and interaction cost

- Trace unstable context values, store selectors, memoized children receiving
  fresh objects and effects driven by unstable dependencies. Confirm which
  components actually commit per keystroke, stream update or frame.
- For `js-set-map-lookups` check cardinality and frequency before proposing
  allocation. A two-pane selection and a transcript of thousands of rows
  have different costs.
- Check DOM size, list windowing, layout reads and waterfall requests.
  Preserve the static export. Use matching before/after measurements for a
  repair and explain whether the interaction improved.

## Accessibility

Trace missing names, click-only handlers, hidden focus and zoom restrictions
through the local primitive and caller. Verify with keyboard actions and
`fixing-accessibility`. Account for arrow navigation in composite widgets.

## Data boundaries

Preserve existing rendering, privacy and platform contracts. Use synthetic
examples in any report. If a proposal changes data handling, identify the
owning boundary and applicable repository review before implementation.

## Maintainability and architecture

For large functions, nested components, prop combinations or duplicated
derived state, identify the independent responsibilities and concrete user
or maintenance cost. Verify which owner should change, how to preserve APIs
and where to test the boundary. A complexity threshold alone is insufficient.

## Triage

For each rule keep a disposition (confirmed, rejected, duplicate or needs
runtime evidence). Separate additional observations from machine findings.
Cite a file and line, realistic trigger, effect, contrary evidence considered
and a reproduction or validation step for each confirmed item.
