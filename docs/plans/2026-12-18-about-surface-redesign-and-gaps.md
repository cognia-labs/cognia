# Cognia About Surface Audit & Redesign Plan

- **Date**: 2026-12-18
- **Status**: Proposed (Ready for Implementation)
- **Scope**: Desktop (`/settings?section=about`, `SettingsShell`, `DesktopSection`, `UpdatesSection`), Web (PWA), Mobile (`/me`, `/me/about`, `/me/help`, `/me/feedback`, `/me/device-info`, `/me/updates`), Native Entrypoints (`src-tauri/src/menu.rs`, `lib/tray/*`, `hooks/system/use-tauri-events.ts`), Metadata & Legal (`lib/app-metadata.ts`, `lib/constants/external-urls.ts`, `LICENSE`), Diagnostics (`lib/support-report/*`), i18n & E2E
- **Interactive Prototypes & Visual Assets**:
  - Current 1:1 Replica (Before): [`docs/plans/about-prototype/cognia-about-current-replica.html`](about-prototype/cognia-about-current-replica.html)
  - Redesign Prototype (After): [`docs/plans/about-prototype/cognia-about-redesign-prototype.html`](about-prototype/cognia-about-redesign-prototype.html)
  - Architecture & Flow SVGs: [`docs/plans/about-prototype/diagrams/`](about-prototype/diagrams/)

---

## 1. Executive Summary

A comprehensive source-level audit of every About-related surface in `cognia-next` identified **18 verified gaps (`G01–G18`)**: **4 P0 blockers**, **9 P1 architectural/UX defects**, and **5 P2 polish/test gaps**.

Key root causes:

1. **Broken cross-route handoffs & native bridges (`G01`, `G02`)**: Clicking **"Open Update Center"** inside About writes `pendingSettingsRequest` to Zustand, which only the home chat routes observe—leaving the button completely inert inside Settings and `/me/about`, and triggering a ghost redirect when the user later navigates home. Meanwhile `lib/app-metadata.ts` uses a bare `@capacitor/app` dynamic import that never resolves in static-export WebViews.
2. **Privacy & Legal contradictions (`G03`, `G04`)**: `SystemDiagnosticsCard` hand-builds raw clipboard diagnostics containing `osInfo.hostname` and OS-username paths without `@cognia/redact`, while three surfaces disagree on the app's license (`LICENSE` = `AGPL-3.0`, `lib/app-metadata.ts` = `null` linking to `/blob/master/LICENSE`, `/me/help` = `"Source under MIT"`).
3. **Duplicated & conflicting ownership (`G05`, `G09`, `G10`)**: Two separate auto-download booleans exist (`settings.updates.autoDownload` vs `settings.updateCenter.backgroundDownloadDesktop`), Desktop repeats OS/data-dir diagnostics in both `About` and `DesktopSection`, and Mobile `/me` fragments About across **6 overlapping routes** while missing `/me/updates`.
4. **Platform blindness & CSS collision (`G06`, `G07`, `G11`, `G12`, `G13`)**: `[data-settings-panel]` flattens `AboutCard` with `py-5` and `CardContent px-0` (misaligning `px-3` tinted headers against `0px` bodies below an elevated `AboutHero`); macOS disables two switches with zero explanation; Web/Mobile render disabled desktop update cards and `"Unavailable"` rows; Web leaves a 50% Bento orphan hole beside `InstallAppCard`, and `ResourcesCard` has a 5-tile orphan cell.

---

## 2. Complete Verified Gap Matrix (G01–G18)

