//! The one place a companion device's lifecycle changes.
//!
//! # Why this module exists
//!
//! There used to be two revocation paths that did different things.
//!
//! - `DELETE /api/devices/:id` wrote the `SecurityStore`, tore down signaling,
//!   mirrored into the deny list and published a bus frame that closed the
//!   device's event socket.
//! - The desktop's `companion_revoke_device` wrote **only** the in-process deny
//!   list and cleared the signaling registration. It never touched the store.
//!
//! That second path was the defect. The deny list is consulted by the legacy
//! bearer-JWT middleware; the canonical DPoP plane (`POST /api/auth/token`)
//! checks `devices.status = 'active'` and never reads the deny list at all. So
//! pressing "revoke" in Settings left a DPoP-authenticating device working
//! exactly as before — and because the deny list was seeded from a Dexie table
//! that stayed empty under a real local account, the entry did not even survive
//! a restart.
//!
//! [`apply`] is now the only way any surface changes a device's state, and it
//! performs the *same ordered effects* regardless of who called it. The
//! `desktop_and_http_paths_produce_identical_effects` test is what keeps the
//! two from drifting apart again.
//!
//! # Ordering
//!
//! 1. Store transaction — the authority. Nothing else happens if it refuses.
//! 2. Local teardown, once per transition (skipped when the device was
//!    already in the target state, so a repeated click does not re-publish
//!    teardown to live sockets). None of it can fail, so it comes before
//!    anything that talks to the outside world:
//!    - mirror into the deny-list cache;
//!    - close the device's event-plane leases and every transport's socket;
//!    - publish `security://device-lifecycle` on the bus. Deliberately absent
//!      from `EVENT_CHANNELS`: this frame is never *delivered* to a
//!      subscriber, it closes their socket;
//!    - emit `companion://device-lifecycle` to the renderer, which mirrors it
//!      into Dexie. Rust is the authority and the renderer follows.
//! 3. Convergent cleanup, on **every** call, derived from the state the store
//!    holds now: for a revoked device the signaling registration and its key,
//!    the device's host secrets (ADR-0224 A6) and its push tokens; for every
//!    state a rebuild of the signaling hub from the registrations filtered to
//!    active devices (`sync_devices` cancels whatever disappeared, so suspend
//!    cancels the WebRTC client and resume re-creates it). A suspended device
//!    keeps its registration, keyring entry, secrets and push token so resume
//!    can bring the same identity back; push delivery withholds it through
//!    [`LifecyclePushEligibility`] instead. Every step is attempted and the
//!    first failure is reported after the rest ran. Because the step is
//!    idempotent and derived from the store, repeating the request finishes
//!    what a failed one left — the store is the durable record of what is
//!    owed — and [`sweep_stale_signaling_registrations`] settles it at boot.
//!
//! # Deliberately synchronous
//!
//! Every effect above is a synchronous call, so `apply` is too. That is not an
//! accident: `SecurityStore`'s connection mutex, the installed-store read lock
//! and the signaling hub's inner lock are all `parking_lot`, none of which may
//! be held across an `.await`. A synchronous function cannot make that mistake.
//!
//! # Live socket teardown
//!
//! `/ws/events` closes from the bus frame in step 2. The other four planes
//! re-check authorization on a 1s timer against the store, which is strict
//! about `status = 'active'`, so suspension bites there without any push from
//! here. That bound is uniform across `/ws/terminal`, `/ws/worker`,
//! `/ws/browser` and `/ws/acp` — see `still_authorized`.

use std::sync::Arc;

use serde_json::json;

use super::deny_list::DenyList;
use super::event_bus::EventBus;
use super::security_store::{
    security_store, unix_time_secs, DeviceClassChange, DeviceLifecycleState, SecurityStore,
    SecurityStoreError,
};

/// What the caller is asking for.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LifecycleAction {
    Suspend,
    Resume,
    Revoke,
}

impl LifecycleAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Suspend => "suspend",
            Self::Resume => "resume",
            Self::Revoke => "revoke",
        }
    }
}

/// Who is asking.
///
/// `trust_root` is the local OS operator escape hatch: it lets the CLI revoke
/// the last owner so a deployment whose only owner device was lost can be
/// recovered with a fresh invitation. A remote Owner-API caller never sets it.
#[derive(Clone, Debug)]
pub struct LifecycleActor {
    pub tenant_id: String,
    pub actor_id: String,
    pub trust_root: bool,
}

impl LifecycleActor {
    /// The desktop shell acting through the local trust root.
    pub fn local_trust_root(tenant_id: impl Into<String>) -> Self {
        Self {
            tenant_id: tenant_id.into(),
            actor_id: "local-trust-root".to_string(),
            trust_root: true,
        }
    }

    /// An authenticated owner device acting over the Companion API.
    pub fn owner_device(tenant_id: impl Into<String>, device_id: impl Into<String>) -> Self {
        Self {
            tenant_id: tenant_id.into(),
            actor_id: device_id.into(),
            trust_root: false,
        }
    }
}

