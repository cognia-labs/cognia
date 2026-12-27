//! Local routing for gateway requests: which deployments may serve one, and in
//! which order they are tried.
//!
//! The reference is the app's engine,
//! `packages/provider-routing/src/provider-routing-engine.ts` with its
//! strategies and filters. A request has to reach the same model through the
//! gateway as it does in the app, so change both together.
//! `protocol/gateway-routing-fixtures.json` checks one against the other. What
//! only the app can know, such as prices, health and the data policy, is
//! published in the snapshot.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

use parking_lot::Mutex;
use serde_json::Value;

use crate::concurrency::InFlightTracker;
use crate::execute::{is_executable_provider, named_candidates, Candidate};
use crate::request_profile::{
    category, difficulty, estimated_output_tokens, text_difficulty, RequestProfile, Requirements,
};
use crate::route_ticket::TicketCandidate;
use crate::snapshot::{
    AliasSnapshot, AutoRoutingPolicy, AutoRoutingThresholds, CandidateCapabilities,
    DeploymentHealth, ProviderConstraintSnapshot, ProviderSnapshot, RoutingPolicySnapshotV2,
    RoutingSnapshot, SnapshotEntry,
};

const MINUTE_MS: i64 = 60_000;
/// No send walks a longer chain than this, so the catalog rung stops there.
const MAX_CATALOG_CANDIDATES: usize = 16;
/// `strategies/built-in.ts`: requests before a success rate counts, and the
/// rate assumed until then.
const MIN_RELIABILITY_SAMPLE: u64 = 10;
const UNTESTED_SUCCESS_RATE: f64 = 0.95;
/// How long `adaptive` holds an error against a deployment.
const ERROR_MEMORY_MS: f64 = 300_000.0;
const DEFAULT_TIERS: [&str; 3] = ["fast", "balanced", "powerful"];
static DEFAULT_THRESHOLDS: AutoRoutingThresholds = AutoRoutingThresholds {
    balanced: 0.34,
    powerful: 0.67,
};

struct Usage {
    at_ms: i64,
    tokens: u64,
}

/// What routing remembers between requests.
#[derive(Default)]
pub struct RoutePlannerState {
    /// The next starting entry of each round-robin alias.
    rotation: Mutex<HashMap<String, usize>>,
    /// Requests this gateway finished in the last minute, by provider.
    usage: Mutex<HashMap<String, VecDeque<Usage>>>,
}

impl RoutePlannerState {
    /// Count one finished request against its provider's rate.
    pub fn record_use(&self, provider_id: &str, tokens: u64, now_ms: i64) {
        let mut usage = self.usage.lock();
        let events = usage.entry(provider_id.to_string()).or_default();
        events.push_back(Usage {
            at_ms: now_ms,
            tokens,
        });
        while events
            .front()
            .is_some_and(|event| event.at_ms <= now_ms - MINUTE_MS)
        {
            events.pop_front();
        }
    }

    /// Requests and tokens of the last minute that ended after `since_ms`.
    fn used_since(&self, provider_id: &str, since_ms: i64, now_ms: i64) -> (f64, f64) {
        let from = since_ms.max(now_ms - MINUTE_MS);
        let usage = self.usage.lock();
        let mut requests = 0.0;
        let mut tokens = 0.0;
        for event in usage.get(provider_id).into_iter().flatten() {
            if event.at_ms > from {
                requests += 1.0;
                tokens += event.tokens as f64;
            }
        }
        (requests, tokens)
    }

    /// Where a round-robin alias starts now; every call moves it on.
    fn next_start(&self, alias: &str, entries: usize) -> usize {
        let mut rotation = self.rotation.lock();
        let next = rotation.entry(alias.to_lowercase()).or_insert(0);
        let start = *next % entries;
        *next = start + 1;
        start
    }
}

/// One place `auto` or an alias looks for a model.
struct Rung<'a> {
    entries: Vec<&'a SnapshotEntry>,
    /// The alias this rung stands for.
    alias: Option<&'a AliasSnapshot>,
    /// An unknown capability passes: the user named these models.
    trusts_unknown: bool,
    /// Every model Auto may use, which stands in for a tier that has none.
    is_catalog: bool,
}

impl<'a> Rung<'a> {
    fn of_alias(alias: &'a AliasSnapshot) -> Self {
        Self {
            entries: alias.entries.iter().collect(),
            alias: Some(alias),
            trusts_unknown: !alias.is_default,
            is_catalog: false,
        }
    }

    fn without_auto_excluded(mut self) -> Self {
        self.entries.retain(|entry| !entry.auto_excluded);
        self
    }
}

/// How strict a pass over the rungs is. `auto` prefers a model known to fit
/// over one that might, and any that fits over one whose window is too small.
#[derive(Clone, Copy)]
struct Pass {
    allow_unknown: bool,
    ignore_window: bool,
}

const PASSES: [Pass; 3] = [
    Pass {
        allow_unknown: false,
        ignore_window: false,
    },
    Pass {
        allow_unknown: true,
        ignore_window: false,
    },
    Pass {
        allow_unknown: true,
        ignore_window: true,
    },
];

fn auto_policy<'a>(snapshot: &'a RoutingSnapshot, model: &str) -> Option<&'a AutoRoutingPolicy> {
    snapshot
        .routing_policy
        .as_ref()
        .map(|policy| &policy.auto)
        .filter(|auto| model.eq_ignore_ascii_case(&auto.model_id))
}

/// The configured tiers, low to high.
fn auto_tiers(auto: &AutoRoutingPolicy) -> Vec<&str> {
    if auto.candidate_aliases.is_empty() {
        DEFAULT_TIERS.to_vec()
    } else {
        auto.candidate_aliases.iter().map(String::as_str).collect()
    }
}

/// The tier that matches the score, then the cheaper ones, then the stronger.
fn order_tiers<'a>(
    score: f64,
    tiers: &[&'a str],
    thresholds: &AutoRoutingThresholds,
) -> Vec<&'a str> {
    let top = tiers.len().saturating_sub(1);
    let target = if score < thresholds.balanced {
        0
    } else if score < thresholds.powerful {
        top.min(1)
    } else {
        top
    };
    let (up_to_target, stronger) = tiers.split_at((target + 1).min(tiers.len()));
    up_to_target.iter().rev().chain(stronger).copied().collect()
}

/// Where `auto` looks: the alias for the task's category, the alias of the
/// difficulty tier, the other tiers, every model the user's providers offer,
/// and last the fallbacks the user configured.
fn auto_rungs<'a>(
    snapshot: &'a RoutingSnapshot,
    auto: &'a AutoRoutingPolicy,
    profile: &RequestProfile,
) -> Vec<Rung<'a>> {
    let score = difficulty(profile);
    let thresholds = auto.thresholds.as_ref().unwrap_or(&DEFAULT_THRESHOLDS);
    let ranking = if score < thresholds.balanced {
        &auto.catalog.fast
    } else if score < thresholds.powerful {
        &auto.catalog.balanced
    } else {
        &auto.catalog.powerful
    };
    let mut rungs: Vec<Rung<'a>> = auto
        .category_aliases
        .get(category(&profile.prompt_text))
        .map(String::as_str)
        .into_iter()
        .chain(order_tiers(score, &auto_tiers(auto), thresholds))
        .filter_map(|name| snapshot.find_alias(name))
        .map(|alias| Rung::of_alias(alias).without_auto_excluded())
        .collect();
    rungs.push(Rung {
        entries: ranking
            .iter()
            .filter_map(|index| auto.catalog.entries.get(*index))
            .collect(),
        alias: None,
        trusts_unknown: false,
        is_catalog: true,
    });
    if let Some(alias) = auto
        .fallback
        .alias
        .as_deref()
        .and_then(|name| snapshot.find_alias(name))
    {
        rungs.push(Rung::of_alias(alias));
    }
    rungs.extend(auto.fallback.entries.iter().map(|entry| Rung {
        entries: vec![entry],
        alias: None,
        trusts_unknown: true,
        is_catalog: false,
    }));
    rungs
}

