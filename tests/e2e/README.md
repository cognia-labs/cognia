# End-to-end testing

Drive the user action and verify its effect. For a durable write, reopen the
record or inspect the saved row. For a queued action, also check what the
receiving endpoint saw.

## Test contract

Start with this contract.

```text
precondition / entry → user action → observable result → failure diagnostic
```

- Prefer accessible roles and names, then stable test IDs when no semantic
  locator exists.
- Wait for UI state, requests, persisted rows, or public events. Do not add
  `waitForTimeout` to make a race disappear.
- Use a fresh account and deterministic local services. Assert the active
  account or Host database when the same key can exist on multiple targets.
  Keep Tauri IPC and sidecar contracts in the opt-in `tauri` project.
- Share setup. Keep the action and its result together. A shared journey
  can drive both shells when each harness supplies its own transport.
- Import `test` and `expect` from `@/tests/e2e/fixtures/test` or the native
  fixture in `tauri/fixtures.ts`. The auto fixture
  attaches redacted console errors, page errors, failed requests, and 5xx
  responses without turning third-party console noise into a false failure.
- Select platform-specific capabilities during discovery. Record unavoidable
  debt in the governance ledger, including expected failures. In a conditional
  test branch, verify its outcome before returning. A missing action target
  should fail the test.

`pnpm audit:e2e-governance` enforces these rules. Existing exceptions are exact,
time-bounded entries in `scripts/e2e/governance-exceptions.json`. Remove or
shrink the matching entry when retiring debt.

## Projects and commands

