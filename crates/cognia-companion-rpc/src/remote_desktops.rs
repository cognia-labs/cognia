//! Authenticated routing for the Host's remote desktop commands (ADR-0234
//! Phase 3). Caller identity comes from the authenticated envelope, never the
//! arguments.
//!
//! The execution core has already checked the manifest capability and, for
//! the `interactive` commands, the host admin lease. This layer adds what the
//! manifest cannot say:
//!
//! * agents never drive external machines: the `service` scope and devices
//!   enrolled as workers are refused;
//! * a session open is a control request unless it literally asks for `view`,
//!   and a control request needs a host admin lease like the other admin
//!   operations;
//! * the device becomes a [`Principal`](cognia_remote_desktop::session::Principal)
//!   whose admission (pairing, worker status, the mode's capability) every
//!   session re-reads once a second.

use cognia_companion::{admin_lease, ws_remote_desktop::device_principal};
use cognia_remote_desktop::{
    commands::{self, installed, requires_admin},
    error::RemoteDesktopError,
    session::SessionMode,
};
use serde_json::Value;

pub use cognia_remote_desktop::commands::COMMANDS;

/// ADR-0234 N1/N2: who may watch this desktop's local Docker sandboxes over
/// the `cognia-frames` stream. The local shell, or an OWNER device of the
/// account this Host is bound to: these sandboxes were local-only before, and
/// a member device of the same account does not see the owner's machines.
/// `Principal::admitted` separately requires that device to be active, not a
/// worker, and granted the view capability. This is a blocking store query;
/// callers run it off the async runtime.
pub fn sandbox_frame_admission(
) -> cognia_automation::cua_sandbox::frame_source::SandboxFrameAdmission {
    std::sync::Arc::new(|principal, _connection_id| {
        if cognia_companion::deployment::deployment_mode()
            == cognia_companion::deployment::DeploymentMode::MultiTenant
        {
            return false;
        }
        if principal.is_local() {
            return true;
        }
        let Some(device) = principal.id().strip_prefix("device:") else {
            return false;
        };
        let (Ok(host), Some(store)) = (
            cognia_companion::host_identity::current(),
            cognia_companion::security_store::security_store(),
        ) else {
            return false;
        };
        store
            .active_device_tenant(device)
            .ok()
            .flatten()
            .is_some_and(|tenant| {
                tenant == host.remote_tenant_id
                    && store.is_owner_device(&tenant, device).unwrap_or(false)
            })
    })
}

#[derive(Clone, Copy)]
pub struct Caller<'a> {
    pub device_id: &'a str,
    pub tenant_id: Option<&'a str>,
    pub scope: Option<&'a str>,
}

/// Lease checks, injectable so tests need no live admin lease table.
pub type LeaseCheck<'a> = &'a (dyn Fn(&str, &str, Option<&str>) -> bool + Send + Sync);
/// Device admission, injectable so tests need no pairing store.
pub type Admission<'a> = &'a (dyn Fn(&str, SessionMode) -> bool + Send + Sync);

/// Run one remote desktop command for a paired device.
pub async fn dispatch(
    name: &str,
    args: Value,
    caller: Caller<'_>,
) -> Result<Value, RemoteDesktopError> {
    let state = installed()?;
    let principal = device_principal(caller.tenant_id.map(str::to_owned), caller.device_id);
    if cognia_companion::deployment::deployment_mode()
        == cognia_companion::deployment::DeploymentMode::MultiTenant
    {
        return member_dispatch(&state, name, args, caller, &principal).await;
    }
    dispatch_with(
        &state,
        name,
        args,
        caller,
        &|device, operation, token| admin_lease::validate(device, operation, token).is_ok(),
        &|_, mode| principal.admitted(mode),
        principal.clone(),
    )
    .await
}

fn member_target<'a>(
    target: &'a str,
    binding: &str,
    takeover: bool,
) -> Result<&'a str, RemoteDesktopError> {
    target
        .strip_prefix("managed-desktop:")
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 128
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                && binding == "native"
                && !takeover
        })
        .ok_or_else(|| RemoteDesktopError::new("remote_desktop_member_binding_required"))
}

