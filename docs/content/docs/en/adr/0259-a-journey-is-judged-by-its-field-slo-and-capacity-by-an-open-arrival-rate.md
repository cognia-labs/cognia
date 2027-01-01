---
title: "0259 — A journey is judged by its field SLO, and a Host's capacity by an open arrival rate"
description: "Field performance (Web Vitals and chat-turn phases) goes, with its own default-off consent, to an official Cloudflare Worker in cognia-services that groups it by version, shell, OS, form factor and a coarse device tier. The chat turn is the first journey with an SLO: availability counts only failures the app owns, and latency counts only the phases the app controls. A Host records the same journey in /metrics. Load is generated at a planned arrival rate by two runners that share one scenario and report contract: a gateway bench target and a Node Host capacity runner. Capacity is judged by invariants and a measured knee, on a dedicated staging VM, and gates nothing yet."
---

# ADR 0259 — A journey is judged by its field SLO, and a Host's capacity by an open arrival rate

**Status:** Accepted
**Date:** 2026-11-23

**Related:**
- [ADR-0035](./0035-rust-performance-dashboard): captures, the shared bucket table `protocol/perf-histogram-buckets.json` and the environment identity this ADR reuses.
- [ADR-0074](./0074-otel-native-telemetry): behavior telemetry consent, the destination model and the PII gate the field reporter goes through.
- [ADR-0127](./0127-chat-render-transport-efficiency): the chat-turn phases (`CHAT_TURN_PHASES`) the journey is measured in.
- [ADR-0059](./0059-cloud-deployment-headless-brain): the Host's `/metrics` and the compose observability profile.
- [ADR-0211](./0211-public-status-measures-the-relay-it-names): the model for a Cloudflare Worker in cognia-services with a contract package the app pins.

**Evidence:** audit `docs/evidence/2026-11-23-performance-observability-load-audit.md` (findings F13, F17, F19; residuals X2, X3, X4). The correction round (plan `docs/plans/2026-11-23-performance-evidence-correction.md`, decision P1) deferred these three items. Capacity matrix: `docs/evidence/2026-11-11-multi-session-user-concurrency-assessment.md`. Plan: `docs/plans/2026-11-23-performance-slo-and-capacity.md`.

## Context

After the 2026-11-23 correction round, the numbers a single device or a single bench produces can be trusted: phases have defined boundaries, distributions merge before quantiles, partial rejections are visible, and gates fail on missing samples. Three things are still missing.

- **No field view.** Web Vitals (`lib/perf/web-vitals.ts`, reported as `app.web_vital` through `lib/telemetry/events/track-event.ts`) and chat-turn phases exist on each device. Official builds configure no managed PostHog project, and cognia-services has no telemetry receiver, so no field sample reaches anyone. Nothing groups samples by version, shell or device. The Web Vitals store ignores the delivery result. No journey has an SLO or an alert.
- **No journey on the Host.** `/metrics` counts RPC requests, rejections by reason and latency by outcome (`crates/cognia-companion/src/metrics.rs`), but nothing counts a chat turn or its phases.
- **No load at a planned rate.** `crates/cognia-gateway/benches/gateway_e2e.rs` sends the next batch only after the previous one finished, against an upstream that answers at once. Nothing runs a step, burst, soak, overload-recovery, weak-network or fairness scenario. The 2026-11-11 assessment wrote the matrix and left it without a runner.

A search of the repository found no load runner (k6, Locust, Artillery, autocannon, Goose), no scheduler that plans arrivals ahead of completions, and no stub provider with a latency model. The deterministic fixtures (`scripts/smoke/agents/fixture-model.ts`, `tests/conformance/anthropic-server/`, the gateway bench upstream) answer instantly. The parts that do exist are reused below: the response classifier `benches/support/responses.rs`, the shared bucket table, `@cognia/companion-client` for DPoP device sessions, the pairing and seeding steps of `scripts/smoke/compose-smoke.mjs`, the provider error taxonomy in `packages/provider-types`, and the compose observability profile.

## Decision

### 1. Field performance goes to an official Worker in cognia-services