| Scope            | Command                                                              | Ownership                                                                                              |
| ---------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Browser          | `pnpm exec playwright test --project=chromium`                       | Desktop web-mode UI, static-export routes, deterministic request contracts                             |
| Android viewport | `pnpm test:e2e:mobile`                                               | Capacitor-shaped mobile journeys and mobile persistence                                                |
| iOS viewport     | `pnpm test:e2e:mobile:ios`                                           | Weekly WebKit compatibility                                                                            |
| Tauri            | `pnpm test:e2e:tauri --list`                                         | [Windows WebView2](#windows-desktop), IPC, sidecars, keyring and native integrations                   |
| Desktop smoke    | `pnpm test:e2e:desktop:smoke`                                        | Managed Tauri app, drafts, preferences, memory, Pet quiet time and Git staging                         |
| Android native   | [Android instrumentation](#android-instrumentation)                  | Offline onboarding, cold and warm shares, activity recreation and draft recovery                       |
| iOS native       | [iOS Simulator](../../mobile/IOS_BOOTSTRAP.md#native-first-run-test) | Offline onboarding, share URL, Inbox draft and process relaunch                                        |
| Web-headless     | `pnpm test:e2e:web-headless`                                         | [Compose job](../../.github/workflows/compose-e2e.yml) with a gateway, Host and test identity provider |
| Workflow slices  | `pnpm test:e2e:workflows`, `:nodes`, `:editor`, `:runs`              | Workflow editor, executor, and run-history contracts                                                   |

### Accounts and pairing

The fixture opens only the selected `acct_e2e_seed_account` automatically.
An account created through the UI keeps its password gate on reload.
The two-profile case in `web/account-first-run.spec.ts` switches through the
account manager, then the lock screen. Both profiles defer their own setup,
keep distinct unsent drafts and reopen with the selected account's name.

The browser pairing case uses two synthetic invitations. It first checks rollback
when the Host lacks event replay, then connects to a local Host fixture and
verifies the same target and device after unlocking. Both the first connection
and the connection after reload must subscribe to the event stream.

In the Compose job each browser that pairs requests its own invitation when
it reaches the pairing step. The primary, secondary, member and owner Hosts
issue separate credentials. Run from the repository root with
`COGNIA_REAL_PAIR_MODE=compose` and `COGNIA_REAL_COMPOSE_DIR=deploy/compose`
only against the running CI stack. An explicit invitation takes precedence.
Keep invitations out of traces and logs. Provide a fresh one for each run
against an external deployment.

Standalone chat cases start in a fresh context and use
`bootstrapStandaloneWebChat` to finish onboarding before plugin activation.
Use a private provider fixture for error or streaming scenarios. Preserve
the account through reloads that test persistence. Resetting every table
during startup can invalidate a concurrent plugin update.

The code-copy check in `web/chat-reading.spec.ts` captures the exact text
passed to the Clipboard API inside the page. Only Chromium on a GitHub-hosted
runner requests permission to write and read the system clipboard.
Every run also downloads the code and compares the saved file to the source.

### Static export and project selection

The quick check and the headless Chromium and Pixel projects only need
`pnpm exec playwright install --only-shell chromium`. Use
`pnpm test:e2e:install` for headed Chromium, Firefox and WebKit.
Build once for all browser projects. A managed
development server runs the manifest and install-card cases. Offline navigation,
cross-origin isolation and the script-cache stress test need the generated
service worker in `out/`. Run `pnpm test:e2e:build` once and after product
changes. The local server checks for the E2E bridge but cannot identify a
stale export. Keep the build separate from the quick check so a missing
export never starts a large compilation while you work.
The local E2E build uses one static page worker. Its compiler and the
managed E2E development server default to `RAYON_NUM_THREADS=2`. Set a
different value in the parent shell to override the Rayon pool size. The
compiler can use other threads too. Ordinary development and CI keep
their own settings.

Local runs use one headless worker and save a screenshot on failure. With a
current E2E export, `pnpm test:e2e:quick` checks two persistent chat turns in
Chromium and one offline workflow delivery after two taps on Pixel. It has
no retries and a 210-second overall deadline. It starts neither the desktop
app nor a device simulator. Static runs use port 3317 and leave a development
server on 3000 alone. The package scripts that launch Playwright tests disable
an inherited `PWDEBUG` inspector and keep the HTML report closed even when
a parent shell sets `PLAYWRIGHT_HTML_OPEN`. Use `--debug` for the Inspector
or `pnpm test:e2e:report` to open the report deliberately.

Static Playground scenes share one export lock per checkout. Changing the
archive directory or port cannot start a second build over a running scene.
Discovery reads JSON from stdout and each run writes its own report, even
when the parent shell exports a Playwright JSON destination.

Local headless runs request below-normal scheduling priority before the
workers start. This includes Web + Headless, dual-host, Storybook, Playground,
external services, bots and Matrix. The main suite skips this adjustment
when `PLAYWRIGHT_NO_GLOBAL_SETUP=1` disables its setup. The local E2E export,
managed Next compiler and desktop smoke apply the same limit before launching
their children.
A lower inherited priority is preserved. Headed browser workers,
CI, `PWDEBUG` and `CHAT_PERF_BENCH=1` keep their current
priority. Set `PLAYWRIGHT_KEEP_PRIORITY=1` to preserve it for other measurements.
Use `--workers=2` on a full run for more concurrency or `--headed` for interactive debugging.
On macOS, `taskpolicy -c utility nice -n 15 pnpm test:e2e:quick` limits the
runner to utility priority. Strict background mode (`taskpolicy -b`) can delay
page loads enough to reach a test deadline while another build is active.
CI keeps its worker counts and failure recordings.

```bash
pnpm test:e2e:quick
pnpm test:e2e:static --project=chromium tests/e2e/web/chat-lifecycle.spec.ts
pnpm test:e2e:static --project=mobile-pixel-7 tests/e2e/mobile/workflow-surface.spec.ts
```

`pnpm test:e2e:build` also checks the JavaScript in `out/_next/static/chunks`
for unresolved Tauri package imports. A browser can pass every web test while
the native branch still fails to load. Recheck an existing export with
`node scripts/e2e/check-desktop-imports.mjs out`. The check covers literal
imports and local variables initialized from a package string. Native event
delivery needs a running desktop Host.

```bash
pnpm test:e2e:build
pnpm test:e2e:static --project=chromium --retries=0
pnpm test:e2e:static --project=mobile-pixel-7 --retries=0
PLAYWRIGHT_MOBILE_IOS=1 pnpm test:e2e:static --project=mobile-iphone-13 --retries=0
PLAYWRIGHT_CROSS_BROWSER=1 pnpm test:e2e:static --project=firefox --project=webkit --grep '@smoke|@critical'
```

Run `pnpm exec playwright test --config=playwright.external-services.config.ts`
for the loopback website fixture alone. The connected website journey uses
the main app config and a separate headless browser runtime with a temporary
profile. It checks sign-in, workflow reads, pause, restart and removal
without launching the Tauri application.

Set a distinct `PLAYWRIGHT_PORT` per concurrent runner. The dev runner uses
3000 by default. Both runners refuse to reuse an existing listener unless
you set `PLAYWRIGHT_REUSE_SERVER=1` locally. Verify that listener serves
the intended E2E build first. Use
`PLAYWRIGHT_NO_SERVER=1` with `PLAYWRIGHT_BASE_URL` for an externally served
E2E export. The Node fixtures bind loopback and publish their resolved URLs to
workers. An occupied preferred port falls back to a fresh port. A test that
changes a provider scenario should own its server and release it in `finally`.
Playwright passes its process ID to its static server and development launcher.
If the runner disappears, the static server closes outstanding connections
and the development launcher stops its own Next server. On macOS and Linux,
normal teardown allows five seconds for the launcher to stop its compiler
group and release the plugin lease. Standalone and reused servers keep running.

To test goal progress, run `goals/goal-lifecycle.spec.ts`. Its loopback
provider records the streamed turn and the judge request. The browser
checks the app's usage, acceptance and history. The interruption case holds
a judge response open and requires the client to close it on pause.

For a standalone feature in a fresh browser context, call
`ensureAppMounted(page, { entry: "/issues", onboarding: "completed" })`
with its route and query. The disposable account consumes that choice
before the onboarding redirect. A page already in use keeps its URL.
Workflow editor cases can start with `prepareWorkflowLibrary` and open
the exact seeded row using `seedAndOpenWorkflow`. Keep a full reload
where the case needs to prove persistence.
First-run tests use the default fresh onboarding. Plugin tests also await
`waitForPluginRuntimeReady(page)` so discovery has finished before they read
the Library. Avoid clearing the account during plugin startup.

Use `test.use({ serviceWorkers: "block" })` for intercepted HTTP responses.
A worker can [bypass Playwright routes](https://playwright.dev/docs/network#missing-network-events-and-service-workers).
Firefox blocks service workers by default because browser shutdown can stall
after the last page closes. PWA cases explicitly allow workers. The offline
cases forward requests to the
configured export through a dedicated loopback listener. Disconnecting that
listener cuts off the worker too, while the other tests stay online.

Pixel 7 and iPhone 13 emulate the device in Chromium and WebKit. Both projects
block service workers from the first document so that a Web boot before
Capacitor injection cannot intercept native file or Host requests.
Pass the destination to the bootstrap helper when a case opens directly
on a feature. Account setup still saves settings to the active database.
The injected Capacitor bridges exercise platform-specific UI, local storage, notifications,
and paired Host requests. Device permissions, APNs/FCM delivery, native gesture
recognition and signed builds still require device testing.

Run `mobile/pair-flow.spec.ts` for cold-start and live invitations. Check
that a repeated link leaves the address bar clean and registers one device.
Use `mobile/connection-state.spec.ts` to switch Hosts from Me or recover
from an offline Host. The selected device must sync from its own Host.
Switching back must preserve both pairings and send no plugin grant or
revocation requests. Only an explicit disconnect revokes a device.

Keep Files and the media benchmarks in the default isolated browser context.
Some private WebKit contexts reject Blob writes in IndexedDB. The app stores
the bytes and metadata separately in that case. Files verifies persistence
by downloading the original bytes on the web and reading a Markdown preview
on the phone after reload. Run the V8 garbage-collection and CPU-throttled
canvas cases on Chromium.

For first-run tests, `mobile/onboarding.spec.ts` taps the mode button and
checks its committed selection before continuing. A reload verifies which
mode the device saved. Keep these contexts free of a preselected mode.

For paired group chats, run `mobile/chat-runtime-strip.spec.ts` with either
phone project. It controls subscription acknowledgements, checks cancellation
before the first send, retries a refused turn with the selected skill, and
checks a reply, a quiet save and an interruption before the first member.
Another case rejects the settlement subscription while keeping member
messages connected. It checks that the accepted message stays in the log
once and that a follow-up without a receipt still displays the reply.
The fixture redeems a ticket and exchanges HTTP requests and WebSocket frames
with the app. Run the Host tests separately for Rust channel registration and
the runner's admission, edit and regeneration behavior.

### Windows desktop

The Windows project and the managed desktop smoke test check that staging
and unstaging one path leaves a second file's index and working copy intact.
Both compare Git state before and after a reload.

`pnpm test:e2e:tauri --list` collects the suite on any host without opening
windows. Running either Windows project requires a disposable account and
explicit permission to open a window. A second launch can bring an existing
Cognia window to the foreground. The launcher checks the flag before building
or starting fixtures, including when reusing a binary. Desktop tests require
managed startup and refuse an inherited endpoint when `PLAYWRIGHT_NO_GLOBAL_SETUP`
is set. Use this command only on an isolated Windows desktop with Git on `PATH`.

```sh
pnpm exec cross-env PLAYWRIGHT_TAURI_ALLOW_WINDOW=1 pnpm test:e2e:tauri --grep "Git staging"
```

The command builds the debug binary with `NEXT_PUBLIC_E2E=1`. Local builds default to one Cargo job
and two Rayon threads. Override `CARGO_BUILD_JOBS` and `RAYON_NUM_THREADS`
when needed. The build has a 30-minute deadline. Use
`PLAYWRIGHT_TAURI_BUILD_TIMEOUT` in milliseconds to adjust it. A build
timeout stops its process tree. To reuse an existing E2E-enabled build, set
`PLAYWRIGHT_TAURI_BIN` to its absolute path. The launcher attaches to the
packaged main WebView2 window over CDP. Keep the project at one worker and
navigate with `gotoTauri` so the IPC bridge remains available.

The managed launcher enables `COGNIA_E2E_CONSENT_PROBE` for its child process.
The consent tests need a current debug binary. The packaged main window
asks the native permission broker to approve a unique operation, then returns
that operation ID. The probe cannot capture the screen or send input. A
read-only tree query skips consent and cannot test the overlay.

A fresh WebView2 user-data folder isolates
the browser storage. The OS credential store and native app data belong to
the Windows account. The desktop fixtures use synthetic credentials and local
endpoints. The Windows job in `.github/workflows/test.yml` runs on schedule
or manual dispatch when the [change planner](../../scripts/test/coverage-changed.mjs)
selects `desktopE2e`. The planner includes Rust, production web assets, desktop
tests and shared fixture changes.

### Native desktop smoke

Run `pnpm test:e2e:desktop:smoke` on a desktop with native region capture
support. This uses the [managed Tauri debugger](../../.agents/skills/tauri-agent-debug/SKILL.md)
and the full app in a fresh sandbox. The check refuses to attach to an existing
debug session. Keep the configured development port free. The first launch
may compile Rust and prepare the desktop sidecars. Local runs default to one
Cargo job and two Rayon threads. Explicit settings take precedence.
Launch, including the initial build, has a 20-minute deadline. For a slower
cold build, set `PLAYWRIGHT_TAURI_BUILD_TIMEOUT` in milliseconds. This leaves
the deadlines for desktop interactions and page readiness unchanged.

For repeated checks, reuse the Web export from `pnpm test:e2e:build`.
Rebuild after frontend changes or a Capacitor build. On macOS and Linux run
`PLAYWRIGHT_STATIC=1 pnpm test:e2e:desktop:smoke`. In PowerShell run
`pnpm exec cross-env PLAYWRIGHT_STATIC=1 pnpm test:e2e:desktop:smoke`.
The smoke verifies the E2E bridge and all five routes before launching
Tauri. It keeps the desktop preparation steps and uses the configured
desktop port (3000) for the static server. A listener already on that port
stays running and blocks the smoke. The startup page is served from memory.
The isolated webview can reuse immutable build assets during reloads.
Documents and missing assets remain uncached. No Next development compiler
runs in this mode. Switching modes changes the Tauri build configuration
and can trigger a Rust rebuild on the first run.

The static app also runs first-time setup. The smoke follows the redirect
to `/onboarding`, chooses custom setup, checks the local scan screen and
uses its Skip action. It must return to chat and stay out of setup on
every reload. If the welcome screen is missing or repeats, the test fails.
The development app opens chat directly.

The managed sandbox keeps its windows hidden, skips tray registration and
global shortcuts, and leaves the floating pet closed. The smoke checks
native window visibility through reloads. It also fails if any window
briefly took focus between checks.
On macOS a hidden WebKit view can delay consecutive timers by a second
each. When that view lacks a scheduler, the private smoke uses
MessageChannel for task yields. The clocks and startup limits stay unchanged.
The runner deletes the disposable home only after a successful run and confirmed
shutdown. Failed checks keep their home and log for diagnosis. Interactive
agent-debug launches keep their usual desktop behavior.

A temporary local page stays open while the smoke checks home, settings,
memory and source control, two routes at a time within a shared 90-second
budget. In development mode this includes compilation.
The runner then opens the full app and checks the destination before
interacting. The smoke uses the production boot profile (`eager`) in
its child process. Set `NEXT_PUBLIC_COGNIA_BOOT_PROFILE=main` to diagnose
development-only lazy loading. After navigation or reload, startup must reach
the next boot stage within 45 seconds and the application shell within 90
seconds overall. A stalled startup reports the last stage. UI actions have
their own 45-second timeout.

The check turns off region capture in Settings → Desktop and returns to the
conversation. It reads native capabilities and checks the attachment menu
before and after reloading the conversation. Upload files stays visible and
Capture screen region disappears. The check reopens Settings, verifies the
switch, restores defaults and checks that the action returns. It never
starts a capture or requests screen permission.

The welcome composer must keep an unsent multiline draft across a Settings
visit and a reload. After the check clears the box, it must stay empty on
the next visit to the welcome screen.

In the same sandbox the check creates two memory records. It reloads Memory,
deletes one record and reloads again. The remaining record must be visible
before the test checks that the deleted one is absent. The check opens Pet
through the Settings sidebar, starts do not disturb, reloads, ends it early
and verifies the change after another reload.

Source Control needs Git on the local path. The test creates a temporary
repository with two edited files. It stages one through the desktop app,
reloads and unstages it. The other retains both a staged and an unstaged edit.
The check reads HEAD, the index and the working copy directly with Git and
deletes only the temporary repository. The managed app
and Windows test launcher omit inherited Git overrides, including an alternate
index or worktree, and disable global and system Git configuration.

WebKit can freeze an active writer in the previous page when following a
deep link. Before opening the Git repository, the managed smoke checks that
foreground account writes have settled for 150 ms. New work restarts the quiet
interval. The wait takes at most 15 seconds of the 45-second navigation
budget. The reloads that check persistence still start immediately. The
Conversations button returns to chat after unstaging.

Stopping the check also stops its own session. Use the Windows suite for
WebView2, keyring and sidecar contracts.

### Android instrumentation

Run `pnpm mobile:sync:android` from the repository root to build and sync
the offline app and Capacitor plugins. Install the Android emulator and the
API 35 default system image for the host architecture in your SDK. Run the
[Gradle-managed Pixel](https://developer.android.com/studio/test/managed-devices)
in `mobile/android` so other connected devices stay untouched.

```bash
./gradlew :app:pixel7Api35DebugAndroidTest \
  -Pandroid.testoptions.manageddevices.emulator.gpu=swiftshader_indirect
```

Start on a fresh device in English. `CogniaFirstRunTest` uses the Android
accessibility tree to choose offline setup, verify the credential gate and
skip the starter task. It delivers `ACTION_SEND` through the installed app,
checks the title and text in the preview and opens an Inbox draft. It then
closes the activity, reopens the saved conversation and checks the exact
two-line draft again. The test never sends a message.

`CogniaShareIntentTest` checks Android intent resolution and the cold-start
URL from `App.getLaunchUrl`. It recreates the activity, then verifies two
`appUrlOpen` events and distinct share IDs for identical text URLs.

CI compiles both native test bundles. Scheduled and manual runs exercise
the Android instrumentation with [KVM on Linux](https://github.blog/changelog/2024-04-02-github-actions-hardware-accelerated-android-virtualization-now-available/).
CI requires named passes in the Pixel JUnit reports for the share and relaunch
journey and both `CogniaShareIntentTest` cases. Missing, skipped or incomplete
results fail the job.
The iOS job runs XCTest on a fresh iPhone when a universal runtime is
available, verifies the first-run journey in the result tree and reports a
build-only warning when no universal runtime exists. Check device
execution separately from the Pixel and iPhone browser projects. Rebuild
the E2E export after a mobile sync because the two builds share `out/`.

## Suite tiers

A test can carry multiple capability tags.

| Tag         | Purpose                                                                   | CI policy                                               |
| ----------- | ------------------------------------------------------------------------- | ------------------------------------------------------- |
| `@smoke`    | App boot, core navigation, and the smallest release-critical journeys     | PR blocking on Chromium/Pixel 7                         |
| `@critical` | Durable writes, permissions, runtime execution, and high-risk journeys    | PR blocking; weekly Firefox/WebKit                      |
| `@quick`    | One Web and one mobile check for local development                        | Both retain their `@critical` coverage                  |
| `@a11y`     | Automated semantic landmarks, accessible names, and keyboard reachability | PR blocking                                             |
| `@visual`   | Small, deterministic visual baselines                                     | PR blocking for the curated baseline; full push/nightly |

Untagged specs run in the full push and scheduled suites. CI treats a
first-fail/retry-pass as a failure through `failOnFlakyTests`. The merged
report retains the diagnostic attempts. Failed CI browser runs keep the video,
a screenshot and a trace with actions, test source and [ARIA snapshots](https://playwright.dev/docs/api/class-testoptions#test-options-trace).
This avoids capturing every DOM mutation and network response during healthy
runs. Native CDP traces include screenshots.

For a local failure recording, set `PLAYWRIGHT_VIDEO=1` before starting the
browser run. [Playwright records every case](https://playwright.dev/docs/videos)
and discards passing videos at teardown. Enable traces independently.

For a layout or network failure, rerun the affected spec on the same build
with `PLAYWRIGHT_FULL_TRACE=1`. Add `--trace=on` to keep that trace even if the
rerun succeeds. The CLI flag alone changes retention and leaves the snapshot
selection intact. Full traces can contain request bodies. Use local fixtures
and inspect the archive before sharing it.

```bash
PLAYWRIGHT_STATIC=1 PLAYWRIGHT_FULL_TRACE=1 pnpm exec playwright test \
  --project=chromium --trace=on --retries=0 tests/e2e/web/chat-lifecycle.spec.ts
```

Visual baselines must use fixed viewport, locale, timezone, checked-in fonts,
disabled animations, and an OS-neutral snapshot path. Review baseline changes
as product changes; never update them merely to make CI green.

### Benchmarks

```bash
PLAYWRIGHT_STATIC=1 CHAT_PERF_BENCH=1 pnpm exec playwright test --workers=1 --retries=0 --project=mobile-pixel-7 --grep '@perf' tests/e2e/mobile/
PLAYWRIGHT_STATIC=1 CHAT_PERF_BENCH=1 CHAT_PERF_SHELL=web pnpm exec playwright test --workers=1 --retries=0 --project=web-chat-perf
```

Keep the fixture tier, cache policy, shell, build and worker count fixed when
comparing measurements. Each renderer sample stores its workload and timing
in the test output. In the Web sidebar samples, `tailMs` measures when the
latest message appears. `fullMs` measures when the app commits the full
history after the same click. A long conversation can display a preview first.
Chromium also measures task duration during remote token delivery. The
mobile projects still collect functional remote-control and notification
cases when the benchmark flag is absent.

## Verification ladder

1. `pnpm exec playwright test --list` with the same project flags as the run.
2. Target spec with one worker.
3. Related directory/project suite.
4. Fresh static-export run for browser/mobile changes.
5. Cross-project or Tauri combinations only when the contract crosses those
   boundaries.

Keep the first failure screenshot, console output, mock service logs and any
recorded trace or video. Rerun just the failing case with diagnostics when
needed. Keep retries and timeouts unchanged for deterministic failures.

See the [module coverage ledger](../../docs/plans/2026-07-18-e2e-module-coverage.md)
and the [cross-platform verification record](../../docs/evidence/2026-12-31-e2e-cross-platform-refresh.md).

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
pnpm playground run web-chat.send-and-restore --static --skip-build # reuse an existing E2E export
pnpm playground debug web-chat.send-and-restore        # Playwright UI Mode (--ui)
pnpm playground pull --pr <PR_NUMBER>                  # pull CI/CD Pipeline + Storybook evidence via gh
pnpm playground trace <executionKey> <caseId>          # open native Trace Viewer / HTML report
pnpm playground open                                   # local loopback workbench
```

Playground uses port 3317 for a static export and 3000 for dev. Pass
`--port <free-port>` to choose another listener. Only `debug` starts UI Mode.
`run` suppresses the inspector and automatic report opening. It keeps results
from reused exports, uncommitted edits and revision changes out of verified
timing history. The local archive still contains each outcome.

See `docs/plans/2026-11-30-journey-playground.md` for the rollout contract.