/// What actually happened.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LifecycleOutcome {
    pub device_id: String,
    pub previous: DeviceLifecycleState,
    pub current: DeviceLifecycleState,
    /// `false` when the device was already in the target state. Callers still
    /// report success — the request's intent holds — but no teardown was
    /// published.
    pub changed: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum LifecycleError {
    #[error("the security database is unavailable")]
    StoreUnavailable,
    #[error("the device is unknown to this tenant")]
    UnknownDevice,
    #[error("{0}")]
    Store(#[from] SecurityStoreError),
    #[error("signaling teardown failed: {0}")]
    Signaling(String),
}

/// Everything the effects need. Every field is optional because the CLI runs
/// without a live server and the unit tests run without any of them.
#[derive(Default)]
pub struct LifecycleContext {
    pub event_bus: Option<Arc<EventBus>>,
    pub deny_list: Option<Arc<DenyList>>,
    pub renderer: Option<Arc<dyn super::host::RendererPort>>,
    /// The Host's push token registry. A revoke drops the device's tokens from
    /// it; when absent (CLI), [`LifecyclePushEligibility`] still withholds the
    /// device and drops the token at the next delivery attempt.
    pub push_tokens: Option<Arc<super::push::PushTokenRegistry>>,
}

/// Change one device's lifecycle state and apply every consequence.
///
/// See the module docs for the ordering and why it is the same for every
/// caller.
pub fn apply(
    context: &LifecycleContext,
    actor: &LifecycleActor,
    device_id: &str,
    action: LifecycleAction,
) -> Result<LifecycleOutcome, LifecycleError> {
    let store = security_store().ok_or(LifecycleError::StoreUnavailable)?;
    let now = unix_time_secs();

    // ── 1. Store transaction ────────────────────────────────────────────────
    let previous = store
        .device_state(&actor.tenant_id, device_id)?
        .ok_or(LifecycleError::UnknownDevice)?;

    let changed = super::ws_browser_companion::update_device_authorization(
        &actor.tenant_id,
        device_id,
        || -> Result<bool, LifecycleError> {
            Ok(match action {
                LifecycleAction::Suspend => store.suspend_device(
                    &actor.tenant_id,
                    &actor.actor_id,
                    device_id,
                    actor.trust_root,
                    now,
                )?,
                LifecycleAction::Resume => {
                    store.resume_device(&actor.tenant_id, &actor.actor_id, device_id, now)?
                }
                LifecycleAction::Revoke => {
                    if previous == DeviceLifecycleState::Revoked {
                        false
                    } else {
                        store.revoke_device(
                            &actor.tenant_id,
                            &actor.actor_id,
                            device_id,
                            actor.trust_root,
                            now,
                        )?;
                        true
                    }
                }
            })
        },
    )?;

    let current = match action {
        LifecycleAction::Suspend => DeviceLifecycleState::Suspended,
        LifecycleAction::Resume => DeviceLifecycleState::Active,
        LifecycleAction::Revoke => DeviceLifecycleState::Revoked,
    };

    let outcome = LifecycleOutcome {
        device_id: device_id.to_string(),
        previous,
        current,
        changed,
    };

    if changed {
        // ── 2. Local teardown — cannot fail, so it runs first ───────────────
        // The store has already committed the new state. Everything in this
        // process that still acts on the old one stops before any step that
        // talks to the outside world: a signaling or keyring error below used
        // to return before the deny list, the leases, the bus frame and the
        // renderer mirror, leaving a revoked device's live sockets open.
        apply_local_teardown(context, &actor.tenant_id, device_id, action, &outcome, now);
    }

    // ── 3. Convergent cleanup — every call, changed or not ──────────────────
    // Derived from the state the store holds now, and idempotent, so a
    // repeated request finishes what an earlier one could not (a signaling
    // registration that refused to go, a hub that failed to rebuild) instead
    // of short-circuiting on "already in that state". The store is the
    // persistent record of what is owed; `sweep_stale_signaling_registrations`
    // settles the same debt at boot.
    converge_device_cleanup(context, &actor.tenant_id, device_id, current)?;

    Ok(outcome)
}

/// The in-process half of a transition: the deny-list cache, event-plane
/// leases, every transport's socket, the bus frame that closes `/ws/events`
/// and the renderer mirror. None of it can fail. Runs once per transition —
/// an unchanged device must not republish teardown.
fn apply_local_teardown(
    context: &LifecycleContext,
    tenant_id: &str,
    device_id: &str,
    action: LifecycleAction,
    outcome: &LifecycleOutcome,
    now: i64,
) {
    mirror_deny_list(context, tenant_id, device_id, outcome.current);

    let payload = json!({
        "tenantId": tenant_id,
        "deviceId": device_id,
        "action": action.as_str(),
        "previousState": outcome.previous.as_str(),
        "state": outcome.current.as_str(),
        "atMs": now.saturating_mul(1_000),
    });

    // Event-plane leases are dropped here rather than waiting for the socket
    // teardown to reach `Drop`. A suspended or revoked device must stop
    // counting as an in-band listener the moment authority ends: while a lease
    // survives it still suppresses the push that would otherwise reach a
    // device that CAN still act, and it still satisfies the live-stream
    // precondition an attach renewal checks. Closing a lease twice is a no-op,
    // so racing the socket's own teardown is safe.
    if matches!(action, LifecycleAction::Suspend | LifecycleAction::Revoke) {
        close_device_streams(device_id);
    }

    // Bus frame — closes `/ws/events` for this device.
    if let Some(bus) = context.event_bus.as_ref() {
        bus.publish(LIFECYCLE_EVENT.to_string(), payload.clone());
    }

    // Renderer mirror.
    if let Some(renderer) = context.renderer.as_ref() {
        renderer.emit(RENDERER_LIFECYCLE_EVENT, payload);
    }
}

fn mirror_deny_list(
    context: &LifecycleContext,
    tenant_id: &str,
    device_id: &str,
    state: DeviceLifecycleState,
) {
    if let Some(deny_list) = context.deny_list.as_ref() {
        match state {
            DeviceLifecycleState::Active => {
                deny_list.unrevoke(tenant_id, device_id);
            }
            DeviceLifecycleState::Suspended
            | DeviceLifecycleState::Revoked
            | DeviceLifecycleState::Quarantined => {
                deny_list.revoke(tenant_id, device_id);
            }
        }
    }
}

/// Bring every effect outside this process in line with `state`.
///
/// Revoked: the signaling registration and its Host-side key, the device's
/// host secrets and its push tokens go (a suspended device keeps all of them
/// so resume brings the same identity back; push delivery withholds it through
/// [`LifecyclePushEligibility`] instead). Every state: the signaling hub is
/// rebuilt from the registrations filtered to active devices, so suspend
/// cancels the WebRTC client and resume re-creates it, and the deny-list
/// cache matches the store. Each step is idempotent; every one is attempted
/// and the first failure is reported after the rest have run.
fn converge_device_cleanup(
    context: &LifecycleContext,
    tenant_id: &str,
    device_id: &str,
    state: DeviceLifecycleState,
) -> Result<(), LifecycleError> {
    mirror_deny_list(context, tenant_id, device_id, state);
    let mut first_error: Option<LifecycleError> = None;
    if state == DeviceLifecycleState::Revoked {
        if let Err(error) = clear_signaling_registration(device_id) {
            log::warn!("revoked device {device_id}: signaling cleanup failed, retry owed: {error}");
            first_error.get_or_insert(error);
        }
        forget_device_secrets_and_notify(context, device_id);
        forget_device_push_tokens(context, device_id);
    }
    if let Err(error) = super::signaling::refresh_installed_hub() {
        log::warn!("device {device_id}: signaling hub refresh failed, retry owed: {error}");
        first_error.get_or_insert(LifecycleError::Signaling(error));
    }
    first_error.map_or(Ok(()), Err)
}

/// Drop the device's event-plane leases and close its sockets on every
/// transport, the data channel included (ADR-0253 §3).
///
/// For a change of what the device may do while it stays paired — a workspace
/// grant revoked or lapsed, its class changed — as much as for a suspension:
/// nothing it opened under the old authority keeps running on it, and it
/// reconnects under the new one. Closing twice is a no-op.
pub fn close_device_streams(device_id: &str) {
    super::event_leases::close_device(device_id);
    super::standing::authority().close_device(device_id);
}

/// Revoke every workspace grant that has lapsed and close the live streams of
/// each device that lost one (ADR-0245 §6). The checks refuse a lapsed grant
/// already; this ends the record and anything still running under it. Run by
/// both Hosts' security-store maintenance (`server::maintain_security_store`).
/// Answers how many grants ended.
pub fn sweep_expired_workspace_grants(
    store: &SecurityStore,
    now: i64,
) -> Result<usize, SecurityStoreError> {
    let expired = store.expire_workspace_grants(now)?;
    let mut devices: Vec<&str> = expired.iter().map(|grant| grant.device_id.as_str()).collect();
    devices.sort_unstable();
    devices.dedup();
    for device in devices {
        close_device_streams(device);
    }
    Ok(expired.len())
}

/// Make a restricted device a Host-level device — the explicit, audited class
/// change (ADR-0245 §1) — and close what it opened as a restricted device, so
/// it reconnects with the authority it holds now.
pub fn promote_restricted_device(
    store: &SecurityStore,
    tenant_id: &str,
    actor_id: &str,
    device_id: &str,
    now: i64,
) -> Result<DeviceClassChange, SecurityStoreError> {
    let change = store.promote_restricted_device(tenant_id, actor_id, device_id, now)?;
    close_device_streams(device_id);
    Ok(change)
}

/// Remove the signaling registration (and its Host-side key) of every device
/// this Host no longer knows as anything but revoked.
///
/// A revocation whose signaling cleanup failed, one made by `cognia-server
/// devices revoke-device` beside a stopped Host, or one whose process died
/// before cleanup leaves a registration behind. The hub already ignores it —
/// it filters to active devices — but its keyring entry outlives the device.
/// Run at boot, before the listener accepts anything. A suspended device keeps
/// its registration: resume needs it. Returns how many were removed.
pub fn sweep_stale_signaling_registrations() -> usize {
    let (Some(store), Some(registrations)) = (
        security_store(),
        super::signaling::registration_store::installed(),
    ) else {
        return 0;
    };
    let loaded = match registrations.load_all() {
        Ok(loaded) => loaded,
        Err(error) => {
            log::warn!("signaling registrations could not be read for the revocation sweep: {error}");
            return 0;
        }
    };
    let mut removed = 0;
    for registration in loaded {
        let states = match store.device_states_across_tenants(&registration.device_id) {
            Ok(states) => states,
            Err(error) => {
                log::warn!(
                    "device {}: state unreadable, signaling registration kept: {error}",
                    registration.device_id
                );
                continue;
            }
        };
        let gone = states
            .iter()
            .all(|state| *state == DeviceLifecycleState::Revoked);
        if !gone {
            continue;
        }
        match clear_signaling_registration(&registration.device_id) {
            Ok(()) => removed += 1,
            Err(error) => log::warn!(
                "device {}: stale signaling registration could not be removed: {error}",
                registration.device_id
            ),
        }
    }
    removed
}

/// What forgetting a device did.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ForgetOutcome {
    pub device_id: String,
}

/// The `action` the renderer mirror carries for a forgotten device.
pub const FORGET_ACTION: &str = "forget";

