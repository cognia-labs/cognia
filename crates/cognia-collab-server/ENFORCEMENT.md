# P2c admission inventory

`S` = `/v1/orgs/{org_id}/chat-sessions/{session_id}`;
`D` = `/v1/orgs/{org_id}/canvas-documents/{document_id}`;
`W` = `/v1/orgs/{org_id}/workspaces/{workspace_id}`.

New admission requires `available`. Existing writes accept `available` and
`existing-only`; `read-only` refuses them. Recovery bypasses rollout, while
retaining ordinary authorization. A supplied protocol below the stored resource
contract refuses mutations (including recovery mutations); read tickets remain
reads. The legacy chat 426 floor is unchanged.

Every mutation in the three scoped routers is classified below. Store methods
read policy inside their existing memory lock / PostgreSQL transaction; PostgreSQL
resource admission locks the session/document before reading the complete bounded
policy set in one statement snapshot, including all transitive prerequisites. Byte upload
and cursor checks use the same store admission helper before publishing bytes or
frames. Metadata commit / file dispatch rechecks admission in its own transaction.
Canvas sockets retain the REST ticket issuer's protocol on every frame; a ticket
issued without the header retains legacy `None`, independently of handshake
headers. Chat streams accept no inbound writes. A blocked file write remains
pending and eligible for a later poll after rollout recovers; the poll scans past
it to find authorized reads. Contract incompatibility and policy-store failure
remain errors and are not skipped.