async fn member_dispatch(
    state: &commands::RemoteDesktopState,
    name: &str,
    args: Value,
    caller: Caller<'_>,
    principal: &cognia_remote_desktop::session::Principal,
) -> Result<Value, RemoteDesktopError> {
    use cognia_companion::ws_remote_desktop::{
        register_assistance_guard, remove_assistance_guard, validate_assistance_ws_attach,
        AssistanceBinding,
    };
    let denied = || RemoteDesktopError::new("remote_desktop_member_binding_required");
    if cognia_companion::jwt::is_service_scope(caller.scope) {
        return Err(denied());
    }
    let device = caller.device_id;
    let tenant = caller.tenant_id.ok_or_else(denied)?;
    let host = state.host()?;
    match name {
        "remote_desktop_session_open" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Open {
                target_id: String,
                binding_id: String,
                mode: SessionMode,
                #[serde(default)]
                takeover: bool,
            }
            let input: Open = serde_json::from_value(args).map_err(|_| denied())?;
            let target = member_target(&input.target_id, &input.binding_id, input.takeover)?;
            if !principal.admitted(input.mode) {
                return Err(denied());
            }
            let store = cognia_companion::security_store::security_store().ok_or_else(denied)?;
            let identity = store
                .active_oidc_device_person(tenant, device)
                .ok()
                .flatten()
                .ok_or_else(denied)?;
            let viewer = crate::managed_desktops::open_member_viewer(
                crate::managed_desktops::Caller {
                    device_id: device,
                    tenant_id: Some(tenant),
                    scope: caller.scope,
                    local: false,
                },
                target,
                input.mode,
                |id| host.close_session(principal, id),
            )
            .await
            .map_err(|e| {
                RemoteDesktopError::new(match e.code.as_str() {
                    "managed_desktop_member_disabled" => "managed_desktop_member_disabled",
                    "managed_desktop_member_provider_unqualified" => {
                        "managed_desktop_member_provider_unqualified"
                    }
                    // Why a paused desktop could not go on, for its own member.
                    "member_desktop_host_full" => "member_desktop_host_full",
                    "member_desktop_programs_closed" => "member_desktop_programs_closed",
                    "member_desktop_isolation_unavailable" => {
                        "member_desktop_isolation_unavailable"
                    }
                    _ => "remote_desktop_member_binding_required",
                })
            })?;
            let id = &viewer.opened.session_id;
            if identity.org_id.to_string() != viewer.recipient.org_id
                || identity.user_id.to_string() != viewer.recipient.user_id
            {
                host.close_session(principal, id);
                return Err(denied());
            }
            let binding = AssistanceBinding {
                guard: viewer.guard,
                tenant: tenant.into(),
                org: identity.org_id.to_string(),
                viewer: identity.user_id.to_string(),
                device: device.into(),
                mode: input.mode,
                expires: viewer.expires,
                live: viewer.live,
            };
            if !host.native_frame_session(principal, id).unwrap_or(false)
                || !principal.admitted(input.mode)
                || register_assistance_guard(id, binding).is_err()
                || validate_assistance_ws_attach(id, Some(tenant), device).is_err()
            {
                remove_assistance_guard(id, device);
                host.close_session(principal, id);
                return Err(denied());
            }
            serde_json::to_value(viewer.opened).map_err(|_| denied())
        }
        "remote_desktop_session_close" | "remote_desktop_session_renew" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Existing {
                session_id: String,
            }
            let input: Existing = serde_json::from_value(args).map_err(|_| denied())?;
            let id = &input.session_id;
            if name == "remote_desktop_session_close" {
                host.close_session(principal, id);
                remove_assistance_guard(id, device);
                return Ok(Value::Null);
            }
            validate_assistance_ws_attach(id, Some(tenant), device)
                .map_err(RemoteDesktopError::new)?;
            serde_json::to_value(host.renew_session(principal, id)?).map_err(|_| denied())
        }
        _ => Err(denied()),
    }
}