/// Every entry an alias or `auto` can lead to, before the request and the data
/// policy are looked at. `None` when `model` is neither.
pub fn route_entries<'a>(
    snapshot: &'a RoutingSnapshot,
    model: &str,
) -> Option<Vec<&'a SnapshotEntry>> {
    let Some(auto) = auto_policy(snapshot, model) else {
        return snapshot
            .find_alias(model)
            .map(|alias| alias.entries.iter().collect());
    };
    let chosen = auto_tiers(auto)
        .into_iter()
        .chain(auto.category_aliases.values().map(String::as_str))
        .filter_map(|name| snapshot.find_alias(name))
        .flat_map(|alias| &alias.entries)
        .filter(|entry| !entry.auto_excluded);
    let fallback = auto
        .fallback
        .alias
        .as_deref()
        .and_then(|name| snapshot.find_alias(name));
    Some(
        chosen
            .chain(&auto.catalog.entries)
            .chain(fallback.into_iter().flat_map(|alias| &alias.entries))
            .chain(&auto.fallback.entries)
            .collect(),
    )
}

/// Something unknown is above nothing.
fn above(actual: Option<f64>, limit: Option<f64>) -> bool {
    actual
        .zip(limit)
        .is_some_and(|(actual, limit)| actual > limit)
}

fn own_price_limit(entry: &SnapshotEntry) -> Option<f64> {
    entry.conditions.as_ref()?.max_cost_per_1_m
}

/// The most a tier may cost. One entry without a limit means it has none.
fn price_ceiling(entries: &[&SnapshotEntry]) -> f64 {
    if entries.is_empty() {
        return f64::INFINITY;
    }
    entries
        .iter()
        .map(|entry| own_price_limit(entry).unwrap_or(f64::INFINITY))
        .fold(0.0, f64::max)
}

fn meets_requirements(
    needs: &Requirements,
    known: Option<&CandidateCapabilities>,
    allow_unknown: bool,
) -> bool {
    let known = |read: fn(&CandidateCapabilities) -> Option<bool>| known.and_then(read);
    [
        (needs.tools, known(|model| model.tools)),
        (needs.vision, known(|model| model.vision)),
        (needs.audio, known(|model| model.audio)),
        (needs.video, known(|model| model.video)),
        (
            needs.structured_output,
            known(|model| model.structured_output),
        ),
        (needs.streaming, known(|model| model.streaming)),
    ]
    .into_iter()
    .all(|(needed, has)| !needed || has.unwrap_or(allow_unknown))
}

fn context_tokens(entry: &SnapshotEntry) -> Option<u64> {
    entry.capabilities.as_ref()?.context_tokens
}

/// USD for one call, or `None` while the price is unknown.
fn call_cost(entry: &SnapshotEntry, input_tokens: u64, output_tokens: u64) -> Option<f64> {
    if entry.input_per_1_m.is_none() && entry.output_per_1_m.is_none() {
        return None;
    }
    let side = |rate: Option<f64>, tokens: u64| rate.unwrap_or(0.0) * tokens as f64;
    Some(
        (side(entry.input_per_1_m, input_tokens) + side(entry.output_per_1_m, output_tokens)) / 1e6,
    )
}

/// Draw without replacement, so a heavier entry is ahead more often. An entry
/// of weight 0 comes after all the others.
fn weighted_shuffle(mut pool: Vec<&SnapshotEntry>) -> Vec<&SnapshotEntry> {
    let weight = |entry: &SnapshotEntry| entry.weight.unwrap_or(1.0);
    let mut ordered = Vec::with_capacity(pool.len());
    while pool.len() > 1 {
        let total: f64 = pool.iter().map(|entry| weight(entry)).sum();
        if total <= 0.0 {
            break;
        }
        let mut left = rand::random::<f64>() * total;
        let drawn = pool
            .iter()
            .position(|entry| {
                left -= weight(entry);
                left < 0.0
            })
            .unwrap_or(0);
        ordered.push(pool.remove(drawn));
    }
    ordered.extend(pool);
    ordered
}

/// 1 for the best value in the set, half for one twice as bad, neutral for an
/// unknown one.
fn relative_score(value: Option<f64>, best: Option<f64>) -> f64 {
    match (value, best) {
        (Some(value), Some(best)) if value == best => 1.0,
        (Some(value), Some(best)) => best / value,
        _ => 0.5,
    }
}

fn smallest(values: impl Iterator<Item = Option<f64>>) -> Option<f64> {
    values.flatten().min_by(f64::total_cmp)
}

fn latency(entry: &SnapshotEntry) -> Option<f64> {
    entry.health.as_ref()?.latency_ms.filter(|ms| *ms > 0.0)
}

/// The first position with the smallest known value.
fn first_smallest(values: impl Iterator<Item = Option<f64>>) -> usize {
    values
        .enumerate()
        .filter_map(|(index, value)| Some((index, value?)))
        .min_by(|left, right| left.1.total_cmp(&right.1))
        .map_or(0, |(index, _)| index)
}

/// The first position with the largest score.
fn first_largest(scores: impl Iterator<Item = f64>) -> usize {
    let mut best = (0, f64::NEG_INFINITY);
    for (index, score) in scores.enumerate() {
        if score > best.1 {
            best = (index, score);
        }
    }
    best.0
}

/// One request on its way to an ordered list of deployments.
struct Planner<'a> {
    snapshot: &'a RoutingSnapshot,
    policy: Option<&'a RoutingPolicySnapshotV2>,
    profile: &'a RequestProfile,
    output_tokens: u64,
    state: &'a RoutePlannerState,
    in_flight: &'a InFlightTracker,
    now_ms: i64,
}

impl<'a> Planner<'a> {
    /// The first rung that can serve the request, over passes of falling
    /// strictness.
    ///
    /// What the route would start on with every provider up decides who pays.
    /// When that is a plan, a route that may not change the payer uses nothing
    /// but plans, whatever its failures, a refused key or a limit say.
    fn pick(
        &self,
        rungs: &[Rung<'a>],
        passes: &[Pass],
        may_change_payer: bool,
    ) -> Vec<&'a SnapshotEntry> {
        // Settled by the first place that has a model for the request.
        let mut keeps_plan = may_change_payer.then_some(false);
        for pass in passes {
            // A tier its own price limit left empty keeps that limit for the
            // catalog, which stands in for it. The other tiers and the user's
            // fallback have limits of their own or none.
            let mut ceiling = f64::INFINITY;
            for rung in rungs {
                let allowance = Pass {
                    allow_unknown: pass.allow_unknown || rung.trusts_unknown,
                    ..*pass
                };
                let (at_most, limit) = if rung.is_catalog {
                    (ceiling, MAX_CATALOG_CANDIDATES)
                } else {
                    (f64::INFINITY, usize::MAX)
                };
                let mut usable: Vec<&'a SnapshotEntry> = Vec::new();
                // The usable ones and the ones only an outage or a slow spell
                // takes away.
                let mut suited: Vec<&'a SnapshotEntry> = Vec::new();
                for entry in rung.entries.iter().copied() {
                    if usable.len() >= limit {
                        break;
                    }
                    if self.suits(entry, allowance, at_most)
                        && (keeps_plan != Some(true) || self.on_plan(entry))
                    {
                        suited.push(entry);
                        if !self.is_down(entry) && !self.is_slow(entry) {
                            usable.push(entry);
                        }
                    }
                }
                if keeps_plan.is_none() && !suited.is_empty() {
                    keeps_plan = Some(self.starts_on_plan(rung.alias, &suited));
                }
                // Keys that could serve it too. `within_billing` leaves them out
                // unless no plan speaks the request's language.
                let mut billed = Vec::new();
                if keeps_plan == Some(true) {
                    (usable, billed) = usable.into_iter().partition(|entry| self.on_plan(entry));
                }
                if !usable.is_empty() {
                    let mut ordered = self.order(rung.alias, usable);
                    self.rank(&mut billed);
                    ordered.append(&mut billed);
                    return ordered;
                }
                if rung.entries.iter().any(|entry| self.is_priced_out(entry)) {
                    ceiling = ceiling.min(price_ceiling(&rung.entries));
                }
            }
        }
        Vec::new()
    }

