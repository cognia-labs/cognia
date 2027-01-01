//! Shared-chat rules both stores keep. The library runs these against the
//! in-memory store as unit tests, and `postgres_rls.rs` runs the same functions
//! against PostgreSQL, so the two cannot drift apart.

use std::sync::Arc;

use bytes::Bytes;
use cognia_collab_server::chat::{
    SessionEvent, SessionIsolationScope, SessionMembership, SessionRole, SessionStatus, SharedSession,
};
use cognia_collab_server::chat_store::{
    shared_attachment_ids, ChatStore, MemberChange, NewChatAttachment, NewSessionEvent, NewSharedSession, PersonEvent,
    SHARED_ATTACHMENT_URL_PREFIX,
};
use cognia_collab_server::object_layer::{ObjectLayer, ObjectPurpose, ObjectStatus, StreamWrite};
use cognia_collab_server::store::{AuthorizationContext, Store, StoreError};
use cognia_tenant_auth::WorkspaceRole;
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// The stores under test, with one workspace and three of its maintainers.
pub struct Site {
    pub chat: Arc<dyn ChatStore>,
    pub store: Arc<dyn Store>,
    pub objects: Arc<ObjectLayer>,
    pub org: String,
    pub ws: String,
    /// Owns the organization.
    pub owner: String,
    pub ann: String,
    pub ben: String,
}

impl Site {
    fn context(&self) -> AuthorizationContext {
        AuthorizationContext {
            actor_user_id: self.owner.clone(),
            reason: "scenario".into(),
            request_id: "scenario".into(),
            grant_id: None,
            source: json!({}),
            now: 1,
        }
    }

    fn session(&self, id: &str, operation: &str, status: SessionStatus) -> NewSharedSession {
        NewSharedSession {
            id: id.into(),
            org_id: self.org.clone(),
            workspace_id: self.ws.clone(),
            title: "Plans".into(),
            status,
            isolation_scope: SessionIsolationScope::WorkspaceShared,
            created_by_user_id: self.owner.clone(),
            now: 1,
            operation_id: operation.into(),
        }
    }

    async fn open(&self, id: &str, status: SessionStatus) -> SharedSession {
        self.chat.create_session(self.session(id, &format!("create-{id}"), status)).await.unwrap()
    }

    async fn set_status(&self, session: &str, status: SessionStatus) {
        let revision = self.chat.admin_session(&self.org, session).await.unwrap().revision;
        let operation = format!("{session}-{status:?}");
        self.chat
            .patch_session(&self.org, session, None, Some(status), None, &operation, revision, 5)
            .await
            .unwrap();
    }

    /// A line of the owner's import: message `name` under operation `op-{name}`.
    fn line(&self, session: &str, name: &str, files: &[&str]) -> PersonEvent {
        let mut parts = vec![json!({"type": "text", "text": name})];
        parts.extend(files.iter().map(|file| {
            json!({"type": "file", "mediaType": "text/plain", "url": format!("{SHARED_ATTACHMENT_URL_PREFIX}{file}")})
        }));
        let payload = json!({"messageId": format!("msg-{name}"), "role": "assistant", "imported": true, "parts": parts});
        PersonEvent {
            attachment_ids: shared_attachment_ids(&payload),
            event: NewSessionEvent {
                tool_detail_revision: None,
                id: format!("evt_{}", uuid::Uuid::new_v4().simple()),
                org_id: self.org.clone(),
                workspace_id: self.ws.clone(),
                session_id: session.into(),
                kind: "message.created".into(),
                actor_kind: "human".into(),
                actor_id: self.owner.clone(),
                actor_label: Some(name.into()),
                payload,
                now: 4,
                operation_id: format!("op-{name}"),
            },
            imported: true,
        }
    }

    fn lines(&self, session: &str, names: &[&str]) -> Vec<PersonEvent> {
        names.iter().map(|name| self.line(session, name, &[])).collect()
    }