async fn dispatch_with(
    state: &commands::RemoteDesktopState,
    name: &str,
    mut args: Value,
    caller: Caller<'_>,
    lease_valid: LeaseCheck<'_>,
    admitted: Admission<'_>,
    principal: cognia_remote_desktop::session::Principal,
) -> Result<Value, RemoteDesktopError> {
    if !COMMANDS.contains(&name) {
        return Err(RemoteDesktopError::new("remote_desktop_unknown_command"));
    }
    if cognia_companion::jwt::is_service_scope(caller.scope) {
        return Err(RemoteDesktopError::new("remote_desktop_forbidden"));
    }
    let lease = args.as_object_mut().and_then(|object| {
        let lease = object
            .remove("adminLease")
            .or_else(|| object.remove("admin_lease"));
        lease.and_then(|value| value.as_str().map(str::to_owned))
    });
    let admin = requires_admin(name, &args);
    if !admitted(
        caller.device_id,
        if admin {
            SessionMode::Control
        } else {
            SessionMode::View
        },
    ) {
        return Err(RemoteDesktopError::new("remote_desktop_forbidden"));
    }
    if admin && !lease_valid(caller.device_id, name, lease.as_deref()) {
        return Err(RemoteDesktopError::new(
            "remote_desktop_admin_lease_required",
        ));
    }
    commands::dispatch(state, &principal, name, args).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use cognia_remote_desktop::{commands::RemoteDesktopState, session::Principal};
    use serde_json::json;
    use std::sync::Arc;

    #[test]
    fn member_binding_rejects_sandbox_external_and_unscoped_takeover() {
        assert_eq!(
            member_target("managed-desktop:alloc_123", "native", false).unwrap(),
            "alloc_123"
        );
        assert!(member_target("sandbox:mine", "native", false).is_err());
        assert!(member_target("external", "native", false).is_err());
        assert!(member_target("managed-desktop:alloc_123", "external", false).is_err());
        assert!(member_target("managed-desktop:alloc_123", "native", true).is_err());
    }

    #[test]
    fn sandbox_frames_admit_the_local_shell_and_owner_devices_of_the_bound_account() {
        use cognia_companion::security_store::{install_security_store, test_guard, SecurityStore};
        let _guard = test_guard();
        let store = SecurityStore::in_memory().unwrap();
        install_security_store(Some(store.clone()));
        let binding =
            cognia_companion::host_identity::bind_local_account("acct-sandbox", "digest-sandbox")
                .unwrap();
        let now = 1_700_000_000;
        let register = |tenant: &str, device: &str, role: &str| {
            let challenge = store.issue_challenge(tenant, now, 600).unwrap();
            store
                .register_oidc_device(
                    tenant,
                    "test-actor",
                    &cognia_companion::security_store::VerifiedDevicePerson {
                        user_id: "usr_sandbox_test".to_string().try_into().unwrap(),
                        org_id: "org_sandbox_test".to_string().try_into().unwrap(),
                    },
                    &challenge.id,
                    &challenge.nonce,
                    device,
                    "Test device",
                    "-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----",
                    &format!("thumb-{device}"),
                    role,
                    now,
                )
                .unwrap();
        };
        register(&binding.remote_tenant_id, "own-phone", "owner");
        register(&binding.remote_tenant_id, "member-phone", "member");
        register("other-tenant", "foreign-phone", "owner");
        let admit = sandbox_frame_admission();
        let device = |id: &str| Principal::device(id, Arc::new(|_| true));
        assert!(admit(&Principal::local(), "conn"));
        assert!(admit(&device("own-phone"), "conn"));
        assert!(!admit(&device("member-phone"), "conn"));
        assert!(!admit(&device("foreign-phone"), "conn"));
        assert!(!admit(&device("unpaired"), "conn"));
        cognia_companion::host_identity::unbind_local_account();
        install_security_store(None);
    }

    fn device() -> Caller<'static> {
        Caller {
            device_id: "phone",
            tenant_id: Some("tenant"),
            scope: Some("device"),
        }
    }

    fn principal() -> Principal {
        Principal::device("phone", Arc::new(|_| true))
    }

    async fn run(
        state: &RemoteDesktopState,
        name: &str,
        args: Value,
        caller: Caller<'_>,
        lease_ok: bool,
        admitted: Admission<'_>,
    ) -> Result<Value, &'static str> {
        dispatch_with(
            state,
            name,
            args,
            caller,
            &|_, _, _| lease_ok,
            admitted,
            principal(),
        )
        .await
        .map_err(|error| error.code)
    }

    #[tokio::test]
    async fn agents_never_reach_remote_desktops() {
        let dir = tempfile::tempdir().unwrap();
        let state = RemoteDesktopState::open(dir.path());
        let service = Caller {
            scope: Some("service"),
            ..device()
        };
        assert_eq!(
            run(
                &state,
                "remote_desktop_target_list",
                json!({}),
                service,
                true,
                &|_, _| true
            )
            .await,
            Err("remote_desktop_forbidden")
        );
        // A worker device fails admission whatever it asks for.
        assert_eq!(
            run(
                &state,
                "remote_desktop_target_list",
                json!({}),
                device(),
                true,
                &|_, _| false
            )
            .await,
            Err("remote_desktop_forbidden")
        );
    }

    #[tokio::test]
    async fn viewing_is_the_baseline_and_control_needs_the_admin_grant_and_lease() {
        let dir = tempfile::tempdir().unwrap();
        let state = RemoteDesktopState::open(dir.path());
        let observer: Admission = &|_, mode| mode == SessionMode::View;
        assert_eq!(
            run(
                &state,
                "remote_desktop_target_list",
                json!({}),
                device(),
                false,
                observer
            )
            .await,
            Ok(json!({"items": []}))
        );
        // A control open asks for the admin grant before anything else.
        assert_eq!(
            run(
                &state,
                "remote_desktop_session_open",
                json!({"targetId": "t", "bindingId": "b", "mode": "control"}),
                device(),
                true,
                observer
            )
            .await,
            Err("remote_desktop_forbidden")
        );
        // With the grant but without a lease it is refused by name.
        assert_eq!(
            run(
                &state,
                "remote_desktop_session_open",
                json!({"targetId": "t", "bindingId": "b", "mode": "control", "adminLease": "stale"}),
                device(),
                false,
                &|_, _| true
            )
            .await,
            Err("remote_desktop_admin_lease_required")
        );
        // A view open needs neither, and reaches the Host.
        assert_eq!(
            run(
                &state,
                "remote_desktop_session_open",
                json!({"targetId": "t", "bindingId": "b", "mode": "view"}),
                device(),
                false,
                observer
            )
            .await,
            Err("remote_desktop_binding_not_found")
        );
        assert_eq!(
            run(
                &state,
                "remote_desktop_target_delete",
                json!({"targetId": "t"}),
                device(),
                false,
                &|_, _| true
            )
            .await,
            Err("remote_desktop_admin_lease_required")
        );
    }

    #[tokio::test]
    async fn launching_a_console_or_app_needs_the_admin_grant_and_lease() {
        let dir = tempfile::tempdir().unwrap();
        let state = RemoteDesktopState::open(dir.path());
        let args = json!({"targetId": "t", "bindingId": "b"});
        let observer: Admission = &|_, mode| mode == SessionMode::View;
        assert_eq!(
            run(
                &state,
                "remote_desktop_binding_launch",
                args.clone(),
                device(),
                true,
                observer
            )
            .await,
            Err("remote_desktop_forbidden")
        );
        assert_eq!(
            run(
                &state,
                "remote_desktop_binding_launch",
                args.clone(),
                device(),
                false,
                &|_, _| true
            )
            .await,
            Err("remote_desktop_admin_lease_required")
        );
        assert_eq!(
            run(
                &state,
                "remote_desktop_binding_launch",
                json!({"targetId": "t", "bindingId": "b", "adminLease": "lease"}),
                device(),
                true,
                &|_, _| true
            )
            .await,
            Err("remote_desktop_binding_not_found")
        );
    }

    #[tokio::test]
    async fn the_lease_is_stripped_before_the_typed_arguments_are_read() {
        let dir = tempfile::tempdir().unwrap();
        let state = RemoteDesktopState::open(dir.path());
        let seen = std::sync::Mutex::new(None);
        let result = dispatch_with(
            &state,
            "remote_desktop_target_delete",
            json!({"targetId": "missing", "adminLease": "lease-1"}),
            device(),
            &|device, operation, token| {
                *seen.lock().unwrap() = Some((
                    device.to_owned(),
                    operation.to_owned(),
                    token.map(str::to_owned),
                ));
                true
            },
            &|_, _| true,
            principal(),
        )
        .await;
        // Deleting a missing target is a no-op; the lease never reached the DTO.
        assert_eq!(result.unwrap(), Value::Null);
        assert_eq!(
            seen.lock().unwrap().clone(),
            Some((
                "phone".to_owned(),
                "remote_desktop_target_delete".to_owned(),
                Some("lease-1".to_owned())
            ))
        );
        assert_eq!(
            run(
                &state,
                "remote_desktop_secret_read",
                json!({}),
                device(),
                true,
                &|_, _| true
            )
            .await,
            Err("remote_desktop_unknown_command")
        );
    }
}