    /// Whether a plan pays for what these entries start on with every provider
    /// up. An alias that spreads its requests starts on any it sends to.
    fn starts_on_plan(&self, alias: Option<&AliasSnapshot>, entries: &[&'a SnapshotEntry]) -> bool {
        let is_plan = |entry: &&SnapshotEntry| self.on_plan(entry);
        if entries.iter().all(is_plan) {
            return true;
        }
        match alias.map(|alias| alias.distribution.as_str()) {
            Some("round-robin") => false,
            Some("weighted") => {
                let mut weighed = entries
                    .iter()
                    .filter(|entry| entry.weight != Some(0.0))
                    .peekable();
                weighed.peek().is_some() && weighed.all(is_plan)
            }
            _ => {
                let mut ranked = entries.to_vec();
                let cheapest_leads = self.rank(&mut ranked);
                let first = if cheapest_leads {
                    0
                } else {
                    self.choose(&ranked, true)
                };
                self.on_plan(ranked[first])
            }
        }
    }

    /// Whether the entry waits for its provider: an open circuit, or a
    /// credential the provider refused.
    fn is_down(&self, entry: &SnapshotEntry) -> bool {
        entry
            .circuit_open_until_ms
            .is_some_and(|until| until > self.now_ms)
    }

    fn on_plan(&self, entry: &SnapshotEntry) -> bool {
        self.snapshot
            .provider(&entry.provider_id)
            .is_some_and(ProviderSnapshot::on_plan)
    }

    /// The place of the entry's provider among the ones the user prefers.
    fn preference(&self, entry: &SnapshotEntry) -> usize {
        let preferred = self
            .policy
            .map(|policy| policy.preferred_providers.as_slice())
            .unwrap_or_default();
        preferred
            .iter()
            .position(|id| *id == entry.provider_id)
            .unwrap_or(preferred.len())
    }

    /// Whether the data policy allows the entry and the gateway can run it.
    fn may_run(&self, entry: &SnapshotEntry) -> bool {
        entry.is_available()
            && self.snapshot.may_choose(
                &entry.provider_id,
                entry.locality.as_deref(),
                self.profile.local_only,
            )
            && self
                .snapshot
                .provider(&entry.provider_id)
                .is_some_and(is_executable_provider)
    }

    /// Whether the entry's own price limit is what keeps it from running.
    fn is_priced_out(&self, entry: &SnapshotEntry) -> bool {
        self.may_run(entry)
            && !self.is_down(entry)
            && above(entry.pricing_per_1_m, own_price_limit(entry))
    }

    /// Whether the entry's own latency limit keeps it from running for now.
    fn is_slow(&self, entry: &SnapshotEntry) -> bool {
        let limit = entry
            .conditions
            .as_ref()
            .and_then(|conditions| conditions.max_latency_ms);
        above(entry.latency_ms.filter(|ms| *ms > 0.0), limit)
    }

    /// Whether the entry can serve the request once its provider answers, and
    /// as fast as the entry asks.
    fn suits(&self, entry: &SnapshotEntry, pass: Pass, price_ceiling: f64) -> bool {
        if !self.may_run(entry)
            || above(entry.pricing_per_1_m, Some(price_ceiling))
            || above(entry.pricing_per_1_m, own_price_limit(entry))
        {
            return false;
        }
        meets_requirements(
            &self.profile.requirements,
            entry.capabilities.as_ref(),
            pass.allow_unknown,
        ) && (pass.ignore_window || self.fits_window(entry))
    }

    fn fits_window(&self, entry: &SnapshotEntry) -> bool {
        context_tokens(entry).is_none_or(|window| self.profile.estimated_input_tokens <= window)
    }

    /// The order a rung's usable entries are tried in.
    fn order(
        &self,
        alias: Option<&AliasSnapshot>,
        entries: Vec<&'a SnapshotEntry>,
    ) -> Vec<&'a SnapshotEntry> {
        let mut spreads = false;
        let mut entries = match alias.map(|alias| (alias.distribution.as_str(), &alias.alias)) {
            Some(("weighted", _)) => {
                spreads = true;
                weighted_shuffle(entries)
            }
            Some(("round-robin", name)) => {
                spreads = true;
                let mut entries = entries;
                if entries.len() > 1 {
                    let start = self.state.next_start(name, entries.len());
                    entries.rotate_left(start);
                }
                entries
            }
            _ => entries,
        };
        let window_decides = self.apply_filters(&mut entries);
        let cheapest_leads = self.rank(&mut entries);
        if !spreads && !window_decides && !cheapest_leads && entries.len() > 1 {
            let chosen = entries.remove(self.choose(&entries, false));
            entries.insert(0, chosen);
        }
        // An alias may list one deployment twice, for its weight. It is tried
        // once.
        let mut tried = HashSet::new();
        entries.retain(|entry| tried.insert((&entry.provider_id, &entry.model_id)));
        entries
    }

    /// The pre-call filters. Answers whether nothing fits and the largest
    /// window leads, which no strategy may overrule.
    ///
    /// An open circuit is checked before this, and a session's own deployment
    /// is known to the app only.
    fn apply_filters(&self, entries: &mut Vec<&'a SnapshotEntry>) -> bool {
        const BUILT_IN: [&str; 3] = ["context-window", "rate-limit", "budget"];
        let configured = self
            .policy
            .and_then(|policy| policy.filter_chain.as_ref())
            .map(|chain| chain.iter().map(String::as_str).collect::<Vec<_>>());
        let mut window_decides = false;
        for filter in configured.unwrap_or_else(|| BUILT_IN.to_vec()) {
            match filter {
                "context-window" => {
                    if entries.iter().any(|entry| self.fits_window(entry)) {
                        entries.retain(|entry| self.fits_window(entry));
                    } else {
                        entries.sort_by_key(|entry| {
                            std::cmp::Reverse(context_tokens(entry).unwrap_or(0))
                        });
                        window_decides = true;
                    }
                }
                // A limit steers requests to another provider. It never stops
                // one that has nowhere else to go.
                "rate-limit" => self.avoid(entries, |limits| self.at_rate_limit(limits)),
                "budget" => self.avoid(entries, |limits| self.over_budget(limits)),
                _ => {}
            }
        }
        window_decides
    }

    fn avoid(
        &self,
        entries: &mut Vec<&'a SnapshotEntry>,
        exhausted: impl Fn(&ProviderConstraintSnapshot) -> bool,
    ) {
        let open = |entry: &SnapshotEntry| {
            !self
                .policy
                .iter()
                .flat_map(|policy| &policy.provider_constraints)
                .find(|limits| limits.enabled && limits.provider_id == entry.provider_id)
                .is_some_and(&exhausted)
        };
        if entries.iter().any(|entry| open(entry)) {
            entries.retain(|entry| open(entry));
        }
    }

    /// What the provider used in the last minute: this gateway's own requests
    /// since the snapshot, and the published figure for the part of its minute
    /// that has not passed yet.
    fn at_rate_limit(&self, limits: &ProviderConstraintSnapshot) -> bool {
        if limits.max_requests_per_minute.is_none() && limits.max_tokens_per_minute.is_none() {
            return false;
        }
        let published_at = self.snapshot.generated_at_ms;
        let age = (self.now_ms - published_at).clamp(0, MINUTE_MS);
        let remaining = 1.0 - age as f64 / MINUTE_MS as f64;
        let (requests, tokens) =
            self.state
                .used_since(&limits.provider_id, published_at, self.now_ms);
        let reached = |limit: Option<f64>, published: Option<f64>, own: f64| {
            limit.is_some_and(|limit| published.unwrap_or(0.0) * remaining + own >= limit)
        };
        reached(
            limits.max_requests_per_minute,
            limits.current_requests_per_minute,
            requests,
        ) || reached(
            limits.max_tokens_per_minute,
            limits.current_tokens_per_minute,
            tokens,
        )
    }

    fn over_budget(&self, limits: &ProviderConstraintSnapshot) -> bool {
        // Yesterday's spend says nothing about today's budget.
        let same_day = limits
            .daily_cost_resets_at_ms
            .is_none_or(|resets| self.now_ms < resets);
        let spent = limits
            .current_daily_cost
            .filter(|_| same_day)
            .unwrap_or(0.0);
        limits
            .daily_cost_budget
            .is_some_and(|budget| spent >= budget)
    }

    /// The order the strategy picks from: preferred providers first, without
    /// what is known to cost more than the cap. When everything costs more, the
    /// cheapest leads and the answer is true: a cap is no reason to fail. A plan
    /// bills nothing for a call.
    fn rank(&self, entries: &mut Vec<&'a SnapshotEntry>) -> bool {
        let cap = self
            .policy
            .and_then(|policy| policy.max_cost_per_request_usd)
            .unwrap_or(f64::INFINITY);
        let cost = |entry: &SnapshotEntry| {
            if self.on_plan(entry) {
                return 0.0;
            }
            call_cost(
                entry,
                self.profile.estimated_input_tokens,
                self.output_tokens,
            )
            .unwrap_or(0.0)
        };
        if entries.iter().any(|entry| cost(entry) <= cap) {
            entries.retain(|entry| cost(entry) <= cap);
            entries.sort_by_key(|entry| self.preference(entry));
            return false;
        }
        entries.sort_by(|left, right| cost(left).total_cmp(&cost(right)));
        true
    }

