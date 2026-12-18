//! Per-action authorization for private member resources (ADR-0272 §3.2 / W2).
//!
//! Organization roles (`owner`, `admin`) NEVER imply private content read,
//! input, credential use, backup read, or silent takeover. Governance actions
//! (`quota.read`, `quota.write`, `compute.pause`, `compute.reclaim`) operate
//! exclusively over minimal random-ref projections.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

/// Every distinct action on a member's private run, workspace partition, or cloud desktop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum PrivateAction {
    #[serde(rename = "private.content.read")]
    ReadPrivateContent,
    #[serde(rename = "private.run.input")]
    AppendInput,
    #[serde(rename = "private.run.stop")]
    StopRun,
    #[serde(rename = "private.run.retry_collab")]
    RetryCollabRun,
    #[serde(rename = "private.run.approve")]
    ApproveAction,
    #[serde(rename = "private.result.export")]
    ExportResult,
    #[serde(rename = "desktop.screen.observe")]
    ScreenObserve,
    #[serde(rename = "desktop.screen.input")]
    ScreenInput,
    #[serde(rename = "desktop.clipboard.write")]
    ClipboardWrite,
    #[serde(rename = "desktop.clipboard.read")]
    ClipboardRead,
    #[serde(rename = "desktop.file.upload")]
    FileUpload,
    #[serde(rename = "desktop.file.download")]
    FileDownload,
    #[serde(rename = "desktop.screen.record")]
    RecordScreen,
    #[serde(rename = "grant.issue")]
    IssueGrant,
    #[serde(rename = "grant.revoke")]
    RevokeGrant,
    #[serde(rename = "credential.use")]
    UseCredential,
    #[serde(rename = "quota.read")]
    QuotaRead,
    #[serde(rename = "quota.write")]
    QuotaWrite,
    #[serde(rename = "compute.pause")]
    ComputePause,
    #[serde(rename = "compute.reclaim")]
    ComputeReclaim,
    #[serde(rename = "data.purge")]
    DataPurge,
    #[serde(rename = "backup.restore")]
    RestoreBackup,
    #[serde(rename = "provider.credential.manage")]
    ManageProviderCredential,
}

impl PrivateAction {
    /// Governance actions granted to organization admins/owners on private resources.
    pub const GOVERNANCE_ONLY: [Self; 4] = [
        Self::QuotaRead,
        Self::QuotaWrite,
        Self::ComputePause,
        Self::ComputeReclaim,
    ];

    /// Whether an owner may delegate this action via an explicit short-lived ResourceGrant.
    pub fn is_grantable_to_recipient(self) -> bool {
        matches!(
            self,
            Self::ReadPrivateContent
                | Self::StopRun
                | Self::RetryCollabRun
                | Self::ExportResult
                | Self::ScreenObserve
                | Self::ScreenInput
                | Self::ClipboardWrite
                | Self::ClipboardRead
                | Self::FileUpload
                | Self::FileDownload
        )
    }
}

/// Target desktop kind for screen/input checks (ADR-0272 §7.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DesktopTargetKind {
    /// Member's private logged-in cloud desktop: third-party input is forbidden in v1.
    PrivateMemberDesktop,
    /// Clean assistance guest stripped of private files & login state.
    IsolatedAssistanceGuest,
}

/// Short-lived explicit grant issued by a resource owner (ADR-0272 §3.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplicitResourceGrant {
    pub grant_id: String,
    pub org_id: String,
    pub issuer_user_id: String,
    pub recipient_user_id: String,
    pub recipient_device_id: String,
    pub resource_id: String,
    pub resource_generation: u64,
    pub actions: BTreeSet<PrivateAction>,
    pub not_after_ms: i64,
    pub recipient_confirmed: bool,
    pub revoked: bool,
    pub owner_online_consent: bool,
}

/// Caller's verified relationship to the target private resource.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrivateResourceCaller<'a> {
    ResourceOwner {
        device_within_scope: bool,
    },
    SameOrgMember,
    OrgAdminDefault,
    OrgOwnerNotResourceOwner,
    ExplicitGrantee {
        grant: &'a ExplicitResourceGrant,
        caller_org_id: &'a str,
        caller_user_id: &'a str,
        caller_device_id: &'a str,
        target_resource_id: &'a str,
        target_generation: u64,
        desktop_kind: Option<DesktopTargetKind>,
        now_ms: i64,
    },
    CleanupPrincipal {
        signed_target_matches: bool,
        independent_disposal_approved: bool,
    },
}

/// Explicit denial reasons for audit logs (ADR-0272 §8.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrivateAuthDenial {
    ScreenRecordingDisabledV1,
    DeviceOutOfScope,
    PrivateResourceForbidden,
    AdminContentAccessForbidden,
    GrantRevoked,
    GrantExpired,
    GrantNotConfirmedByRecipient,
    GrantScopeMismatch,
    GrantActionNotIncluded,
    GrantActionNotDelegatable,
    AssistanceInputRequiresIsolatedGuest,
    AssistanceInputRequiresObserveAndConsent,
    CleanupTargetUnverified,
    DisposalFlowRequired,
    PlatformOpsOnly,
}