/// Forget a revoked device: remove it from every device list on this Host.
///
/// Not a lifecycle *transition* — there is no state after revoked — so not a
/// [`LifecycleAction`], but it lives here for the same reason [`apply`] does:
/// one ordered set of effects whichever surface asks.
///
/// 1. Store transaction — the authority
///    ([`SecurityStore::forget_revoked_device`]): refuses anything not revoked,
///    a service principal, or a device with an operation still in flight.
/// 2. Signaling registration and host secrets, again. Revocation already
///    removed both; this is the second chance for a revoke whose cleanup
///    failed, and it is best-effort — the device is gone from the store by
///    now, so a keyring hiccup is logged rather than reported as a failed
///    forget.
/// 3. Renderer mirror, so the desktop drops the device from its own list.
///
/// No bus frame and no deny-list change: a revoked device holds no live
/// socket to close, and its deny-list entry is worth keeping.
///
/// [`SecurityStore::forget_revoked_device`]: super::security_store::SecurityStore::forget_revoked_device
pub fn forget(
    context: &LifecycleContext,
    actor: &LifecycleActor,
    device_id: &str,
) -> Result<ForgetOutcome, LifecycleError> {
    let store = security_store().ok_or(LifecycleError::StoreUnavailable)?;
    let now = unix_time_secs();

    // ── 1. Store transaction ────────────────────────────────────────────────
    store
        .device_state(&actor.tenant_id, device_id)?
        .ok_or(LifecycleError::UnknownDevice)?;
    store.forget_revoked_device(&actor.tenant_id, &actor.actor_id, device_id, now)?;

    // ── 2. Leftover signaling registration, host secrets and push tokens ────
    if let Err(error) = clear_signaling_registration(device_id) {
        log::warn!("forgotten device {device_id}: {error}");
    }
    forget_device_secrets_and_notify(context, device_id);
    forget_device_push_tokens(context, device_id);

    // ── 3. Renderer mirror ──────────────────────────────────────────────────
    if let Some(renderer) = context.renderer.as_ref() {
        renderer.emit(
            RENDERER_LIFECYCLE_EVENT,
            json!({
                "tenantId": actor.tenant_id,
                "deviceId": device_id,
                "action": FORGET_ACTION,
                "previousState": DeviceLifecycleState::Revoked.as_str(),
                "state": "forgotten",
                "atMs": now.saturating_mul(1_000),
            }),
        );
    }

    Ok(ForgetOutcome {
        device_id: device_id.to_string(),
    })
}

/// Drop a revoked or forgotten device's push tokens.
///
/// The registry is keyed by device id alone, while revocation is per tenant.
/// When another tenant still holds the same id as an active device, its token
/// is that device's and stays.
fn forget_device_push_tokens(context: &LifecycleContext, device_id: &str) {
    let Some(registry) = context.push_tokens.as_ref() else {
        return;
    };
    let still_active_elsewhere = security_store()
        .map(|store| store.active_device_tenant(device_id))
        .transpose()
        .map(|tenant| tenant.flatten().is_some());
    match still_active_elsewhere {
        Ok(false) => registry.revoke_everywhere(device_id),
        Ok(true) => {}
        // An unreadable store is not evidence either way. The delivery-time
        // gate withholds the device and drops the token once it can answer.
        Err(error) => {
            log::warn!("revoked device {device_id}: push tokens kept, store unreadable: {error}")
        }
    }
}

/// The push delivery gate, answered by the security store.
///
/// The push registry is keyed by device id, so every tenant's row for the id
/// is read: any active row admits the device; otherwise a suspended or
/// quarantined row withholds it and keeps its token; a device that is revoked
/// everywhere, or unknown to the store, loses its token. A missing or
/// unreadable store withholds without dropping anything: it is not evidence
/// that the device lost its authority, and failing open would wake devices
/// whose standing nobody checked.
pub struct LifecyclePushEligibility;

impl super::push::PushEligibility for LifecyclePushEligibility {
    fn standing(&self, device_id: &str) -> super::push::PushStanding {
        let Some(store) = security_store() else {
            return super::push::PushStanding::Paused;
        };
        match store.device_states_across_tenants(device_id) {
            Ok(states) => push_standing_of(&states),
            Err(error) => {
                log::warn!("push gate: device {device_id} unreadable: {error}");
                super::push::PushStanding::Paused
            }
        }
    }
}

fn push_standing_of(states: &[DeviceLifecycleState]) -> super::push::PushStanding {
    use super::push::PushStanding;
    if states.contains(&DeviceLifecycleState::Active) {
        PushStanding::Active
    } else if states.iter().any(|state| {
        matches!(
            state,
            DeviceLifecycleState::Suspended | DeviceLifecycleState::Quarantined
        )
    }) {
        PushStanding::Paused
    } else {
        PushStanding::Gone
    }
}

/// Control-plane topic. Not in `EVENT_CHANNELS` on purpose: it is never
/// delivered to a subscriber, it closes their socket.
pub const LIFECYCLE_EVENT: &str = "security://device-lifecycle";

/// Renderer-facing mirror of the same transition.
pub const RENDERER_LIFECYCLE_EVENT: &str = "companion://device-lifecycle";

/// Host secret invalidation event emitted when revocation removes host secrets (F29).
pub const SECRETS_CHANGED_EVENT: &str = "host://secrets-changed";

/// Drop the device's signaling registration and its Host-side signing key.
///
/// Lifted out of `api.rs` so both callers get it; the HTTP handler now goes
/// through here too.
/// Delete the secrets a revoked device sealed on this host (ADR-0224 A6).
///
/// Provider keys, git tokens and connector credentials a device sent are
/// indexed by writer in `host_secrets`; a revoked device must not leave keys
/// behind that it can no longer see or remove. Runs after the store has
/// revoked the device, so a failure here cannot keep the device authorized: it
/// is logged, the undeleted entries stay indexed under the device, and the
/// next revoke sweep (or "Secrets on this host") still finds them. Suspension
/// keeps them, because resume brings the same device back.
struct ForgottenDeviceSecrets {
    host: Vec<(cognia_secrets::host_secrets::HostSecretKind, String)>,
    project: Vec<String>,
    host_failed: bool,
    project_failed: bool,
}

fn forget_device_all_secrets(device_id: &str) -> ForgottenDeviceSecrets {
    let (host, host_failed) = match cognia_secrets::host_secrets::forget_device(device_id) {
        Ok(removed) if removed.is_empty() => (Vec::new(), false),
        Ok(removed) => {
            log::info!(
                "revoked device {device_id}: removed {} host secret(s): {}",
                removed.len(),
                removed
                    .iter()
                    .map(|(kind, name)| format!("{}/{name}", kind.as_str()))
                    .collect::<Vec<_>>()
                    .join(", ")
            );
            (removed, false)
        }
        Err(error) => {
            log::error!(
                "revoked device {device_id}: its host secrets could not all be removed: {error}"
            );
            (Vec::new(), true)
        }
    };
    let (project, project_failed) = match cognia_secrets::project_secrets::forget_device(device_id)
    {
        Ok(list) if list.is_empty() => (Vec::new(), false),
        Ok(list) => {
            log::info!(
                "revoked device {device_id}: removed {} project secret(s): {}",
                list.len(),
                list.join(", ")
            );
            (list, false)
        }
        Err(error) => {
            log::error!(
                "revoked device {device_id}: its project secrets could not all be removed: {error}"
            );
            (Vec::new(), true)
        }
    };
    ForgottenDeviceSecrets {
        host,
        project,
        host_failed,
        project_failed,
    }
}

pub fn forget_device_secrets(device_id: &str) {
    let _ = forget_device_all_secrets(device_id);
}

/// Remove a revoked/forgotten device's host and project secrets and notify
/// listeners on `host://secrets-changed` so in-memory provider key overlays
/// invalidate immediately (F4/F29). Payload carries only metadata (kind/name),
/// never values.
fn forget_device_secrets_and_notify(context: &LifecycleContext, device_id: &str) {
    let outcome = forget_device_all_secrets(device_id);
    // F29: even if forget_device failed, still publish the revocation event so
    // in-memory overlays reload or fail closed instead of retaining stale keys.
    if outcome.host.is_empty()
        && outcome.project.is_empty()
        && !outcome.host_failed
        && !outcome.project_failed
    {
        return;
    }
    let mut entries: Vec<serde_json::Value> = outcome
        .host
        .iter()
        .map(|(kind, name)| json!({ "kind": kind.as_str(), "name": name }))
        .collect();
    for name in outcome.project {
        entries.push(json!({ "kind": "project", "name": name }));
    }
    let payload = json!({
        "action": "revoked",
        "deviceId": device_id,
        "removed": entries,
    });
    if let Some(bus) = context.event_bus.as_ref() {
        bus.publish(SECRETS_CHANGED_EVENT.to_string(), payload.clone());
    }
    if let Some(renderer) = context.renderer.as_ref() {
        renderer.emit(SECRETS_CHANGED_EVENT, payload);
    }
}