    async fn stored(&self, session: &str) -> Vec<SessionEvent> {
        self.chat.list_session_events(&self.org, session, 0, 500).await.unwrap()
    }

    async fn attach(&self, session: &str, id: &str) {
        let (body, sha256) = (Bytes::from(id.to_owned()), hex::encode(Sha256::digest(id.as_bytes())));
        self.chat
            .create_attachment(NewChatAttachment {
                id: id.into(),
                org_id: self.org.clone(),
                workspace_id: self.ws.clone(),
                session_id: session.into(),
                object_key: format!("old/{id}"),
                file_name: format!("{id}.txt"),
                media_type: "text/plain".into(),
                byte_length: body.len() as i64,
                sha256: sha256.clone(),
                created_by_user_id: self.owner.clone(),
                now: 2,
            })
            .await
            .unwrap();
        let write = StreamWrite {
            org_id: self.org.clone(),
            workspace_id: self.ws.clone(),
            purpose: ObjectPurpose::ChatAttachment,
            created_by_user_id: Some(self.owner.clone()),
            media_type: "text/plain".into(),
            expected: Some((body.len() as i64, sha256)),
            max_bytes: 1024,
            status: ObjectStatus::Stored,
            expires_at: None,
        };
        let object = self.objects.put_stream(write, futures_util::stream::iter([Ok(body)]).boxed(), 3).await.unwrap();
        self.chat.attach_object(&self.org, session, id, &object.id, &object.storage_key, 3).await.unwrap();
    }

    /// What holds an attachment: its status and the event it is bound to.
    async fn holder(&self, session: &str, id: &str) -> (String, Option<String>) {
        let attachment = self.chat.get_attachment(&self.org, session, id).await.unwrap();
        (attachment.status, attachment.event_id)
    }

    async fn put(&self, session: &str, user: &str, role: SessionRole, approver: bool, guest: bool) -> SessionMembership {
        let (org, ws, owner) = (&self.org, &self.ws, &self.owner);
        self.chat.put_member(org, session, ws, user, role, approver, guest, owner, 6).await.unwrap()
    }

    async fn change(
        &self,
        session: &str,
        actor: &str,
        user: &str,
        change: MemberChange,
    ) -> Result<(SessionRole, bool, bool), StoreError> {
        let member = self.chat.change_member(&self.org, session, user, change, actor, 7).await?;
        Ok((member.role, member.approver, member.guest))
    }

    async fn member(&self, session: &str, user: &str) -> (SessionRole, bool, bool) {
        let member = self.chat.effective_member(&self.org, session, user).await.unwrap().unwrap();
        (member.role, member.approver, member.guest)
    }
}

fn sequences(events: &[SessionEvent]) -> Vec<(&str, i64)> {
    events.iter().map(|event| (event.payload["messageId"].as_str().unwrap(), event.sequence)).collect()
}

fn conflict_of<T: std::fmt::Debug>(result: Result<T, StoreError>) -> Value {
    match result.expect_err("must be refused") {
        StoreError::Conflict(body) => body,
        other => panic!("{other:?}"),
    }
}

/// Why a write was refused for good, whatever the caller saw.
fn refusal<T: std::fmt::Debug>(result: Result<T, StoreError>) -> String {
    match result.expect_err("must be refused") {
        StoreError::Refused(reason) => reason.into(),
        StoreError::Policy(reason) => reason,
        StoreError::NotFound => "not_found".into(),
        other => panic!("{other:?}"),
    }
}

