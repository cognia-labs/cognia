//! What one paired device may do on the terminal wire (ADR-0274).
//!
//! The durable terminal host authorizes a remote client as a whole: once the
//! socket is up it may list, attach to and spawn anything. That fits
//! `terminal.open`. A device let into a single session needs the wire cut down
//! to that session, and it is cut here, in the adapter that owns the socket,
//! rather than in the host process: that process outlives upgrades, and one
//! started by an older build would not know the limit existed.
//!
//! The gate is pure. `ws_terminal` drives it from both the WebSocket and the
//! DataChannel loop and refreshes it every second.

use std::collections::{BTreeMap, BTreeSet};

use cognia_companion_security::security_store::SecurityStore;
use cognia_companion_security::terminal_session_grants::TerminalSessionMode;
use cognia_terminal::protocol::{FrameKind, TerminalErrorCode, TerminalFrame};
use serde_json::Value;
use uuid::Uuid;

/// Sequence of the commands the gate itself sends to the host. The host's
/// answers to them are swallowed; a client counts up from 1 and never gets
/// here.
const GATE_SEQUENCE: u64 = u64::MAX;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TerminalAccess {
    /// `terminal.open`: every hosted terminal.
    Full,
    /// Only these sessions. Never empty.
    Sessions(BTreeMap<Uuid, TerminalSessionMode>),
}

/// The access `device_id` has at `now`; `None` for none at all, and for any
/// store failure.
pub fn terminal_access(
    store: &SecurityStore,
    tenant_id: &str,
    device_id: &str,
    now: i64,
) -> Option<TerminalAccess> {
    if device_id.is_empty() {
        return None;
    }
    if store
        .has_capability(tenant_id, device_id, "terminal.open")
        .unwrap_or(false)
    {
        return Some(TerminalAccess::Full);
    }
    let sessions: BTreeMap<_, _> = store
        .live_terminal_session_grants(tenant_id, device_id, now)
        .ok()?
        .into_iter()
        .filter_map(|grant| Some((Uuid::parse_str(&grant.session_id).ok()?, grant.mode)))
        .collect();
    (!sessions.is_empty()).then_some(TerminalAccess::Sessions(sessions))
}

/// Where a frame from the device goes.
#[derive(Debug, PartialEq)]
pub enum Inbound {
    ToHost(TerminalFrame),
    /// Refused; this error answers the device.
    ToDevice(TerminalFrame),
}

/// What a frame from the host turns into.
#[derive(Debug, Default, PartialEq)]
pub struct Outbound {
    pub to_device: Option<TerminalFrame>,
    pub to_host: Vec<TerminalFrame>,
}

/// What a changed grant asks of a live connection.
#[derive(Debug, PartialEq)]
pub enum Refresh {
    Continue {
        to_host: Vec<TerminalFrame>,
    },
    /// The device lost a session it is attached to. Send these, then close:
    /// what remains is reached by a new connection.
    Close {
        to_host: Vec<TerminalFrame>,
    },
}

pub struct TerminalGate {
    access: TerminalAccess,
    /// This device's id on the host's roster and controller lease.
    client_id: String,
    attached: BTreeSet<Uuid>,
}

fn command(kind: FrameKind, session_id: Uuid) -> TerminalFrame {
    TerminalFrame::command(kind, session_id, GATE_SEQUENCE, Vec::new())
}

fn refusal(frame: &TerminalFrame, code: TerminalErrorCode, message: &str) -> Inbound {
    let payload = serde_json::json!({ "code": code, "message": message })
        .to_string()
        .into_bytes();
    Inbound::ToDevice(TerminalFrame::command(
        FrameKind::Error,
        frame.session_id,
        frame.sequence,
        payload,
    ))
}

impl TerminalGate {
    pub fn new(access: TerminalAccess, client_id: String) -> Self {
        Self {
            access,
            client_id,
            attached: BTreeSet::new(),
        }
    }

