//! Standing without an end, and whether somebody still stands behind it.
//!
//! What is due is computed from the memberships themselves each time it is
//! read, so there is no list to keep in step with them. Keeping is the only
//! write here; an end, a removal and a role change go through the writers
//! they always did. Nothing here takes standing away.
use super::*;
use crate::scim::Directory;
use serde::Serialize;
use std::collections::BTreeSet;

pub const REVIEW_PERIODS: [i32; 3] = [90, 180, 365];
const DAY_MS: i64 = 86_400_000;
const NOTICE_KEY: &str = "access-review";
/// The standing moved since the caller read it.
const CHANGED: StoreError = StoreError::Refused("review_subject_changed");

/// Somebody's seat, or with no workspace their organization role.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewItem {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_state: Option<WorkspaceState>,
    pub user_id: String,
    pub display_name: String,
    /// A workspace role for a seat, an organization role otherwise.
    pub role: String,
    /// Holds the seat without belonging to the organization.
    pub guest: bool,
    pub granted_at: i64,
    /// The last time a role or an end changed, or it was kept.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<i64>,
    /// Who kept it, when that was the last decision.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewed_by_user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewed_by_name: Option<String>,
    /// Who answers for it today. Never the holder, and never empty.
    #[serde(skip)]
    pub reviewers: BTreeSet<String>,
}

/// Where an item stands in the listing: how long it has been undecided, then
/// whose it is.
pub type ReviewKey = (i64, Option<String>, String);

impl ReviewItem {
    fn undecided_since(&self) -> i64 {
        self.decided_at.unwrap_or(self.granted_at)
    }

    pub fn key(&self) -> ReviewKey {
        (self.undecided_since(), self.workspace_id.clone(), self.user_id.clone())
    }
}

/// Reviews of one workspace a maintainer did not ask about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewPlace {
    pub workspace_id: String,
    pub workspace_name: String,
    pub count: usize,
}

/// What waits for one reviewer.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DueReviews {
    /// The longest undecided first.
    pub items: Vec<ReviewItem>,
    /// Where else something waits for a maintainer who asked about one
    /// workspace. They have no list of the whole organization to find it in;
    /// its managers do, so nothing is said here for them.
    pub elsewhere: Vec<ReviewPlace>,
}

/// Split what a maintainer answers for into the workspace asked about and the
/// rest.
fn split_places(items: Vec<ReviewItem>, workspace: Option<&str>) -> DueReviews {
    let items = in_order(items);
    let Some(workspace) = workspace else { return DueReviews { items, elsewhere: Vec::new() } };
    let (here, others): (Vec<_>, Vec<_>) = items.into_iter().partition(|item| item.workspace_id.as_deref() == Some(workspace));
    let mut elsewhere: Vec<ReviewPlace> = Vec::new();
    for item in others {
        let Some(workspace_id) = item.workspace_id else { continue };
        match elsewhere.iter_mut().find(|place| place.workspace_id == workspace_id) {
            Some(place) => place.count += 1,
            None => elsewhere.push(ReviewPlace { workspace_id, workspace_name: item.workspace_name.unwrap_or_default(), count: 1 }),
        }
    }
    DueReviews { items: here, elsewhere }
}

/// Who may answer for anybody's standing in the organization right now.
#[derive(Default)]
struct Responsible {
    /// Unpaused owners and admins.
    managers: Vec<(String, OrgRole)>,
    /// Workspace to its usable maintainers who belong to the organization.
    maintainers: HashMap<String, Vec<String>>,
}