/// A retried creation finds the session it made. The same operation in another
/// workspace, or by somebody else, is not that retry and must not be handed
/// that session.
pub async fn a_creation_is_replayed_to_its_own_workspace_and_person(site: &Site) {
    site.store.create_workspace(&site.org, "ws_beside", "Beside", site.context()).await.unwrap();
    let first = site.chat.create_session(site.session("ses_first", "op", SessionStatus::Importing)).await.unwrap();
    let again = site.chat.create_session(site.session("ses_again", "op", SessionStatus::Importing)).await.unwrap();
    assert_eq!(again, first);

    let elsewhere =
        NewSharedSession { workspace_id: "ws_beside".into(), ..site.session("ses_beside", "op", SessionStatus::Active) };
    assert_eq!(refusal(site.chat.create_session(elsewhere).await), "operation_reused");
    let somebody =
        NewSharedSession { created_by_user_id: site.ann.clone(), ..site.session("ses_ann", "op", SessionStatus::Active) };
    assert_eq!(refusal(site.chat.create_session(somebody).await), "operation_reused");
    for refused in ["ses_again", "ses_beside", "ses_ann"] {
        assert!(site.chat.admin_session(&site.org, refused).await.is_err(), "{refused}");
    }

    // Two that race make one session.
    let (one, other) = tokio::join!(
        site.chat.create_session(site.session("ses_one", "race", SessionStatus::Active)),
        site.chat.create_session(site.session("ses_other", "race", SessionStatus::Active)),
    );
    assert_eq!(one.unwrap(), other.unwrap());
}

/// An import that was given up is its creator's to delete, whatever landed in
/// it. Nobody else ever had it in a list, and its operation is free again.
pub async fn an_abandoned_import_goes_with_all_that_landed(site: &Site) {
    let draft = site.open("ses_draft", SessionStatus::Importing).await;
    site.attach("ses_draft", "att_draft").await;
    site.chat.append_person_events(vec![site.line("ses_draft", "a", &["att_draft"])]).await.unwrap();
    let listed = |user: &str| {
        let (chat, org, user) = (site.chat.clone(), site.org.clone(), user.to_owned());
        async move { chat.list_sessions(&org, &user, None).await.unwrap() }
    };
    assert_eq!(listed(&site.owner).await.iter().map(|session| &session.id).collect::<Vec<_>>(), [&draft.id]);
    assert!(listed(&site.ann).await.is_empty());

    assert_eq!(refusal(site.chat.delete_session_data(&site.org, "ses_draft").await), "not_found");
    site.set_status("ses_draft", SessionStatus::Deleting).await;
    site.chat.delete_session_data(&site.org, "ses_draft").await.unwrap();
    assert!(listed(&site.owner).await.is_empty());
    assert!(site.chat.list_session_attachments(&site.org, "ses_draft").await.map_or(true, |left| left.is_empty()));
    let next = NewSharedSession { id: "ses_next".into(), ..site.session("", "create-ses_draft", SessionStatus::Importing) };
    assert_eq!(site.chat.create_session(next).await.unwrap().id, "ses_next");
}