    /// What was measured of the entry. With every provider up, the failures of
    /// a plan do not count: they would let an outage move its requests to a key
    /// by degrees.
    fn health(&self, entry: &SnapshotEntry, all_up: bool) -> Option<DeploymentHealth> {
        let mut health = entry.health.clone()?;
        if all_up && self.on_plan(entry) {
            health.success_rate = 1.0;
            health.last_error_at_ms = None;
        }
        Some(health)
    }

    /// The entry the configured strategy puts first, now or with every provider
    /// up.
    fn choose(&self, entries: &[&SnapshotEntry], all_up: bool) -> usize {
        let strategy = self
            .policy
            .map_or("quality", |policy| policy.auto.strategy.as_str());
        let latencies = || entries.iter().map(|entry| latency(entry));
        let prices = || entries.iter().map(|entry| entry.pricing_per_1_m);
        let success = |entry: &SnapshotEntry| {
            self.health(entry, all_up)
                .map_or(0.5, |health| health.success_rate)
        };
        match strategy {
            "reliability" => self.most_reliable(entries, all_up),
            "cost" => first_smallest(prices()),
            "speed" => first_smallest(latencies()),
            "balanced" => {
                let fastest = smallest(latencies());
                let cheapest = smallest(prices());
                first_largest(entries.iter().map(|entry| {
                    success(entry) * 0.4
                        + relative_score(latency(entry), fastest) * 0.3
                        + relative_score(entry.pricing_per_1_m, cheapest) * 0.3
                }))
            }
            "adaptive" => {
                let fastest = smallest(latencies());
                first_largest(entries.iter().map(|entry| {
                    let recent_error = self
                        .health(entry, all_up)
                        .and_then(|health| health.last_error_at_ms)
                        .map_or(0.0, |at| {
                            (1.0 - (self.now_ms - at) as f64 / ERROR_MEMORY_MS).max(0.0)
                        });
                    success(entry) * 0.5 + relative_score(latency(entry), fastest) * 0.3
                        - recent_error * 0.2
                }))
            }
            "least-busy" => (0..entries.len())
                .min_by_key(|index| self.load(entries[*index]))
                .unwrap_or(0),
            "difficulty" => self.by_difficulty(entries),
            _ => 0,
        }
    }

    /// What runs on the deployment, then on its whole provider.
    fn load(&self, entry: &SnapshotEntry) -> (u32, u32) {
        self.in_flight.load(&entry.provider_id, &entry.model_id)
    }

    /// Success rate, then latency, then load. An untried entry yields to a
    /// proven one and still beats one that keeps failing.
    fn most_reliable(&self, entries: &[&SnapshotEntry], all_up: bool) -> usize {
        let scored: Vec<(f64, f64, (u32, u32))> = entries
            .iter()
            .map(|entry| {
                let tested = self
                    .health(entry, all_up)
                    .filter(|health| health.requests >= MIN_RELIABILITY_SAMPLE);
                (
                    tested
                        .as_ref()
                        .map_or(UNTESTED_SUCCESS_RATE, |health| health.success_rate),
                    tested.and_then(|_| latency(entry)).unwrap_or(f64::INFINITY),
                    self.load(entry),
                )
            })
            .collect();
        (0..scored.len())
            .min_by(|left, right| -> Ordering {
                let (left, right) = (&scored[*left], &scored[*right]);
                right
                    .0
                    .total_cmp(&left.0)
                    .then_with(|| left.1.total_cmp(&right.1))
                    .then_with(|| left.2.cmp(&right.2))
            })
            .unwrap_or(0)
    }

    /// The strong or the weak model of the configured pair, else another model
    /// of its provider, else the first entry.
    fn by_difficulty(&self, entries: &[&SnapshotEntry]) -> usize {
        let pair = self
            .policy
            .and_then(|policy| policy.auto.difficulty.as_ref());
        let Some(pair) = pair else {
            return 0;
        };
        let target = if text_difficulty(&self.profile.prompt_text) >= pair.threshold {
            &pair.strong
        } else {
            &pair.weak
        };
        let same_provider = |entry: &SnapshotEntry| entry.provider_id == target.provider_id;
        entries
            .iter()
            .position(|entry| same_provider(entry) && entry.model_id == target.model_id)
            .or_else(|| entries.iter().position(|entry| same_provider(entry)))
            .unwrap_or(0)
    }
}

/// Merge an explicit alias's generation defaults into missing request fields.
/// Client-supplied values always win.
pub fn apply_parameter_defaults(snapshot: &RoutingSnapshot, model: &str, body: &Value) -> Value {
    let Some(defaults) = snapshot
        .find_alias(model)
        .and_then(|alias| alias.parameter_defaults.as_ref())
        .and_then(Value::as_object)
    else {
        return body.clone();
    };
    let mut merged = body.clone();
    let Some(object) = merged.as_object_mut() else {
        return merged;
    };
    for (policy_key, wire_key) in [
        ("temperature", "temperature"),
        ("maxTokens", "max_tokens"),
        ("topP", "top_p"),
        ("frequencyPenalty", "frequency_penalty"),
        ("presencePenalty", "presence_penalty"),
    ] {
        if !object.contains_key(wire_key) {
            if let Some(value) = defaults.get(policy_key) {
                object.insert(wire_key.to_string(), value.clone());
            }
        }
    }
    merged
}

/// Return a complete primary-first candidate walk using only local state.
pub fn plan_candidates(
    snapshot: &RoutingSnapshot,
    model: &str,
    body: &Value,
    state: &RoutePlannerState,
    in_flight: &InFlightTracker,
) -> Vec<Candidate> {
    let profile = RequestProfile::from_body(body);
    plan_at(
        snapshot,
        model,
        &profile,
        state,
        in_flight,
        chrono::Utc::now().timestamp_millis(),
    )
}

fn plan_at(
    snapshot: &RoutingSnapshot,
    model: &str,
    profile: &RequestProfile,
    state: &RoutePlannerState,
    in_flight: &InFlightTracker,
    now_ms: i64,
) -> Vec<Candidate> {
    let payer = may_change_payer(snapshot, model);
    plan_for_payer(snapshot, model, profile, state, in_flight, now_ms, payer)
}

/// Where a request for `model` looks, and how strictly. None when it names a
/// model rather than a route.
fn rungs_of<'a>(
    snapshot: &'a RoutingSnapshot,
    model: &str,
    profile: &RequestProfile,
) -> Option<(Vec<Rung<'a>>, &'static [Pass])> {
    if let Some(auto) = auto_policy(snapshot, model) {
        return Some((auto_rungs(snapshot, auto, profile), &PASSES));
    }
    // The user wrote this list, so a model they named is trusted to do what
    // nobody could look up.
    let rung = Rung {
        trusts_unknown: true,
        ..Rung::of_alias(snapshot.find_alias(model)?)
    };
    Some((vec![rung], &PASSES[1..]))
}

fn plan_for_payer(
    snapshot: &RoutingSnapshot,
    model: &str,
    profile: &RequestProfile,
    state: &RoutePlannerState,
    in_flight: &InFlightTracker,
    now_ms: i64,
    may_change_payer: bool,
) -> Vec<Candidate> {
    let planner = Planner {
        snapshot,
        policy: snapshot.routing_policy.as_ref(),
        profile,
        output_tokens: if auto_policy(snapshot, model).is_some() {
            estimated_output_tokens(profile)
        } else {
            1024
        },
        state,
        in_flight,
        now_ms,
    };
    let Some((rungs, passes)) = rungs_of(snapshot, model, profile) else {
        return named_candidates(snapshot, model, profile.local_only);
    };
    planner
        .pick(&rungs, passes, may_change_payer)
        .into_iter()
        .filter_map(|entry| {
            let provider = snapshot.provider(&entry.provider_id)?;
            Some(Candidate::new(provider, &entry.model_id))
        })
        .collect()
}