    pub fn inbound(&self, frame: TerminalFrame) -> Inbound {
        let TerminalAccess::Sessions(sessions) = &self.access else {
            return Inbound::ToHost(frame);
        };
        match frame.kind {
            // The host refuses a remote client's configuration anyway; a
            // guest has none to offer.
            FrameKind::Hello if frame.payload.is_empty() => return Inbound::ToHost(frame),
            FrameKind::List => return Inbound::ToHost(frame),
            _ => {}
        }
        let mode = sessions.get(&frame.session_id).copied();
        match (frame.kind, mode) {
            // Says the same of a session that does not exist and of one that
            // was not shared.
            (
                FrameKind::Attach
                | FrameKind::Detach
                | FrameKind::Ack
                | FrameKind::Stdin
                | FrameKind::Resize
                | FrameKind::TakeControl
                | FrameKind::ReleaseControl
                | FrameKind::FlowControl,
                None,
            ) => refusal(
                &frame,
                TerminalErrorCode::SessionNotFound,
                "terminal session is not shared with this device",
            ),
            (FrameKind::Attach | FrameKind::Detach | FrameKind::Ack, Some(_))
            | (
                FrameKind::Stdin
                | FrameKind::Resize
                | FrameKind::TakeControl
                | FrameKind::ReleaseControl
                | FrameKind::FlowControl,
                Some(TerminalSessionMode::Control),
            ) => Inbound::ToHost(frame),
            // What the host itself answers a viewer.
            (FrameKind::Stdin | FrameKind::Resize, Some(TerminalSessionMode::View)) => refusal(
                &frame,
                TerminalErrorCode::NotController,
                "this terminal is shared with this device for viewing only",
            ),
            // FlowControl included: it parks the reader for everyone.
            _ => refusal(
                &frame,
                TerminalErrorCode::PermissionDenied,
                "this device may only use the terminal sessions shared with it",
            ),
        }
    }

    pub fn outbound(&mut self, mut frame: TerminalFrame) -> Outbound {
        if frame.sequence == GATE_SEQUENCE
            && matches!(frame.kind, FrameKind::Ack | FrameKind::Error)
        {
            return Outbound::default();
        }
        // Tracked under full access too: `terminal.open` can end while a
        // session grant remains.
        match frame.kind {
            FrameKind::SessionSnapshot => {
                self.attached.insert(frame.session_id);
            }
            FrameKind::Exit => {
                self.attached.remove(&frame.session_id);
            }
            _ => {}
        }
        let TerminalAccess::Sessions(sessions) = &self.access else {
            return Outbound {
                to_device: Some(frame),
                to_host: Vec::new(),
            };
        };
        if frame.kind == FrameKind::HostSnapshot {
            let Some(payload) = scoped_snapshot(&frame.payload, sessions) else {
                return Outbound::default();
            };
            frame.payload = payload;
            return Outbound {
                to_device: Some(frame),
                to_host: Vec::new(),
            };
        }
        let about_the_connection =
            frame.session_id.is_nil() && matches!(frame.kind, FrameKind::Ack | FrameKind::Error);
        let mode = sessions.get(&frame.session_id).copied();
        if mode.is_none() && !about_the_connection {
            return Outbound::default();
        }
        // The host hands a lease back to a client that reconnects within its
        // grace period. A device that may only watch must not sit on it.
        let mut to_host = Vec::new();
        if frame.kind == FrameKind::SessionSnapshot
            && mode == Some(TerminalSessionMode::View)
            && self.holds_lease(&frame.payload)
        {
            to_host.push(command(FrameKind::ReleaseControl, frame.session_id));
        }
        Outbound {
            to_device: Some(frame),
            to_host,
        }
    }

    fn holds_lease(&self, session: &[u8]) -> bool {
        serde_json::from_slice::<Value>(session)
            .ok()
            .and_then(|session| Some(session.get("currentController")?.as_str()? == self.client_id))
            .unwrap_or(false)
    }

    /// Take the access as the store has it now.
    pub fn refresh(&mut self, next: Option<TerminalAccess>) -> Refresh {
        if next.as_ref() == Some(&self.access) {
            return Refresh::Continue {
                to_host: Vec::new(),
            };
        }
        let mode_in = |access: Option<&TerminalAccess>, session: &Uuid| match access {
            Some(TerminalAccess::Full) => Some(TerminalSessionMode::Control),
            Some(TerminalAccess::Sessions(sessions)) => sessions.get(session).copied(),
            None => None,
        };
        let mut to_host = Vec::new();
        let mut lost = next.is_none();
        for session in &self.attached {
            let now = mode_in(next.as_ref(), session);
            if now != Some(TerminalSessionMode::Control)
                && mode_in(Some(&self.access), session) == Some(TerminalSessionMode::Control)
            {
                to_host.push(command(FrameKind::ReleaseControl, *session));
            }
            if now.is_none() {
                to_host.push(command(FrameKind::Detach, *session));
                lost = true;
            }
        }
        if let Some(next) = next {
            self.access = next;
        }
        if lost {
            Refresh::Close { to_host }
        } else {
            Refresh::Continue { to_host }
        }
    }
}