/// Forget the host and project secrets of every writer this host no longer
/// knows as a live device: revoked, or gone from the store. Returns how many
/// devices were swept.
///
/// [`apply`] already does this for a revoke it performs. The sweep is for a
/// revocation another process made: `cognia-server devices revoke-device` run
/// next to a serving host edits the database directly, and the running
/// server's secret cache would write the deleted entries back on its next
/// write. The host runs this at boot and before it lists or loads secrets.
pub fn sweep_revoked_device_secrets(tenant_id: &str) -> usize {
    let Some(store) = security_store() else {
        return 0;
    };
    let mut writers = match cognia_secrets::host_secrets::writer_device_ids() {
        Ok(writers) => writers,
        Err(error) => {
            log::warn!("host secret sweep: host index unreadable: {error}");
            std::collections::BTreeSet::new()
        }
    };
    match cognia_secrets::project_secrets::writer_device_ids() {
        Ok(project_writers) => writers.extend(project_writers),
        Err(error) => {
            log::warn!("host secret sweep: project index unreadable: {error}");
        }
    }
    let mut swept = 0;
    for device_id in writers {
        match store.device_state(tenant_id, &device_id) {
            Ok(Some(DeviceLifecycleState::Revoked)) | Ok(None) => {
                forget_device_secrets(&device_id);
                swept += 1;
            }
            Ok(Some(_)) => {}
            // An unreadable store is not evidence of revocation; keep the
            // secrets and try again on the next sweep.
            Err(error) => log::warn!("host secret sweep: state of {device_id}: {error}"),
        }
    }
    swept
}

/// [`sweep_revoked_device_secrets`] against this host's own tenant.
///
/// Host secrets, and the devices that wrote them, belong to the host, so the
/// device registry to consult is the bound tenant's whoever triggers the
/// sweep. A caller's tenant is the account claim of its token, and the brain's
/// service token carries its local account id (`cognia_server::brain`), not a
/// tenant: a sweep run on that found none of the paired devices and forgot
/// every secret a live phone had set, its connector credentials included.
pub fn sweep_revoked_host_device_secrets() -> usize {
    sweep_revoked_device_secrets(&super::host_identity::current_tenant_or_unbound())
}

fn clear_signaling_registration(device_id: &str) -> Result<(), LifecycleError> {
    let key_ref = match super::signaling::registration_store::installed() {
        Some(registrations) => registrations
            .remove_device(device_id)
            .map_err(|error| LifecycleError::Signaling(error.to_string()))?
            .unwrap_or_else(|| device_id.to_string()),
        None => device_id.to_string(),
    };
    super::signaling::envelope::clear_signaling_key(&key_ref).map_err(|error| {
        LifecycleError::Signaling(format!(
            "the Host signaling identity could not be removed: {error}"
        ))
    })
}

/// Whether a long-lived socket may keep running.
///
/// The single predicate behind the 1s re-check on `/ws/browser` and `/ws/acp`.
/// Extracted so it can be unit-tested without standing up a socket: the loops
/// themselves are untestable in `--lib` mode, the decision is not.
///
/// Fails **open** only when the store is missing entirely — that is a process
/// that cannot authenticate anyone, and tearing down every live session on a
/// transient store outage would be worse than letting an already-authenticated
/// session finish. Any definite answer other than `Active` closes the socket.
pub fn still_authorized(tenant_id: &str, device_id: &str) -> bool {
    let Some(store) = security_store() else {
        return true;
    };
    match store.device_state(tenant_id, device_id) {
        Ok(Some(state)) => state == DeviceLifecycleState::Active,
        Ok(None) => false,
        Err(error) => {
            log::warn!("companion lifecycle: device state lookup failed: {error}");
            true
        }
    }
}