impl Responsible {
    /// A guest's seat is its workspace's maintainers' question, or the
    /// organization managers' where it has none. Only those managers may
    /// touch a maintainer, and only an owner an admin or an owner.
    fn assign(&self, mut item: ReviewItem) -> Option<ReviewItem> {
        let managers = |only_owners: bool| {
            self.managers.iter().filter(move |(_, role)| !only_owners || *role == OrgRole::Owner).map(|(user, _)| user.clone())
        };
        item.reviewers = match &item.workspace_id {
            None => managers(true).collect(),
            Some(_) if item.role == WorkspaceRole::Maintainer.as_str() => managers(false).collect(),
            Some(workspace) => match self.maintainers.get(workspace) {
                Some(people) if !people.is_empty() => people.iter().cloned().collect(),
                _ => managers(false).collect(),
            },
        };
        item.reviewers.remove(&item.user_id);
        (!item.reviewers.is_empty()).then_some(item)
    }
}

/// The identity provider answers for a seat its groups grant.
fn directory_grants(directory: &Directory, item: &ReviewItem) -> bool {
    item.workspace_id.as_ref().is_some_and(|workspace| {
        directory.users.get(&item.user_id).is_some_and(|user| user.active && user.seats.contains_key(workspace))
    })
}

fn in_order(mut items: Vec<ReviewItem>) -> Vec<ReviewItem> {
    items.sort_by_cached_key(ReviewItem::key);
    items
}

fn kept_event(org_id: &str, workspace_id: Option<&str>, user_id: &str, role: &str, context: AuthorizationContext) -> AuthorizationAuditEvent {
    let action = if workspace_id.is_some() { "workspace.member.reviewed" } else { "org.member.reviewed" };
    membership_audit_event(org_id, workspace_id.map(str::to_owned), user_id, action, Some(role.into()), Some(role.into()), context)
}

fn policy_event(org_id: &str, previous: Option<i32>, days: Option<i32>, context: AuthorizationContext) -> AuthorizationAuditEvent {
    let mut context = context;
    if !context.source.is_object() {
        context.source = serde_json::json!({});
    }
    context.source["resourceType"] = serde_json::json!("access_review_policy");
    context.source["resourceId"] = serde_json::json!(org_id);
    context.source["previousDays"] = serde_json::json!(previous);
    context.source["days"] = serde_json::json!(days);
    AuthorizationAuditEvent {
        target_user_id: None,
        ..membership_audit_event(org_id, None, "", "org.access_review.policy_changed", None, None, context)
    }
}

#[async_trait]
pub trait ReviewStore: Send + Sync {
    /// The period in days; `None` while the organization does not review.
    async fn review_period(&self, org_id: &str) -> Result<Option<i32>, StoreError>;

    /// For an unpaused owner or admin.
    async fn set_review_period(&self, org_id: &str, days: Option<i32>, context: AuthorizationContext) -> Result<(), StoreError>;

    /// Everything undecided for the whole period at `now` that somebody can
    /// answer for, the longest undecided first.
    async fn due_reviews(&self, org_id: &str, now: i64) -> Result<Vec<ReviewItem>, StoreError>;

    /// The part of [`Self::due_reviews`] `reviewer` answers for, in `workspace`
    /// or anywhere. Reads what they may answer for, not the organization.
    async fn due_reviews_of(&self, org_id: &str, reviewer: &str, workspace: Option<&str>, now: i64) -> Result<DueReviews, StoreError>;

    /// Keep one standing as the caller saw it. `Forbidden` unless they answer
    /// for it, `Refused("review_subject_changed")` when its role is another
    /// or it has an end by now. Commits with its audit row.
    async fn keep_standing(
        &self, org_id: &str, workspace_id: Option<&str>, user_id: &str, role: &str, context: AuthorizationContext,
    ) -> Result<(), StoreError>;

    async fn reviewing_orgs(&self) -> Result<Vec<String>, StoreError>;

    /// Which of `users` have had no notice that still counts at `now`.
    async fn unnoticed_reviewers(&self, org_id: &str, users: &[String], now: i64) -> Result<Vec<String>, StoreError>;

    /// `user_id` was told; tell them again no earlier than `until`.
    async fn acknowledge_review_notice(&self, org_id: &str, user_id: &str, until: i64) -> Result<(), StoreError>;
}

// ── In memory ────────────────────────────────────────────────────────────────