/// The host's session list with only `sessions` left in it.
fn scoped_snapshot(
    payload: &[u8],
    sessions: &BTreeMap<Uuid, TerminalSessionMode>,
) -> Option<Vec<u8>> {
    let mut snapshot: Value = serde_json::from_slice(payload).ok()?;
    snapshot
        .get_mut("sessions")?
        .as_array_mut()?
        .retain(|session| {
            session
                .get("id")
                .and_then(Value::as_str)
                .and_then(|id| Uuid::parse_str(id).ok())
                .is_some_and(|id| sessions.contains_key(&id))
        });
    serde_json::to_vec(&snapshot).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: &str = "companion:guest";
    const SHARED: Uuid = Uuid::from_u128(1);
    const OTHER: Uuid = Uuid::from_u128(2);

    fn scoped(mode: TerminalSessionMode) -> TerminalAccess {
        TerminalAccess::Sessions(BTreeMap::from([(SHARED, mode)]))
    }

    fn gate(mode: TerminalSessionMode) -> TerminalGate {
        TerminalGate::new(scoped(mode), ME.into())
    }

    fn frame(kind: FrameKind, session: Uuid) -> TerminalFrame {
        TerminalFrame::command(kind, session, 7, Vec::new())
    }

    fn snapshot(session: Uuid, controller: Option<&str>) -> TerminalFrame {
        TerminalFrame::command(
            FrameKind::SessionSnapshot,
            session,
            0,
            serde_json::json!({ "id": session, "currentController": controller })
                .to_string()
                .into_bytes(),
        )
    }

    fn refused_with(result: Inbound) -> Option<String> {
        match result {
            Inbound::ToHost(_) => None,
            Inbound::ToDevice(frame) => {
                assert_eq!(frame.kind, FrameKind::Error);
                assert_eq!(
                    frame.sequence, 7,
                    "the client matches a refusal by sequence"
                );
                let body: Value = serde_json::from_slice(&frame.payload).unwrap();
                Some(body["code"].as_str().unwrap().to_string())
            }
        }
    }

    /// Every frame kind, so a new one is refused until somebody decides.
    fn all_kinds() -> impl Iterator<Item = FrameKind> {
        (1..=u8::MAX).map_while(|raw| FrameKind::try_from(raw).ok())
    }

    #[test]
    fn a_viewer_may_only_list_attach_and_leave_its_session() {
        use FrameKind::*;
        let gate = gate(TerminalSessionMode::View);
        for kind in all_kinds() {
            let code = refused_with(gate.inbound(frame(kind, SHARED)));
            match kind {
                Hello | List | Attach | Detach | Ack => assert_eq!(code, None, "{kind:?}"),
                Stdin | Resize => assert_eq!(code.as_deref(), Some("not_controller"), "{kind:?}"),
                _ => assert_eq!(code.as_deref(), Some("permission_denied"), "{kind:?}"),
            }
        }
    }

    #[test]
    fn a_controller_may_drive_its_session_but_not_kill_spawn_or_tunnel() {
        use FrameKind::*;
        let gate = gate(TerminalSessionMode::Control);
        for kind in all_kinds() {
            let allowed = refused_with(gate.inbound(frame(kind, SHARED))).is_none();
            assert_eq!(
                allowed,
                matches!(
                    kind,
                    Hello
                        | List
                        | Attach
                        | Detach
                        | Ack
                        | Stdin
                        | Resize
                        | TakeControl
                        | ReleaseControl
                        | FlowControl
                ),
                "{kind:?}"
            );
        }
    }

    #[test]
    fn another_session_is_refused_whatever_the_mode() {
        for mode in [TerminalSessionMode::View, TerminalSessionMode::Control] {
            let gate = gate(mode);
            for kind in
                all_kinds().filter(|kind| !matches!(kind, FrameKind::Hello | FrameKind::List))
            {
                assert!(
                    refused_with(gate.inbound(frame(kind, OTHER))).is_some(),
                    "{kind:?}"
                );
            }
            assert_eq!(
                refused_with(gate.inbound(frame(FrameKind::Attach, OTHER))).as_deref(),
                Some("session_not_found")
            );
        }
        let mut hello = frame(FrameKind::Hello, Uuid::nil());
        hello.payload = b"{}".to_vec();
        assert!(refused_with(gate(TerminalSessionMode::Control).inbound(hello)).is_some());
    }

    #[test]
    fn full_access_changes_nothing() {
        let mut gate = TerminalGate::new(TerminalAccess::Full, ME.into());
        for kind in all_kinds() {
            assert_eq!(
                gate.inbound(frame(kind, OTHER)),
                Inbound::ToHost(frame(kind, OTHER))
            );
            assert_eq!(
                gate.outbound(frame(kind, OTHER)).to_device,
                Some(frame(kind, OTHER))
            );
        }
    }

    #[test]
    fn the_device_hears_only_of_its_own_session() {
        let mut gate = gate(TerminalSessionMode::Control);
        let mut list = frame(FrameKind::HostSnapshot, Uuid::nil());
        list.payload = serde_json::json!({
            "hostId": "h",
            "sessions": [{ "id": SHARED, "shell": "zsh" }, { "id": OTHER, "shell": "secret" }],
        })
        .to_string()
        .into_bytes();
        let seen = gate.outbound(list).to_device.unwrap();
        let body: Value = serde_json::from_slice(&seen.payload).unwrap();
        assert_eq!(body["hostId"], "h");
        assert_eq!(body["sessions"].as_array().unwrap().len(), 1);
        assert_eq!(body["sessions"][0]["id"], SHARED.to_string());

        let mut unreadable = frame(FrameKind::HostSnapshot, Uuid::nil());
        unreadable.payload = b"[]".to_vec();
        assert_eq!(gate.outbound(unreadable), Outbound::default());

        assert!(gate
            .outbound(frame(FrameKind::Stdout, SHARED))
            .to_device
            .is_some());
        for kind in all_kinds().filter(|kind| *kind != FrameKind::HostSnapshot) {
            assert_eq!(
                gate.outbound(frame(kind, OTHER)),
                Outbound::default(),
                "{kind:?}"
            );
        }
        assert!(gate
            .outbound(frame(FrameKind::Ack, Uuid::nil()))
            .to_device
            .is_some());
        assert!(gate
            .outbound(frame(FrameKind::TransportState, Uuid::nil()))
            .to_device
            .is_none());
    }

    #[test]
    fn a_viewer_gives_back_a_lease_the_host_restored() {
        let release = command(FrameKind::ReleaseControl, SHARED);
        let mut viewer = gate(TerminalSessionMode::View);
        assert_eq!(
            viewer.outbound(snapshot(SHARED, Some(ME))).to_host,
            vec![release]
        );
        assert!(viewer
            .outbound(snapshot(SHARED, Some("desktop")))
            .to_host
            .is_empty());
        assert!(viewer.outbound(snapshot(SHARED, None)).to_host.is_empty());
        assert!(gate(TerminalSessionMode::Control)
            .outbound(snapshot(SHARED, Some(ME)))
            .to_host
            .is_empty());
        // The host's answer to the gate's own command stays here.
        let ack = TerminalFrame::command(FrameKind::Ack, SHARED, GATE_SEQUENCE, Vec::new());
        assert_eq!(viewer.outbound(ack), Outbound::default());
    }

    #[test]
    fn a_downgrade_releases_control_and_keeps_the_connection() {
        let mut gate = gate(TerminalSessionMode::Control);
        gate.outbound(snapshot(SHARED, Some(ME)));
        assert_eq!(
            gate.refresh(Some(scoped(TerminalSessionMode::Control))),
            Refresh::Continue { to_host: vec![] }
        );
        assert_eq!(
            gate.refresh(Some(scoped(TerminalSessionMode::View))),
            Refresh::Continue {
                to_host: vec![command(FrameKind::ReleaseControl, SHARED)]
            }
        );
        assert_eq!(
            refused_with(gate.inbound(frame(FrameKind::Stdin, SHARED))).as_deref(),
            Some("not_controller")
        );
    }

    #[test]
    fn losing_an_attached_session_closes_and_losing_another_does_not() {
        let both = TerminalAccess::Sessions(BTreeMap::from([
            (SHARED, TerminalSessionMode::Control),
            (OTHER, TerminalSessionMode::View),
        ]));
        let mut gate = TerminalGate::new(both.clone(), ME.into());
        gate.outbound(snapshot(SHARED, None));
        assert_eq!(
            gate.refresh(Some(scoped(TerminalSessionMode::Control))),
            Refresh::Continue { to_host: vec![] },
            "it was never attached to the other one"
        );
        let end = vec![
            command(FrameKind::ReleaseControl, SHARED),
            command(FrameKind::Detach, SHARED),
        ];
        assert_eq!(gate.refresh(None), Refresh::Close { to_host: end });

        // Nothing attached: with no access left the connection still ends.
        let mut idle = TerminalGate::new(both, ME.into());
        assert_eq!(idle.refresh(None), Refresh::Close { to_host: vec![] });
    }

    #[test]
    fn taking_the_device_wide_grant_away_leaves_only_the_shared_session() {
        let mut gate = TerminalGate::new(TerminalAccess::Full, ME.into());
        gate.outbound(snapshot(OTHER, Some(ME)));
        assert!(matches!(
            gate.refresh(Some(scoped(TerminalSessionMode::View))),
            Refresh::Close { to_host } if to_host == vec![
                command(FrameKind::ReleaseControl, OTHER),
                command(FrameKind::Detach, OTHER),
            ]
        ));

        // A session that ended is nothing to lose.
        let mut gate = TerminalGate::new(TerminalAccess::Full, ME.into());
        gate.outbound(snapshot(OTHER, None));
        gate.outbound(frame(FrameKind::Exit, OTHER));
        assert_eq!(
            gate.refresh(Some(scoped(TerminalSessionMode::View))),
            Refresh::Continue { to_host: vec![] }
        );
    }
}