A new unit `services/perf-server/` in cognia-services runs the Cloudflare Worker `cognia-perf`, which writes to a Workers Analytics Engine dataset. A new package `packages/perf-contract` (`@cognia/perf-contract`) holds everything both sides must agree on: the batch shape, the event whitelist, the dimension enums, value ranges, and the SLO definitions of §6. The app consumes it through the services pin (`integrations/cognia-services.json`), as it consumes `@cognia/status-contract`. A contract change lands in cognia-services first.

- Quantiles are `quantileExactWeighted(q)(value, weight)`, with `weight = _sample_interval / clientSampleRate`. Both the client's sampling and Analytics Engine's own sampling are therefore undone.
- Analytics Engine keeps data for three months. That holds a 28-day SLO window and two months of history.
- Batches hold at most 250 records, Analytics Engine's per-invocation write limit.

### 2. Consent: its own switch, off by default

The destination is "Send performance data to Cognia", next to the PostHog destinations, off by default. It also needs the behavior-telemetry master switch and each event's own category, so it can never send more than the user already allows locally. It accepts only the whitelist in the contract: the final Web Vitals of a visit, the visit summary, and `chat.turn.measured`. Every record passes `trackEventDelivery`'s normalisation and the shared PII gate.

The destination exists only when the build sets `NEXT_PUBLIC_COGNIA_PERF_URL`. Without it the switch is shown as not available in this build, the type documents it, and a test pins it (Rule 7). The headless brain sends no field events: it renders nothing.

### 3. A rotating reporter id, and limits instead of signatures

The client generates a random performance reporter id, keeps it locally, and replaces it every 28 days, the SLO window. It is never joined with the diagnostic installation key (`lib/diagnostic-service/installation-identity.ts`), the PostHog `distinct_id`, an account or a device id. Distinct reporters per group are counted with it.

The Worker rate-limits by reporter id and by a keyed hash of the client IP, checks the whitelist and the contract's value ranges, and drops what falls outside them. Anyone can forge a report. Limits and range checks bound the damage. The aggregates feed engineering reports and alerts only, nothing a user sees or pays for.

### 4. What a record carries

- **Web Vitals:** the final value of each measurement of one visit (the page load, or one soft navigation), sent when the visit ends: the page is hidden or unloaded, or the next soft navigation starts. Analytics Engine cannot replace a row, so updates are not sent one by one. A14's per-measurement sampling decision still applies.
- **Visit summary:** one per visit, naming which metrics the engine supports and which were measured. The support rate comes from it.
- **`chat.turn.measured`:** one per settled turn. It carries the outcome (`succeeded`, `cancelled`, `failed`), the failure class (§6), the durations of the `CHAT_TURN_PHASES` phases, whether the document was hidden before the first text was painted, and the rail (local sidecar, external agent, paired Host, router fusion). Provider ids are not sent.
- **Dimensions,** all closed enums: app version (`dev` for development builds), shell (`browser`, `tauri-webview`, `capacitor-ios`, `capacitor-android`), OS family, form factor (`desktop`, `mobile`), CPU tier from `navigator.hardwareConcurrency` (≤ 4, 5–8, > 8), memory tier from `navigator.deviceMemory` where the engine exposes it (≤ 4, 4–8, > 8 GiB), route template (`toReportableRoute`) and navigation kind. Missing values are `unknown`. Coarse tiers keep the record from becoming a device fingerprint.

### 5. Delivery and coverage are visible

The performance workspace's Web Vitals panel shows, for each metric's latest report and each destination, what happened: delivered, failed, sampled out, consent off, or not available in this build, from `trackEventDelivery`'s result. It also shows which metrics this engine measures.

The Worker's report gives, per group: samples, distinct reporters in the window, the support rate per metric, p75, and for Core Web Vitals the share within the good thresholds (LCP 2.5 s, INP 200 ms, CLS 0.1). A group below the contract's minimum sample count shows as insufficient instead of a quantile. The share of all installations that report cannot be computed: the destination is off by default and there is no denominator. The report says so.

### 6. The chat turn is the first journey with an SLO

The unit is one logical turn with one terminal state (ADR-0127, P14).

**Failure class.** When a turn fails because of a provider response, its class comes from `ProviderErrorClass` (`packages/provider-types/src/error-class.ts`):