/// An import request stores its lines in the order sent, and what of it landed
/// before is answered in its place. One refused line refuses them all.
pub async fn an_import_lands_whole_in_order_and_once(site: &Site) {
    site.open("ses", SessionStatus::Importing).await;
    let first = site.chat.append_person_events(site.lines("ses", &["a", "b", "c"])).await.unwrap();
    assert_eq!(sequences(&first), [("msg-a", 1), ("msg-b", 2), ("msg-c", 3)]);
    assert_eq!(site.stored("ses").await, first);
    assert_eq!((first[1].actor_label.as_deref(), first[1].created_at), (Some("b"), 4));

    // The answer was lost, and the client sends what it has by now.
    let again = site.chat.append_person_events(site.lines("ses", &["d", "b", "e", "a", "d"])).await.unwrap();
    assert_eq!(sequences(&again), [("msg-d", 4), ("msg-b", 2), ("msg-e", 5), ("msg-a", 1), ("msg-d", 4)]);
    assert_eq!((&again[1], &again[3], &again[4]), (&first[1], &first[0], &again[0]));
    let stored = site.stored("ses").await;
    assert_eq!(stored.len(), 5);

    let mut changed = site.lines("ses", &["f", "b"]);
    changed[1].event.payload["parts"] = json!([]);
    assert_eq!(conflict_of(site.chat.append_person_events(changed).await), json!({"reason": "operation_id_conflict"}));
    let mut doubled = site.lines("ses", &["f", "c"]);
    doubled[1].event.operation_id = "another".into();
    assert_eq!(conflict_of(site.chat.append_person_events(doubled).await)["id"], first[2].id.as_str());
    let mut twice = site.lines("ses", &["f", "f"]);
    twice[1].event.operation_id = "another".into();
    assert_eq!(conflict_of(site.chat.append_person_events(twice).await)["payload"]["messageId"], "msg-f");
    assert_eq!(site.stored("ses").await, stored, "a refused request stores nothing");

    // Somebody started using it: nothing more is imported, and what was sent
    // once is still answered.
    site.set_status("ses", SessionStatus::Active).await;
    let late = site.chat.append_person_events(site.lines("ses", &["a", "g"])).await;
    assert_eq!(refusal(late), "session_not_importing");
    assert_eq!(site.chat.append_person_events(site.lines("ses", &["c", "a"])).await.unwrap(), [first[2].clone(), first[0].clone()]);
    let mut own = site.line("ses", "h", &[]);
    own.imported = false;
    assert_eq!(site.chat.append_person_events(vec![own]).await.unwrap()[0].sequence, 6, "refused lines took no number");
    assert!(site.chat.append_person_events(Vec::new()).await.unwrap().is_empty());
}

/// A hundred lines are one import request, and every one of them is there.
pub async fn an_import_of_a_hundred_lines_is_numbered_without_a_gap(site: &Site) {
    site.open("ses", SessionStatus::Importing).await;
    let names: Vec<String> = (0..100).map(|n| format!("{n:03}")).collect();
    let names: Vec<&str> = names.iter().map(String::as_str).collect();
    let stored = site.chat.append_person_events(site.lines("ses", &names)).await.unwrap();
    assert!(stored.iter().zip(1..).all(|(event, sequence)| event.sequence == sequence));
    assert_eq!(site.stored("ses").await, stored);
    let last = site.chat.session_last_sequences(&site.org, &["ses".into()]).await.unwrap();
    assert_eq!(last["ses"], 100);
}

/// Each attachment belongs to the first line naming it, and one that cannot be
/// bound refuses every line with it.
pub async fn an_import_binds_each_attachment_to_its_first_line(site: &Site) {
    site.open("ses", SessionStatus::Importing).await;
    for id in ["att_a", "att_b", "att_c"] {
        site.attach("ses", id).await;
    }
    let refused = vec![site.line("ses", "one", &["att_a"]), site.line("ses", "two", &["att_missing"])];
    let refused = conflict_of(site.chat.append_person_events(refused).await);
    assert_eq!(refused, json!({"reason": "attachment_unknown", "attachmentId": "att_missing"}));
    assert!(site.stored("ses").await.is_empty());
    assert_eq!(site.holder("ses", "att_a").await, ("pending".into(), None));

    let lines = vec![
        site.line("ses", "one", &["att_b", "att_a"]),
        site.line("ses", "two", &[]),
        site.line("ses", "three", &["att_a", "att_c"]),
    ];
    let stored = site.chat.append_person_events(lines).await.unwrap();
    for (attachment, line) in [("att_a", 0), ("att_b", 0), ("att_c", 2)] {
        let bound = ("available".to_owned(), Some(stored[line].id.clone()));
        assert_eq!(site.holder("ses", attachment).await, bound, "{attachment}");
    }
}