| ID      | Priority | Category                 | Verified Evidence (Code Path)                                                                        | Before (Current Reality)                                                                                                                                                                                                                                                                                                                                                                               | After (Target State)                                                                                                                                                                                                                                                             |
| :------ | :------- | :----------------------- | :--------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **G01** | **P0**   | Routing / Functional     | `update-card.tsx:318` → `open-update-center.ts:47` → `ui-store.ts:349`                               | `openUpdateCenter()` sets `pendingSettingsRequest("updates")` which neither `SettingsShell` nor `/me/about` observes: click is a no-op, and returning to `/` later triggers a ghost jump.                                                                                                                                                                                                              | Consume `pendingSettingsRequest` inside `SettingsShell` (and route directly via `router.push` on `/settings` / `/me/updates`); add `/me/updates` mobile route.                                                                                                                   |
| **G02** | **P0**   | Mobile Bridge            | `lib/app-metadata.ts:138` vs `components/mobile/me/version-row.tsx:19`                               | `getNativeBuildNumber()` uses bare `import(/* webpackIgnore: true */ "@capacitor/app")`, which fails in static-export WebViews.                                                                                                                                                                                                                                                                        | Delegate to `getAppInfo()` in `lib/capacitor/app.ts` (`window.Capacitor.Plugins.App`), surfacing build number in both `AboutHero` and `VersionBuildCard`.                                                                                                                        |
| **G03** | **P0**   | Privacy / Security       | `system-diagnostics-card.tsx:86-112` vs `lib/support-report/build.ts:38`                             | Hand-built clipboard blob exposes raw `osInfo.hostname` and `/Users/<username>/...` skipping `@cognia/redact`; 3 divergent diagnostics formatters exist across About (raw PII), Tray (`gatherDiagnostics`, omits PII fields without `@cognia/redact`), and Mobile Feedback (`buildSupportReport` with fail-closed `@cognia/redact`).                                                                   | Route all diagnostics copy through `buildSupportReport` / `redactText` + `hasNoLeakingPii` (fail-closed) with optional inline redaction preview before copy.                                                                                                                     |
| **G04** | **P0**   | Legal / Compliance       | Root `LICENSE` · `lib/app-metadata.ts:34-40` · `i18n/*/mobile/me.json:121`                           | Root `LICENSE` is **AGPL-3.0**; `app-metadata.ts` sets `LICENSE_NAME = null` (stale "no root LICENSE" comment; root `package.json` still lacks `"license"`) and links to `/blob/master/LICENSE` (still resolves on legacy `origin/master`, though `origin/HEAD` is `dev`); `/me/help` falsely states **"Source under MIT"** and points users to desktop About.                                         | Set `LICENSE_NAME = "AGPL-3.0"`, add `"license": "AGPL-3.0-only"` (or explicit policy) to root `package.json`, update `LICENSE_URL` branch (`dev`), retire `/me/help` false MIT copy via redirect to `/me/about`.                                                                |
| **G05** | **P1**   | Update Architecture      | `update-card.tsx:485` vs `updates-section.tsx:103`                                                   | `settings.updates.autoDownload` (About) and `settings.updateCenter.backgroundDownloadDesktop` (Updates) are two independent booleans that never sync; release channel is invisible in About.                                                                                                                                                                                                           | Consolidate desktop update policy under `settings.updateCenter` as single source of truth; About renders status + channel badge + synced background-download toggle (Win/Linux only) + deep link to Update Center.                                                               |
| **G06** | **P1**   | Platform UX (macOS)      | `update-card.tsx:491,508` · `desktop-adapter.ts:255`                                                 | On macOS (`!installsInPlace`), `autoDownload` and `relaunchAfterInstall` switches render silently disabled without explanation.                                                                                                                                                                                                                                                                        | Hide inapplicable in-place switches on macOS and display an explicit **"Signed & Notarized DMG Updates"** info panel with direct release-page action.                                                                                                                            |
| **G07** | **P1**   | Cross-Platform Updates   | `about-section.tsx:53-55` · `me-entries.ts:779-850`                                                  | Web and Mobile render disabled desktop `UpdateCard` + `"Updates are delivered through the desktop app."`; Web PWA SW update (`updateWaiting`) only fires ephemeral toast; Mobile lacks `/me/updates`.                                                                                                                                                                                                  | Render platform-native update surface: Desktop (in-place / macOS DMG), Web (unified PWA Install + inline SW `"Reload now"` banner), Mobile (App Store / Google Play + `/me/updates`).                                                                                            |
| **G08** | **P1**   | State Sync & i18n        | `update-card.tsx:99-101` · `version-build-card.tsx:35-39` · `system-diagnostics-card.tsx:177-183`    | `lastChecked` uses one-shot `useState` initializer (cold-boot hydration is gated by `<FullLocaleGate waitForSettings>`, so staleness hits on post-mount updates: `followStoredSettings`, profile/account switch, `loadFailed` recovery, or locale switch); build time & last-checked use `toLocaleString()` without app `locale`; `latestCrashAt` renders raw ISO string.                              | Derive `lastChecked` reactively from store; format all timestamps via shared `Intl.DateTimeFormat(locale)` helper.                                                                                                                                                               |
| **G09** | **P1**   | Mobile IA                | `me-entries.ts:535-600` · `app/(app)/me/{about,help,feedback,device-info,logs,diagnostics}/page.tsx` | Mobile `/me` lists 6 entries + `VersionRow` in the About section: `/me/help` is 100% redundant with `/me/about` (and falsely claims MIT), `/me/feedback` partially overlaps, while `/me/device-info` / `/me/logs` / `/me/diagnostics` own distinct panels; `appearanceBackAria` is a repo-wide historically misnamed key used across 31 `/me/*` pages (renders generic `"Back to Me"` / `"返回个人"`). | Retire `/me/help` (redirect → `/me/about`), link `/me/feedback` cleanly into About/Diagnostics, add missing `/me/updates`, keep `device-info` / `logs` / `diagnostics` clearly scoped, and rename shared `appearanceBackAria` → `backToMeAria`.                                  |
| **G10** | **P1**   | Desktop IA & Support     | `desktop-section.tsx:215,444-501` · `resources-card.tsx:30` · `diagnostics-section.tsx:30`           | `DesktopSection` duplicates OS/dataDir/copy controls (and `handleCopyDebug` at line 215 even emits an empty version string via `typeof window !== "undefined" ? "" : ""`); About Crash Logs lacks `/logs?channel=incidents` link; About `"Report an issue"` opens raw GitHub URL instead of `ReportProblemDialog`.                                                                                     | Remove duplicated System block in `DesktopSection` (keep desktop-only `testNotification`/`pingRust`/`tauriDocs` + link to About); wire About `"Report a problem"` to `requestReportProblem({ surface: "about" })`; add direct `/logs?channel=incidents` button.                  |
| **G11** | **P1**   | Web & Mobile Diagnostics | `system-diagnostics-card.tsx:133-203`                                                                | Outside Tauri, `SystemDiagnosticsCard` shows `"Locale: Unavailable"` and `"Crash reports: Unavailable"`; `"Global error capture: Ready"` is hardcoded static text (`packages/logging/src/global-error-handlers.ts` exports no status probe).                                                                                                                                                           | Show real platform facts: Web (`navigator.language`, Service Worker status, `navigator.storage.estimate()`); Mobile (reuse `@capacitor/device` summary + link to `/me/device-info`); export and probe real global error handler registration state.                              |
| **G12** | **P1**   | Visual Hierarchy / CSS   | `card.tsx:36-41,97` · `globals.css:1593` · `about-card.tsx:37-59`                                    | Verified via `twMerge` + Tailwind v4.3.5 `compile()`: `[data-settings-panel]` beats `AboutCard` via `(0,2,0) > (0,1,0)` specificity — `py-5` beats `py-0`, `gap-4` beats `gap-0`, and `CardContent px-0` beats `px-4 sm:px-5`, misaligning `12px` headers against `0px` bodies below an elevated `AboutHero`.                                                                                          | Introduce an explicit `[data-about-bento]` surface opt-out (or unified flat-rail styling across Hero + Sections) so every About tile shares aligned padding, consistent elevation, and zero top whitespace artifacts.                                                            |
| **G13** | **P1**   | Grid Balance             | `about-section.tsx:48-61` · `resources-card.tsx:28-34,44`                                            | Web `xl:grid-cols-2` puts half-width `InstallAppCard` beside an empty 50% right hole; `ResourcesCard` puts 5 links in a 2-col grid (orphan 5th cell).                                                                                                                                                                                                                                                  | Merging `InstallAppCard` into Web's platform-adaptive Update card eliminates the Bento hole; adding **Service Status (`STATUS_PAGE_URL`)** balances `ResourcesCard` to a symmetric 6-tile grid (`2×3` / `3×2`).                                                                  |
| **G14** | **P2**   | A11y / Legal / Credits   | `resources-card.tsx` · `legal-credits-card.tsx` · `external-urls.ts:62-65` · `tech-stack.tsx`        | `<Button>` used for external URLs (`LegalCreditsCard` even omits `type="button"`) with no `<a href>` and unhandled promise rejections on `openExternal` failure (no `.catch`/toast); `PRIVACY_URL`/`TERMS_URL` hardcode `/en/`; Hero has no copy-version action; 238 JS deps lack search & omit 72 Cargo workspace members (`src-tauri` + 71 crates).                                                  | Extract shared `<AboutExternalLink>` (`<a>` + `openExternal` + error toast); add locale-aware `privacyUrl(locale)` / `termsUrl(locale)`; add click-to-copy version pill on Hero; add searchable JS (238) + Rust Workspace (72) tabs in Credits without repeating `Cognia 0.1.0`. |
| **G15** | **P2**   | Native macOS Menu        | `src-tauri/src/menu.rs:280-299` · `use-menu-event-router.ts:220`                                     | `PredefinedMenuItem::about` is mounted inside the **`Help` submenu** (no dedicated macOS `App` submenu built in `menu.rs`) with only name + version, bypassing `menu://about` (which `use-menu-event-router.ts:220` already handles via `aboutAction`).                                                                                                                                                | Populate full `AboutMetadataBuilder` fields (version+commit, copyright, license, website) in a proper macOS App submenu or route Help → About directly through `menu://about` → `/settings?section=about`.                                                                       |
| **G16** | **P2**   | i18n & Search Hygiene    | `use-tauri-events.ts:202,235` · `settings-nav-config.ts:1659` · `i18n/*/settings/about.json`         | Tray copy-diagnostics hardcodes English toast (line 202; line 235 also hardcodes autostart English strings); Settings search `about` has zero Chinese keywords; 3 orphaned unused keys (`showAdvanced`, `hideAdvanced`, `metadataLoadFailed`) remain; confirm `AstroAir` vs `Cognia Labs` copyright holder.                                                                                            | Replace hardcoded toasts with `tRef.current(...)`; add bilingual search keywords (`关于`, `版本`, `更新日志`, `许可证`, `隐私`, `开源`, `诊断`); prune 3 dead keys; confirm copyright owner with maintainers.                                                                    |
| **G17** | **P2**   | Changelog Richness       | `whats-new-card.tsx:50-65` · `release-notes.generated.json`                                          | Discards `ReleaseHighlight.category` and `description` already present in `release-notes.generated.json`, rendering flat title-only bullets for a single `0.1.0` entry.                                                                                                                                                                                                                                | Render localized category badges (`added`/`fixed`/`breaking`/`security`) and descriptions; wire `pnpm release:notes:sync` into release workflow so multi-version history stays current.                                                                                          |
| **G18** | **P2**   | E2E Coverage             | `tests/e2e/web/pwa-install.spec.ts:130` (only indirect hit)                                          | Zero dedicated Playwright E2E coverage for Desktop `/settings?section=about` or Mobile `/me/about`.                                                                                                                                                                                                                                                                                                    | Add `tests/e2e/settings/about-surface.spec.ts` (Desktop/Web) and `tests/e2e/mobile/about-hub.spec.ts` (Mobile) asserting routing, redacted copy, AGPL links, bilingual switching, and narrow-screen layout.                                                                      |