| Class | From | Spends the budget |
| --- | --- | --- |
| `provider` | rate-limit, provider timeout, server-error, context-window-exceeded, content-policy | no, reported apart |
| `credential` | auth | no, reported apart |
| `quota` | a Cognia usage cap (`member_usage_cap_reached`) | no, reported apart |
| `app` | everything Cognia raised: admission refused, runtime crash, Host transport, invalid-request | yes |
| `unknown` | unclassified | yes |

**Availability SLI:** turns that succeeded or that the user cancelled, over turns that settled, excluding the classes that do not spend the budget.

**Latency SLI:** turns where submit → dispatched ≤ 500 ms and first chunk → first visible text ≤ 100 ms, over turns that received text. A turn whose document was hidden before the paint is judged on the first part only.

**Target:** 99 % for each SLI over a rolling 28 days. This target is provisional. It is set again once 28 days of field data exist.

**Submit → first visible text** includes the provider and is reported, not budgeted.

**Web Vitals** are reported (p75 and the good share), with no SLO in this round.

The SLO table lives in `@cognia/perf-contract` and lists the thresholds, targets, windows, minimum events per window and burn-rate windows. The Worker and the Host's Prometheus rules both read it, so there is one definition.

### 7. A Host records the same journey in `/metrics`

The Host brain reports every settled turn to its Rust front door through one service-only command, `host_turn_observe`. The desktop Host uses the same command over IPC. The report is measured on the brain's clock: accepted, admitted, dispatched, first text and settled. Rust records:

- `cognia_turns_total{rail, outcome, failure_class}`;
- `cognia_turn_phase_seconds{phase}`, a classic histogram for accepted → admitted, admitted → dispatched, accepted → first text and accepted → settled. Its bucket bounds are a short list whose edges include every SLO threshold, pinned by a test.

There is no person or session label. Per-person fairness is measured by the load runner (§11), and the existing `cognia_person_brain_*` gauges stay. The Host SLO uses the same failure classes. Its latency SLI is accepted → dispatched ≤ 500 ms. Rendering happens on a client, which the Host never sees.

Each turn is counted once. A report carries a `reportId`: a UUID the brain derives from the durable HostState change that ended the turn (Host, channel, generation, sequence), and the call sends it as its idempotency key. Rust remembers recent report ids and acknowledges a repeat without counting it, so a retried call, a report sent over both RPC and IPC, or a replayed commit adds nothing. A report whose phases cannot come from one clock is refused: admitted wait plus dispatch wait must equal accepted → dispatched, and the phases must keep their order. Recording and rendering share one lock, so in every scrape each histogram's `+Inf` bucket equals its `_count`. A desktop brain reports to its own Host over IPC even while it follows a remote Host. A member's brain (`person-brain`) may send this report and no other service-plane command.

A turn that never settles is never reported, so a stuck turn would be invisible in these series. The same command also takes `{ "inFlight": … }` in place of `{ "report": … }`, exactly one of the two: what one brain holds in flight now. For each phase it sends how many of its sends sit there and how long the oldest has been there. The phases are `accepted` (committed, not yet admitted), `admitted` (dispatching, no turn started) and `dispatched` (its turn running, not settled). Rust shows the totals over brains as two gauges:

- `cognia_turns_in_flight{phase}`;
- `cognia_turns_in_flight_oldest_seconds{phase}`, the oldest send's time in its phase, which keeps growing between snapshots. A stuck turn shows as an age that climbs. It is 0 for an empty phase.

A brain draws a random `reporterId` once per process and numbers its snapshots. A snapshot replaces that brain's previous one, and one older than the snapshot held is acknowledged and ignored. The brain sends a snapshot when a phase's count or oldest send changed, at least every 30 s while it holds anything, and once more when its last send ends. It checks every 15 s, so an idle brain sends nothing. A brain not heard from for 60 s drops out, and at most 1,024 brains are held. A dead brain's turns are recovery's to settle, not live work. The gauges count only sends that this brain's HostState service accepted or admitted: a run started on the desktop is not among them.