/// Evaluate the intersection of actor, resource ownership/grant, device scope,
/// generation binding, and v1 safety ceilings (ADR-0272 §3.2).
pub fn authorize_private_action(
    caller: &PrivateResourceCaller<'_>,
    action: PrivateAction,
) -> Result<(), PrivateAuthDenial> {
    // Product-level recording is disabled in v1 for every actor.
    if action == PrivateAction::RecordScreen {
        return Err(PrivateAuthDenial::ScreenRecordingDisabledV1);
    }

    match caller {
        PrivateResourceCaller::ResourceOwner {
            device_within_scope,
        } => {
            if !device_within_scope {
                return Err(PrivateAuthDenial::DeviceOutOfScope);
            }
            match action {
                PrivateAction::QuotaWrite
                | PrivateAction::ManageProviderCredential
                | PrivateAction::RestoreBackup
                | PrivateAction::DataPurge => Err(PrivateAuthDenial::PlatformOpsOnly),
                _ => Ok(()),
            }
        }
        PrivateResourceCaller::SameOrgMember => Err(PrivateAuthDenial::PrivateResourceForbidden),
        PrivateResourceCaller::OrgAdminDefault
        | PrivateResourceCaller::OrgOwnerNotResourceOwner => {
            if PrivateAction::GOVERNANCE_ONLY.contains(&action) {
                Ok(())
            } else {
                Err(PrivateAuthDenial::AdminContentAccessForbidden)
            }
        }
        PrivateResourceCaller::ExplicitGrantee {
            grant,
            caller_org_id,
            caller_user_id,
            caller_device_id,
            target_resource_id,
            target_generation,
            desktop_kind,
            now_ms,
        } => {
            if !action.is_grantable_to_recipient() {
                return Err(PrivateAuthDenial::GrantActionNotDelegatable);
            }
            if grant.revoked {
                return Err(PrivateAuthDenial::GrantRevoked);
            }
            if *now_ms >= grant.not_after_ms {
                return Err(PrivateAuthDenial::GrantExpired);
            }
            if !grant.recipient_confirmed {
                return Err(PrivateAuthDenial::GrantNotConfirmedByRecipient);
            }
            if grant.org_id != *caller_org_id
                || grant.recipient_user_id != *caller_user_id
                || grant.recipient_device_id != *caller_device_id
                || grant.resource_id != *target_resource_id
                || grant.resource_generation != *target_generation
            {
                return Err(PrivateAuthDenial::GrantScopeMismatch);
            }
            if !grant.actions.contains(&action) {
                return Err(PrivateAuthDenial::GrantActionNotIncluded);
            }
            if action == PrivateAction::ScreenInput {
                if !grant.actions.contains(&PrivateAction::ScreenObserve)
                    || !grant.owner_online_consent
                {
                    return Err(PrivateAuthDenial::AssistanceInputRequiresObserveAndConsent);
                }
                if *desktop_kind != Some(DesktopTargetKind::IsolatedAssistanceGuest) {
                    return Err(PrivateAuthDenial::AssistanceInputRequiresIsolatedGuest);
                }
            }
            Ok(())
        }
        PrivateResourceCaller::CleanupPrincipal {
            signed_target_matches,
            independent_disposal_approved,
        } => {
            if !signed_target_matches {
                return Err(PrivateAuthDenial::CleanupTargetUnverified);
            }
            match action {
                PrivateAction::StopRun | PrivateAction::ComputeReclaim => Ok(()),
                PrivateAction::DataPurge => {
                    if *independent_disposal_approved {
                        Ok(())
                    } else {
                        Err(PrivateAuthDenial::DisposalFlowRequired)
                    }
                }
                _ => Err(PrivateAuthDenial::PrivateResourceForbidden),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn sample_grant(actions: &[PrivateAction]) -> ExplicitResourceGrant {
        ExplicitResourceGrant {
            grant_id: "gr_1".into(),
            org_id: "org_acme".into(),
            issuer_user_id: "usr_a".into(),
            recipient_user_id: "usr_b".into(),
            recipient_device_id: "dev_b".into(),
            resource_id: "res_91f0a2c8".into(),
            resource_generation: 3,
            actions: actions.iter().copied().collect(),
            not_after_ms: 10_000,
            recipient_confirmed: true,
            revoked: false,
            owner_online_consent: true,
        }
    }

    #[test]
    fn org_admin_and_non_owner_org_owner_receive_governance_only_never_private_content() {
        let contract: Value =
            serde_json::from_str(include_str!("../../../protocol/collab-capabilities-v2.json"))
                .unwrap();
        let expected_admin: BTreeSet<PrivateAction> =
            serde_json::from_value(contract["rolePrivateMatrix"]["org_admin_default"].clone())
                .unwrap();
        assert_eq!(
            expected_admin,
            PrivateAction::GOVERNANCE_ONLY.into_iter().collect()
        );

        for caller in [
            PrivateResourceCaller::OrgAdminDefault,
            PrivateResourceCaller::OrgOwnerNotResourceOwner,
        ] {
            for action in PrivateAction::GOVERNANCE_ONLY {
                assert_eq!(authorize_private_action(&caller, action), Ok(()));
            }
            for forbidden in [
                PrivateAction::ReadPrivateContent,
                PrivateAction::AppendInput,
                PrivateAction::ApproveAction,
                PrivateAction::ScreenObserve,
                PrivateAction::ScreenInput,
                PrivateAction::IssueGrant,
                PrivateAction::UseCredential,
                PrivateAction::DataPurge,
                PrivateAction::RestoreBackup,
                PrivateAction::ManageProviderCredential,
            ] {
                assert_eq!(
                    authorize_private_action(&caller, forbidden),
                    Err(PrivateAuthDenial::AdminContentAccessForbidden),
                    "admin/owner must never hold {forbidden:?}"
                );
            }
        }
    }

    #[test]
    fn grantee_cannot_redelegate_use_credentials_record_or_input_private_desktop() {
        let grant = sample_grant(&[
            PrivateAction::ScreenObserve,
            PrivateAction::ScreenInput,
            PrivateAction::IssueGrant,
            PrivateAction::UseCredential,
        ]);
        let make_grantee = |desktop_kind, target_generation, now_ms| {
            PrivateResourceCaller::ExplicitGrantee {
                grant: &grant,
                caller_org_id: "org_acme",
                caller_user_id: "usr_b",
                caller_device_id: "dev_b",
                target_resource_id: "res_91f0a2c8",
                target_generation,
                desktop_kind: Some(desktop_kind),
                now_ms,
            }
        };
        let on_private = make_grantee(DesktopTargetKind::PrivateMemberDesktop, 3, 5_000);
        assert_eq!(
            authorize_private_action(&on_private, PrivateAction::ScreenObserve),
            Ok(())
        );
        assert_eq!(
            authorize_private_action(&on_private, PrivateAction::ScreenInput),
            Err(PrivateAuthDenial::AssistanceInputRequiresIsolatedGuest)
        );
        assert_eq!(
            authorize_private_action(&on_private, PrivateAction::IssueGrant),
            Err(PrivateAuthDenial::GrantActionNotDelegatable)
        );
        assert_eq!(
            authorize_private_action(&on_private, PrivateAction::UseCredential),
            Err(PrivateAuthDenial::GrantActionNotDelegatable)
        );
        assert_eq!(
            authorize_private_action(&on_private, PrivateAction::RecordScreen),
            Err(PrivateAuthDenial::ScreenRecordingDisabledV1)
        );

        // Input succeeds ONLY on IsolatedAssistanceGuest with observe + live owner consent
        let on_guest = make_grantee(DesktopTargetKind::IsolatedAssistanceGuest, 3, 5_000);
        assert_eq!(
            authorize_private_action(&on_guest, PrivateAction::ScreenInput),
            Ok(())
        );

        // Stale generation or expired or revoked grant fails immediately
        let wrong_gen = make_grantee(DesktopTargetKind::IsolatedAssistanceGuest, 4, 5_000);
        assert_eq!(
            authorize_private_action(&wrong_gen, PrivateAction::ScreenObserve),
            Err(PrivateAuthDenial::GrantScopeMismatch)
        );
        let expired = make_grantee(DesktopTargetKind::IsolatedAssistanceGuest, 3, 10_000);
        assert_eq!(
            authorize_private_action(&expired, PrivateAction::ScreenObserve),
            Err(PrivateAuthDenial::GrantExpired)
        );
        assert_eq!(json!(PrivateAction::ComputeReclaim), json!("compute.reclaim"));
    }

    #[test]
    fn cleanup_principal_only_stops_reclaims_or_disposes_with_approval() {
        let unapproved = PrivateResourceCaller::CleanupPrincipal {
            signed_target_matches: true,
            independent_disposal_approved: false,
        };
        assert_eq!(
            authorize_private_action(&unapproved, PrivateAction::StopRun),
            Ok(())
        );
        assert_eq!(
            authorize_private_action(&unapproved, PrivateAction::ComputeReclaim),
            Ok(())
        );
        assert_eq!(
            authorize_private_action(&unapproved, PrivateAction::DataPurge),
            Err(PrivateAuthDenial::DisposalFlowRequired)
        );
        assert_eq!(
            authorize_private_action(&unapproved, PrivateAction::ReadPrivateContent),
            Err(PrivateAuthDenial::PrivateResourceForbidden)
        );
    }
}