/// A change of a member touches what it names and nothing else, and one made on
/// an older role than they have is refused with what they are now.
pub async fn a_member_change_leaves_the_rest_alone(site: &Site) {
    site.open("ses", SessionStatus::Active).await;
    let (owner, ann, ben) = (site.owner.as_str(), site.ann.as_str(), site.ben.as_str());
    let to = |expected: SessionRole, role: SessionRole| MemberChange {
        expected_role: Some(expected),
        role: Some(role),
        ..MemberChange::default()
    };
    use SessionRole::{Maintainer, Member, Owner, Viewer};
    site.put("ses", ann, Member, true, false).await;
    site.put("ses", ben, Member, false, true).await;

    // A guest stays one, whatever their role becomes.
    assert_eq!(site.change("ses", owner, ben, to(Member, Viewer)).await.unwrap(), (Viewer, false, true));
    assert_eq!(site.change("ses", owner, ben, to(Viewer, Member)).await.unwrap(), (Member, false, true));
    let approve = MemberChange { approver: Some(true), ..MemberChange::default() };
    assert_eq!(refusal(site.change("ses", owner, ben, approve).await), "guest capability ceiling");
    assert_eq!(refusal(site.change("ses", owner, ben, to(Member, Maintainer)).await), "guest capability ceiling");
    assert_eq!(site.member("ses", ben).await, (Member, false, true));

    // Two people change Ann at once: the second sees what the first made of her.
    let revision = site.chat.admin_session(&site.org, "ses").await.unwrap().policy_revision;
    assert_eq!(site.change("ses", owner, ann, to(Member, Maintainer)).await.unwrap(), (Maintainer, true, false));
    let current = conflict_of(site.change("ses", owner, ann, to(Member, Viewer)).await);
    assert_eq!((&current["userId"], &current["role"], &current["approver"]), (&json!(ann), &json!("maintainer"), &json!(true)));
    assert_eq!(site.member("ses", ann).await, (Maintainer, true, false));
    assert_eq!(site.chat.admin_session(&site.org, "ses").await.unwrap().policy_revision, revision + 1);

    // Back to a member, who keeps approving until that is changed by itself.
    assert_eq!(site.change("ses", owner, ann, to(Maintainer, Member)).await.unwrap(), (Member, true, false));
    let disapprove = MemberChange { approver: Some(false), ..MemberChange::default() };
    assert_eq!(site.change("ses", owner, ann, disapprove).await.unwrap(), (Member, false, false));

    // Who may do it, and how far, is decided on the same rows.
    assert_eq!(refusal(site.change("ses", ann, ben, to(Member, Viewer)).await), "session member management revoked");
    site.change("ses", owner, ann, to(Member, Maintainer)).await.unwrap();
    assert_eq!(refusal(site.change("ses", ann, owner, to(Owner, Member)).await), "session member management revoked");
    assert_eq!(refusal(site.change("ses", ann, ben, to(Member, Owner)).await), "guest capability ceiling");
    assert_eq!(refusal(site.change("ses", owner, owner, to(Owner, Member)).await), "last owner cannot be demoted");
    assert_eq!(refusal(site.change("ses", owner, "usr_nobody", approve).await), "not_found");
    assert_eq!(refusal(site.change("ses_other", owner, ann, approve).await), "not_found");
}

/// The ceiling on a role follows the seat in the workspace as it is when the
/// role is given. Changing something else does not ask for it again.
pub async fn a_member_change_keeps_to_the_seat_they_have(site: &Site) {
    site.open("ses", SessionStatus::Active).await;
    let (owner, ann) = (site.owner.as_str(), site.ann.as_str());
    site.put("ses", ann, SessionRole::Member, false, false).await;
    site.store
        .set_workspace_member(&site.org, &site.ws, ann, WorkspaceRole::Member, site.context())
        .await
        .unwrap();
    let promote = MemberChange {
        expected_role: Some(SessionRole::Member),
        role: Some(SessionRole::Maintainer),
        ..MemberChange::default()
    };
    assert_eq!(refusal(site.change("ses", owner, ann, promote).await), "session role exceeds grant ceiling");
    let approve = MemberChange { approver: Some(true), ..MemberChange::default() };
    assert_eq!(site.change("ses", owner, ann, approve).await.unwrap(), (SessionRole::Member, true, false));
}