impl Tables {
    /// The database keeps this beside the membership; here the audit has it.
    fn last_decision(&self, org_id: &str, workspace_id: Option<&str>, user_id: &str) -> Option<&AuthorizationAuditEvent> {
        self.authorization_audit.iter().rev().find(|event| {
            event.org_id == org_id && event.workspace_id.as_deref() == workspace_id && event.target_user_id.as_deref() == Some(user_id)
                && match event.action.as_str() {
                    "workspace.member.reviewed" | "org.member.reviewed" | "workspace.member.expiry" | "org.ownership.transferred" => true,
                    "workspace.member.changed" | "org.member.changed" => event.old_role != event.new_role,
                    _ => false,
                }
        })
    }

    fn reviewable(&self, org_id: &str, now: i64) -> Vec<ReviewItem> {
        let item = |workspace_id: Option<&str>, user_id: &str, role: &str| {
            let decision = self.last_decision(org_id, workspace_id, user_id);
            let workspace = workspace_id.and_then(|id| self.workspaces.get(&(org_id.to_owned(), id.to_owned())));
            let kept_by = decision.filter(|event| event.action.ends_with(".reviewed")).map(|event| event.actor_user_id.clone());
            ReviewItem {
                workspace_id: workspace_id.map(str::to_owned),
                workspace_name: workspace.map(|workspace| workspace.name.clone()),
                workspace_state: workspace.map(|workspace| workspace.state),
                user_id: user_id.to_owned(),
                display_name: self.users.get(user_id).cloned().unwrap_or_default(),
                role: role.to_owned(),
                guest: !self.org_memberships.contains_key(&(org_id.to_owned(), user_id.to_owned())),
                granted_at: 0,
                decided_at: decision.map(|event| event.created_at),
                reviewed_by_name: kept_by.as_ref().and_then(|user| self.users.get(user).cloned()),
                reviewed_by_user_id: kept_by,
                reviewers: BTreeSet::new(),
            }
        };
        let seats = self.workspace_memberships.iter()
            .filter(|(key, _)| key.0 == org_id && !self.seat_expiry.contains_key(*key) && !self.member_paused(org_id, &key.2))
            .map(|((_, workspace, user), role)| item(Some(workspace), user, role.as_str()))
            .filter(|item| item.workspace_state.is_some_and(|state| state != WorkspaceState::Retired)
                && (item.guest || item.role == WorkspaceRole::Maintainer.as_str())
                && !self.directories.get(org_id).is_some_and(|directory| directory_grants(directory, item)));
        let roles = self.org_memberships.iter()
            .filter(|((org, user), role)| org == org_id && role.can_traverse_workspaces() && !self.member_paused(org_id, user))
            .map(|((_, user), role)| item(None, user, role.as_str()));
        let mut responsible = Responsible::default();
        for (org, user) in self.org_memberships.keys().filter(|(org, _)| org == org_id) {
            let Some(role) = self.active_org_role(org, user) else { continue };
            if role.can_traverse_workspaces() {
                responsible.managers.push((user.clone(), role));
            }
            for (_, workspace, _) in self.workspace_memberships.keys().filter(|key| key.0 == org_id && key.2 == *user) {
                if self.active_workspace_role(org, workspace, user, now) == Some(WorkspaceRole::Maintainer) {
                    responsible.maintainers.entry(workspace.clone()).or_default().push(user.clone());
                }
            }
        }
        seats.chain(roles).filter_map(|item| responsible.assign(item)).collect()
    }
}

#[async_trait]
impl ReviewStore for InMemoryStore {
    async fn review_period(&self, org_id: &str) -> Result<Option<i32>, StoreError> {
        Ok(self.tables.read().review_days.get(org_id).copied())
    }