---

## 3. Target Architecture & Detailed File Change Plan

### 3.1 Single Source of Truth Contracts

1. **Identity & Legal (`lib/app-metadata.ts`, `lib/constants/external-urls.ts`)**
   - `LICENSE_NAME = "AGPL-3.0"` (verified against root `LICENSE`).
   - `LICENSE_URL = "${GITHUB_URL}/blob/dev/LICENSE"` (or tag-resolved URL).
   - Add `privacyUrl(locale?: string)` → `${DOCS_URL}/${isZh ? "zh" : "en"}/docs/privacy` and `termsUrl(locale?: string)` → `${DOCS_URL}/${isZh ? "zh" : "en"}/docs/terms` (keep `PRIVACY_URL`/`TERMS_URL` as default aliases to avoid breaking callers).
   - Fix `getNativeBuildNumber()` to call `getAppInfo()` from `lib/capacitor/app.ts` directly.
   - Add `APP_WORKSPACE_CRATES` (generated or static build-time list of workspace crates from `Cargo.toml`) alongside `APP_RUNTIME_DEPENDENCIES`.

2. **Cross-Route Update Navigation (`lib/updates/open-update-center.ts`, `components/settings/settings-shell.tsx`, `app/(app)/me/updates/page.tsx`)**
   - Add `pendingSettingsRequest` subscription inside `SettingsShell` so calling `requestOpenSettings("updates")` from ANY section inside Settings immediately switches the active section and calls `clearPendingSettings()`.
   - Add a dedicated mobile route `app/(app)/me/updates/page.tsx` mounting `<SubPageShell settingsPanel title={t("updatesRow")}><UpdatesSection /></SubPageShell>` and register it in `ME_ENTRIES`.
   - In `openUpdateCenter()`, detect compact/mobile layout (or handle in a root-level shell listener inside `AppRuntime` / `PlatformShell`) so mobile navigates directly to `/me/updates` and desktop navigates to `/settings?section=updates`, eliminating the ghost-jump race entirely.

