//! The request authorization chain — ADR-0149 §8.
//!
//! Decision 11 of ADR-0149 says a new service adopts the grant pattern
//! `cognia-services/services/diagnostic-server` proved rather than inventing another one. This
//! is that chain, with the one thing that service could not have: a person.
//!
//! ```text
//!   bearer grant  →  GrantClaims (user, org, workspace, role)
//!                 →  membership lookup, scoped to the org
//!                 →  resolve_workspace_access  (org-admin traversal, guest)
//!                 →  capability check
//! ```
//!
//! # Why the grant's role is not trusted on its own
//!
//! `GrantClaims` carries the role resolved at mint time, and the grant's short
//! TTL bounds how stale that can be. It is still re-derived from storage here
//! rather than read off the token, because a grant minted for one workspace
//! must not authorize another: the claim says what the bearer was granted, the
//! lookup says what they may do *on this request's target*. Trusting the claim
//! alone would make a workspace id in the path a suggestion.

use cognia_tenant_auth::{
    grant::{GrantClaims, GrantError, GrantSigner},
    membership::{resolve_workspace_access, EffectiveWorkspaceAccess},
    WorkspaceCapability,
};

use crate::store::{Store, StoreError};

#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    #[error("missing bearer credentials")]
    MissingCredentials,
    #[error("grant rejected: {0}")]
    Grant(#[from] GrantError),
    #[error("the grant is scoped to org `{granted}`, not `{requested}`")]
    WrongOrg { granted: String, requested: String },
    #[error("no access to this workspace")]
    Forbidden,
    #[error("storage unavailable: {0}")]
    Store(#[from] StoreError),
}

/// The same rule is checked on HTTP snapshots and again on locked standing.
/// Neither a removed actor nor an ordinary member may manage org membership,
/// and an admin manages plain members only: `org.admins.manage` is the
/// owner's (`cognia_tenant_auth::actions::may_change_org_role`).
pub(crate) fn authorize_org_role_mutation(
    actor: Option<cognia_tenant_auth::OrgRole>, current: Option<cognia_tenant_auth::OrgRole>,
    requested: Option<cognia_tenant_auth::OrgRole>,
) -> Result<(), StoreError> {
    if cognia_tenant_auth::actions::may_change_org_role(actor, current, requested) {
        Ok(())
    } else { Err(StoreError::Forbidden) }
}

/// Whoever holds `workspace.members.manage` may manage lower workspace roles;
/// org managers may also change maintainers. The predicate is the published
/// action matrix's, so a guest holding a maintainer seat (whom the matrix
/// denies member management) is refused here too. Resolve current standing
/// before applying it.
pub(crate) fn authorize_workspace_role_mutation(
    actor_org: Option<cognia_tenant_auth::OrgRole>,
    actor_workspace: Option<cognia_tenant_auth::WorkspaceRole>,
    current: Option<cognia_tenant_auth::WorkspaceRole>,
    requested: Option<cognia_tenant_auth::WorkspaceRole>,
) -> Result<(), StoreError> {
    use cognia_tenant_auth::{OrgRole, WorkspaceRole};
    if !cognia_tenant_auth::actions::may_manage_workspace_members(actor_org, actor_workspace) {
        return Err(StoreError::Forbidden);
    }
    if actor_org.is_some_and(OrgRole::can_traverse_workspaces)
        || (current != Some(WorkspaceRole::Maintainer) && requested != Some(WorkspaceRole::Maintainer)) {
        Ok(())
    } else { Err(StoreError::Forbidden) }
}

/// ADR-0149 §7: a grant names the workspace it was minted for, and that name
/// is a ceiling, not a hint. The stored membership still decides what the
/// bearer may do; the grant decides where. An org-scoped grant (no workspace)
/// reaches every target the membership does, a workspace-scoped one reaches
/// that workspace and nothing org-wide: no other workspace, no listing beyond
/// it, no org administration.
pub fn grant_covers(claims: &GrantClaims, workspace_id: Option<&str>) -> bool {
    match (claims.workspace_id.as_deref(), workspace_id) {
        (None, _) => true,
        (Some(scoped), Some(target)) => scoped == target,
        (Some(_), None) => false,
    }
}

/// The caller's stored standing, read only where their grant reaches.
/// Every route that resolves the *caller's* membership itself, rather than
/// through [`authorize_workspace`] or [`readable_scope`], reads it here.
pub async fn caller_membership(
    store: &dyn Store,
    claims: &GrantClaims,
    workspace_id: Option<&str>,
) -> Result<crate::store::Membership, AuthError> {
    if !grant_covers(claims, workspace_id) {
        return Err(AuthError::Forbidden);
    }
    Ok(store
        .membership(claims.org_id.as_str(), claims.user_id.as_str(), workspace_id)
        .await?)
}

/// Who is making this request, and what they may do on its target.
#[derive(Debug, Clone)]
pub struct Caller {
    pub user_id: String,
    pub org_id: String,
    pub access: EffectiveWorkspaceAccess,
}

/// Pull the token out of an `Authorization: Bearer …` header.
///
/// Case-insensitive on the scheme, because HTTP says the scheme is, and a
/// client sending `bearer` is not the failure worth being strict about.
pub fn bearer_token(header: Option<&str>) -> Result<&str, AuthError> {
    let header = header.ok_or(AuthError::MissingCredentials)?;
    let (scheme, token) = header
        .split_once(' ')
        .ok_or(AuthError::MissingCredentials)?;
    if !scheme.eq_ignore_ascii_case("bearer") || token.trim().is_empty() {
        return Err(AuthError::MissingCredentials);
    }
    Ok(token.trim())
}

/// Step one: prove who is calling, and that their grant is for this org.
///
/// Deliberately separate from the workspace check. A route that must read a row
/// before it knows which workspace to check against needs "this is a valid
/// caller for this org" as its own answer — folding the two together is how
/// `patch` ends up asking whether the caller is an *org admin* and refusing
/// every ordinary workspace member who was about to edit their own issue.
pub async fn verify_grant(
    signer: &GrantSigner,
    header: Option<&str>,
    org_id: &str,
) -> Result<GrantClaims, AuthError> {
    let claims: GrantClaims = signer.verify(bearer_token(header)?)?;
    if claims.org_id.as_str() != org_id {
        return Err(AuthError::WrongOrg {
            granted: claims.org_id.to_string(),
            requested: org_id.to_owned(),
        });
    }
    Ok(claims)
}

/// Step two: resolve what this caller may do in `workspace_id`.
pub async fn authorize_workspace(
    store: &dyn Store,
    claims: &GrantClaims,
    workspace_id: &str,
    required: WorkspaceCapability,
) -> Result<Caller, AuthError> {
    let membership = caller_membership(store, claims, Some(workspace_id)).await?;
    let access = resolve_workspace_access(membership.org_role, membership.workspace_role)
        .ok_or(AuthError::Forbidden)?;
    if !access.allows(required) {
        return Err(AuthError::Forbidden);
    }
    Ok(Caller {
        user_id: claims.user_id.to_string(),
        org_id: claims.org_id.to_string(),
        access,
    })
}

/// Which workspaces in this org the caller may read.
///
/// An org owner or admin traverses everything ([`OrgRole::can_traverse_workspaces`]);
/// everyone else sees exactly the workspaces they were recruited into, which
/// for a guest is a non-empty set with no org membership behind it.
pub async fn readable_scope(
    store: &dyn Store,
    claims: &GrantClaims,
) -> Result<WorkspaceScope, AuthError> {
    if let Some(scoped) = claims.workspace_id.as_deref() {
        // A workspace-scoped grant reads that workspace or nothing.
        authorize_workspace(store, claims, scoped, WorkspaceCapability::Read).await?;
        return Ok(WorkspaceScope::Only(vec![scoped.to_owned()]));
    }
    let org_id = claims.org_id.as_str();
    let user_id = claims.user_id.as_str();
    let membership = store.membership(org_id, user_id, None).await?;

    if membership
        .org_role
        .is_some_and(cognia_tenant_auth::OrgRole::can_traverse_workspaces)
    {
        return Ok(WorkspaceScope::All);
    }

    let workspaces = store.list_workspace_memberships(org_id, user_id).await?;
    if workspaces.is_empty() && membership.org_role.is_none() {
        // Neither in the org nor in any of its workspaces: an outsider holding
        // a grant for an org they have since been removed from.
        return Err(AuthError::Forbidden);
    }
    Ok(WorkspaceScope::Only(
        workspaces
            .into_iter()
            .map(|membership| membership.workspace_id)
            .collect(),
    ))
}

/// The set of workspaces a listing may draw from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceScope {
    /// Org owner or admin — traversal, per ADR-0149 §4.
    All,
    /// Exactly these. Empty is a legitimate answer: an org member who has not
    /// been recruited into anything sees an empty board, not an error.
    Only(Vec<String>),
}