    async fn set_review_period(&self, org_id: &str, days: Option<i32>, context: AuthorizationContext) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        if !tables.active_org_role(org_id, &context.actor_user_id).is_some_and(OrgRole::can_traverse_workspaces) {
            return Err(StoreError::Forbidden);
        }
        let previous = match days {
            Some(days) => tables.review_days.insert(org_id.to_owned(), days),
            None => tables.review_days.remove(org_id),
        };
        tables.authorization_audit.push(policy_event(org_id, previous, days, context));
        Ok(())
    }

    async fn due_reviews(&self, org_id: &str, now: i64) -> Result<Vec<ReviewItem>, StoreError> {
        let tables = self.tables.read();
        let Some(days) = tables.review_days.get(org_id).copied() else { return Ok(Vec::new()) };
        let cutoff = now - i64::from(days) * DAY_MS;
        Ok(in_order(tables.reviewable(org_id, now).into_iter().filter(|item| item.undecided_since() <= cutoff).collect()))
    }

    async fn due_reviews_of(&self, org_id: &str, reviewer: &str, workspace: Option<&str>, now: i64) -> Result<DueReviews, StoreError> {
        let mut items = self.due_reviews(org_id, now).await?;
        items.retain(|item| item.reviewers.contains(reviewer));
        let manages = self.tables.read().active_org_role(org_id, reviewer).is_some_and(OrgRole::can_traverse_workspaces);
        if manages && workspace.is_some() {
            items.retain(|item| item.workspace_id.as_deref() == workspace);
        }
        Ok(split_places(items, workspace))
    }

    async fn keep_standing(
        &self, org_id: &str, workspace_id: Option<&str>, user_id: &str, role: &str, context: AuthorizationContext,
    ) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        let actor = tables.active_org_role(org_id, &context.actor_user_id);
        let (held, ends) = if let Some(workspace) = workspace_id {
            let key = (org_id.to_owned(), workspace.to_owned(), user_id.to_owned());
            let held = tables.workspace_memberships.get(&key).copied();
            authorize_workspace_role_mutation(actor, tables.active_workspace_role(org_id, workspace, &context.actor_user_id, context.now), held, None)?;
            (held.map(WorkspaceRole::as_str), tables.seat_expiry.contains_key(&key))
        } else {
            if actor != Some(OrgRole::Owner) {
                return Err(StoreError::Forbidden);
            }
            (tables.org_memberships.get(&(org_id.to_owned(), user_id.to_owned())).copied().map(OrgRole::as_str), false)
        };
        let held = held.ok_or(StoreError::NotFound)?;
        if tables.member_paused(org_id, user_id) {
            return Err(StoreError::Refused("member_paused"));
        }
        if held != role || ends {
            return Err(CHANGED);
        }
        let item = tables.reviewable(org_id, context.now).into_iter()
            .find(|item| item.user_id == user_id && item.workspace_id.as_deref() == workspace_id);
        if !item.is_some_and(|item| item.reviewers.contains(&context.actor_user_id)) {
            return Err(StoreError::Forbidden);
        }
        tables.authorization_audit.push(kept_event(org_id, workspace_id, user_id, role, context));
        Ok(())
    }

    async fn reviewing_orgs(&self) -> Result<Vec<String>, StoreError> {
        let mut orgs: Vec<String> = self.tables.read().review_days.keys().cloned().collect();
        orgs.sort();
        Ok(orgs)
    }

    async fn unnoticed_reviewers(&self, org_id: &str, users: &[String], now: i64) -> Result<Vec<String>, StoreError> {
        let tables = self.tables.read();
        Ok(users.iter()
            .filter(|user| tables.reminder_acks.get(&(org_id.to_owned(), user.to_string(), NOTICE_KEY.to_owned())).is_none_or(|until| *until <= now))
            .cloned().collect())
    }

    async fn acknowledge_review_notice(&self, org_id: &str, user_id: &str, until: i64) -> Result<(), StoreError> {
        self.tables.write().reminder_acks.insert((org_id.to_owned(), user_id.to_owned(), NOTICE_KEY.to_owned()), until);
        Ok(())
    }
}