3. **Unified Update Policy (`stores/settings/settings-store.ts`, `components/settings/about/update-card.tsx`, `components/settings/sections/updates-section.tsx`)**
   - Deprecate duplicate `settings.updates.autoDownload` in favor of `settings.updateCenter.backgroundDownloadDesktop` (preserve read fallback during transition so existing user preference isn't lost).
   - Replace monolithic `UpdateCard` with a thin platform-dispatching `<AboutUpdatesCard />`:
     - **Desktop Win/Linux**: Check/Download/Install/Restart controls + live channel badge + single synced `backgroundDownloadDesktop` + `relaunchAfterInstall` toggles + working `"Open Update Center"` button.
     - **Desktop macOS**: Check + `"Open release page (Notarized DMG)"` + explicit explanatory callout why in-place background switches are hidden.
     - **Web (PWA)**: Merges `InstallAppCard` + Service Worker status (`updateWaiting` → inline `"Reload now"` banner, `installable`/`installed`/`ios-manual`/`unavailable`) + `"Open Update Center"` (for web plugins/skills/packs).
     - **Mobile (Capacitor)**: App Store / Google Play update card + `"Open Update Center"` → `/me/updates`.

4. **Unified Diagnostics & Redaction (`components/settings/about/system-diagnostics-card.tsx`, `components/settings/desktop-section.tsx`, `lib/support-report/*`)**
   - Replace hand-assembled `diagnostics` string in `SystemDiagnosticsCard` with `buildSupportReport({ context: { surface: "about" } })` so every clipboard copy passes `redactText()` + `hasNoLeakingPii()`.
   - Add an inline **"Preview redacted report"** / direct copy option and a **"Report a problem"** button triggering `useUIStore.getState().requestReportProblem({ surface: "about" })`.
   - Provide real platform loaders:
     - Desktop: `getOsInfo()`, `loadDataDir()` (display `~/`-shortened path in UI, redacted in copy), `getCrashLoggingDiagnostics()`, `getNativeLoggingReadiness()`, plus direct button to `/logs?channel=incidents`.
     - Web: `navigator.language`, Service Worker registration state, `navigator.storage.estimate()`, browser ring-buffer status.
     - Mobile: reuse `getDeviceInfo()` + permission summary from `lib/capacitor/device.ts`, with button linking to `/me/device-info`.
   - Probe actual global error handler registration via an exported `isGlobalErrorCaptureInstalled()` getter from the global error initializer rather than rendering hardcoded `"Ready"`.
   - In `components/settings/desktop-section.tsx`, replace the duplicated OS/dataDir diagnostics block with a compact link card pointing to `/settings?section=about#system`.

5. **Visual & Layout Alignment (`components/settings/about/about-card.tsx`, `components/settings/about/about-section.tsx`, `components/settings/about/about-hero.tsx`, `app/globals.css`)**
   - Add `data-about-bento` container marker on `AboutSection`'s Bento grid and exclude `[data-about-bento] [data-slot="card"]` from `[data-settings-panel]` flattening so `AboutHero` and every `AboutCard` share one cohesive surface language (rounded-xl, `--card-shadow`, aligned header/body padding, zero `py-5` top gap).
   - Upgrade `AboutHero` with strict identity-vs-action separation:
     - **Desktop (`sm:`+)**: left column = Icon + Name + Channel badge + Tagline + quiet borderless mono `v0.1.0 · <commit>` copy button + inline status cue; right column = aligned action pair (`Open Update Center` + `Report a problem`).
     - **Mobile (`<sm`)**: centered identity canvas + quiet mono copy line (`v0.1.0 (<build>) · <commit>`) + docked hairline-separated bottom footer (`grid-cols-2 gap-2`) with equal-width 50/50 actions (`Update 0.2.0` / `Updates` | `Report a problem`) — avoiding ragged multi-row centered button stacks.
   - Balance `ResourcesCard` to 6 tiles by adding **Service Status (`STATUS_PAGE_URL`)** and routing **Report an issue** to `ReportProblemDialog`.
   - Extract shared `<AboutExternalLink>` using native `<a href target="_blank" rel="noopener noreferrer">` + `openExternal` + error toast, replacing raw `<Button>` across `ResourcesCard`, `LegalCreditsCard`, and `TechStack`.

6. **Mobile `/me` Consolidation (`components/mobile/me/me-entries.ts`, `app/(app)/me/help/page.tsx`, `app/(app)/me/about/page.tsx`)**
   - Consolidate the `about` section in `ME_ENTRIES` from 6 rows → 4 non-overlapping rows:
     1. `about` (`/me/about` — About, changelog, docs, AGPL-3.0 & credits)
     2. `updates` (`/me/updates` — Store status & plugin/skill Update Center)
     3. `device-info` (`/me/device-info` — Hardware, WebView & OS permissions)
     4. `diagnostics` (`/me/diagnostics` — Logs, crash reports & feedback/support report)
   - Keep `/me/help`, `/me/feedback`, `/me/logs` routes working via clean redirects/links so no bookmarks or deep links break; remove the false MIT string from `i18n/messages/*/mobile/me.json`.
   - Fix `app/(app)/me/about/page.tsx` to use a dedicated `aboutBackAria` key instead of `appearanceBackAria`.

---

## 4. Phased Implementation Roadmap

### Phase 1 — P0 Blockers & Compliance Stop-Bleeding (1–2 Days)

- [ ] **G01**: Subscribe `pendingSettingsRequest` in `SettingsShell`, fix `openUpdateCenter()` routing, scaffold `/me/updates`.
- [ ] **G02**: Switch `lib/app-metadata.ts#getNativeBuildNumber()` to `lib/capacitor/app.ts#getAppInfo()`.
- [ ] **G03**: Migrate `SystemDiagnosticsCard` clipboard copy to `buildSupportReport` (`@cognia/redact` fail-closed).
- [ ] **G04**: Set `LICENSE_NAME = "AGPL-3.0"`, update `LICENSE_URL` branch, eliminate false MIT string in `/me/help`.
- [ ] Add co-located regression unit tests for all four fixes.

### Phase 2 — Update & Diagnostics Convergence (3–4 Days)

- [ ] **G05**: Unify `autoDownload` onto `settings.updateCenter.backgroundDownloadDesktop`; display active release channel in About.
- [ ] **G06**: Add macOS signed-DMG informational state replacing silently disabled switches.
- [ ] **G07**: Split platform-adaptive `<AboutUpdatesCard />` (Desktop / Web PWA + SW reload / Mobile Store).
- [ ] **G08**: Make `lastChecked` reactive to Zustand hydration; format all timestamps with `Intl.DateTimeFormat(locale)`.
- [ ] **G10**: Deduplicate `DesktopSection` system info; wire About `"Report a problem"` to `ReportProblemDialog` and link `/logs?channel=incidents`.
- [ ] **G11**: Implement real Web & Mobile system diagnostics loaders and real global error-handler readiness probe.

### Phase 3 — Visual System & Mobile IA Unification (2–3 Days)

- [ ] **G12**: Resolve `[data-settings-panel]` flattening conflict on `AboutCard` via `data-about-bento`.
- [ ] **G13**: Eliminate Web Bento 50% orphan hole (via merged PWA card) and balance `ResourcesCard` to 6 tiles with Service Status.
- [ ] **G09**: Streamline Mobile `/me` About group from 6 → 4 entries; redirect `/me/help` → `/me/about`; fix `aboutBackAria`.
- [ ] Upgrade `AboutHero` with live update status pill and one-click version/build copy.

### Phase 4 — Polish, Native Parity & E2E Gates (2–3 Days)

- [ ] **G14**: Roll out `<AboutExternalLink>`, locale-aware `privacyUrl(locale)` / `termsUrl(locale)`, and searchable JS (238) + Rust (72) dependency explorer.
- [ ] **G15**: Enrich `src-tauri/src/menu.rs` macOS `AboutMetadataBuilder` (or route directly to `/settings?section=about`).
- [ ] **G16**: Localize tray copy-diagnostics toast (`use-tauri-events.ts:202`), add Chinese search keywords in `settings-nav-config.ts`, prune 3 unused `about.json` keys, confirm copyright holder entity (`AstroAir` vs `Cognia Labs`).
- [ ] **G17**: Render `ReleaseHighlight.category` badges and descriptions in `WhatsNewCard`.
- [ ] **G18**: Ship Playwright E2E specs for Desktop, Web, and Mobile About flows.

---

## 5. Verification & Gate Checklist

Every phase must pass these repository gates before merge:

```bash
# 1. Co-located unit tests (Working rule 3)
pnpm test -- components/settings/about/ lib/app-metadata.test.ts lib/constants/external-urls.test.ts lib/updates/ app/\(app\)/me/about/
pnpm audit:colocated-tests

# 2. Localization parity & static checks (Working rule 4)
pnpm i18n:build && pnpm i18n:build:check && pnpm lint:i18n

# 3. Static export, module boundaries & Rust architecture
pnpm lint:static-export
pnpm audit:modules
cargo test --manifest-path src-tauri/Cargo.toml

# 4. End-to-end Playwright acceptance (Phase 4)
pnpm test:e2e -- tests/e2e/settings/about-surface.spec.ts tests/e2e/mobile/about-hub.spec.ts tests/e2e/web/pwa-install.spec.ts
```

## 6. Independent Adversarial Verification Record (2026-12-18)

Two zero-context read-only `reviewer` subagents independently audited **G01–G09** and **G10–G18** against the live repository (including running `tailwind-merge` + `tailwindcss` v4.3.5 `compile()` for G12):

- **Result**: **15 / 18 FULLY CONFIRMED**, **3 / 18 PARTIALLY TRUE (refined above)**, **0 FALSE**.
- **Precision refinements applied**:
  - **G08**: Cold-boot Dexie hydration is gated by `<FullLocaleGate waitForSettings>` (`app-runtime.tsx:256`); the real `useState` freeze occurs on post-mount mutations (`followStoredSettings`, account switch, `loadFailed` recovery, locale change).
  - **G09**: `appearanceBackAria` is a repo-wide historically misnamed key used on 31 `/me/*` pages (renders generic `"Back to Me"` / `"返回个人"`), and `/me/device-info`, `/me/logs`, `/me/diagnostics` own distinct panels; true full redundancy is `/me/help` (+ false MIT) and partial overlap on `/me/feedback`.
  - **G14**: `LegalCreditsCard` omits `type="button"` on link `<Button>`s, and `void openExternal(url)` leaves unhandled promise rejections rather than silently swallowing them.
- **Additional defects surfaced during verification**:
  - `components/settings/desktop-section.tsx:215`: `handleCopyDebug` emits an empty app version (`typeof window !== "undefined" ? "" : ""`).
  - `components/ui/card.tsx:37` + `about-card.tsx:38`: `[[data-settings-panel]_&]:gap-4` also overrides `AboutCard`'s `gap-0` by `(0,2,0) > (0,1,0)` specificity.
  - `src-tauri/src/menu.rs:290-299`: `PredefinedMenuItem::about` is mounted in the `Help` submenu (no macOS App submenu built), bypassing `use-menu-event-router.ts:220`'s existing `case "about"` handler.
  - `hooks/system/use-tauri-events.ts:235`: autostart tray toasts also hardcode English (`"Launch at login enabled/disabled"`).

## 7. Open Decisions for Confirmation

1. **Copyright Holder Entity (`G16`)**: `lib/app-metadata.ts:32` lists `COPYRIGHT_HOLDER = "AstroAir"` while GitHub & Tauri identifiers use `cognia-labs/cognia` / `com.cognia.desktop`. Confirm whether to retain `AstroAir` or update to `Cognia Labs` before Phase 4.
2. **macOS Native `About Cognia` Behavior (`G15`)**: Confirm whether macOS `Cognia → About Cognia` should navigate straight to `/settings?section=about` (matching Windows/Linux Help → About) or stay a native macOS `AboutMetadata` sheet with enriched fields.