The compose observability profile gains recording rules and multi-window burn-rate alert rules generated from the contract (`--check` keeps them in step), and an Alertmanager service. The operator chooses the receiver. Ticket rules route to it. Page rules ship routed to a null receiver, are labeled off in the rule file's header, and are pinned by a test.

### 8. Alerts go to the maintainer, tickets only for now

For official field data, the Worker's Cron evaluates the SLOs every five minutes with multi-window burn rates:

- **Ticket:** 1× budget burn over 3 days, confirmed over 6 hours. It posts to a Feishu group bot webhook (a Worker secret). The maintainer owns it.
- **Page:** 14.4× over 1 hour with 5 minutes, and 6× over 6 hours with 30 minutes. Defined in the contract and off (`paging: false`). The report shows it as off, and a test pins it.
- A window with fewer events than the contract's minimum is not evaluated, so a handful of turns cannot raise an alert.
- A weekly digest goes to the same webhook.

Self-hosted Hosts alert through their operator's Alertmanager (§7).

### 9. Load is generated at a planned arrival rate

Two runners share one scenario contract (`protocol/load/scenario.schema.json`) and one report contract (`protocol/load/report.schema.json`).

**Scenario.** A scenario has stages with an arrival rate and a duration, an optional ramp, an arrival process (constant or Poisson), a maximum number of requests in flight, a workload mix, a network profile, and a stub provider profile.

**Scheduler.** Every arrival is planned at its time, whatever happened to earlier ones. An arrival that finds no free slot is counted as dropped by the generator. It is never sent late. Send lag (actual minus planned send time) is recorded. A run whose generator dropped 1 % or more of its arrivals, or whose send-lag p99 exceeds 50 ms, is invalid: it measured the generator.

**Report.** Per stage, the report records:

- planned, sent, dropped, admitted and completed counts;
- outcome counts, using the `Outcome` taxonomy of `benches/support/responses.rs` plus capacity rejection, rate-limit rejection and timeout;
- latency distributions on `protocol/perf-histogram-buckets.json`: time to first byte, time to first text, inter-token latency, completion and admission wait;
- goodput: completions per second that meet the SLO thresholds;
- the environment identity (ADR-0035), the commit, and whether the generator shared the machine with the system under test.

### 10. The gateway gets an arrival-rate bench (F17)

A new bench target, `gateway_arrival` in `cognia-gateway`, shares `benches/support/` with `gateway_e2e`. Its upstream is a slow streaming stub driven by a provider profile: distributions for time to first token, inter-token latency and output length. It can also inject faults: 429 with `Retry-After`, 5xx, a stream cut mid-way, and a stall. The gateway runs with its real rate limit and concurrency limiter.

`gateway_e2e` stays closed-loop as the proxy-overhead baseline (P11).

### 11. A Node runner measures a Host's capacity (F19)

`scripts/load/` holds a Node runner. It reuses:

- `@cognia/companion-client` for DPoP device sessions;
- the pairing and seeding steps of `compose-smoke.mjs`, moved into a module both import;
- `scripts/smoke/agents/fixture-model.ts`, given the provider profile of §10, as the stub provider.

The runner sends chat turns as paired devices through HostState `message.enqueue` and times them on its own clock. After each stage it reads Prometheus. Its completions must match the change in `cognia_turns_total`, and its 429 and 503 counts must match `cognia_rpc_rejections_total{reason}`. A disagreement above 1 % invalidates the run.

Both sides sort a refusal by its status and stable problem code, never by its text: `rate_limited`, a `*quota_exceeded` code on a 429, and `host_overloaded` for a full brain bridge. `protocol/load/rpc-refusals.json` is the table that both are tested against. When a connection breaks before the answer arrives, only the Host may have counted a refusal. Each such send explains at most one extra refusal over all reasons together, and none once a Host event shows that the Host took it.

| Scenario | Shape |
| --- | --- |
| Warm-up | low rate, 5 minutes, not judged |
| Step | rising arrival rates, each held 5 minutes, to find the knee |
| Burst | from half the knee to three times it for 60 s, and back |
| Overload recovery | twice the knee for 10 minutes, then half the knee |
| Soak | 70 % of the knee for 4 hours |
| Weak network | Toxiproxy between runner and Host: latency, bandwidth, connection resets, timeouts, over HTTPS RPC and WebSocket |
| Fairness | one person at 10× and eight at 1× on a multi-person Host |
| Mixed workload | tool-calling turns and the stub external agent beside plain chat (the runner image is amd64 only) |