/// Whether a request for `model` may move from a plan to a metered key. Only an
/// alias the user wrote says so, by listing both.
pub fn may_change_payer(snapshot: &RoutingSnapshot, model: &str) -> bool {
    auto_policy(snapshot, model).is_none()
        && snapshot
            .find_alias(model)
            .is_some_and(|alias| !alias.is_default)
}

/// Whether nothing serves `model` for one reason: a key would pay instead of the
/// plan it starts on. Moves no cursor.
pub fn keeps_to_plan(snapshot: &RoutingSnapshot, model: &str, body: &Value) -> bool {
    let profile = RequestProfile::from_body(body);
    let serves = |may_change_payer: bool| {
        !plan_for_payer(
            snapshot,
            model,
            &profile,
            &RoutePlannerState::default(),
            &InFlightTracker::default(),
            chrono::Utc::now().timestamp_millis(),
            may_change_payer,
        )
        .is_empty()
    };
    !may_change_payer(snapshot, model) && !serves(false) && serves(true)
}

/// Whether an alias has an entry that could run: its model and provider are on,
/// the gateway speaks its protocol, and the data policy allows it. Clones
/// nothing, so a listing may ask it for every alias.
pub fn alias_is_servable(snapshot: &RoutingSnapshot, alias: &AliasSnapshot) -> bool {
    alias.entries.iter().any(|entry| {
        entry.is_available()
            && snapshot
                .provider(&entry.provider_id)
                .is_some_and(is_executable_provider)
            && snapshot.may_choose(&entry.provider_id, entry.locality.as_deref(), false)
    })
}

/// Whether the data policy is what keeps `model` from being served: something
/// could run it, and the user lets Cognia choose none of it.
pub fn blocked_by_data_policy(snapshot: &RoutingSnapshot, model: &str, body: &Value) -> bool {
    let local_only = crate::request_profile::asks_for_local_only(body);
    let routes: Vec<(&str, Option<&str>)> = match route_entries(snapshot, model) {
        Some(entries) => entries
            .into_iter()
            .map(|entry| (entry.provider_id.as_str(), entry.locality.as_deref()))
            .collect(),
        None if snapshot.split_provider(model).is_some() => return false,
        None => snapshot
            .providers
            .iter()
            .filter(|provider| provider.models.iter().any(|id| id == model))
            .map(|provider| (provider.id.as_str(), None))
            .collect(),
    };
    let servable: Vec<_> = routes
        .into_iter()
        .filter(|(id, _)| snapshot.provider(id).is_some_and(is_executable_provider))
        .collect();
    !servable.is_empty()
        && servable
            .into_iter()
            .all(|(id, locality)| !snapshot.may_choose(id, locality, local_only))
}

/// Candidates the gateway can serve for `model`, ordered. Rust twin of
/// `lib/gateway/mint-session-ticket.ts` `candidatesForModel`: an alias
/// contributes the available entries the data policy allows; a bare id falls
/// back to whichever enabled providers list it, under the same policy;
/// `provider:model` is the caller's own choice. Deployment ids address the
/// Profile Store deployment, falling back to the provider id.
pub fn candidates_for_model(snapshot: &RoutingSnapshot, model: &str) -> Vec<TicketCandidate> {
    let candidate = |provider: &ProviderSnapshot, model_id: &str| TicketCandidate {
        deployment_id: provider
            .deployment_id
            .clone()
            .unwrap_or_else(|| provider.id.clone()),
        model_id: model_id.to_string(),
    };
    if let Some(alias) = snapshot.find_alias(model) {
        return alias
            .entries
            .iter()
            .filter(|entry| {
                entry.is_available()
                    && snapshot.may_choose(&entry.provider_id, entry.locality.as_deref(), false)
            })
            .filter_map(|entry| {
                let provider = snapshot.provider(&entry.provider_id)?;
                Some(candidate(provider, &entry.model_id))
            })
            .collect();
    }
    if let Some((provider, model_id)) = snapshot.split_provider(model) {
        let listed = provider.enabled && provider.models.iter().any(|id| id == model_id);
        return listed
            .then(|| candidate(provider, model_id))
            .into_iter()
            .collect();
    }
    snapshot
        .providers
        .iter()
        .filter(|provider| provider.enabled && provider.models.iter().any(|id| id == model))
        .filter(|provider| snapshot.may_choose(&provider.id, None, false))
        .map(|provider| candidate(provider, model))
        .collect()
}

/// The family selectors Claude Code sends besides the primary model. Its
/// background turns (`haiku`) were the first request of every session to
/// fail with 400 when no ticket bound them.
const FAMILY_SELECTORS: [&str; 3] = ["sonnet", "haiku", "opus"];

/// Bind `primary` plus every family selector against the providers behind
/// `candidates`. A family gets the first model any candidate provider lists
/// whose id contains the family name; a family with no such model binds to
/// the primary so the turn still routes rather than failing closed.
pub fn bindings_for_candidates(
    snapshot: &RoutingSnapshot,
    candidates: &[TicketCandidate],
    model: &str,
) -> BTreeMap<String, String> {
    let primary = candidates
        .first()
        .map(|c| c.model_id.clone())
        .unwrap_or_else(|| model.to_string());
    let providers: Vec<&ProviderSnapshot> = candidates
        .iter()
        .filter_map(|c| {
            snapshot
                .provider_by_deployment(&c.deployment_id)
                .or_else(|| snapshot.provider(&c.deployment_id))
        })
        .collect();
    let mut bindings = BTreeMap::new();
    bindings.insert("primary".to_string(), primary.clone());
    for family in FAMILY_SELECTORS {
        let bound = providers
            .iter()
            .flat_map(|p| p.models.iter())
            .find(|m| m.to_lowercase().contains(family))
            .cloned()
            .unwrap_or_else(|| primary.clone());
        bindings.insert(family.to_string(), bound);
    }
    bindings
}

/// [`candidates_for_model`] followed by [`bindings_for_candidates`]: the
/// default `model_bindings` for a mint request that named only its model.
pub fn default_model_bindings(snapshot: &RoutingSnapshot, model: &str) -> BTreeMap<String, String> {
    let candidates = candidates_for_model(snapshot, model);
    bindings_for_candidates(snapshot, &candidates, model)
}

/// Whether the requested model names a configured route even if every
/// deployment is currently disabled, unsupported, or cooling down.
pub fn model_is_known(snapshot: &RoutingSnapshot, model: &str) -> bool {
    auto_policy(snapshot, model).is_some()
        || snapshot.find_alias(model).is_some()
        || snapshot.split_provider(model).is_some()
        || snapshot
            .providers
            .iter()
            .any(|provider| provider.models.iter().any(|candidate| candidate == model))
}

