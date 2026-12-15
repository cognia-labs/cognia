---
name: stress
description: >-
  Test Cognia UI with extreme data (超长文本、缺失字段、异常数据、边界值)
  in messages, file paths, list rows and tool output. Use when data shape or
  failure states affect rendering. Excludes service load tests, throughput,
  performance benchmarks and design interviews.
---

# Exercise data extremes in Cognia UI

1. **Map the values.** Follow the changed display from schema, transport or
   store through the actual component. Record the field, accepted range,
   nullable/optional states and display constraints. Distinguish missing limits
   from known ones. If producer and consumer disagree, exercise both boundaries.
2. **Choose contrasting inputs.** Use the relevant parts of
   [catalog.md](catalog.md). Pair a normal case with the smallest case that can
   break the interaction. Use literal synthetic data, deterministic IDs and a
   fixed clock for dates. Do not copy user messages, filesystem contents or
   provider responses.
3. **Exercise the real boundary.** Feed props, an existing Storybook story,
   a test store or a scoped Playwright fixture. Use an isolated throwaway case
   for a read-only review. No production switch, new URL flag, live service or
   DOM text substitution. For data fetching test pending, failed and recovered
   states with a controlled response. Wait for the user-visible outcome.
4. **Check the task at its narrowest layout.** For a long session name, keep
   row actions reachable. For paths, preserve the complete copy/open value.
   For streaming content, compare partial, final and retried states. Check
   selection and focus after filtering or reordering. Include absent fields,
   mixed scripts, large counts and empty results when reachable. Use `viewports`
   for layout evidence if needed.
5. **Record the failing pair.** Report input, component and boundary, actual
   and expected result, width, evidence and recovery behavior. In a fix, keep
   the smallest regression example beside the existing feature test or in
   the owning E2E suite. A story alone is not a test. Respect the test
   exclusions for `components/ui/` and `components/ai-elements/`.