The provider profile is calibrated from at least 50 real turns through the maintainer's model proxy. A short real-provider run at a low rate checks that the stub and the real provider agree there.

A `load` compose profile adds Toxiproxy and cAdvisor, and Prometheus scrapes both. The WebRTC relay path runs over UDP, which Toxiproxy does not proxy. It stays out of the weak-network scenario and is recorded as residual risk.

### 12. Judged by invariants and a measured knee, on staging, gating nothing

**Invariants.** Each must hold in every valid run:

- **Generator and measurement:** the run is valid (§9) and the runner agrees with the Host's metrics (§11).
- **Overload:** the Host refuses only with 429 or capacity 503 carrying `Retry-After`, a refusal returns within 250 ms at p99, and every accepted turn settles exactly once, with no reply lost or duplicated.
- **Recovery:** both SLIs are back at or above target within 5 minutes after overload ends.
- **Soak:** after a 30-minute warm-up, RSS grows less than 5 % per hour, open descriptors and live tasks do not grow, and nothing restarts.
- **Weak network:** every device reconnects and resumes with no frame lost or duplicated. Time to resume is reported.
- **Fairness:** with one person at 10×, every 1× person still meets both SLIs. Per-person admission wait and Jain's index are reported.

**Knee.** The knee is the highest step at which both SLIs meet the target and the generator dropped nothing. It is measured, not set in advance. The first accepted staging run records it. Later, a knee below 80 % of the last accepted knee on the same environment identity is a regression.

**Where it runs.** The local colima rig validates the runners and the matrix. Its reports are marked colocated, and their numbers are not claimed. Acceptance numbers come from a dedicated staging VM the maintainer provides: the same size as the target deployment, running nothing else, with the generator on another machine.

**What it gates.** No pull request or release depends on these runs. Results go to the evidence ledger. Gating is decided again after two stable staging rounds.

## Terms

- **Journey:** a user action measured from the user's side to a terminal state; the chat turn is the first.
- **Field data:** measurements from real installations, as opposed to benches and captures.
- **Open arrival:** load whose next request is planned by time, not by the previous request's completion.
- **Dropped arrival:** a planned request the generator could not send; it measures the generator.
- **Knee:** the highest arrival rate at which the SLOs still hold.
- **Goodput:** completions per second that meet the SLO thresholds.

## Consequences

- Official field numbers come only from users who opt in, so early groups are small and many will show as insufficient. Population coverage stays unknown.
- cognia-services gains a Worker, a dataset and a contract package. The app needs a pin bump for each contract change. The Worker is deployed by an explicit maintainer action, never by an agent.
- `chat.turn.measured` and `host_turn_observe` make the failure class part of a turn's settle path. Each rail must classify its failures, and an unclassified one spends the budget.
- The compose observability profile grows an Alertmanager and generated rules. Operators who scraped `/metrics` before get new series and no renamed ones.
- Capacity work needs a staging VM before it produces numbers anyone may quote. Until then, the runners are tools, not evidence.

## Alternatives rejected

- **The managed PostHog project:** a third-party service with unreliable access from mainland China, data leaving the region, and no multi-window burn-rate alerting.
- **Self-hosted aggregation only:** official builds would learn nothing about the field.
- **Default-on reporting:** reverses ADR-0074's default-off behavior telemetry.
- **Reusing the diagnostic installation key to sign reports:** forgery-resistant, but it would link every performance record to that installation's crash reports for good, and older WebViews without Ed25519 could not report.
- **k6 for both runners:** its arrival executors fit, but Cognia's DPoP variant and the response classifier would need a second copy in k6 JavaScript. `@cognia/companion-client` exists to stop exactly that.
- **One Node runner for the gateway too:** the classifier would be rewritten in TypeScript, and the gateway listens on loopback only.
- **The existing cloud Host or GitHub-hosted runners for acceptance:** shared, too small or too noisy, and the generator would share a machine with the system under test.