/// Provider ids belonging to a configured route without advancing any
/// distribution cursor. Used only to surface cooldown recovery metadata.
pub fn route_provider_ids(snapshot: &RoutingSnapshot, model: &str) -> HashSet<String> {
    let routed = route_entries(snapshot, model).unwrap_or_default();
    let named = snapshot.split_provider(model).map(|(provider, _)| provider);
    let listing = snapshot
        .providers
        .iter()
        .filter(|provider| provider.models.iter().any(|candidate| candidate == model));
    routed
        .into_iter()
        .map(|entry| entry.provider_id.clone())
        .chain(named.into_iter().chain(listing).map(|p| p.id.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::RoutingSnapshot;
    use serde_json::json;

    fn snapshot(distribution: &str) -> RoutingSnapshot {
        serde_json::from_value(serde_json::json!({
            "aliases": [{ "alias": "fast", "distribution": distribution, "entries": [
                { "providerId": "a", "modelId": "m-a", "weight": 3 },
                { "providerId": "b", "modelId": "m-b", "weight": 1 }
            ]}],
            "providers": [
                { "id": "a", "protocol": "openai", "baseUrl": "https://a/v1", "enabled": true },
                { "id": "b", "protocol": "anthropic", "baseUrl": "https://b/v1", "enabled": true }
            ],
            "routingPolicy": {
                "schemaVersion": 2,
                "policyRevision": "p1",
                "auto": { "modelId": "auto", "strategy": "least-busy", "candidateAliases": ["fast"] },
                "maxFallbackAttempts": 3
            },
            "generatedAtMs": 1
        }))
        .unwrap()
    }

    /// Provider ids in the order they are tried.
    fn order(snapshot: &RoutingSnapshot, model: &str, body: Value) -> Vec<String> {
        order_with(snapshot, model, body, &RoutePlannerState::default(), 1)
    }

    fn order_with(
        snapshot: &RoutingSnapshot,
        model: &str,
        body: Value,
        state: &RoutePlannerState,
        now_ms: i64,
    ) -> Vec<String> {
        let profile = RequestProfile::from_body(&body);
        plan_at(
            snapshot,
            model,
            &profile,
            state,
            &InFlightTracker::default(),
            now_ms,
        )
        .into_iter()
        .map(|candidate| candidate.provider.id)
        .collect()
    }

    /// `auto` over three tiers, each on a provider of its own.
    fn tiers() -> RoutingSnapshot {
        serde_json::from_value(json!({
            "aliases": [
                { "alias": "fast", "entries": [{ "providerId": "a", "modelId": "small" }] },
                { "alias": "balanced", "entries": [{ "providerId": "b", "modelId": "middle" }] },
                { "alias": "powerful", "entries": [{ "providerId": "c", "modelId": "large" }] }
            ],
            "providers": [
                { "id": "a", "protocol": "openai", "baseUrl": "https://a/v1", "enabled": true },
                { "id": "b", "protocol": "openai", "baseUrl": "https://b/v1", "enabled": true },
                { "id": "c", "protocol": "anthropic", "baseUrl": "https://c/v1", "enabled": true }
            ],
            "routingPolicy": {
                "schemaVersion": 2,
                "policyRevision": "p1",
                "auto": {
                    "modelId": "auto",
                    "strategy": "reliability",
                    "candidateAliases": ["fast", "balanced", "powerful"],
                    "thresholds": { "balanced": 0.2, "powerful": 0.5 }
                },
                "maxFallbackAttempts": 3
            },
            "generatedAtMs": 1
        }))
        .unwrap()
    }

    fn policy(snapshot: &mut RoutingSnapshot) -> &mut RoutingPolicySnapshotV2 {
        snapshot.routing_policy.as_mut().unwrap()
    }

    fn data_policy(snapshot: &mut RoutingSnapshot, value: Value) {
        policy(snapshot).data_policy = Some(serde_json::from_value(value).unwrap());
    }

    fn user(text: &str) -> Value {
        json!({ "messages": [{ "role": "user", "content": text }] })
    }

    const HARD: &str =
        "Prove the theorem step by step and analyze the algorithm. ```rust\nfn f() {}\n```";

    /// The cases the app's engine is checked against, in
    /// `lib/gateway/gateway-routing-parity.test.ts`.
    #[test]
    fn plans_every_shared_case_like_the_app() {
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../../protocol/gateway-routing-fixtures.json"
        ))
        .unwrap();
        for prompt in fixtures["prompts"].as_array().unwrap() {
            let text = prompt["text"].as_str().unwrap();
            assert_eq!(
                crate::count_tokens::estimate_text_tokens(text),
                prompt["tokens"].as_u64().unwrap(),
                "tokens of {text:?}"
            );
            let profile = RequestProfile {
                prompt_text: text.to_string(),
                ..Default::default()
            };
            let expected = prompt["difficulty"].as_f64().unwrap();
            assert!(
                (difficulty(&profile) - expected).abs() < 1e-9
                    && (text_difficulty(text) - expected).abs() < 1e-9,
                "difficulty of {text:?}"
            );
            assert_eq!(category(text), prompt["category"], "category of {text:?}");
            assert_eq!(
                estimated_output_tokens(&profile),
                prompt["outputTokens"].as_u64().unwrap(),
                "answer length of {text:?}"
            );
        }
        let mut planned = 0;
        for setup in fixtures["setups"].as_array().unwrap() {
            let mut snapshot: RoutingSnapshot =
                serde_json::from_value(setup["snapshot"].clone()).unwrap();
            assert_eq!(
                serde_json::to_value(snapshot.leave_out_invalid()).unwrap(),
                setup["problems"],
                "{}",
                setup["name"]
            );
            let in_flight = InFlightTracker::default();
            let _running: Vec<_> = setup["telemetry"]["inFlight"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|pair| {
                    let (provider_id, model_id) = pair.as_str().unwrap().split_once(':').unwrap();
                    in_flight.enter(provider_id, model_id)
                })
                .collect();
            for case in setup["cases"].as_array().unwrap() {
                let name = format!("{}: {}", setup["name"], case["name"]);
                let body = &case["body"];
                let profile = RequestProfile::from_body(body);
                assert_eq!(profile.routing_request(), case["request"], "{name}");
                let model = body["model"].as_str().unwrap();
                let order: Vec<String> = crate::execute::within_billing(
                    may_change_payer(&snapshot, model),
                    plan_at(
                        &snapshot,
                        model,
                        &profile,
                        &RoutePlannerState::default(),
                        &in_flight,
                        snapshot.generated_at_ms,
                    ),
                )
                .into_iter()
                .map(|candidate| format!("{}:{}", candidate.provider.id, candidate.model_id))
                .collect();
                assert_eq!(json!(order), case["expected"], "{name}");
                planned += 1;
            }
        }
        assert!(planned > 0);
    }

    #[test]
    fn the_first_choice_is_the_one_the_user_prefers() {
        let mut snapshot = snapshot("priority");
        snapshot.aliases[0].is_default = true;
        snapshot.providers[1].billing = Some("subscription".into());
        snapshot.aliases[0].entries[1].circuit_open_until_ms = Some(2);
        assert_eq!(order(&snapshot, "fast", json!({})), ["a"]);
        assert!(!keeps_to_plan(&snapshot, "fast", &json!({})));
        policy(&mut snapshot).preferred_providers = vec!["b".into()];
        assert!(order(&snapshot, "fast", json!({})).is_empty());
        // The plan answers again.
        assert_eq!(
            order_with(
                &snapshot,
                "fast",
                json!({}),
                &RoutePlannerState::default(),
                2
            ),
            ["b", "a"]
        );
    }

    /// A default tier of a key and a plan, and what the app measured of both.
    fn key_and_plan(plan: Value) -> RoutingSnapshot {
        let mut snapshot = snapshot("priority");
        policy(&mut snapshot).auto.strategy = "reliability".into();
        snapshot.providers[1].billing = Some("subscription".into());
        let alias = &mut snapshot.aliases[0];
        alias.is_default = true;
        alias.entries[0].health =
            serde_json::from_value(json!({ "requests": 40, "successRate": 0.98 })).unwrap();
        alias.entries[1].health = serde_json::from_value(plan).unwrap();
        snapshot
    }

    #[test]
    fn no_failure_or_limit_moves_a_default_tier_from_a_plan_to_a_key() {
        let mut snapshot =
            key_and_plan(json!({ "requests": 40, "successRate": 0.4, "lastErrorAtMs": 1 }));
        assert_eq!(order(&snapshot, "fast", json!({})), ["b", "a"]);
        assert_eq!(order(&snapshot, "auto", user("hello")), ["b", "a"]);

        // A price ceiling is about money, and a plan bills nothing for a call.
        policy(&mut snapshot).max_cost_per_request_usd = Some(0.001);
        snapshot.aliases[0].entries[1].input_per_1_m = Some(900_000.0);
        assert_eq!(order(&snapshot, "fast", user("hello")), ["b", "a"]);

        // An open circuit, or a key the provider refused.
        snapshot.aliases[0].entries[1].circuit_open_until_ms = Some(i64::MAX);
        assert!(order(&snapshot, "fast", user("hello")).is_empty());
        assert!(keeps_to_plan(&snapshot, "fast", &user("hello")));

        // The user's own list goes on, as it was written.
        snapshot.aliases[0].is_default = false;
        assert_eq!(order(&snapshot, "fast", user("hello")), ["a"]);
        assert!(!keeps_to_plan(&snapshot, "fast", &user("hello")));
    }

    #[test]
    fn a_tier_the_strategy_starts_on_a_key_goes_on_to_keys() {
        let mut snapshot = key_and_plan(json!(null));
        snapshot.aliases[0].entries[1].circuit_open_until_ms = Some(i64::MAX);
        assert_eq!(order(&snapshot, "fast", json!({})), ["a"]);
    }

    #[test]
    fn auto_counts_only_the_entries_a_weighted_tier_sends_to() {
        let mut snapshot = snapshot("weighted");
        snapshot.providers[0].billing = Some("subscription".into());
        snapshot.aliases[0].entries[0].circuit_open_until_ms = Some(2);
        assert_eq!(order(&snapshot, "auto", user("hello")), ["b"]);
        // Weight 0 means "only when the others cannot".
        snapshot.aliases[0].entries[1].weight = Some(0.0);
        assert!(order(&snapshot, "auto", user("hello")).is_empty());
        assert_eq!(order(&snapshot, "fast", user("hello")), ["b"]);
    }

    #[test]
    fn round_robin_is_fair_starts_at_zero_and_keeps_the_circle() {
        let state = RoutePlannerState::default();
        let snapshot = snapshot("round-robin");
        let turns: Vec<Vec<String>> = (0..4)
            .map(|_| order_with(&snapshot, "fast", json!({}), &state, 1))
            .collect();
        assert_eq!(turns, [["a", "b"], ["b", "a"], ["a", "b"], ["b", "a"]]);
    }

    #[test]
    fn weighted_distribution_matches_configured_ratio() {
        let snapshot = snapshot("weighted");
        let first = |snapshot: &RoutingSnapshot| order(snapshot, "fast", json!({})).remove(0);
        let a = (0..20_000).filter(|_| first(&snapshot) == "a").count();
        let share = a as f64 / 20_000.0;
        assert!((share - 0.75).abs() <= 0.02, "weighted share was {share}");

        // Weight 0 means "only when the others cannot".
        let mut reserve = snapshot;
        reserve.aliases[0].entries[0].weight = Some(0.0);
        assert!((0..200).all(|_| first(&reserve) == "b"));
        reserve.providers[1].enabled = false;
        assert_eq!(first(&reserve), "a");
    }

    #[test]
    fn auto_least_busy_prefers_the_idle_deployment() {
        let snapshot = snapshot("priority");
        let in_flight = InFlightTracker::default();
        let _running = in_flight.enter("a", "m-a");
        let plan = plan_candidates(
            &snapshot,
            "auto",
            &user("hello"),
            &RoutePlannerState::default(),
            &in_flight,
        );
        assert_eq!(plan[0].provider.id, "b");
    }

    #[test]
    fn auto_picks_the_tier_from_the_prompt_in_every_wire_format() {
        let snapshot = tiers();
        assert_eq!(order(&snapshot, "auto", user("hello")), ["a"]);
        for hard in [
            user(HARD),
            json!({ "messages": [{ "role": "user", "content": [{ "type": "text", "text": HARD }] }] }),
            json!({ "input": HARD }),
            json!({ "contents": [{ "parts": [{ "text": HARD }] }] }),
        ] {
            assert_eq!(order(&snapshot, "AUTO", hard.clone()), ["c"], "{hard}");
        }
    }

    #[test]
    fn auto_tries_cheaper_tiers_first_then_the_catalog_then_the_fallback() {
        let mut snapshot = tiers();
        policy(&mut snapshot).auto.catalog = serde_json::from_value(json!({
            "entries": [{ "providerId": "b", "modelId": "x" }, { "providerId": "c", "modelId": "y" }],
            "fast": [0, 1], "balanced": [1, 0], "powerful": [1, 0]
        }))
        .unwrap();
        policy(&mut snapshot).auto.fallback = serde_json::from_value(json!({
            "entries": [{ "providerId": "a", "modelId": "last" }]
        }))
        .unwrap();
        // The tier above the target serves only when nothing below it can.
        snapshot.aliases[0].entries[0].available = Some(false);
        assert_eq!(order(&snapshot, "auto", user("hello")), ["b"]);
        snapshot.aliases.clear();
        assert_eq!(order(&snapshot, "auto", user("hello")), ["b", "c"]);
        assert_eq!(order(&snapshot, "auto", user(HARD)), ["c", "b"]);
        policy(&mut snapshot).auto.catalog.entries.clear();
        assert_eq!(order(&snapshot, "auto", user(HARD)), ["a"]);
    }

    #[test]
    fn only_a_tier_its_own_price_limit_emptied_limits_the_catalog() {
        let mut snapshot = tiers();
        policy(&mut snapshot).auto.catalog = serde_json::from_value(json!({
            "entries": [
                { "providerId": "b", "modelId": "dear", "pricingPer1M": 5 },
                { "providerId": "c", "modelId": "cheap", "pricingPer1M": 0.5 }
            ],
            "fast": [0, 1]
        }))
        .unwrap();
        snapshot.aliases[0].entries[0] = serde_json::from_value(json!({
            "providerId": "a", "modelId": "small", "pricingPer1M": 3,
            "conditions": { "maxCostPer1M": 1 }
        }))
        .unwrap();
        snapshot.aliases[1].entries[0].pricing_per_1_m = Some(5.0);
        // The next tier has no limit of its own.
        assert_eq!(order(&snapshot, "auto", user("hello")), ["b"]);
        snapshot.aliases.truncate(1);
        assert_eq!(order(&snapshot, "auto", user("hello")), ["c"]);
        snapshot.aliases[0].entries[0].circuit_open_until_ms = Some(10);
        assert_eq!(order(&snapshot, "auto", user("hello")), ["b", "c"]);
        snapshot.aliases[0].entries[0].circuit_open_until_ms = None;
        snapshot.aliases[0].entries[0].available = Some(false);
        assert_eq!(order(&snapshot, "auto", user("hello")), ["b", "c"]);
    }

    #[test]
    fn a_model_that_is_turned_off_runs_under_no_alias() {
        let mut snapshot = snapshot("priority");
        snapshot.aliases[0].entries[0].available = Some(false);
        assert_eq!(order(&snapshot, "fast", user("hello")), ["b"]);
        assert!(alias_is_servable(&snapshot, &snapshot.aliases[0]));
        snapshot.aliases[0].entries[1].available = Some(false);
        assert!(order(&snapshot, "fast", user("hello")).is_empty());
        assert!(!alias_is_servable(&snapshot, &snapshot.aliases[0]));
        // Named by its provider it still runs.
        assert_eq!(order(&snapshot, "a:m-a", user("hello")), ["a"]);
    }

    #[test]
    fn distribution_ignores_ineligible_candidates_before_reserving() {
        let state = RoutePlannerState::default();
        let mut snapshot = snapshot("round-robin");
        snapshot.providers[0].enabled = false;
        for _ in 0..10 {
            assert_eq!(order_with(&snapshot, "fast", json!({}), &state, 1), ["b"]);
        }
    }

    #[test]
    fn a_known_no_rules_a_model_out_and_an_unknown_ranks_last_in_auto() {
        let with_tools = json!({
            "messages": [{ "role": "user", "content": "hello" }],
            "tools": [{ "type": "function" }]
        });
        let mut alias = snapshot("priority");
        alias.aliases[0].entries[0].capabilities =
            Some(serde_json::from_value(json!({ "tools": false })).unwrap());
        assert_eq!(order(&alias, "fast", with_tools.clone()), ["b"]);
        // The user named the model, so an undeclared ability passes.
        alias.aliases[0].entries[0].capabilities = None;
        assert_eq!(order(&alias, "fast", with_tools.clone()), ["a", "b"]);

        let mut auto = tiers();
        for alias in &mut auto.aliases {
            alias.is_default = true;
        }
        auto.aliases[1].entries[0].capabilities =
            Some(serde_json::from_value(json!({ "tools": true })).unwrap());
        assert_eq!(order(&auto, "auto", with_tools), ["b"]);
    }

    #[test]
    fn an_inline_image_is_not_counted_as_text() {
        let mut snapshot = snapshot("priority");
        for entry in &mut snapshot.aliases[0].entries {
            entry.capabilities = Some(
                serde_json::from_value(json!({ "vision": true, "contextTokens": 100_000 }))
                    .unwrap(),
            );
        }
        let image = format!("data:image/png;base64,{}", "A".repeat(600_000));
        let body = json!({ "messages": [{ "role": "user", "content": [
            { "type": "text", "text": "What is this?" },
            { "type": "image_url", "image_url": { "url": image } }
        ]}]});
        assert_eq!(order(&snapshot, "fast", body), ["a", "b"]);
    }

    #[test]
    fn a_window_too_small_for_everything_lets_the_largest_lead() {
        let mut snapshot = snapshot("priority");
        for (entry, window) in snapshot.aliases[0].entries.iter_mut().zip([10, 20]) {
            entry.capabilities =
                Some(serde_json::from_value(json!({ "contextTokens": window })).unwrap());
        }
        let long = user(&"word ".repeat(400));
        assert_eq!(order(&snapshot, "fast", long.clone()), ["b", "a"]);
        snapshot.aliases[0].entries[1].capabilities = None;
        assert_eq!(order(&snapshot, "fast", long), ["b"]);
    }

    #[test]
    fn the_data_policy_binds_aliases_auto_and_bare_ids_but_not_a_named_pair() {
        let mut snapshot = tiers();
        for provider in &mut snapshot.providers {
            provider.models = vec!["shared".into()];
            let place = if provider.id == "b" {
                "local"
            } else {
                "remote"
            };
            provider.locality = Some(place.into());
        }
        data_policy(&mut snapshot, json!({ "locality": "local-only" }));
        assert_eq!(order(&snapshot, "auto", user(HARD)), ["b"]);
        assert!(order(&snapshot, "powerful", user("hello")).is_empty());
        assert_eq!(order(&snapshot, "shared", user("hello")), ["b"]);
        assert_eq!(order(&snapshot, "c:shared", user("hello")), ["c"]);

        assert!(blocked_by_data_policy(&snapshot, "powerful", &Value::Null));
        assert!(!blocked_by_data_policy(&snapshot, "balanced", &Value::Null));
        assert!(!blocked_by_data_policy(&snapshot, "c:shared", &Value::Null));
        assert!(!blocked_by_data_policy(&snapshot, "nowhere", &Value::Null));

        data_policy(
            &mut snapshot,
            json!({ "locality": "any", "excludedProviderIds": ["a", "b"] }),
        );
        assert_eq!(order(&snapshot, "auto", user("hello")), ["c"]);
        assert_eq!(order(&snapshot, "shared", user("hello")), ["c"]);

        // A caller may ask for local providers whatever the setting says.
        policy(&mut snapshot).data_policy = None;
        let mut local = user(HARD);
        local["routing"] = json!({ "dataPolicy": { "locality": "local-only" } });
        assert_eq!(order(&snapshot, "auto", local), ["b"]);
    }

    fn limited(limits: Value) -> RoutingSnapshot {
        let mut snapshot = snapshot("priority");
        snapshot.generated_at_ms = 1_000_000;
        policy(&mut snapshot).provider_constraints = serde_json::from_value(limits).unwrap();
        snapshot
    }

    #[test]
    fn a_limit_steers_away_and_never_blocks_the_only_provider() {
        let now = 1_000_000;
        let state = RoutePlannerState::default();
        let limits = json!([{ "providerId": "a", "enabled": true, "maxRequestsPerMinute": 10,
            "currentRequestsPerMinute": 10 }]);
        let mut snapshot = limited(limits);
        assert_eq!(order_with(&snapshot, "fast", json!({}), &state, now), ["b"]);
        snapshot.providers[1].enabled = false;
        assert_eq!(order_with(&snapshot, "fast", json!({}), &state, now), ["a"]);
    }

    #[test]
    fn a_rate_limit_ends_with_its_minute_and_counts_the_gateways_own_requests() {
        let now = 1_000_000;
        let state = RoutePlannerState::default();
        let snapshot = limited(json!([{ "providerId": "a", "enabled": true,
            "maxRequestsPerMinute": 10, "currentRequestsPerMinute": 10 }]));
        let first = |at| order_with(&snapshot, "fast", json!({}), &state, at).remove(0);
        assert_eq!(first(now), "b");
        // No new snapshot arrives; the minute passes all the same.
        assert_eq!(first(now + MINUTE_MS), "a");
        for _ in 0..10 {
            state.record_use("a", 100, now + MINUTE_MS + 1);
        }
        assert_eq!(first(now + MINUTE_MS + 2), "b");
        assert_eq!(first(now + 2 * MINUTE_MS + 2), "a");
    }

    #[test]
    fn a_daily_budget_is_open_again_the_next_day() {
        let state = RoutePlannerState::default();
        let snapshot = limited(json!([{ "providerId": "a", "enabled": true,
            "dailyCostBudget": 5, "currentDailyCost": 6, "dailyCostResetsAtMs": 2_000_000 }]));
        let first = |at| order_with(&snapshot, "fast", json!({}), &state, at).remove(0);
        assert_eq!(first(1_999_999), "b");
        assert_eq!(first(2_000_000), "a");
    }

    #[test]
    fn an_open_circuit_closes_on_its_own() {
        let state = RoutePlannerState::default();
        let mut snapshot = snapshot("priority");
        snapshot.aliases[0].entries[0].circuit_open_until_ms = Some(5_000);
        let at = |now| order_with(&snapshot, "fast", json!({}), &state, now);
        assert_eq!(at(4_999), ["b"]);
        assert_eq!(at(5_000), ["a", "b"]);
    }

    #[test]
    fn alias_parameter_defaults_fill_only_missing_fields() {
        let mut snapshot = snapshot("priority");
        snapshot.aliases[0].parameter_defaults = Some(serde_json::json!({
            "temperature": 0.2,
            "maxTokens": 512,
            "topP": 0.8
        }));
        let merged = apply_parameter_defaults(
            &snapshot,
            "fast",
            &serde_json::json!({ "model": "fast", "temperature": 0.9 }),
        );
        assert_eq!(merged["temperature"], 0.9);
        assert_eq!(merged["max_tokens"], 512);
        assert_eq!(merged["top_p"], 0.8);
    }

    fn ticket_snapshot() -> RoutingSnapshot {
        serde_json::from_value(serde_json::json!({
            "aliases": [
                { "alias": "fast", "entries": [
                    { "providerId": "anthropic", "modelId": "claude-opus-5" },
                    { "providerId": "openai", "modelId": "gpt-5" }
                ]}
            ],
            "providers": [
                { "id": "anthropic", "protocol": "anthropic", "baseUrl": "https://a.example",
                  "enabled": true, "models": ["claude-opus-5", "claude-haiku-4-5-20251001"],
                  "deploymentId": "dep_anthropic" },
                { "id": "openai", "protocol": "openai", "baseUrl": "https://o.example",
                  "enabled": true, "models": ["gpt-5"], "deploymentId": "dep_openai" },
                { "id": "off", "protocol": "anthropic", "baseUrl": "https://x.example",
                  "enabled": false, "models": ["claude-opus-5"] }
            ],
            "generatedAtMs": 1
        }))
        .unwrap()
    }

    #[test]
    fn candidates_for_model_mirrors_the_renderer_twin() {
        let snap = ticket_snapshot();
        let ids = |v: Vec<TicketCandidate>| -> Vec<(String, String)> {
            v.into_iter()
                .map(|c| (c.deployment_id, c.model_id))
                .collect()
        };
        assert_eq!(
            ids(candidates_for_model(&snap, "fast")),
            vec![
                ("dep_anthropic".into(), "claude-opus-5".into()),
                ("dep_openai".into(), "gpt-5".into())
            ]
        );
        // A model that is turned off is bound to no ticket.
        let mut turned_off = ticket_snapshot();
        turned_off.aliases[0].entries[0].available = Some(false);
        assert_eq!(
            ids(candidates_for_model(&turned_off, "fast")),
            vec![("dep_openai".into(), "gpt-5".into())]
        );
        // Bare id: every ENABLED provider that lists it (disabled `off` skipped).
        assert_eq!(
            ids(candidates_for_model(&snap, "claude-opus-5")),
            vec![("dep_anthropic".into(), "claude-opus-5".into())]
        );
        // Provider-pinned id.
        assert_eq!(
            ids(candidates_for_model(&snap, "anthropic:claude-opus-5")),
            vec![("dep_anthropic".into(), "claude-opus-5".into())]
        );
        assert!(candidates_for_model(&snap, "openai:claude-opus-5").is_empty());
        assert!(candidates_for_model(&snap, "nope").is_empty());
    }

    #[test]
    fn default_model_bindings_bind_every_family_selector() {
        let snap = ticket_snapshot();
        let bindings = default_model_bindings(&snap, "claude-opus-5");
        assert_eq!(bindings["primary"], "claude-opus-5");
        assert_eq!(bindings["haiku"], "claude-haiku-4-5-20251001");
        assert_eq!(bindings["opus"], "claude-opus-5");
        // No sonnet-class model anywhere ⇒ falls back to the primary.
        assert_eq!(bindings["sonnet"], "claude-opus-5");
        assert_eq!(bindings.len(), 4);
        // A model no provider serves still binds (mint validates candidates).
        let none = default_model_bindings(&snap, "ghost");
        assert_eq!(none["primary"], "ghost");
        assert_eq!(none["haiku"], "ghost");
    }
}
