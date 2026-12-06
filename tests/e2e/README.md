# End-to-end testing

Playwright tests in this directory prove user-visible behavior and integration
contracts. A route visit or a visible button is not coverage unless that is the
contract being protected.

## Test contract

Write the contract before the spec:

```text
precondition / entry → user action → observable result → failure diagnostic
```

- Prefer accessible roles and names, then stable test IDs when no semantic
  locator exists.
- Wait for UI state, requests, persisted rows, or public events. Do not add
  `waitForTimeout` to make a race disappear.
- Use the smallest reliable harness. Browser-owned UI and request contracts use
  deterministic routes/mocks; Tauri IPC and sidecar boundaries stay in the
  opt-in `tauri` project.
- Keep setup in helpers, but leave the behavior-driving action and assertion in
  the spec.
- Import `test` and `expect` from `@/tests/e2e/fixtures/test`. The auto fixture
  attaches redacted console errors, page errors, failed requests, and 5xx
  responses without turning third-party console noise into a false failure.
- A test that cannot currently run belongs in the governance debt ledger, not
  behind an untracked `skip`, `fixme`, or swallowed failure.

`pnpm audit:e2e-governance` enforces these rules. Existing exceptions are exact,
time-bounded entries in `scripts/e2e/governance-exceptions.json`; removing debt
must also remove or shrink its entry.

## Projects and commands

| Scope            | Command                                                 | Ownership                                                                  |
| ---------------- | ------------------------------------------------------- | -------------------------------------------------------------------------- |
| Browser          | `pnpm exec playwright test --project=chromium`          | Desktop web-mode UI, static-export routes, deterministic request contracts |
| Android viewport | `pnpm test:e2e:mobile`                                  | Capacitor-shaped mobile journeys and mobile persistence                    |
| iOS viewport     | `pnpm test:e2e:mobile:ios`                              | Weekly WebKit compatibility                                                |
| Tauri            | `pnpm test:e2e:tauri`                                   | Windows-only WebView2/CDP, IPC, sidecars, keyring, native integrations     |
| Workflow slices  | `pnpm test:e2e:workflows`, `:nodes`, `:editor`, `:runs` | Workflow editor, executor, and run-history contracts                       |

The Pixel 7 and iPhone 13 projects are browser viewport/device-emulation
checks. They are not proof of a signed Capacitor build, native WebView,
permissions, push delivery, or real hardware behavior. Those boundaries need a
native device pipeline or an explicitly recorded manual device check; do not
rename viewport coverage as “real-device E2E.”

## Suite tiers

Tests carry capability tags in their titles; one test can belong to multiple
tiers.

| Tag         | Purpose                                                                   | CI policy                                               |
| ----------- | ------------------------------------------------------------------------- | ------------------------------------------------------- |
| `@smoke`    | App boot, core navigation, and the smallest release-critical journeys     | PR blocking on Chromium/Pixel 7                         |
| `@critical` | Durable writes, permissions, runtime execution, and high-risk journeys    | PR blocking; weekly Firefox/WebKit                      |
| `@a11y`     | Automated semantic landmarks, accessible names, and keyboard reachability | PR blocking                                             |
| `@visual`   | Small, deterministic visual baselines                                     | PR blocking for the curated baseline; full push/nightly |

Untagged specs are regression coverage. They run on pushes and scheduled full
suites rather than being copied into a second “regression” tree. A retry never
turns CI green: `failOnFlakyTests` treats first-fail/retry-pass as a gate
failure, while the merged report retains the diagnostic attempts.

Visual baselines must use fixed viewport, locale, timezone, checked-in fonts,
disabled animations, and an OS-neutral snapshot path. Review baseline changes
as product changes; never update them merely to make CI green.

For CI-equivalent local verification, always rebuild the export first:

```bash
pnpm test:e2e:build
pnpm test:e2e:static
```

The static server verifies that an E2E bridge exists, but it cannot prove an
old `out/` artifact matches the current source and helpers. A focused static run
against stale output can therefore fail during bootstrap even when a dev-server
run passes.

## Verification ladder

1. `playwright test --list` for the target project/spec.
2. Target spec with one worker.
3. Related directory/project suite.
4. Fresh static-export run for browser/mobile changes.
5. Cross-project or Tauri combinations only when the contract crosses those
   boundaries.

Retain the first failing trace, screenshot, video, browser console, and mock
service log. Do not respond to a deterministic failure by widening retries or
timeouts.

The current module coverage ledger and prioritized gaps live in
`docs/plans/2026-07-18-e2e-module-coverage.md`.

Bot execution and crash recovery use the separate API-only
[Bot process E2E project](../bot-e2e/README.md): `pnpm test:e2e:bots:prepare`
followed by `pnpm test:e2e:bots`. It launches real isolated Host/Brain
processes without a browser export. Paired UI contracts remain in this
directory; real external IM acceptance keeps its own credentialed lane.

## Journey Playground

Map a user journey across Storybook states, targeted Playwright runs, Jest
checks, and PR CI failures using the local read-only workbench:

```sh
pnpm playground check
pnpm playground run web-chat.send-and-restore          # headless, archived in .cache/playground/
pnpm playground run web-chat.send-and-restore --static # fresh NEXT_PUBLIC_E2E=1 build, no server reuse
pnpm playground debug web-chat.send-and-restore        # Playwright UI Mode (--ui)
pnpm playground pull --pr <PR_NUMBER>                  # pull CI/CD Pipeline + Storybook evidence via gh
pnpm playground trace <executionKey> <caseId>          # open native Trace Viewer / HTML report
pnpm playground open                                   # local loopback workbench
```

Design and rollout contract: `docs/plans/2026-11-30-journey-playground.md`.