| Route / method                                                  | Handler → store method                                                  | Feature                                                | Required state                                                                                                       |
| --------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `POST W/chat-sessions`                                          | `create_session → create_session`                                       | shared-chat                                            | available (including importing/conversion creation)                                                                  |
| `PATCH S`                                                       | `patch_session → patch_session`                                         | shared-chat                                            | available for importing → active; existing write otherwise                                                           |
| `DELETE S`                                                      | `delete_session → patch_session(Deleting), delete_session_data`         | shared-chat                                            | recovery                                                                                                             |
| `POST S/members`                                                | `put_member → put_member`                                               | shared-chat                                            | existing write                                                                                                       |
| `PATCH S/members/{user_id}`                                     | `patch_member → change_member`                                          | shared-chat                                            | existing write                                                                                                       |
| `DELETE S/members/{user_id}`                                    | `remove_member → remove_member`                                         | shared-chat                                            | recovery (leave/remove)                                                                                              |
| `POST S/invites`                                                | `create_invite → create_invite`                                         | shared-chat                                            | available, link and targeted                                                                                         |
| `DELETE S/invites/{invite_id}`                                  | `revoke_invite → revoke_invite`                                         | shared-chat                                            | recovery                                                                                                             |
| `POST /v1/orgs/{org_id}/chat-invites/accept`                    | `accept_invite → accept_invite`                                         | shared-chat                                            | existing write (member add)                                                                                          |
| `POST /v1/orgs/{org_id}/chat-invites/{invite_id}/accept`        | `accept_targeted_invite → accept_targeted_invite`                       | shared-chat                                            | existing write (member add)                                                                                          |
| `POST S/events`                                                 | `append_event → append_person_events`                                   | shared-chat                                            | existing write (post/correct/redact)                                                                                 |
| `POST S/import`                                                 | `import_events → append_person_events`                                  | shared-chat                                            | existing write (its creator, while importing)                                                                        |
| `POST S/break-glass`                                            | `create_break_glass → create_break_glass_grant`                         | shared-chat                                            | recovery/read authorization, contract checked                                                                        |
| `POST S/break-glass/{grant_id}/revoke`                          | `revoke_break_glass → revoke_break_glass_grant`                         | shared-chat                                            | recovery (ending emergency access is never held back by rollout)                                                     |
| `POST S/stream-tickets`                                         | `create_stream_ticket`                                                  | shared-chat                                            | read, rollout bypassed                                                                                               |
| `POST S/run-leases`                                             | `acquire_run_lease → acquire_run_lease`                                 | shared-chat-execution                                  | available                                                                                                            |
| `POST S/run-leases/{lease_id}/heartbeat`                        | `heartbeat_run_lease → heartbeat_run_lease`                             | shared-chat-execution                                  | existing write (renewal refused under read-only)                                                                     |
| `DELETE S/run-leases/{lease_id}`                                | `release_run_lease → release_run_lease`                                 | shared-chat-execution                                  | recovery (released/failed)                                                                                           |
| `POST S/approvals`                                              | `create_approval → create_approval`                                     | shared-chat-execution                                  | existing write (no new tool approvals under kill)                                                                    |
| `PATCH S/approvals/{approval_id}`                               | `resolve_approval → resolve_approval`                                   | shared-chat-execution                                  | available for high-risk approval; existing write for ordinary approval; recovery for denial                          |
| `POST S/queue`                                                  | `enqueue_run_input → enqueue_run_input`                                 | shared-chat-execution                                  | available                                                                                                            |
| `POST S/queue/claim`                                            | `claim_run_queue → claim_run_queue`                                     | shared-chat-execution                                  | available                                                                                                            |
| `DELETE S/queue/{item_id}`                                      | `cancel_run_queue_item → cancel_run_queue_item`                         | shared-chat-execution                                  | recovery                                                                                                             |
| `POST S/steer`                                                  | `steer_run → append_session_event(run.steered)`                         | shared-chat-execution                                  | existing write                                                                                                       |
| `POST S/runs/{run_id}/events`                                   | `append_run_event → append_session_run_event`                           | shared-chat-execution; shared-chat for message content | available for run.started; existing write for messages/run.paused; recovery for run.completed/run.failed             |
| `POST S/attachments`                                            | `create_attachment → create_attachment`                                 | shared-chat                                            | existing write                                                                                                       |
| `POST S/attachments/{attachment_id}/commit`                     | `commit_attachment → commit_attachment`                                 | shared-chat                                            | existing write                                                                                                       |
| `POST S/attachments/{attachment_id}/upload-ticket`              | `create_attachment_upload_ticket → admit_session_write`                 | shared-chat                                            | existing write                                                                                                       |
| `POST S/attachments/{attachment_id}/download-ticket`            | `create_attachment_download_ticket`                                     | shared-chat                                            | read, rollout bypassed; binding an old message's verified attachment is an existing write, retried after read-only   |
| `DELETE S/attachments/{attachment_id}`                          | `delete_attachment → delete_attachment`                                 | shared-chat                                            | recovery                                                                                                             |
| `PUT /v1/orgs/{org_id}/chat-attachment-objects/{attachment_id}` | `upload_attachment → authorize_attachment_ticket → admit_session_write` | shared-chat                                            | existing write, rechecked after ticket redemption                                                                    |
| `PUT S/file-host`                                               | `register_host → admit_session_write, put_host`                         | shared-chat                                            | existing write                                                                                                       |
| `DELETE S/file-host`                                            | `unregister_host → delete_host`                                         | shared-chat                                            | recovery                                                                                                             |
| `POST S/file-host/claim`                                        | `claim → claim_next`                                                    | shared-chat                                            | existing write for changing file ops; skip rollout-blocked writes during this poll so later list/stat/read can drain |
| `PUT S/file-host/grants/{grant_id}`                             | `mirror_grant → put_grant`                                              | shared-chat                                            | existing write                                                                                                       |
| `DELETE S/file-host/grants/{grant_id}`                          | `revoke_mirrored_grant → revoke_grant`                                  | shared-chat                                            | recovery                                                                                                             |
| `PUT S/file-host/requests/{request_id}/result`                  | `host_store_result → admit_session_contract`                            | shared-chat                                            | read/drain delivery; authentication and pinned contract checked, rollout bypassed                                    |
| `POST S/file-host/requests/{request_id}/complete`               | `host_complete → complete_request`                                      | shared-chat                                            | recovery/drain                                                                                                       |
| `POST S/file-requests`                                          | `create_request → create_request`                                       | shared-chat                                            | existing write for changing file ops; recovery/read otherwise                                                        |
| `PUT S/file-requests/{request_id}/upload`                       | `upload_request_bytes → admit_session_write, mark_uploaded`             | shared-chat                                            | existing write (upload)                                                                                              |
| `POST W/canvas-documents`                                       | `create_document → create_document`                                     | canvas-collaboration                                   | available                                                                                                            |
| `PATCH D`                                                       | `patch_document → rename_document`                                      | canvas-collaboration                                   | existing write                                                                                                       |
| `DELETE D`                                                      | `remove_document → delete_document`                                     | canvas-collaboration                                   | existing write                                                                                                       |
| `POST D/updates`                                                | `push_update → append_update`                                           | canvas-collaboration                                   | existing write                                                                                                       |
| `POST D/snapshots`                                              | `push_snapshot → store_snapshot`                                        | canvas-collaboration                                   | existing write                                                                                                       |
| `POST D/comments`                                               | `create_comment → create_comment`                                       | canvas-collaboration                                   | existing write                                                                                                       |
| `PATCH D/comments/{comment_id}`                                 | `patch_comment → update_comment`                                        | canvas-collaboration                                   | existing write                                                                                                       |
| `DELETE D/comments/{comment_id}`                                | `remove_comment → delete_comment`                                       | canvas-collaboration                                   | existing write                                                                                                       |
| `POST D/versions`                                               | `create_version → create_version`                                       | canvas-collaboration                                   | existing write                                                                                                       |
| `POST D/stream-tickets`                                         | `create_stream_ticket`                                                  | canvas-collaboration                                   | read, rollout bypassed; capture REST protocol header in the ticket                                                   |
| `D/stream` operation frame                                      | `handle_frame → admit_document_write, append_update`                    | canvas-collaboration                                   | existing write with ticket-pinned client contract; typed error frame, socket stays open                              |
| `D/stream` cursor/selection/awareness frames                    | `handle_frame → admit_document_write`                                   | canvas-collaboration                                   | existing write with ticket-pinned client contract; typed error frame, socket stays open                              |
| `D/stream` presence/sync frames                                 | `handle_presence / handle_sync`                                         | canvas-collaboration                                   | read, rollout bypassed                                                                                               |