/// Verify a grant and resolve workspace access in one step, for the routes that
/// know their target workspace up front.
pub async fn authorize(
    signer: &GrantSigner,
    store: &dyn Store,
    header: Option<&str>,
    org_id: &str,
    workspace_id: &str,
    required: WorkspaceCapability,
) -> Result<Caller, AuthError> {
    let claims = verify_grant(signer, header, org_id).await?;
    authorize_workspace(store, &claims, workspace_id, required).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    use cognia_tenant_auth::membership::WorkspaceAccessVia;
    use cognia_tenant_auth::{OrgId, OrgRole, UserId, WorkspaceRole};

    use crate::store::InMemoryStore;

    #[test]
    fn mutation_rules_reject_missing_or_demoted_managers_and_protect_owners() {
        for actor in [None, Some(OrgRole::Member)] {
            assert!(matches!(authorize_org_role_mutation(actor, Some(OrgRole::Member), Some(OrgRole::Member)), Err(StoreError::Forbidden)));
        }
        assert!(authorize_org_role_mutation(Some(OrgRole::Owner), Some(OrgRole::Owner), None).is_ok());
        assert!(authorize_org_role_mutation(Some(OrgRole::Admin), Some(OrgRole::Member), None).is_ok());
        assert!(authorize_org_role_mutation(Some(OrgRole::Admin), None, Some(OrgRole::Member)).is_ok());
        // `org.admins.manage` is the owner's: an admin neither makes nor
        // unmakes admins, and never touches an owner.
        for (target, requested) in [
            (Some(OrgRole::Owner), None),
            (Some(OrgRole::Member), Some(OrgRole::Owner)),
            (Some(OrgRole::Member), Some(OrgRole::Admin)),
            (None, Some(OrgRole::Admin)),
            (Some(OrgRole::Admin), Some(OrgRole::Member)),
            (Some(OrgRole::Admin), None),
        ] {
            assert!(matches!(authorize_org_role_mutation(Some(OrgRole::Admin), target, requested), Err(StoreError::Forbidden)), "{target:?} -> {requested:?}");
        }
        assert!(authorize_org_role_mutation(Some(OrgRole::Owner), Some(OrgRole::Member), Some(OrgRole::Admin)).is_ok());
        for role in [None, Some(WorkspaceRole::Member), Some(WorkspaceRole::Viewer)] {
            assert!(matches!(authorize_workspace_role_mutation(Some(OrgRole::Member), role, Some(WorkspaceRole::Member), None), Err(StoreError::Forbidden)));
        }
        // A maintainer who is an org member manages lower seats; a guest
        // holding the same seat does not (`workspace.members.manage` has
        // `guestAllowed: false` in the published matrix).
        assert!(authorize_workspace_role_mutation(Some(OrgRole::Member), Some(WorkspaceRole::Maintainer), Some(WorkspaceRole::Viewer), Some(WorkspaceRole::Member)).is_ok());
        assert!(matches!(authorize_workspace_role_mutation(None, Some(WorkspaceRole::Maintainer), Some(WorkspaceRole::Viewer), Some(WorkspaceRole::Member)), Err(StoreError::Forbidden)));
        assert!(matches!(authorize_workspace_role_mutation(None, Some(WorkspaceRole::Maintainer), Some(WorkspaceRole::Viewer), None), Err(StoreError::Forbidden)));
        assert!(matches!(authorize_workspace_role_mutation(Some(OrgRole::Member), Some(WorkspaceRole::Maintainer), Some(WorkspaceRole::Maintainer), None), Err(StoreError::Forbidden)));
        assert!(matches!(authorize_workspace_role_mutation(Some(OrgRole::Member), Some(WorkspaceRole::Maintainer), Some(WorkspaceRole::Viewer), Some(WorkspaceRole::Maintainer)), Err(StoreError::Forbidden)));
        assert!(authorize_workspace_role_mutation(Some(OrgRole::Admin), None, Some(WorkspaceRole::Maintainer), None).is_ok());
    }

    fn ada() -> UserId {
        UserId::parse("usr_aaaaaaaaaaaaaaaaaaaaaaaa").unwrap()
    }

    fn org() -> OrgId {
        OrgId::parse("org_acme00000000000000000").unwrap()
    }

    fn signer() -> GrantSigner {
        GrantSigner::new(&[3; 32]).unwrap()
    }

    fn grant_for(workspace: Option<&str>) -> String {
        let claims = GrantClaims::issue(
            ada(),
            org(),
            workspace.map(str::to_owned),
            Duration::from_secs(300),
        )
        .unwrap();
        signer().sign(&claims).unwrap()
    }

    fn header(token: &str) -> String {
        format!("Bearer {token}")
    }

    #[test]
    fn bearer_parsing_refuses_everything_that_is_not_a_bearer_token() {
        assert!(bearer_token(None).is_err());
        assert!(bearer_token(Some("token-without-scheme")).is_err());
        assert!(bearer_token(Some("Basic abc")).is_err());
        assert!(bearer_token(Some("Bearer   ")).is_err());
        assert_eq!(bearer_token(Some("Bearer abc")).unwrap(), "abc");
        // HTTP says the scheme is case-insensitive.
        assert_eq!(bearer_token(Some("bearer abc")).unwrap(), "abc");
    }

    #[tokio::test]
    async fn a_workspace_member_clears_the_write_bar() {
        let store = InMemoryStore::new();
        store.add_org_member(org().as_str(), ada().as_str(), OrgRole::Member);
        store.add_workspace_member(
            org().as_str(),
            "proj-1",
            ada().as_str(),
            WorkspaceRole::Member,
        );

        let caller = authorize(
            &signer(),
            &store,
            Some(&header(&grant_for(Some("proj-1")))),
            org().as_str(),
            "proj-1",
            WorkspaceCapability::Write,
        )
        .await
        .unwrap();
        assert_eq!(caller.user_id, ada().as_str());
        assert_eq!(caller.access.via, WorkspaceAccessVia::Membership);
        assert!(!caller.access.guest);
    }

    #[tokio::test]
    async fn a_valid_grant_for_another_workspace_is_still_forbidden_here() {
        // The reason the role is re-derived rather than read off the claim: a
        // path segment must not be a suggestion.
        let store = InMemoryStore::new();
        store.add_org_member(org().as_str(), ada().as_str(), OrgRole::Member);
        store.add_workspace_member(
            org().as_str(),
            "proj-1",
            ada().as_str(),
            WorkspaceRole::Maintainer,
        );

        let error = authorize(
            &signer(),
            &store,
            Some(&header(&grant_for(Some("proj-1")))),
            org().as_str(),
            "proj-other",
            WorkspaceCapability::Read,
        )
        .await
        .unwrap_err();
        assert!(matches!(error, AuthError::Forbidden));
    }

    #[tokio::test]
    async fn a_grant_for_another_org_is_refused_before_any_lookup() {
        let store = InMemoryStore::new();
        let error = authorize(
            &signer(),
            &store,
            Some(&header(&grant_for(Some("proj-1")))),
            "org_somebodyelse00000000",
            "proj-1",
            WorkspaceCapability::Read,
        )
        .await
        .unwrap_err();
        assert!(matches!(error, AuthError::WrongOrg { .. }));
    }

    #[tokio::test]
    async fn an_org_admin_traverses_but_a_plain_member_does_not() {
        let store = InMemoryStore::new();
        store.add_org_member(org().as_str(), ada().as_str(), OrgRole::Admin);

        let caller = authorize(
            &signer(),
            &store,
            Some(&header(&grant_for(Some("proj-never-joined")))),
            org().as_str(),
            "proj-never-joined",
            WorkspaceCapability::Manage,
        )
        .await
        .unwrap();
        assert_eq!(caller.access.via, WorkspaceAccessVia::OrgAdmin);

        let demoted = InMemoryStore::new();
        demoted.add_org_member(org().as_str(), ada().as_str(), OrgRole::Member);
        assert!(matches!(
            authorize(
                &signer(),
                &demoted,
                Some(&header(&grant_for(Some("proj-never-joined")))),
                org().as_str(),
                "proj-never-joined",
                WorkspaceCapability::Read,
            )
            .await
            .unwrap_err(),
            AuthError::Forbidden
        ));
    }

    #[tokio::test]
    async fn a_viewer_may_read_but_not_write() {
        let store = InMemoryStore::new();
        store.add_org_member(org().as_str(), ada().as_str(), OrgRole::Member);
        store.add_workspace_member(
            org().as_str(),
            "proj-1",
            ada().as_str(),
            WorkspaceRole::Viewer,
        );

        let token = grant_for(Some("proj-1"));
        assert!(authorize(
            &signer(),
            &store,
            Some(&header(&token)),
            org().as_str(),
            "proj-1",
            WorkspaceCapability::Read,
        )
        .await
        .is_ok());
        assert!(matches!(
            authorize(
                &signer(),
                &store,
                Some(&header(&token)),
                org().as_str(),
                "proj-1",
                WorkspaceCapability::Write,
            )
            .await
            .unwrap_err(),
            AuthError::Forbidden
        ));
    }

    #[tokio::test]
    async fn a_workspace_grant_is_only_as_strong_as_the_stored_membership() {
        // The grant is not the authority. Storage is.
        let store = InMemoryStore::new();
        store.add_org_member(org().as_str(), ada().as_str(), OrgRole::Member);
        store.add_workspace_member(
            org().as_str(),
            "proj-1",
            ada().as_str(),
            WorkspaceRole::Viewer,
        );

        let grant = GrantClaims::issue(
            ada(),
            org(),
            Some("proj-1".into()),
            Duration::from_secs(300),
        )
        .unwrap();
        let token = signer().sign(&grant).unwrap();

        assert!(matches!(
            authorize(
                &signer(),
                &store,
                Some(&header(&token)),
                org().as_str(),
                "proj-1",
                WorkspaceCapability::Manage,
            )
            .await
            .unwrap_err(),
            AuthError::Forbidden
        ));
    }

    #[tokio::test]
    async fn a_guest_holds_workspace_access_without_org_membership() {
        let store = InMemoryStore::new();
        store.add_workspace_member(
            org().as_str(),
            "proj-1",
            ada().as_str(),
            WorkspaceRole::Member,
        );

        let caller = authorize(
            &signer(),
            &store,
            Some(&header(&grant_for(Some("proj-1")))),
            org().as_str(),
            "proj-1",
            WorkspaceCapability::Write,
        )
        .await
        .unwrap();
        assert!(caller.access.guest);
    }

    #[tokio::test]
    async fn a_workspace_scoped_grant_is_a_ceiling_on_targets_listings_and_org_questions() {
        // Member of two workspaces; the grant names one. The other is out of
        // reach even though the stored membership would allow it.
        let store = InMemoryStore::new();
        store.add_org_member(org().as_str(), ada().as_str(), OrgRole::Admin);
        store.add_workspace_member(org().as_str(), "proj-1", ada().as_str(), WorkspaceRole::Member);
        store.add_workspace_member(org().as_str(), "proj-2", ada().as_str(), WorkspaceRole::Member);
        let scoped = header(&grant_for(Some("proj-1")));
        assert!(authorize(&signer(), &store, Some(&scoped), org().as_str(), "proj-1", WorkspaceCapability::Manage).await.is_ok(),
            "an org admin's grant for proj-1 still traverses proj-1");
        assert!(matches!(
            authorize(&signer(), &store, Some(&scoped), org().as_str(), "proj-2", WorkspaceCapability::Read).await.unwrap_err(),
            AuthError::Forbidden
        ));
        let claims = verify_grant(&signer(), Some(&scoped), org().as_str()).await.unwrap();
        assert_eq!(readable_scope(&store, &claims).await.unwrap(), WorkspaceScope::Only(vec!["proj-1".into()]),
            "an admin's traversal is narrowed to the grant's workspace");
        assert!(matches!(caller_membership(&store, &claims, None).await.unwrap_err(), AuthError::Forbidden),
            "no org-level question with a workspace grant");

        // The org-scoped grant keeps its contract: traversal, every workspace.
        let unscoped = header(&grant_for(None));
        let claims = verify_grant(&signer(), Some(&unscoped), org().as_str()).await.unwrap();
        assert_eq!(readable_scope(&store, &claims).await.unwrap(), WorkspaceScope::All);
        assert!(authorize(&signer(), &store, Some(&unscoped), org().as_str(), "proj-2", WorkspaceCapability::Read).await.is_ok());
        assert_eq!(caller_membership(&store, &claims, None).await.unwrap().org_role, Some(OrgRole::Admin));
    }

    #[tokio::test]
    async fn a_workspace_scoped_grant_for_an_unreadable_workspace_reads_nothing() {
        let store = InMemoryStore::new();
        store.add_org_member(org().as_str(), ada().as_str(), OrgRole::Member);
        store.add_workspace_member(org().as_str(), "proj-2", ada().as_str(), WorkspaceRole::Member);
        let claims = verify_grant(&signer(), Some(&header(&grant_for(Some("proj-1")))), org().as_str()).await.unwrap();
        assert!(matches!(readable_scope(&store, &claims).await.unwrap_err(), AuthError::Forbidden));
    }

    #[tokio::test]
    async fn a_forged_or_absent_grant_never_reaches_storage() {
        let store = InMemoryStore::new();
        store.add_org_member(org().as_str(), ada().as_str(), OrgRole::Owner);

        for header_value in [None, Some("Bearer forged.token")] {
            let error = authorize(
                &signer(),
                &store,
                header_value,
                org().as_str(),
                "proj-1",
                WorkspaceCapability::Read,
            )
            .await
            .unwrap_err();
            assert!(
                matches!(error, AuthError::MissingCredentials | AuthError::Grant(_)),
                "{error}"
            );
        }
    }
}