// ── Postgres ─────────────────────────────────────────────────────────────────

fn db(error: tokio_postgres::Error) -> StoreError {
    StoreError::Database(error.to_string())
}

/// Which reviewable standing to read.
enum Reach<'a> {
    /// All of it undecided since `cutoff`.
    Org { cutoff: i64 },
    /// Of that, one workspace's seats.
    Workspace { cutoff: i64, id: &'a str },
    /// Of that, the guests below maintainer in these: what their maintainers
    /// are asked about.
    Guests { cutoff: i64, of: &'a [String] },
    /// One standing, due or not.
    One { workspace_id: Option<&'a str>, user_id: &'a str },
}

async fn pg_reviewable(
    tx: &tokio_postgres::Transaction<'_>, org_id: &str, reach: Reach<'_>, now: i64,
) -> Result<Vec<ReviewItem>, StoreError> {
    let (cutoff, workspaces, guests_only, one, workspace, user) = match reach {
        Reach::Org { cutoff } => (cutoff, None, false, false, None, None),
        Reach::Workspace { cutoff, id } => (cutoff, Some(vec![id]), false, false, None, None),
        Reach::Guests { cutoff, of } => (cutoff, Some(of.iter().map(String::as_str).collect()), true, false, None, None),
        Reach::One { workspace_id, user_id } => (0, None, false, true, workspace_id, Some(user_id)),
    };
    let rows = tx.query(
        "SELECT s.*, COALESCE(u.display_name, '') AS display_name, k.display_name AS reviewer_name FROM ( \
           SELECT m.workspace_id, w.name AS workspace_name, w.state, m.user_id, m.role, o.user_id IS NULL AS guest, m.created_at, m.decided_at, m.reviewed_by_user_id \
           FROM workspace_memberships m \
           JOIN workspaces w ON w.org_id = m.org_id AND w.id = m.workspace_id AND w.state <> 'retired' \
           LEFT JOIN org_memberships o ON o.org_id = m.org_id AND o.user_id = m.user_id \
           WHERE m.org_id = $1 AND m.expires_at IS NULL AND o.paused_at IS NULL AND (m.role = 'maintainer' OR o.user_id IS NULL) \
             AND ($6::text[] IS NULL OR m.workspace_id = ANY($6)) AND NOT ($7 AND (m.role = 'maintainer' OR o.user_id IS NOT NULL)) \
           UNION ALL \
           SELECT NULL, NULL, NULL, user_id, role, false, created_at, decided_at, reviewed_by_user_id FROM org_memberships \
           WHERE org_id = $1 AND role IN ('owner', 'admin') AND paused_at IS NULL AND $6::text[] IS NULL \
         ) s LEFT JOIN users u ON u.id = s.user_id LEFT JOIN users k ON k.id = s.reviewed_by_user_id \
         WHERE CASE WHEN $3 THEN s.user_id = $5 AND s.workspace_id IS NOT DISTINCT FROM $4 \
                    ELSE COALESCE(s.decided_at, s.created_at) <= $2 END",
        &[&org_id, &cutoff, &one, &workspace, &user, &workspaces, &guests_only],
    ).await.map_err(db)?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        items.push(ReviewItem {
            workspace_id: row.get("workspace_id"),
            workspace_name: row.get("workspace_name"),
            workspace_state: row.get::<_, Option<&str>>("state").map(WorkspaceState::parse).transpose()?,
            user_id: row.get("user_id"),
            display_name: row.get("display_name"),
            role: row.get("role"),
            guest: row.get("guest"),
            granted_at: row.get("created_at"),
            decided_at: row.get("decided_at"),
            reviewed_by_user_id: row.get("reviewed_by_user_id"),
            reviewed_by_name: row.get("reviewer_name"),
            reviewers: BTreeSet::new(),
        });
    }
    // A directory grants seats to members only, and its document is large.
    if items.iter().any(|item| item.workspace_id.is_some() && !item.guest) {
        if let Some(row) = tx.query_opt("SELECT resources FROM collab_directories WHERE org_id = $1", &[&org_id]).await.map_err(db)? {
            let directory: Directory = serde_json::from_value(row.get(0)).map_err(|error| StoreError::Corrupt(error.to_string()))?;
            items.retain(|item| !directory_grants(&directory, item));
        }
    }
    if items.is_empty() {
        return Ok(items);
    }
    let mut responsible = Responsible::default();
    for row in tx.query(
        "SELECT user_id, role FROM org_memberships WHERE org_id = $1 AND role IN ('owner', 'admin') AND paused_at IS NULL", &[&org_id],
    ).await.map_err(db)? {
        responsible.managers.push((row.get(0), OrgRole::parse(row.get(1)).map_err(|error| StoreError::Corrupt(error.to_string()))?));
    }
    let workspaces: BTreeSet<&str> = items.iter().filter_map(|item| item.workspace_id.as_deref()).collect();
    let workspaces: Vec<&str> = workspaces.into_iter().collect();
    for row in tx.query(
        "SELECT m.workspace_id, m.user_id FROM workspace_memberships m \
         JOIN org_memberships o ON o.org_id = m.org_id AND o.user_id = m.user_id AND o.paused_at IS NULL \
         WHERE m.org_id = $1 AND m.workspace_id = ANY($2) AND m.role = 'maintainer' AND (m.expires_at IS NULL OR m.expires_at > $3)",
        &[&org_id, &workspaces, &now],
    ).await.map_err(db)? {
        responsible.maintainers.entry(row.get(0)).or_default().push(row.get(1));
    }
    Ok(items.into_iter().filter_map(|item| responsible.assign(item)).collect())
}