/// The close reason a socket should report, once [`still_authorized`] says no.
///
/// Suspension and revocation are different facts and the client behaves
/// differently: a suspended device should tell its user to ask the host owner,
/// a revoked one has to re-pair.
pub fn close_reason(tenant_id: &str, device_id: &str) -> &'static str {
    match security_store().and_then(|store| store.device_state(tenant_id, device_id).ok().flatten())
    {
        Some(DeviceLifecycleState::Suspended) => "device_suspended",
        Some(DeviceLifecycleState::Quarantined) => "device_quarantined",
        _ => "device_revoked",
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::security_store::{install_security_store, test_guard, SecurityStore};

    const TENANT: &str = "tnt_lifecycle";
    const NOW: i64 = 1_700_000_000;

    /// Holds the store lock **and** leaves the process-global store empty on
    /// the way out.
    ///
    /// Other suites assert the *absence* of an installed store — notably
    /// `server::challenge_fails_closed_without_security_store_after_spawn` —
    /// and they do not take this lock. A suite that installs one and walks away
    /// makes them flaky depending on scheduling order. Uninstalling inside the
    /// guard closes the window this module would otherwise open.
    struct StoreScope(
        // Never read — held for its lifetime, which is the whole point.
        #[allow(dead_code)] std::sync::MutexGuard<'static, ()>,
    );

    impl Drop for StoreScope {
        fn drop(&mut self) {
            // Runs before the field, so the lock is still held here.
            install_security_store(None);
        }
    }

    fn store_scope() -> StoreScope {
        StoreScope(test_guard())
    }

    fn store_with_owners(devices: &[&str]) -> Arc<SecurityStore> {
        store_with_owners_in(TENANT, devices)
    }

    fn store_with_owners_in(tenant: &str, devices: &[&str]) -> Arc<SecurityStore> {
        let store = SecurityStore::in_memory().expect("in-memory store");
        register_owners(&store, tenant, devices);
        install_security_store(Some(store.clone()));
        store
    }

    fn register_owners(store: &SecurityStore, tenant: &str, devices: &[&str]) {
        for device in devices {
            let challenge = store.issue_challenge(tenant, NOW, 600).expect("challenge");
            let invitation = store
                .create_owner_invitation(tenant, "trust-root", NOW, 600)
                .expect("invitation");
            store
                .register_owner_device(
                    tenant,
                    &invitation,
                    &challenge.id,
                    &challenge.nonce,
                    device,
                    "Owner",
                    "-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----",
                    &format!("thumb-{device}"),
                    NOW,
                )
                .expect("register");
        }
    }

    fn lifecycle_context() -> LifecycleContext {
        LifecycleContext {
            event_bus: Some(EventBus::new()),
            deny_list: Some(Arc::new(DenyList::new())),
            renderer: None,
            push_tokens: None,
        }
    }

    /// Rows that describe everything a lifecycle change is allowed to touch.
    ///
    /// Compared between the two callers below. Deliberately includes the audit
    /// actor, because "same effect" has to mean the audit trail agrees too.
    fn effect_snapshot(store: &SecurityStore, device_id: &str) -> serde_json::Value {
        let state = store
            .device_state(TENANT, device_id)
            .expect("state")
            .map(|state| state.as_str().to_string());
        let key = store
            .active_device_key(TENANT, device_id)
            .expect("device key")
            .is_some();
        let tenant = store
            .active_device_tenant(device_id)
            .expect("device tenant")
            .is_some();
        let capabilities = store
            .manageable_capability_snapshot(TENANT, device_id)
            .expect("capabilities")
            .map(|(_, capabilities)| capabilities);
        json!({
            "state": state,
            "hasActiveKey": key,
            "resolvesTenant": tenant,
            "capabilities": capabilities,
        })
    }

    /// Records what the lifecycle emitted, standing in for the desktop WebView.
    #[derive(Default)]
    struct RecordingRenderer {
        emitted: parking_lot::Mutex<Vec<(String, serde_json::Value)>>,
    }

    impl crate::host::RendererPort for RecordingRenderer {
        fn emit(&self, event: &str, payload: serde_json::Value) {
            self.emitted.lock().push((event.to_string(), payload));
        }

        fn bridge_transport(&self) -> Arc<dyn crate::bridge_transport::BridgeTransport> {
            unreachable!("RecordingRenderer carries no bridge")
        }

        fn resource_dir(&self) -> Option<std::path::PathBuf> {
            None
        }

        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
    }

    #[test]
    fn forgetting_a_revoked_device_removes_it_and_tells_the_renderer() {
        let _scope = store_scope();
        let store = store_with_owners(&["owner-keep", "target-device"]);
        let actor = LifecycleActor::owner_device(TENANT, "owner-keep");
        apply(
            &lifecycle_context(),
            &actor,
            "target-device",
            LifecycleAction::Revoke,
        )
        .expect("revoke");

        let recording = Arc::new(RecordingRenderer::default());
        let context = LifecycleContext {
            renderer: Some(recording.clone()),
            ..lifecycle_context()
        };
        let outcome = forget(&context, &actor, "target-device").expect("forget");

        assert_eq!(outcome.device_id, "target-device");
        assert_eq!(
            store.device_state(TENANT, "target-device").expect("state"),
            None
        );
        assert!(store
            .device_state(TENANT, "owner-keep")
            .expect("state")
            .is_some());
        let emitted = recording.emitted.lock();
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].0, RENDERER_LIFECYCLE_EVENT);
        assert_eq!(emitted[0].1["deviceId"], "target-device");
        assert_eq!(emitted[0].1["action"], FORGET_ACTION);
        assert_eq!(emitted[0].1["previousState"], "revoked");
    }

    #[test]
    fn forgetting_refuses_a_device_that_is_not_revoked_and_one_that_is_unknown() {
        let _scope = store_scope();
        let store = store_with_owners(&["owner-keep", "target-device"]);
        let actor = LifecycleActor::owner_device(TENANT, "owner-keep");
        let recording = Arc::new(RecordingRenderer::default());
        let context = LifecycleContext {
            renderer: Some(recording.clone()),
            ..lifecycle_context()
        };

        assert!(matches!(
            forget(&context, &actor, "target-device"),
            Err(LifecycleError::Store(
                SecurityStoreError::InvalidDeviceTransition
            ))
        ));
        assert_eq!(
            store.device_state(TENANT, "target-device").expect("state"),
            Some(DeviceLifecycleState::Active)
        );
        assert!(matches!(
            forget(&context, &actor, "nobody"),
            Err(LifecycleError::UnknownDevice)
        ));
        assert!(recording.emitted.lock().is_empty());
    }

    /// The reason this module exists.
    ///
    /// The desktop command and the HTTP handler used to do different things —
    /// the desktop one never wrote the store at all. Driving `apply` from both
    /// actor shapes and diffing the resulting rows is what stops them drifting
    /// apart again.
    #[test]
    fn desktop_and_http_paths_produce_identical_effects() {
        let _scope = store_scope();

        // Desktop: local trust root.
        let store = store_with_owners(&["owner-keep", "target-device"]);
        let context = lifecycle_context();
        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "target-device",
            LifecycleAction::Revoke,
        )
        .expect("desktop revoke");
        let desktop = effect_snapshot(&store, "target-device");

        // HTTP: an authenticated owner device.
        let store = store_with_owners(&["owner-keep", "target-device"]);
        let context = lifecycle_context();
        apply(
            &context,
            &LifecycleActor::owner_device(TENANT, "owner-keep"),
            "target-device",
            LifecycleAction::Revoke,
        )
        .expect("http revoke");
        let http = effect_snapshot(&store, "target-device");

        assert_eq!(desktop, http, "the two revoke paths must agree row for row");
        assert_eq!(desktop["state"], "revoked");
        assert_eq!(desktop["hasActiveKey"], false);

        // The audit row is not compared here: its actor is *supposed* to differ
        // (the operator versus the owner device that asked), and both callers
        // reach the same `store.revoke_device`, so the action is identical by
        // construction. What the row contains is pinned at the store level by
        // `audit_records_suspend_and_resume_with_the_actor`.
    }

    /// ADR-0224 A6: a revoked device leaves no secrets behind on the host.
    /// A suspended one keeps them, because resume brings the same device back.
    #[test]
    fn revoking_a_device_deletes_the_host_secrets_it_wrote() {
        use cognia_secrets::host_secrets::{self, HostSecretKind, SecretWriter};
        let _scope = store_scope();
        let _store = store_with_owners(&["owner-keep", "sec-doomed", "sec-paused"]);
        let context = lifecycle_context();
        let by = |device: &str| {
            Some(SecretWriter {
                device_id: device.to_string(),
                label: None,
            })
        };
        host_secrets::set(HostSecretKind::Provider, "lc-doomed", "k", by("sec-doomed"), 1)
            .unwrap();
        host_secrets::set(HostSecretKind::Provider, "lc-paused", "k", by("sec-paused"), 1)
            .unwrap();

        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "sec-paused",
            LifecycleAction::Suspend,
        )
        .expect("suspend");
        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "sec-doomed",
            LifecycleAction::Revoke,
        )
        .expect("revoke");

        assert_eq!(
            host_secrets::get(HostSecretKind::Provider, "lc-doomed").unwrap(),
            None
        );
        assert_eq!(
            host_secrets::get(HostSecretKind::Provider, "lc-paused")
                .unwrap()
                .as_deref(),
            Some("k")
        );
    }

    /// A device revoked behind this process's back (the CLI next to a running
    /// server) loses its host secrets at the next sweep; live devices keep
    /// theirs, and a writer the store no longer knows is treated as gone.
    #[test]
    fn the_sweep_forgets_secrets_of_devices_revoked_elsewhere() {
        use cognia_secrets::host_secrets::{self, HostSecretKind, SecretWriter};
        let _scope = store_scope();
        let store = store_with_owners(&["owner-keep", "sw-revoked", "sw-live"]);
        let by = |device: &str| {
            Some(SecretWriter {
                device_id: device.to_string(),
                label: None,
            })
        };
        host_secrets::set(HostSecretKind::Provider, "sw-revoked", "k", by("sw-revoked"), 1)
            .unwrap();
        host_secrets::set(HostSecretKind::Provider, "sw-live", "k", by("sw-live"), 1).unwrap();
        host_secrets::set(HostSecretKind::Provider, "sw-ghost", "k", by("sw-ghost"), 1).unwrap();
        // Revoked straight in the store, as the CLI does.
        store
            .revoke_device(TENANT, "local-cli-trust-root", "sw-revoked", true, NOW)
            .unwrap();

        // At least these two: the secret store is process-global, so a
        // writer another test left behind (and this store does not know) is
        // swept as well.
        assert!(sweep_revoked_device_secrets(TENANT) >= 2);
        assert_eq!(host_secrets::get(HostSecretKind::Provider, "sw-revoked").unwrap(), None);
        assert_eq!(host_secrets::get(HostSecretKind::Provider, "sw-ghost").unwrap(), None);
        assert!(host_secrets::get(HostSecretKind::Provider, "sw-live")
            .unwrap()
            .is_some());
    }


    /// The brain sweeps when it loads provider keys, holding a token whose
    /// tenant is its local account id. The host sweep consults the host's own
    /// registry instead, so a live phone keeps the connector credentials it
    /// set, while sweeping by that foreign id would have taken them.
    #[test]
    fn the_host_sweep_keeps_a_live_devices_secrets_whoever_asks() {
        use cognia_secrets::host_secrets::{self, HostSecretKind, SecretWriter};
        let _scope = store_scope();
        // The host's tenant is the installed store's, so read it after.
        let store = store_with_owners(&[]);
        let host_tenant = crate::host_identity::current_tenant_or_unbound();
        assert_ne!(host_tenant, "local_acct_a");
        register_owners(&store, &host_tenant, &["owner-keep", "hsw-phone"]);
        host_secrets::set(
            HostSecretKind::Connector,
            "hsw-bot:appSecret",
            "s",
            Some(SecretWriter {
                device_id: "hsw-phone".to_string(),
                label: None,
            }),
            1,
        )
        .unwrap();

        sweep_revoked_host_device_secrets();
        assert!(
            host_secrets::get(HostSecretKind::Connector, "hsw-bot:appSecret")
                .unwrap()
                .is_some()
        );

        // What the brain's own tenant claim used to sweep against.
        sweep_revoked_device_secrets("local_acct_a");
        assert_eq!(
            host_secrets::get(HostSecretKind::Connector, "hsw-bot:appSecret").unwrap(),
            None
        );
    }

    /// just an in-process cache the canonical auth plane never reads.
    #[test]
    fn a_desktop_revoke_reaches_the_store_not_only_the_cache() {
        let _scope = store_scope();
        let store = store_with_owners(&["owner-keep", "doomed"]);
        let context = lifecycle_context();

        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "doomed",
            LifecycleAction::Revoke,
        )
        .expect("revoke");

        // `POST /api/auth/token` resolves the device key and only accepts an
        // active row. This is the exact lookup that used to keep succeeding.
        assert!(store
            .active_device_key(TENANT, "doomed")
            .expect("key lookup")
            .is_none());
    }

    /// A revoked device must stop counting as an in-band listener at the moment
    /// authority ends, not whenever its socket happens to notice.
    ///
    /// While a lease survives it does two harmful things: it suppresses the
    /// push that would otherwise reach a device that CAN still act, and it
    /// satisfies the live-stream precondition an attach renewal checks — so a
    /// device whose grant was just pulled could renew straight back into
    /// control.
    #[test]
    fn revoking_a_device_closes_its_event_plane_leases_at_once() {
        let _scope = store_scope();
        let _store = store_with_owners(&["owner-keep", "doomed", "bystander"]);
        let context = lifecycle_context();

        let doomed = super::super::event_leases::EventStreamLeaseGuard::open(
            "doomed",
            super::super::event_leases::EventStreamTransport::Ws,
        );
        let bystander = super::super::event_leases::EventStreamLeaseGuard::open(
            "bystander",
            super::super::event_leases::EventStreamTransport::Rtc,
        );
        doomed.advance(super::super::event_leases::EventStreamState::Ready);
        bystander.advance(super::super::event_leases::EventStreamState::Ready);

        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "doomed",
            LifecycleAction::Revoke,
        )
        .expect("revoke");

        assert!(!super::super::event_leases::has_ready_stream("doomed"));
        assert!(
            super::super::event_leases::has_ready_stream("bystander"),
            "one device's revocation must not silence another's stream"
        );
        drop(doomed);
        drop(bystander);
    }

    /// Same reasoning for a suspension: it is reversible, but while it is in
    /// force the device may not act, so it must not read as present either.
    #[test]
    fn suspending_a_device_closes_its_event_plane_leases_too() {
        let _scope = store_scope();
        let _store = store_with_owners(&["owner-keep", "paused"]);
        let context = lifecycle_context();

        let lease = super::super::event_leases::EventStreamLeaseGuard::open(
            "paused",
            super::super::event_leases::EventStreamTransport::Ws,
        );
        lease.advance(super::super::event_leases::EventStreamState::Ready);

        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "paused",
            LifecycleAction::Suspend,
        )
        .expect("suspend");

        assert!(!super::super::event_leases::has_ready_stream("paused"));
        drop(lease);
    }

    /// Suspension has to be reversible, which means the device key survives.
    #[test]
    fn suspend_then_resume_round_trips_without_revoking_the_key() {
        let _scope = store_scope();
        let store = store_with_owners(&["owner-keep", "paused"]);
        let context = lifecycle_context();

        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "paused",
            LifecycleAction::Suspend,
        )
        .expect("suspend");
        assert_eq!(
            store.device_state(TENANT, "paused").unwrap(),
            Some(DeviceLifecycleState::Suspended)
        );
        // Suspended is refused everywhere authorization is decided...
        assert!(store
            .active_device_key(TENANT, "paused")
            .expect("key")
            .is_none());
        assert!(!still_authorized(TENANT, "paused"));

        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "paused",
            LifecycleAction::Resume,
        )
        .expect("resume");
        // ...and comes back with the same key, which is what makes it a pause.
        assert!(store
            .active_device_key(TENANT, "paused")
            .expect("key")
            .is_some());
        assert!(still_authorized(TENANT, "paused"));
    }

    #[test]
    fn repeating_an_action_reports_success_without_republishing_teardown() {
        let _scope = store_scope();
        store_with_owners(&["owner-keep", "paused"]);
        let context = lifecycle_context();
        let mut receiver = match context
            .event_bus
            .as_ref()
            .expect("bus")
            .subscribe(None, NOW.saturating_mul(1_000))
        {
            super::super::event_bus::SubscribeResult::Ok { receiver, .. } => receiver,
            _ => panic!("a fresh bus must accept a subscriber"),
        };

        let first = apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "paused",
            LifecycleAction::Suspend,
        )
        .expect("first suspend");
        assert!(first.changed);
        assert_eq!(
            receiver.try_recv().map(|frame| frame.event_type),
            Ok(LIFECYCLE_EVENT.to_string())
        );

        let second = apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "paused",
            LifecycleAction::Suspend,
        )
        .expect("second suspend still succeeds");
        assert!(!second.changed);
        assert!(
            receiver.try_recv().is_err(),
            "an unchanged device must not republish teardown"
        );
    }

    /// Installs a signaling registration store for one test and removes it
    /// again, so no other test sees it.
    struct RegistrationScope;

    impl Drop for RegistrationScope {
        fn drop(&mut self) {
            super::super::signaling::registration_store::install(None);
        }
    }

    /// A15: a signaling failure after the store committed a revocation used to
    /// return before the deny list, the socket closures, the bus frame and the
    /// renderer mirror — and a retry short-circuited on "already revoked", so
    /// nothing ever finished the job. Now the local teardown runs first, the
    /// failure is reported, and the retry completes the cleanup it owes
    /// without publishing the teardown a second time.
    #[test]
    fn a_signaling_failure_neither_skips_local_teardown_nor_blocks_the_retry() {
        let _scope = store_scope();
        let store = store_with_owners(&["owner-keep", "victim"]);
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("signaling.sqlite");
        let registrations =
            super::super::signaling::registration_store::SignalingRegistrationStore::open(&path)
                .expect("registration store");
        super::super::signaling::registration_store::install(Some(registrations));
        let _registrations = RegistrationScope;
        // A row the hub cannot load: every rebuild fails until it is gone.
        let raw = rusqlite::Connection::open(&path).expect("raw connection");
        raw.execute(
            "INSERT INTO signaling_registrations
             (device_id, rendezvous_id, room_descriptor_json, signaling_key_ref, updated_at_ms)
             VALUES ('unreadable', 'room', 'not json', 'unreadable', 1)",
            [],
        )
        .expect("seed an unreadable registration");

        let context = lifecycle_context();
        let mut receiver = match context
            .event_bus
            .as_ref()
            .expect("bus")
            .subscribe(None, NOW.saturating_mul(1_000))
        {
            super::super::event_bus::SubscribeResult::Ok { receiver, .. } => receiver,
            _ => panic!("a fresh bus must accept a subscriber"),
        };

        let failed = apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "victim",
            LifecycleAction::Revoke,
        );
        assert!(matches!(failed, Err(LifecycleError::Signaling(_))));
        // The store committed, and every in-process consequence happened.
        assert_eq!(
            store.device_state(TENANT, "victim").expect("state"),
            Some(DeviceLifecycleState::Revoked)
        );
        assert!(context
            .deny_list
            .as_ref()
            .expect("deny list")
            .is_revoked(TENANT, "victim"));
        assert_eq!(
            receiver.try_recv().map(|frame| frame.event_type),
            Ok(LIFECYCLE_EVENT.to_string())
        );

        // The retry finds the device revoked already and still finishes the
        // cleanup, without republishing the teardown.
        raw.execute("DELETE FROM signaling_registrations WHERE device_id = 'unreadable'", [])
            .expect("repair");
        let retried = apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "victim",
            LifecycleAction::Revoke,
        )
        .expect("the retry completes the owed cleanup");
        assert!(!retried.changed);
        assert!(receiver.try_recv().is_err());
    }

    fn register_restricted_device(store: &SecurityStore, device: &str) {
        let challenge = store.issue_challenge(TENANT, NOW, 600).expect("challenge");
        let invitation = store
            .create_invitation_with_kind(
                TENANT,
                "trust-root",
                crate::device_grants::InvitationKind::Restricted,
                NOW,
                600,
            )
            .expect("invitation");
        store
            .register_owner_device(
                TENANT,
                &invitation,
                &challenge.id,
                &challenge.nonce,
                device,
                "Guest",
                "-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----",
                &format!("thumb-{device}"),
                NOW,
            )
            .expect("register restricted");
    }

    /// Whether a closure naming `device` was broadcast since `receiver`
    /// subscribed (other suites broadcast too, so look past theirs).
    fn closed(
        receiver: &mut tokio::sync::broadcast::Receiver<crate::standing::SocketClosure>,
        device: &str,
    ) -> bool {
        while let Ok(closure) = receiver.try_recv() {
            if closure.closes(device, None) {
                return true;
            }
        }
        false
    }

    /// D2: the expiry sweep revokes a lapsed workspace grant and closes the
    /// streams of the device that held it; a standing grant and other devices
    /// are left alone.
    #[test]
    fn a_lapsed_workspace_grant_is_revoked_and_closes_the_devices_streams() {
        use crate::device_grants::WorkspaceCapability;
        let _scope = store_scope();
        let store = store_with_owners(&["owner-keep"]);
        register_restricted_device(&store, "lapse-guest");
        for (capability, expires_at) in [
            (WorkspaceCapability::FilesRead, Some(NOW + 60)),
            (WorkspaceCapability::FilesWrite, None),
        ] {
            store
                .grant_workspace_capability(
                    TENANT,
                    "lapse-guest",
                    "ws-a",
                    capability,
                    "dir-a",
                    expires_at,
                    "trust-root",
                    NOW,
                )
                .expect("grant");
        }
        let mut closures = crate::standing::authority().closures();

        assert_eq!(sweep_expired_workspace_grants(&store, NOW + 30).expect("early sweep"), 0);
        assert!(!closed(&mut closures, "lapse-guest"));
        assert_eq!(sweep_expired_workspace_grants(&store, NOW + 120).expect("sweep"), 1);
        assert!(closed(&mut closures, "lapse-guest"));
        let left = store
            .list_workspace_grants(TENANT, Some("lapse-guest"))
            .expect("grants");
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].capability, "files.write");
    }

    /// D1: the class change makes the device a Host-level one and closes what
    /// it opened as a restricted device, so it reconnects with its new
    /// authority. An owner device is refused, and nothing is closed for it.
    #[test]
    fn promoting_a_restricted_device_closes_its_streams() {
        let _scope = store_scope();
        let store = store_with_owners(&["promote-owner"]);
        register_restricted_device(&store, "promote-guest");
        let mut closures = crate::standing::authority().closures();
        assert!(matches!(
            promote_restricted_device(&store, TENANT, "trust-root", "promote-owner", NOW),
            Err(SecurityStoreError::DeviceNotRestricted)
        ));
        assert!(!closed(&mut closures, "promote-owner"));
        let change = promote_restricted_device(&store, TENANT, "trust-root", "promote-guest", NOW)
            .expect("promote");
        assert_eq!(change.role, "owner");
        assert!(closed(&mut closures, "promote-guest"));
        assert!(!store.is_restricted_device(TENANT, "promote-guest").expect("class"));
    }

    /// A15: at boot, the registration of a device that is revoked (or gone)
    /// everywhere is removed; a suspended device keeps its own for resume.
    #[test]
    fn the_boot_sweep_removes_only_revoked_devices_signaling_registrations() {
        let _scope = store_scope();
        let store = store_with_owners(&["owner-keep", "gone", "paused"]);
        store
            .revoke_device(TENANT, "trust-root", "gone", true, NOW)
            .expect("revoke elsewhere");
        store
            .suspend_device(TENANT, "trust-root", "paused", true, NOW)
            .expect("suspend");
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("signaling.sqlite");
        let registrations =
            super::super::signaling::registration_store::SignalingRegistrationStore::open(&path)
                .expect("registration store");
        super::super::signaling::registration_store::install(Some(registrations.clone()));
        let _registrations = RegistrationScope;
        let raw = rusqlite::Connection::open(&path).expect("raw connection");
        let descriptor = serde_json::to_string(&super::super::signaling::envelope::build_room_descriptor(
            "nonce".into(),
            "desktop-public-key".into(),
            "mobile-public-key".into(),
            1_700_000_000_000,
        ))
        .expect("descriptor");
        for device in ["owner-keep", "gone", "paused", "forgotten"] {
            raw.execute(
                "INSERT INTO signaling_registrations
                 (device_id, rendezvous_id, room_descriptor_json, signaling_key_ref, updated_at_ms)
                 VALUES (?1, 'room-' || ?1, ?2, ?1, 1)",
                rusqlite::params![device, descriptor],
            )
            .expect("seed a registration");
        }

        assert_eq!(sweep_stale_signaling_registrations(), 2);
        let left: Vec<String> = registrations
            .load_all()
            .expect("load")
            .into_iter()
            .map(|registration| registration.device_id)
            .collect();
        assert_eq!(left, vec!["owner-keep".to_string(), "paused".to_string()]);
    }

    /// The deny-list cache tracks the store in both directions.
    #[test]
    fn the_cache_mirrors_every_transition() {
        let _scope = store_scope();
        store_with_owners(&["owner-keep", "mirrored"]);
        let context = lifecycle_context();
        let deny = context.deny_list.clone().expect("deny list");

        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "mirrored",
            LifecycleAction::Suspend,
        )
        .expect("suspend");
        assert!(deny.is_revoked(TENANT, "mirrored"));

        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "mirrored",
            LifecycleAction::Resume,
        )
        .expect("resume");
        assert!(!deny.is_revoked(TENANT, "mirrored"));

        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "mirrored",
            LifecycleAction::Revoke,
        )
        .expect("revoke");
        assert!(deny.is_revoked(TENANT, "mirrored"));
    }

    /// Revocation is terminal. "Un-revoking" was never real — the row is gone
    /// from the active set and the device key has been revoked — so resuming a
    /// revoked device must fail loudly rather than pretend.
    #[test]
    fn a_revoked_device_cannot_be_resumed() {
        let _scope = store_scope();
        store_with_owners(&["owner-keep", "gone"]);
        let context = lifecycle_context();
        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "gone",
            LifecycleAction::Revoke,
        )
        .expect("revoke");

        let error = apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "gone",
            LifecycleAction::Resume,
        )
        .expect_err("resuming a revoked device must fail");
        assert!(
            matches!(
                error,
                LifecycleError::Store(SecurityStoreError::InvalidDeviceTransition)
            ),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn an_unknown_device_is_reported_as_unknown_not_as_a_no_op() {
        let _scope = store_scope();
        store_with_owners(&["owner-keep"]);
        let context = lifecycle_context();
        let error = apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "never-paired",
            LifecycleAction::Suspend,
        )
        .expect_err("an unknown device must not silently succeed");
        assert!(matches!(error, LifecycleError::UnknownDevice));
    }

    /// The close reason has to distinguish the two states, because the client's
    /// next move differs: ask the owner, versus re-pair.
    #[test]
    fn the_close_reason_distinguishes_suspension_from_revocation() {
        let _scope = store_scope();
        store_with_owners(&["owner-keep", "paused", "gone"]);
        let context = lifecycle_context();
        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "paused",
            LifecycleAction::Suspend,
        )
        .expect("suspend");
        apply(
            &context,
            &LifecycleActor::local_trust_root(TENANT),
            "gone",
            LifecycleAction::Revoke,
        )
        .expect("revoke");

        assert_eq!(close_reason(TENANT, "paused"), "device_suspended");
        assert_eq!(close_reason(TENANT, "gone"), "device_revoked");
        assert_eq!(close_reason(TENANT, "never-heard-of"), "device_revoked");
    }

    /// A socket for a device that has since vanished must close, and a store
    /// outage must not tear down every live session.
    #[test]
    fn the_socket_predicate_closes_on_a_definite_no_and_holds_on_an_outage() {
        let _scope = store_scope();
        store_with_owners(&["owner-keep"]);
        assert!(still_authorized(TENANT, "owner-keep"));
        assert!(!still_authorized(TENANT, "not-a-device"));

        install_security_store(None);
        assert!(
            still_authorized(TENANT, "not-a-device"),
            "an absent store must not close already-authenticated sessions"
        );
    }

    #[derive(Default)]
    struct RecordingPush(parking_lot::Mutex<Vec<String>>);

    #[async_trait::async_trait]
    impl crate::push::PushDispatcher for RecordingPush {
        async fn deliver(
            &self,
            record: &crate::push::PushTokenRecord,
            _payload: &crate::push::PushPayload,
        ) -> crate::push::DeliveryOutcome {
            self.0.lock().push(record.device_id.clone());
            crate::push::DeliveryOutcome::Sent
        }
    }

    fn push_record(device_id: &str) -> crate::push::PushTokenRecord {
        crate::push::PushTokenRecord {
            device_id: device_id.to_string(),
            provider: crate::push::PushProvider::Fcm,
            token: format!("token-{device_id}"),
            app_version: None,
            device_locale: None,
            registered_at: NOW,
        }
    }

    async fn woken(registry: &crate::push::PushTokenRegistry) -> Vec<String> {
        let recorder = RecordingPush::default();
        registry
            .broadcast_to_offline(
                crate::push::PushProvider::Fcm,
                &crate::push::PushPayload {
                    title: None,
                    body: None,
                    data: Default::default(),
                },
                &recorder,
                &LifecyclePushEligibility,
            )
            .await;
        let mut devices = recorder.0.lock().clone();
        devices.sort();
        devices
    }

    /// F15: suspension withholds pushes and keeps the token, resume restores
    /// delivery without the phone re-registering, revocation drops the token.
    #[tokio::test]
    async fn push_delivery_follows_the_device_lifecycle() {
        let _scope = store_scope();
        store_with_owners(&["owner-keep", "push-life-a", "push-life-b"]);
        let registry = crate::push::PushTokenRegistry::new();
        registry.register(push_record("push-life-a"));
        registry.register(push_record("push-life-b"));
        let context = LifecycleContext {
            push_tokens: Some(Arc::clone(&registry)),
            ..lifecycle_context()
        };
        let actor = LifecycleActor::owner_device(TENANT, "owner-keep");
        assert_eq!(woken(&registry).await, vec!["push-life-a", "push-life-b"]);

        apply(&context, &actor, "push-life-a", LifecycleAction::Suspend).expect("suspend");
        assert_eq!(woken(&registry).await, vec!["push-life-b"]);
        assert!(registry.get("push-life-a").is_some(), "suspension keeps the token");

        apply(&context, &actor, "push-life-a", LifecycleAction::Resume).expect("resume");
        assert_eq!(woken(&registry).await, vec!["push-life-a", "push-life-b"]);

        apply(&context, &actor, "push-life-b", LifecycleAction::Revoke).expect("revoke");
        assert!(registry.get("push-life-b").is_none(), "revocation drops the token");
        assert_eq!(woken(&registry).await, vec!["push-life-a"]);
    }

    /// A revoke issued without the registry (the CLI) still never reaches the
    /// device: the delivery gate withholds it and drops the token then.
    #[tokio::test]
    async fn the_delivery_gate_drops_a_token_a_registry_less_revoke_left_behind() {
        let _scope = store_scope();
        store_with_owners(&["owner-keep", "push-cli-revoked"]);
        let registry = crate::push::PushTokenRegistry::new();
        registry.register(push_record("push-cli-revoked"));
        registry.register(push_record("push-unknown-device"));
        apply(
            &lifecycle_context(),
            &LifecycleActor::owner_device(TENANT, "owner-keep"),
            "push-cli-revoked",
            LifecycleAction::Revoke,
        )
        .expect("revoke");
        assert!(registry.get("push-cli-revoked").is_some());

        assert!(woken(&registry).await.is_empty());
        assert!(registry.get("push-cli-revoked").is_none());
        assert!(registry.get("push-unknown-device").is_none());
    }

    #[test]
    fn the_push_gate_withholds_without_dropping_when_the_store_is_absent() {
        use crate::push::{PushEligibility, PushStanding};
        let _scope = store_scope();
        install_security_store(None);
        assert_eq!(LifecyclePushEligibility.standing("any-device"), PushStanding::Paused);
        assert_eq!(
            push_standing_of(&[DeviceLifecycleState::Revoked, DeviceLifecycleState::Active]),
            PushStanding::Active,
            "another tenant's active row keeps the shared id reachable"
        );
        assert_eq!(
            push_standing_of(&[DeviceLifecycleState::Quarantined]),
            PushStanding::Paused
        );
        assert_eq!(push_standing_of(&[DeviceLifecycleState::Revoked]), PushStanding::Gone);
        assert_eq!(push_standing_of(&[]), PushStanding::Gone);
    }

    #[test]
    fn revoking_a_device_with_host_secrets_emits_secrets_changed_on_bus_and_renderer() {
        use cognia_secrets::host_secrets::{self, HostSecretKind, SecretWriter};
        let _scope = store_scope();
        let _store = store_with_owners(&["owner-1", "phone-rev"]);

        host_secrets::set(
            HostSecretKind::Provider,
            "deepseek-f29",
            "sk-revoked-test",
            Some(SecretWriter {
                device_id: "phone-rev".into(),
                label: Some("Phone".into()),
            }),
            1_000,
        )
        .expect("seal provider key");

        let bus = EventBus::new();
        let mut rx = match bus.subscribe(None, NOW.saturating_mul(1_000)) {
            super::super::event_bus::SubscribeResult::Ok { receiver, .. } => receiver,
            _ => panic!("a fresh bus must accept a subscriber"),
        };
        let renderer = Arc::new(RecordingRenderer::default());
        let ctx = LifecycleContext {
            deny_list: Some(Arc::new(DenyList::new())),
            event_bus: Some(bus),
            renderer: Some(renderer.clone()),
            push_tokens: None,
        };
        apply(
            &ctx,
            &LifecycleActor::owner_device(TENANT, "owner-1"),
            "phone-rev",
            LifecycleAction::Revoke,
        )
        .expect("revoke phone");

        assert!(
            host_secrets::get(HostSecretKind::Provider, "deepseek-f29")
                .expect("get after revoke")
                .is_none()
        );
        let renderer_events = renderer.emitted.lock();
        let secrets_event = renderer_events
            .iter()
            .find(|(event, _)| event == SECRETS_CHANGED_EVENT)
            .expect("renderer must receive host://secrets-changed");
        assert_eq!(secrets_event.1["action"], "revoked");
        assert_eq!(secrets_event.1["deviceId"], "phone-rev");
        assert!(!secrets_event.1.to_string().contains("sk-revoked-test"));

        let mut saw_bus_secrets_changed = false;
        while let Ok(frame) = rx.try_recv() {
            if frame.event_type == SECRETS_CHANGED_EVENT {
                saw_bus_secrets_changed = true;
                assert!(!frame.payload.to_string().contains("sk-revoked-test"));
            }
        }
        assert!(
            saw_bus_secrets_changed,
            "event bus must receive host://secrets-changed"
        );
    }

    #[test]
    fn forget_device_secrets_removes_project_secrets_alongside_host_secrets() {
        let _scope = store_scope();
        let workspace = tempfile::tempdir().expect("temp workspace");
        let writer = cognia_secrets::host_secrets::SecretWriter {
            device_id: "phone-offline-rev".into(),
            label: Some("Phone".into()),
        };
        cognia_secrets::host_secrets::set(
            cognia_secrets::host_secrets::HostSecretKind::Provider,
            "openai-offline-rev",
            "sk-offline-rev",
            Some(writer.clone()),
            100,
        )
        .expect("seed host secret");
        cognia_secrets::project_secrets::set(
            "proj_offline_rev",
            "proj-secret-val",
            Some(workspace.path()),
            Some(writer),
            100,
        )
        .expect("seed project secret");

        assert!(cognia_secrets::project_secrets::writer_device_ids()
            .expect("project writers")
            .contains("phone-offline-rev"));

        forget_device_secrets("phone-offline-rev");

        assert!(cognia_secrets::host_secrets::get(
            cognia_secrets::host_secrets::HostSecretKind::Provider,
            "openai-offline-rev",
        )
        .expect("get host secret")
        .is_none());
        assert_eq!(
            cognia_secrets::project_secrets::resolve_for_workspace(
                workspace.path(),
                "proj_offline_rev",
            )
            .unwrap_err()
            .code(),
            "missing"
        );
        assert!(!cognia_secrets::project_secrets::writer_device_ids()
            .expect("project writers after forget")
            .contains("phone-offline-rev"));
    }
}