All scoped GET routes (lists, content/history, run state, audit, export
authorization, live-file reads, streams, Canvas sync/presence) bypass rollout.
There is no reaction-specific mutating handler in the current chat router;
`append_event` accepts only message.created/corrected/redacted. No route was added
for an operation the existing protocol does not support.

`org-governance` is client presentation only: existing org/workspace membership,
invitation, ownership, file-sharing-policy and notification administration retain
their existing authorization, with no new server feature gate. `environment-binding`
has no collab-server route; its Host owner enforces P1. The process master switches
still unmount chat/Canvas routes when disabled (A05); rollout pause/kill do not.

The new admission module keeps transport context and transactional enforcement out
of the pure rollout evaluator. Migration 0017 adds the pinned columns; the named
protocol constant supplies creation values and `/health`.

## Membership lifecycle routes (ADR-0149, 2026-12-05)

These are org-governance routes: no rollout gate, ordinary authorization only,
each decided again inside the store's lock or transaction.

| Route / method                                                                        | Handler → store method                                                               | Who                                                                           | Refusals                                                                                                                                                      |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DELETE W/members/me` (`?successorUserId=`)                                           | `leave_workspace → leave_workspace`                                                  | any seat holder whose grant reaches `W`                                       | 404 no seat; 409 `last_maintainer` (an org member, no other org-member maintainer, no successor); 409 `successor_ineligible`                                  |
| `PUT W/members/{user_id}`                                                             | `set_workspace_member → set_workspace_member` (`createOnly`)                         | `workspace.members.manage`                                                    | 409 `seat_already_exists`                                                                                                                                     |
| `PATCH W/members/{user_id}`                                                           | `set_workspace_member → set_workspace_member` (`updateOnly`)                         | `workspace.members.manage`                                                    | 409 `seat_changed` when the seat is gone or has run out                                                                                                       |
| `GET /v1/orgs/{org_id}/members`                                                       | `list_org_roster → org_roster, owned_session_counts` (this page's people)            | org owner or admin with an org-wide grant                                     | 403 anybody else, a workspace-scoped grant included                                                                                                           |
| `PUT /v1/orgs/{org_id}/members/{user_id}/pause`                                       | `put_member_pause → set_org_member_paused`                                           | org owner for admins and members, admin for members                           | 400 blank reason, 403 self or owner, 404 no organization member, 409 `directory_paused`                                                                       |
| `PUT W/members/{user_id}/expiry`                                                      | `set_workspace_seat_expiry → set_workspace_seat_expiry`                              | `workspace.members.manage`; a maintainer's seat only by an org owner or admin | 400 past or beyond 366 days; 403; 404 no seat; 409 `seat_expiry_changed` when `expectedExpiresAt` (required) is not the seat's end                            |
| `POST W/members/batch`                                                                | `assign_members → grant_workspace_seat` once per person (`createOnly`)               | as `PUT W/members/{user_id}`, decided per person                              | 400 blank reason, bad end, not 1 to 100 people; 403; 404; 409 `workspace_archived` / `workspace_retired`; one person's refusal is their result                |
| `GET /v1/orgs/{org_id}/workspace-seats` (`q`, `role`)                                 | `workspace_seats → workspace_seat_holders`                                           | org owner or admin with an org-wide grant                                     | 400 neither filter; 403                                                                                                                                       |
| `GET /v1/orgs/{org_id}/access-explanations` (`userId`, `workspaceId`)                 | `explain_access → access_facts`, explained by `actions_for`                          | org owner or admin with an org-wide grant                                     | 403; 404 no such workspace                                                                                                                                    |
| `POST W/access-requests`                                                              | `request_access → create_access_request`                                             | an unpaused org member, or anyone seated in the organization                  | 400 long note; 404 no workspace or no standing (one answer); 409 `workspace_retired`, `access_already_held`, `access_request_exists`                          |
| `GET /v1/orgs/{org_id}/access-requests` (`mine`, `workspaceId`, `status`, `cursor`)   | `list_requests → list_access_requests`                                               | the caller's own; others' for `workspace.members.manage` in the workspace     | 403                                                                                                                                                           |
| `POST /v1/orgs/{org_id}/access-requests/{id}/review`                                  | `review_request → review_access_request` (the seat and the decision commit together) | `workspace.members.manage`; a maintainer seat only by an org owner or admin   | 400; 403 the requester; 404 anybody else; 409 `request_already_resolved`, `requester_ineligible`, `member_paused`, `workspace_archived` / `workspace_retired` |
| `POST /v1/orgs/{org_id}/access-requests/{id}/withdraw`                                | `withdraw_request → withdraw_access_request`                                         | the requester                                                                 | 404 anybody else; 409 `request_already_resolved`                                                                                                              |
| `GET /v1/orgs/{org_id}/access-reviews` (`workspaceId`, `cursor`)                      | `list_reviews → due_reviews`                                                         | anybody in the organization, about what they answer for                       | 403 outside the grant or the organization                                                                                                                     |
| `POST /v1/orgs/{org_id}/access-reviews/confirm`                                       | `confirm_review → keep_standing`                                                     | whoever answers for that item, re-checked under the membership locks          | 400 blank reason; 403; 404 gone; 409 `review_subject_changed` (another role, or an end), `member_paused`                                                      |
| `PUT /v1/orgs/{org_id}/access-review-policy`                                          | `set_policy → set_review_period`                                                     | org owner or admin with an org-wide grant                                     | 400 another period or blank reason; 403                                                                                                                       |
| `GET /v1/orgs/{org_id}/members/{user_id}/resources`                                   | `member_resources`                                                                   | org owner or admin with an org-wide grant                                     | 403                                                                                                                                                           |
| `GET /v1/orgs/{org_id}/departures` (`cursor`)                                         | `departures`                                                                         | org owner or admin with an org-wide grant                                     | 403                                                                                                                                                           |
| `GET /v1/orgs/{org_id}/team-services/{service_id}/candidates` (`cursor`)              | `candidates → service_candidates`                                                    | org owner or admin with an org-wide grant                                     | 403; 404 no such service                                                                                                                                      |
| `POST /v1/orgs/{org_id}/team-services/{service_id}/handover`                          | `hand_over → hand_over_service`                                                      | org owner or admin, re-checked under the membership locks                     | 400 blank reason; 403; 404 gone; 409 `service_changed`, `recipient_ineligible`, `member_paused`, `workspace_archived`, `workspace_retired`                    |
| `GET /v1/orgs/{org_id}/execution-capacity` (`cursor`)                                 | `capacity → execution_capacity`                                                      | org owner or admin with an org-wide grant                                     | 403                                                                                                                                                           |
| `POST /v1/orgs/{org_id}/run-grants` (`workspaceId`)                                   | `run_grant`                                                                          | an organization member, about their own runs and the grants they gave or got  | 403; 409 `run_ended`, `recipient_ineligible`, `run_grant_ended`                                                                                               |
| seat-expiry sweeper (every 60 s)                                                      | `seat_expiry::sweep_lapsed_seats → lapsed_seats, expire_workspace_seat`              | the server                                                                    | a seat renewed before its removal is kept (end re-checked under the lock)                                                                                     |
| `POST /v1/invitations/accept`, `POST /v1/orgs/{org_id}/invitations/accept` (targeted) | `check_invitation_recipient → LogtoManagement::get_user_primary_email`               | the invitation's recipient only                                               | 409 `recipient_mismatch` before the token is spent                                                                                                            |
| `POST /v1/orgs/{org_id}/workspaces`                                                   | `create_shared_workspace → create_workspace`                                         | org owner or admin with an org-wide grant (re-checked on the locked org row)  | 400 bad name or id; 403; 409 `workspace_exists`                                                                                                               |
| `PATCH W` (`expectedUpdatedAt`, `name`, `state`, `reason`)                            | `change_shared_workspace → change_workspace` (`apply_workspace_change`)              | org owner or admin with an org-wide grant (re-checked on the locked org row)  | 400 nothing to change or blank reason; 403; 404; 409 with the current row, `workspace_archived` / `workspace_retired` (rename), `invalid_transition`          |
| any write into a workspace that is not `active`, deleting and sharing included        | `workspace_refusal` (memory), `pg_workspace_writable` (`FOR SHARE`), admission       | everybody                                                                     | 409 `workspace_archived` / `workspace_retired`; seat removal, leave, revoking, sweepers and `ContractOnly` recovery are not refused                           |
| workspace purge sweeper (every 300 s)                                                 | `workspace_purge::sweep_retired_workspaces → purgeable_workspaces, purge_workspace`  | the server                                                                    | a workspace restored before its purge is kept (state and `purge_after` re-checked under the row lock)                                                         |

### Temporary member leave

The people view requests `GET /v1/orgs/{org_id}/members?pausedOnly=true` to
filter before pagination. A paused row includes `pausedAt` in milliseconds
and its retained seats. A directory suspension also sets `pausedByDirectory`.
Only the directory can restore a member it has deactivated.

Send `{"paused":true,"reason":"Leave"}` to the pause route and set `paused`
to `false` to resume. Repeating the same decision preserves its timestamp
and adds no duplicate audit record. Pausing withdraws the person's standing
in this organization. The existing Host stream carries `offboarded` to stop
current work. The audit records `org.member.paused`. Authorship, organization
role and workspace seats remain, and seat expiry continues. Shared chat
memberships end, conversations pass to eligible owners or await handover, and
outstanding invitations issued by the person are canceled.

Resuming publishes `role_changed` and records `org.member.resumed`. Their
retained role and unexpired seats become effective again. Chat memberships
require a new invitation, and transferred conversations keep their new
owners. Removing the person from the organization clears the retained seats.
Migration 0030 uses a PostgreSQL 15+ security-invoker view for workspace
seats so the existing row policies apply to the calling role.

### Asking for a seat

A request (migration 0037) is pending until it is approved, denied or
withdrawn, and one person has at most one pending request per workspace.
Approving writes the seat with the ordinary seat writer in the transaction
that resolves the request. A seat held by then is kept, with its role and
end, and reported as granted. The audit records `workspace.access.requested`,
`.approved`, `.denied` and `.withdrawn` beside `workspace.member.changed`.

The feed sends two `access_request` frames per change. The one for the
workspace's readers does not name the requester; the one for the requester
does not name the workspace. `workspace.access_requested` notifies everyone
who may decide, `workspace.access_decided` the requester, with the workspace
only when the request was approved.

### Reviewing standing without an end

`access_review_policies` (migration 0038) holds the period of an organization
that reviews: 90, 180 or 365 days. Without a row the review is off, which is
the default. While it is on, a guest's seat, a maintainer's seat, and an
organization owner or admin are due once their role or end last changed, or
they were last kept, a period ago. Seats with an end, paused people, retired
workspaces and seats a directory group grants are never due.

Due items are computed on each read. Whoever answers for an item is computed
too: a guest's seat goes to its workspace's maintainers, or to the
organization's owners and admins where it has none; a maintainer's seat to
those owners and admins; an owner or admin to the owners. Nobody answers for
themselves, and an item nobody else can answer for is not listed.

Keeping is the only write of its own, and it commits with
`workspace.member.reviewed` or `org.member.reviewed`. An end, a removal and a
role change use their ordinary routes. A trigger on both membership tables
restarts the period whenever a role or an end changes, whichever writer did
it. Nothing here ends anybody's access when no one answers.

The seat reminders' clock also records `workspace.access_review_due`: one per
person every 30 days at most, however many items wait. It names a workspace
when what waits is a guest there, and none when it is for the organization's
people page. The feed's `access_review` frame says an item was kept or the
period changed.

### What a member holds beyond their seats

Pausing or removing a member, by hand or from the directory, revokes every run
grant they gave or got, seals their private storage for 30 days and pauses the
team services they answer for, in the transaction that withdraws their
standing. Their Hosts stop the runs. Restoring them brings none of it back.
`resources` counts what a decision would touch before it is made, `departures`
lists the storage still kept and the services still paused. Neither says what
is inside anything.

These lists, access requests and access reviews come at most 200 rows at a time.
`nextCursor` asks for the rows after them and is null on the last page, and a
`total` counts what a cut list leaves out.

A handover makes somebody else answer for a paused service and starts it, and
commits with `workspace.service.handed_over`. The new person has to be able to
request execution in the service's workspace. `candidates` lists everybody that is true of.

`execution-capacity` adds up what unsettled runs reserved on every Host
against `COLLAB_EXECUTION_LIMITS`. Traffic and provider cost are recorded
nowhere and are not in the answer.

### Access to one run

The owner of an active workspace run offers another member `private.content.read`
or `private.run.stop` on it for at most 15 minutes. The recipient has to be able
to open the run's workspace. An offer opens nothing until the recipient confirms
it with the id of the device they will use, and confirming again moves it to
another device. Either side ends it. It also ends with the run, its generation,
its time, or the standing of either of them. Only the recipient is told which
device it is confirmed for. `run.grant_offered` notifies the recipient, and a
`run_grant` frame goes to each of the two and nobody else.

Run grants take no lock shared between organizations. Issuing holds the two
membership rows that withdrawing standing locks first, so a grant is either
revoked by the withdrawal or refused after it. Execution admission and
partition checks do keep the shared fence.

### Rosters and expiry notices

Directory rows with `rosterBatch: true` support `POST /v1/orgs/{org}/workspace-rosters`
with a JSON array of 1–20 workspace IDs. The response maps each readable ID
to a roster, including empty rosters. A missing key removes that projection.
A failed request leaves its rows intact. Only callers with full organization
management scope see organization roles in the batch. The app publishes
the open workspace first and uses individual reads with older deployments.

Migration 0031 adds the notification kind, preferences and delivery receipts.
`GET` and `PUT /v1/orgs/{org}/notifications/seat-reminders` read and replace
the caller's preference for the organization. Send `{"days":14}` to change the
default of 7 days. The other choices are 1 and 30. The server checks every
five minutes. Seat holders and people who can renew that specific seat each
receive one inbox entry per end date in their own window. Reconnecting
clients skip obsolete entries while advancing the cursor. An entry carries
`workspaceState` as it is when read, because only a seat in an active
workspace can be renewed. The renewal page
checks the workspace, holder, end date and current authority before opening.

For delivery while all clients are asleep, set `COLLAB_SEAT_PUSH_URL` to the
deployment's HTTPS push gateway. The POST carries `orgId`, `recipientUserId`,
`notificationId`, `kind` and `expiresAt`. The gateway must resolve subscriptions,
honor user preferences and deduplicate on the notification ID in
`Idempotency-Key`. A 2xx acknowledges delivery. Timeouts and other responses
leave the same pending ID for the next sweep while the seat is still due
and the notice unread. The inbox works without a gateway.

### Enterprise provisioning

Use PostgreSQL 15 or newer and apply migrations through 0039 with the
migration role before enabling the connector. Keep the existing tenant
table grants for the application role on the new tables. Deploy the
notification changes together to every server before sending reminders.
The earlier 0026 migration on older binaries only accepts the old kinds, and
so do 0031 on binaries older than 0037 and 0037 on binaries older than 0038, and 0038
on binaries older than 0039.

Previewing a reconciliation reads one snapshot and locks nothing. Applying it
takes the locks and refuses with `directory_plan_changed` if the plan moved.
`mappingDetails` names every changed group and workspace pair.

`COLLAB_SCIM_DIRECTORIES` is an optional JSON object keyed by Cognia
organization ID. Each entry requires these fields.

| Field         | Meaning                                                                                |
| ------------- | -------------------------------------------------------------------------------------- |
| `actorUserId` | Active owner or admin responsible for this connector and its audit trail.              |
| `tokenSha256` | Lowercase hex SHA-256 digest of this organization's dedicated bearer credential.       |
| `groups`      | Group external ID to workspace ID to role, e.g. `{"group-42":{"project-1":"viewer"}}`. |

Point the upstream provisioning client at
`/v1/orgs/{org}/scim/v2` over HTTPS. The organization must already be linked
to its Logto organization. Configure User `externalId` to match the immutable
subject used for sign-in, and supply `userName`. Group `externalId` must be
stable across renames. Group members use the Cognia IDs returned by Users.
The connector manages local standing. The upstream provider owns identity
creation and authentication.

The supported [SCIM resources](https://www.rfc-editor.org/rfc/rfc7643.html)
and [protocol operations](https://www.rfc-editor.org/rfc/rfc7644.html) form
a subset. Use `ServiceProviderConfig`, `Users` and `Groups`, individual
GET/POST/PUT/PATCH/DELETE operations, equality filters on `id`, `externalId`,
`displayName` or `userName`, and `startIndex` / `count` pages of up to 200.
User PATCH covers name, display name and active status. Group PATCH covers
display name and membership, including removal by member ID. There is no
bulk endpoint, password management, sort or ETag support.

- Each update commits the directory revision and affected standing together.
  Replay the same input after a lost acknowledgement. After a revision
  conflict, fetch the latest resource before retrying.
- Overlapping groups give the strongest mapped seat. Manual and temporary
  seats require explicit resolution before a group can take ownership.
  Owners, admins and the connector actor are protected from directory edits.
- Setting `active` to false pauses membership. The directory owns resumption.
  A manual pause must be resolved in People. Deleting a user offboards them,
  removing even manual seats and group links. A later join needs fresh seat
  assignments. Prior authorship and completed chat handovers remain intact.
- A new group starts with the configured mapping. Existing groups keep
  their last applied mapping until reconciliation. For a configuration
  change, preview in People or GET `/v1/orgs/{org}/directory/reconciliation`
  and POST the returned `plan` field. An outdated plan requires a fresh
  preview. The connector can also GET `Reconcile` for drift and explicitly
  POST `Reconcile` to converge to current configuration.
- Reconciliation compares managed entries with Cognia standing. A change
  the upstream never sent still requires a retry or resync from the provider.
  The store serializes directory writes per organization. Measure the full
  reconciliation cost with the target directory before a large rollout.