async fn pg_review_period(tx: &tokio_postgres::Transaction<'_>, org_id: &str) -> Result<Option<i32>, StoreError> {
    Ok(tx.query_opt("SELECT days FROM access_review_policies WHERE org_id = $1", &[&org_id]).await.map_err(db)?.map(|row| row.get(0)))
}

#[async_trait]
impl ReviewStore for PgStore {
    async fn review_period(&self, org_id: &str) -> Result<Option<i32>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        pg_review_period(&tx, org_id).await
    }

    async fn set_review_period(&self, org_id: &str, days: Option<i32>, context: AuthorizationContext) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = pg_lock_org_memberships(&tx, org_id, &[&context.actor_user_id]).await?;
        if !locked_org_role(&rows, &context.actor_user_id)?.is_some_and(OrgRole::can_traverse_workspaces) {
            return Err(StoreError::Forbidden);
        }
        let previous = pg_review_period(&tx, org_id).await?;
        match days {
            Some(days) => tx.execute(
                "INSERT INTO access_review_policies (org_id, days) VALUES ($1, $2) ON CONFLICT (org_id) DO UPDATE SET days = EXCLUDED.days",
                &[&org_id, &days],
            ).await,
            None => tx.execute("DELETE FROM access_review_policies WHERE org_id = $1", &[&org_id]).await,
        }.map_err(db)?;
        insert_authorization_audit(&tx, &policy_event(org_id, previous, days, context)).await?;
        tx.commit().await.map_err(db)
    }

    async fn due_reviews(&self, org_id: &str, now: i64) -> Result<Vec<ReviewItem>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let Some(days) = pg_review_period(&tx, org_id).await? else { return Ok(Vec::new()) };
        pg_reviewable(&tx, org_id, Reach::Org { cutoff: now - i64::from(days) * DAY_MS }, now).await.map(in_order)
    }

    async fn due_reviews_of(&self, org_id: &str, reviewer: &str, workspace: Option<&str>, now: i64) -> Result<DueReviews, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let Some(days) = pg_review_period(&tx, org_id).await? else { return Ok(DueReviews::default()) };
        let cutoff = now - i64::from(days) * DAY_MS;
        let row = tx.query_opt(
            "SELECT o.role, ARRAY(SELECT m.workspace_id FROM workspace_memberships m WHERE m.org_id = o.org_id AND m.user_id = o.user_id \
               AND m.role = 'maintainer' AND (m.expires_at IS NULL OR m.expires_at > $3)) \
             FROM org_memberships o WHERE o.org_id = $1 AND o.user_id = $2 AND o.paused_at IS NULL",
            &[&org_id, &reviewer, &now],
        ).await.map_err(db)?;
        let Some(row) = row else { return Ok(DueReviews::default()) };
        let role = OrgRole::parse(row.get(0)).map_err(|error| StoreError::Corrupt(error.to_string()))?;
        let maintained: Vec<String> = row.get(1);
        let reach = match workspace {
            Some(id) if role.can_traverse_workspaces() => Reach::Workspace { cutoff, id },
            None if role.can_traverse_workspaces() => Reach::Org { cutoff },
            _ => Reach::Guests { cutoff, of: &maintained },
        };
        let mut items = pg_reviewable(&tx, org_id, reach, now).await?;
        items.retain(|item| item.reviewers.contains(reviewer));
        Ok(split_places(items, workspace))
    }

    async fn keep_standing(
        &self, org_id: &str, workspace_id: Option<&str>, user_id: &str, role: &str, context: AuthorizationContext,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        // The locks every membership writer takes, so what is read below is
        // what the review is recorded on.
        let (held, ends) = if let Some(workspace) = workspace_id {
            let seat = pg_authorize_workspace_mutation(&tx, org_id, workspace, &context.actor_user_id, user_id, None, context.now).await?
                .ok_or(StoreError::NotFound)?;
            if pg_member_paused(&tx, org_id, user_id).await? {
                return Err(StoreError::Refused("member_paused"));
            }
            let ends: bool = tx.query_one(
                "SELECT expires_at IS NOT NULL FROM workspace_memberships WHERE org_id = $1 AND workspace_id = $2 AND user_id = $3",
                &[&org_id, &workspace, &user_id],
            ).await.map_err(db)?.get(0);
            (seat.role.as_str(), ends)
        } else {
            let rows = pg_lock_org_memberships(&tx, org_id, &[&context.actor_user_id, user_id]).await?;
            if locked_org_role(&rows, &context.actor_user_id)? != Some(OrgRole::Owner) {
                return Err(StoreError::Forbidden);
            }
            (locked_org_role(&rows, user_id)?.ok_or(StoreError::NotFound)?.as_str(), false)
        };
        if held != role || ends {
            return Err(CHANGED);
        }
        let item = pg_reviewable(&tx, org_id, Reach::One { workspace_id, user_id }, context.now).await?.pop();
        if !item.is_some_and(|item| item.reviewers.contains(&context.actor_user_id)) {
            return Err(StoreError::Forbidden);
        }
        match workspace_id {
            Some(workspace) => tx.execute(
                "UPDATE workspace_memberships SET decided_at = $4, reviewed_by_user_id = $5 WHERE org_id = $1 AND workspace_id = $2 AND user_id = $3",
                &[&org_id, &workspace, &user_id, &context.now, &context.actor_user_id],
            ).await,
            None => tx.execute(
                "UPDATE org_memberships SET decided_at = $3, reviewed_by_user_id = $4 WHERE org_id = $1 AND user_id = $2",
                &[&org_id, &user_id, &context.now, &context.actor_user_id],
            ).await,
        }.map_err(db)?;
        insert_authorization_audit(&tx, &kept_event(org_id, workspace_id, user_id, role, context)).await?;
        tx.commit().await.map_err(db)
    }

    async fn reviewing_orgs(&self) -> Result<Vec<String>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.settings_scoped(&mut client, &[("app.access_review_sweep", "find")]).await?;
        Ok(tx.query("SELECT org_id FROM access_review_policies ORDER BY org_id", &[]).await.map_err(db)?.iter().map(|row| row.get(0)).collect())
    }

    async fn unnoticed_reviewers(&self, org_id: &str, users: &[String], now: i64) -> Result<Vec<String>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        Ok(tx.query(
            "SELECT u.id FROM unnest($2::text[]) AS u(id) WHERE NOT EXISTS ( \
               SELECT 1 FROM seat_reminder_acks a WHERE a.org_id = $1 AND a.user_id = u.id AND a.dedupe_key = $3 AND a.expires_at > $4)",
            &[&org_id, &users, &NOTICE_KEY, &now],
        ).await.map_err(db)?.iter().map(|row| row.get(0)).collect())
    }

    async fn acknowledge_review_notice(&self, org_id: &str, user_id: &str, until: i64) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        tx.execute(
            "INSERT INTO seat_reminder_acks (org_id, user_id, dedupe_key, expires_at) VALUES ($1, $2, $3, $4) \
             ON CONFLICT (org_id, user_id, dedupe_key) DO UPDATE SET expires_at = EXCLUDED.expires_at",
            &[&org_id, &user_id, &NOTICE_KEY, &until],
        ).await.map_err(db)?;
        tx.commit().await.map_err(db)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(workspace: Option<&str>, user: &str, role: &str) -> ReviewItem {
        ReviewItem {
            workspace_id: workspace.map(str::to_owned), workspace_name: workspace.map(str::to_uppercase), workspace_state: None, user_id: user.into(), display_name: String::new(),
            role: role.into(), guest: false, granted_at: 1, decided_at: None, reviewed_by_user_id: None, reviewed_by_name: None,
            reviewers: BTreeSet::new(),
        }
    }

    #[test]
    fn everyone_is_answered_for_by_somebody_else_who_may_act_or_is_not_listed() {
        let people = Responsible {
            managers: vec![("owner".into(), OrgRole::Owner), ("admin".into(), OrgRole::Admin)],
            maintainers: HashMap::from([("w".to_owned(), vec!["lead".to_owned()])]),
        };
        let who = |workspace, user, role| people.assign(item(workspace, user, role)).map(|item| item.reviewers.into_iter().collect::<Vec<_>>());
        assert_eq!(who(Some("w"), "guest", "viewer"), Some(vec!["lead".to_owned()]));
        assert_eq!(who(Some("unled"), "guest", "viewer"), Some(vec!["admin".to_owned(), "owner".to_owned()]));
        assert_eq!(who(Some("w"), "lead", "maintainer"), Some(vec!["admin".to_owned(), "owner".to_owned()]));
        assert_eq!(who(Some("w"), "admin", "maintainer"), Some(vec!["owner".to_owned()]));
        assert_eq!(who(None, "admin", "admin"), Some(vec!["owner".to_owned()]));
        assert_eq!(who(None, "owner", "owner"), None, "an only owner has nobody to ask");
    }

    #[test]
    fn a_maintainer_asking_about_one_workspace_hears_where_else_they_are_awaited() {
        let items = || vec![item(Some("w"), "a", "viewer"), item(Some("x"), "a", "viewer"), item(Some("x"), "b", "viewer"), item(Some("y"), "a", "viewer")];
        let split = split_places(items(), Some("w"));
        assert_eq!(split.items.iter().map(|item| item.workspace_id.as_deref().unwrap()).collect::<Vec<_>>(), ["w"]);
        let place = |id: &str, count| ReviewPlace { workspace_id: id.into(), workspace_name: id.to_uppercase(), count };
        assert_eq!(split.elsewhere, vec![place("x", 2), place("y", 1)]);
        let all = split_places(items(), None);
        assert_eq!((all.items.len(), all.elsewhere.len()), (4, 0));
    }

    #[test]
    fn the_longest_undecided_comes_first() {
        let old = item(Some("w"), "b", "viewer");
        let kept = ReviewItem { decided_at: Some(9), ..item(Some("w"), "a", "viewer") };
        assert_eq!(in_order(vec![kept.clone(), old.clone()]), vec![old, kept]);
    }
}
