//! The other servers on this database (ADR-0291).
//!
//! A server announces a change to the sockets it holds itself. When several
//! servers share one database, people watching the same conversation are
//! connected to different ones, so each server also tells its peers what it
//! announced, over Postgres `LISTEN`/`NOTIFY`. Nothing durable travels this
//! way: a frame says what was already committed, and whoever misses one finds
//! it in the database.
//!
//! # Nothing is missed silently
//!
//! A server forwards only once it knows of a peer, so one server on its own
//! sends nothing but its own heartbeat. Everything else follows from one
//! rule: whenever frames *may* have been missed, the streams they belonged to
//! are closed, and their clients reconnect and catch up, which is what they
//! already do after falling behind.
//!
//! - A server that starts listening says [`PeerMessage::Hello`]. Each peer
//!   begins forwarding and answers [`PeerMessage::Present`]: "from here on
//!   you hear me; what I said before, you did not".
//! - A server that could not forward (no connection, a full queue) says
//!   `Present` to everybody once it can.
//! - A server that hears again after it was deaf does not wait to be told: a
//!   peer that spoke meanwhile may be gone, and nobody else knows what it said.
//! - A peer that stops sends what it still has, then [`PeerMessage::Bye`].
//!   One that has been quiet for [`PEER_SILENCE`] did not, and took whatever
//!   it had not sent with it. Either is forgotten along with the people it had
//!   in documents. If it speaks again both sides introduce themselves anew.
//!
//! # What this needs from the database
//!
//! `LISTEN` belongs to a connection, so the connection string must reach
//! Postgres itself or a session-mode pooler. Behind a transaction-mode pooler
//! a server does not hear itself, says so in its log and seldom tries again.
//! Such a pooler also hands this connection's session to ordinary writes, so
//! nothing here may change a setting for longer than one transaction.
//!
//! Postgres delivers a notification to every role listening in this database,
//! whatever row policies say. Only this service may share its database.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot, Notify};
use tokio::time::Instant;
use tokio_postgres::AsyncMessage;
use tokio_postgres_rustls::MakeRustlsConnect;
use uuid::Uuid;

use crate::canvas_api::{CanvasFrame, CanvasHub, PersonInDocument};
use crate::chat::SessionEvent;
use crate::chat_api::ChatHub;
use crate::feed::{FeedFrame, FeedHub};

const CHANNEL: &str = "cognia_collab_peers";
/// What an operator sees this connection as in `pg_stat_activity`.
const APPLICATION_NAME: &str = "cognia-collab-peers";
/// Postgres refuses a notification payload of 8,000 bytes or more. The rest
/// of the allowance is the part header.
const MAX_PART_BYTES: usize = 7_800;
/// A frame larger than this is not worth carrying: what it announces is in
/// the database, and closing the stream sends its readers there.
const MAX_FRAME_BYTES: usize = 1024 * 1024;
/// What may wait to be sent before it is given up on.
const MAX_OUTBOX_BYTES: usize = 32 * 1024 * 1024;
/// How much one statement sends.
const BATCH_BYTES: usize = 256 * 1024;
const HEARTBEAT: Duration = Duration::from_secs(10);
const PEER_SILENCE: Duration = Duration::from_secs(35);
/// Past this, a connection or a statement is taken for dead.
const DATABASE_TIMEOUT: Duration = Duration::from_secs(10);
const RETRY_FIRST: Duration = Duration::from_millis(250);
const RETRY_MOST: Duration = Duration::from_secs(10);
/// A server says something at every [`HEARTBEAT`], so by now it must have
/// heard itself.
const OWN_SILENCE: Duration = Duration::from_secs(25);
/// A pooler in the way does not go away by itself.
const RETRY_UNHEARD: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "say", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(crate) enum PeerMessage {
    /// "I am listening. Tell me who you are." To everybody, or to one server.
    /// `deaf`: until now this server heard nothing.
    Hello { to: Option<String>, deaf: bool },
    /// "You hear me from here on. These are the people I have in documents."
    /// `missed`: something was announced before that did not reach you.
    Present { to: Option<String>, missed: bool, people: Vec<PersonInDocument> },
    Alive,
    Bye,
    Feed { org_id: String, frame: FeedFrame },
    Chat { org_id: String, event: SessionEvent },
    /// A conversation changed in a way too large to carry.
    ChatChanged { session_id: String },
    Live { session_id: String, frame: serde_json::Value },
    Canvas { document_id: String, frame: CanvasFrame },
    CanvasChanged { document_id: String },
    Joined { person: PersonInDocument, frame: CanvasFrame },
    Left { document_id: String, connection: String },
    Active { document_id: String, connection: String, at: i64 },
}

impl PeerMessage {
    /// What to say instead of a message too large to carry. `None` for a
    /// frame that is nowhere but on the stream: a cursor, a typing update.
    fn instead(self) -> Option<Self> {
        match self {
            Self::Chat { event, .. } => Some(Self::ChatChanged { session_id: event.session_id }),
            Self::Canvas { document_id, frame } if frame.kind == "operation" => Some(Self::CanvasChanged { document_id }),
            _ => None,
        }
    }
}

struct LinkState {
    /// This server hears what is said on the channel, itself included.
    listening: bool,
    /// Something was announced here while it could not be forwarded.
    missed: bool,
    /// Something was announced here while no peer was known. One that turns
    /// up did not hear it. Never cleared: what is forwarded reaches every
    /// server that listens, so only those met for the first time are told.
    said_alone: bool,
    /// This server has listened before.
    listened: bool,
    /// This server has met another one. Until it has, losing and regaining
    /// the connection is no reason to disturb its readers.
    met: bool,
    /// The other servers, and when each last spoke.
    peers: HashMap<String, Instant>,
    outbox: VecDeque<String>,
    outbox_bytes: usize,
}

impl LinkState {
    fn push(&mut self, message: &PeerMessage) {
        match serde_json::to_string(message) {
            Ok(text) => self.push_text(text),
            Err(error) => {
                tracing::error!(%error, "a message to the other servers could not be written");
                self.missed = true;
            }
        }
    }

    fn push_text(&mut self, text: String) {
        if self.outbox_bytes + text.len() > MAX_OUTBOX_BYTES {
            tracing::warn!("the other servers fell too far behind; they are told to catch up");
            self.drop_outbox();
            self.missed = true;
            return;
        }
        self.outbox_bytes += text.len();
        self.outbox.push_back(text);
    }

    fn drop_outbox(&mut self) {
        self.outbox.clear();
        self.outbox_bytes = 0;
    }
}

/// What this server tells the others. Every hub holds one.
pub struct PeerLink {
    id: String,
    state: Mutex<LinkState>,
    wake: Notify,
}

impl Default for PeerLink {
    fn default() -> Self {
        Self {
            id: Uuid::new_v4().simple().to_string(),
            state: Mutex::new(LinkState {
                listening: false,
                missed: false,
                said_alone: false,
                listened: false,
                met: false,
                peers: HashMap::new(),
                outbox: VecDeque::new(),
                outbox_bytes: 0,
            }),
            wake: Notify::new(),
        }
    }
}

impl PeerLink {
    /// Tell every peer. Costs nothing when there is none.
    pub(crate) fn tell(&self, message: impl FnOnce() -> PeerMessage) {
        {
            let mut state = self.state.lock();
            if !state.listening {
                state.missed = true;
                return;
            }
            if state.peers.is_empty() {
                state.said_alone = true;
                return;
            }
        }
        // Written outside the lock: a frame may be a megabyte.
        let mut message = message();
        let text = loop {
            match serde_json::to_string(&message) {
                Ok(text) if text.len() <= MAX_FRAME_BYTES => break text,
                Ok(_) => match message.instead() {
                    Some(smaller) => message = smaller,
                    None => return,
                },
                Err(error) => {
                    tracing::error!(%error, "a frame could not be written for the other servers");
                    self.state.lock().missed = true;
                    return;
                }
            }
        };
        let mut state = self.state.lock();
        if state.listening {
            state.push_text(text);
        } else {
            state.missed = true;
        }
        drop(state);
        self.wake.notify_one();
    }

    /// Introduce this server to `peer`. `people` is read under the same lock
    /// that admits the peer, so whoever joins a document meanwhile is either
    /// in the list or forwarded.
    fn greet(&self, peer: &str, deaf: bool, people: impl FnOnce() -> Vec<PersonInDocument>) {
        let mut state = self.state.lock();
        self.admit(&mut state, peer);
        let missed = deaf || state.said_alone;
        state.push(&PeerMessage::Present { to: Some(peer.to_owned()), missed, people: people() });
        drop(state);
        self.wake.notify_one();
    }

    fn ask(&self, peer: &str) {
        self.state.lock().push(&PeerMessage::Hello { to: Some(peer.to_owned()), deaf: false });
        self.wake.notify_one();
    }

    fn admit(&self, state: &mut LinkState, peer: &str) {
        state.met = true;
        if state.peers.insert(peer.to_owned(), Instant::now()).is_none() {
            tracing::info!(peer, servers = state.peers.len() + 1, "another collaboration server shares this database");
        }
    }

    /// Note that `peer` spoke. `false` when it was not known.
    fn heard(&self, peer: &str) -> bool {
        match self.state.lock().peers.get_mut(peer) {
            Some(at) => {
                *at = Instant::now();
                true
            }
            None => false,
        }
    }

    fn forget(&self, peer: &str) {
        if self.state.lock().peers.remove(peer).is_some() {
            tracing::info!(peer, "a collaboration server left");
        }
    }

    fn silent_since(&self, before: Instant) -> Vec<String> {
        self.state.lock().peers.iter().filter(|(_, at)| **at < before).map(|(peer, _)| peer.clone()).collect()
    }

    /// This server heard itself. `true` when it was deaf until now and a peer
    /// may have spoken meanwhile.
    fn set_listening(&self) -> bool {
        let mut state = self.state.lock();
        if state.listening {
            return false;
        }
        state.listening = true;
        let missed = state.met || !std::mem::replace(&mut state.listened, true);
        drop(state);
        self.wake.notify_one();
        missed
    }

    /// The connection is gone. What was queued may or may not have been sent.
    fn lost_connection(&self) {
        let mut state = self.state.lock();
        state.listening = false;
        state.missed |= !state.outbox.is_empty();
        state.drop_outbox();
    }

    fn not_sent(&self) {
        self.state.lock().missed = true;
    }

    /// The next messages to send, as notification payloads.
    fn take_batch(&self, people: impl FnOnce() -> Vec<PersonInDocument>) -> Vec<String> {
        let mut state = self.state.lock();
        if !state.listening {
            return Vec::new();
        }
        let mut payloads = Vec::new();
        let mut bytes = 0;
        if std::mem::take(&mut state.missed) {
            match serde_json::to_string(&PeerMessage::Present { to: None, missed: true, people: people() }) {
                Ok(text) => payloads.extend(parts(&self.id, &text)),
                Err(error) => tracing::error!(%error, "the other servers could not be told to catch up"),
            }
        }
        while bytes < BATCH_BYTES {
            let Some(text) = state.outbox.pop_front() else { break };
            state.outbox_bytes -= text.len();
            bytes += text.len();
            payloads.extend(parts(&self.id, &text));
        }
        payloads
    }

    fn payloads(&self, message: &PeerMessage) -> Vec<String> {
        serde_json::to_string(message).map(|text| parts(&self.id, &text)).unwrap_or_default()
    }
}

/// Split one message into notification payloads:
/// `<server> <message> <part> <parts>\n<text>`.
///
/// Postgres delivers one transaction's notifications together and in order,
/// but drops a payload equal to an earlier one, hence an id per message.
fn parts(server: &str, text: &str) -> Vec<String> {
    let message = Uuid::new_v4().simple().to_string();
    let mut pieces = Vec::new();
    let mut rest = text;
    while rest.len() > MAX_PART_BYTES {
        let mut end = MAX_PART_BYTES;
        while !rest.is_char_boundary(end) {
            end -= 1;
        }
        let (piece, after) = rest.split_at(end);
        pieces.push(piece);
        rest = after;
    }
    pieces.push(rest);
    let count = pieces.len();
    pieces
        .into_iter()
        .enumerate()
        .map(|(index, piece)| format!("{server} {message} {} {count}\n{piece}", index + 1))
        .collect()
}

struct Part<'a> {
    server: &'a str,
    message: &'a str,
    index: usize,
    count: usize,
    text: &'a str,
}

fn parse_part(payload: &str) -> Option<Part<'_>> {
    let (header, text) = payload.split_once('\n')?;
    let mut fields = header.split(' ');
    let part = Part {
        server: fields.next()?,
        message: fields.next()?,
        index: fields.next()?.parse().ok()?,
        count: fields.next()?.parse().ok()?,
        text,
    };
    (fields.next().is_none() && (1..=part.count).contains(&part.index)).then_some(part)
}

/// A message some of whose parts have arrived.
struct Partial {
    message: String,
    next: usize,
    text: String,
}

/// Hands what the other servers say to this server's own sockets.
pub struct PeerReceiver {
    pub(crate) link: Arc<PeerLink>,
    pub(crate) feed: Arc<FeedHub>,
    pub(crate) chat: Arc<ChatHub>,
    pub(crate) canvas: Arc<CanvasHub>,
    partial: HashMap<String, Partial>,
    /// Something was said that did not get through: this build cannot read it,
    /// as when a newer one is being rolled out, or its author is gone. Acted on once per heartbeat, however often it comes.
    gap: bool,
    /// When this server last heard itself.
    heard_self: Instant,
}

impl PeerReceiver {
    pub(crate) fn new(link: Arc<PeerLink>, feed: Arc<FeedHub>, chat: Arc<ChatHub>, canvas: Arc<CanvasHub>) -> Self {
        Self { link, feed, chat, canvas, partial: HashMap::new(), gap: false, heard_self: Instant::now() }
    }

    async fn receive(&mut self, payload: &str) {
        let Some(part) = parse_part(payload) else {
            tracing::warn!("a notification from another server has no readable header");
            self.gap = true;
            return;
        };
        if part.server == self.link.id {
            self.heard_self = Instant::now();
            if self.link.set_listening() {
                self.close_streams();
            }
            return;
        }
        let server = part.server.to_owned();
        let Some(text) = self.assemble(part) else { return };
        let message = match serde_json::from_str::<PeerMessage>(&text) {
            Ok(message) => message,
            Err(error) => {
                if !self.gap {
                    tracing::warn!(%error, peer = %server, "a message from another server was not understood");
                }
                self.gap = true;
                return;
            }
        };
        let known = self.link.heard(&server);
        match message {
            PeerMessage::Hello { to, deaf } if self.is_me(to.as_deref()) => self.greet(&server, deaf),
            PeerMessage::Present { to, missed, people } if self.is_me(to.as_deref()) => {
                if !known {
                    self.greet(&server, false);
                }
                self.canvas.set_people_of(&server, people);
                if missed {
                    self.close_streams();
                }
            }
            PeerMessage::Bye => self.forget(&server),
            message => {
                if !known {
                    self.greet(&server, false);
                    self.link.ask(&server);
                }
                self.deliver(&server, message).await;
            }
        }
    }

    fn greet(&self, server: &str, deaf: bool) {
        self.link.greet(server, deaf, || self.canvas.people_here());
    }

    fn is_me(&self, to: Option<&str>) -> bool {
        to.is_none_or(|server| server == self.link.id)
    }

    fn assemble(&mut self, part: Part<'_>) -> Option<String> {
        if part.count == 1 {
            return Some(part.text.to_owned());
        }
        let partial = self.partial.entry(part.server.to_owned()).or_insert_with(|| Partial {
            message: String::new(),
            next: 1,
            text: String::new(),
        });
        if part.index == 1 {
            *partial = Partial { message: part.message.to_owned(), next: 1, text: String::new() };
        }
        if partial.message != part.message || partial.next != part.index {
            self.partial.remove(part.server);
            self.gap = true;
            return None;
        }
        partial.text.push_str(part.text);
        partial.next += 1;
        if part.index < part.count {
            return None;
        }
        self.partial.remove(part.server).map(|partial| partial.text)
    }

    async fn deliver(&self, server: &str, message: PeerMessage) {
        match message {
            PeerMessage::Feed { org_id, frame } => self.feed.deliver(&org_id, frame),
            PeerMessage::Chat { org_id, event } => self.chat.deliver(&org_id, event).await,
            PeerMessage::ChatChanged { session_id } => self.chat.close_session(&session_id),
            PeerMessage::Live { session_id, frame } => self.chat.deliver_live(&session_id, frame),
            PeerMessage::Canvas { document_id, frame } => self.canvas.deliver(&document_id, frame),
            PeerMessage::CanvasChanged { document_id } => self.canvas.close_document(&document_id),
            PeerMessage::Joined { person, frame } => self.canvas.joined_elsewhere(server, person, frame),
            PeerMessage::Left { document_id, connection } => self.canvas.left_elsewhere(server, &document_id, &connection),
            PeerMessage::Active { document_id, connection, at } => self.canvas.note_activity(&document_id, &connection, at),
            // Said to another server, or nothing but a sign of life.
            PeerMessage::Hello { .. } | PeerMessage::Present { .. } | PeerMessage::Alive | PeerMessage::Bye => {}
        }
    }

    /// Frames may have been missed on any stream: end them all. Their clients
    /// reconnect and read what happened from the database.
    fn close_streams(&self) {
        self.feed.close_streams();
        self.chat.close_streams();
        self.canvas.close_streams();
    }

    fn forget(&mut self, server: &str) {
        self.link.forget(server);
        self.partial.remove(server);
        self.canvas.set_people_of(server, Vec::new());
    }

    /// Once per [`HEARTBEAT`]: say this server is here, and give up on those
    /// that no longer do.
    fn beat(&mut self, now: Instant) {
        if let Some(before) = now.checked_sub(PEER_SILENCE) {
            for server in self.link.silent_since(before) {
                self.forget(&server);
                // It did not say goodbye, so it may have had more to say.
                self.gap = true;
            }
        }
        if std::mem::take(&mut self.gap) {
            self.close_streams();
        }
        let mut state = self.link.state.lock();
        if state.listening {
            state.push(&PeerMessage::Alive);
        }
    }

    fn next_batch(&self) -> Vec<String> {
        self.link.take_batch(|| self.canvas.people_here())
    }
}

/// How to open the one connection that listens.
#[derive(Clone)]
pub struct PeerConnector {
    pub(crate) config: tokio_postgres::Config,
    pub(crate) tls: MakeRustlsConnect,
}

/// The running link. [`PeerTask::stop`] says goodbye, so the others need not
/// wait for this server to fall silent.
pub struct PeerTask {
    stop: oneshot::Sender<()>,
    task: tokio::task::JoinHandle<()>,
}

impl PeerTask {
    pub async fn stop(self) {
        let _ = self.stop.send(());
        let mut task = self.task;
        if tokio::time::timeout(Duration::from_secs(2), &mut task).await.is_err() {
            task.abort();
        }
    }
}

/// Keep this server and its peers told of each other until it stops.
pub fn spawn(connector: PeerConnector, mut receiver: PeerReceiver) -> PeerTask {
    let (stop, mut stopped) = oneshot::channel();
    let task = tokio::spawn(async move {
        let mut wait = RETRY_FIRST;
        loop {
            let began = Instant::now();
            let outcome = serve(&connector, &mut receiver, &mut stopped).await;
            if began.elapsed() > 2 * RETRY_MOST {
                wait = RETRY_FIRST;
            }
            receiver.link.lost_connection();
            receiver.partial.clear();
            let Err(error) = outcome else { return };
            if error.is::<Unheard>() {
                wait = RETRY_UNHEARD;
            }
            tracing::warn!(%error, retry_in = ?wait, "the link to the other collaboration servers is down");
            tokio::select! {
                _ = &mut stopped => return,
                () = tokio::time::sleep(wait) => {}
            }
            wait = (wait * 2).min(RETRY_MOST);
        }
    });
    PeerTask { stop, task }
}

/// What this server says does not come back to it.
#[derive(Debug, thiserror::Error)]
#[error(
    "this server does not hear its own notifications; \
     COLLAB_DATABASE_URL must not go through a transaction-mode pooler"
)]
struct Unheard;

/// Stops reading the connection when the link is done with it.
struct Driver(tokio::task::JoinHandle<()>);
impl Drop for Driver {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn within<T, E: Into<anyhow::Error>>(
    what: &'static str,
    work: impl std::future::Future<Output = Result<T, E>>,
) -> anyhow::Result<T> {
    match tokio::time::timeout(DATABASE_TIMEOUT, work).await {
        Ok(result) => result.map_err(Into::into),
        Err(_) => Err(anyhow::anyhow!("{what} took longer than {DATABASE_TIMEOUT:?}")),
    }
}

/// One connection's life. `Ok` only when this server is stopping.
async fn serve(
    connector: &PeerConnector,
    receiver: &mut PeerReceiver,
    stopped: &mut oneshot::Receiver<()>,
) -> anyhow::Result<()> {
    let mut config = connector.config.clone();
    config.application_name(APPLICATION_NAME);
    let (client, mut connection) = within("connecting", config.connect(connector.tls.clone())).await?;
    // Unbounded on purpose: a full queue would stop the connection being
    // read, and with it the answers to this server's own statements.
    let (arrived, mut arrivals) = mpsc::unbounded_channel::<String>();
    let _driver = Driver(tokio::spawn(async move {
        loop {
            match std::future::poll_fn(|cx| connection.poll_message(cx)).await {
                Some(Ok(AsyncMessage::Notification(notification))) => {
                    if arrived.send(notification.payload().to_owned()).is_err() {
                        return;
                    }
                }
                Some(Ok(_)) => {}
                Some(Err(error)) => {
                    tracing::debug!(%error, "the peer connection ended");
                    return;
                }
                None => return,
            }
        }
    }));
    within("listening", client.batch_execute(&format!("LISTEN {CHANNEL}"))).await?;
    notify(&client, receiver.link.payloads(&PeerMessage::Hello { to: None, deaf: true })).await?;
    receiver.heard_self = Instant::now();
    let mut heartbeat = tokio::time::interval_at(Instant::now() + HEARTBEAT, HEARTBEAT);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let link = receiver.link.clone();
        tokio::select! {
            _ = &mut *stopped => {
                if let Err(error) = say_goodbye(&client, receiver).await {
                    tracing::warn!(%error, "the other servers will notice that this one is gone by its silence");
                }
                return Ok(());
            }
            arrival = arrivals.recv() => match arrival {
                Some(payload) => receiver.receive(&payload).await,
                None => anyhow::bail!("the database closed the connection"),
            },
            () = link.wake.notified() => {}
            _ = heartbeat.tick() => {
                // Hear everybody out before deciding who has gone quiet.
                while let Ok(payload) = arrivals.try_recv() {
                    receiver.receive(&payload).await;
                }
                let allowed = if link.state.lock().listening { OWN_SILENCE } else { HEARTBEAT };
                if receiver.heard_self.elapsed() >= allowed {
                    return Err(Unheard.into());
                }
                receiver.beat(Instant::now());
            }
        }
        send_waiting(&client, receiver).await?;
    }
}

async fn send_waiting(client: &tokio_postgres::Client, receiver: &PeerReceiver) -> anyhow::Result<()> {
    loop {
        let batch = receiver.next_batch();
        if batch.is_empty() {
            return Ok(());
        }
        if let Err(error) = notify(client, batch).await {
            receiver.link.not_sent();
            return Err(error);
        }
    }
}

/// `Bye` promises that nothing was held back, so it is said only when that is
/// true. Without it the others find out by this server's silence, and close.
/// The readers here go first: what one of them still writes would come too late.
async fn say_goodbye(client: &tokio_postgres::Client, receiver: &PeerReceiver) -> anyhow::Result<()> {
    receiver.close_streams();
    send_waiting(client, receiver).await?;
    anyhow::ensure!(receiver.link.state.lock().listening, "stopped before the link was up");
    notify(client, receiver.link.payloads(&PeerMessage::Bye)).await
}

async fn notify(client: &tokio_postgres::Client, payloads: Vec<String>) -> anyhow::Result<()> {
    // Losing a notification to a database crash is no different from losing
    // the connection, which is handled, so waiting for the disk buys nothing.
    // The setting ends with this one statement's transaction.
    within(
        "notifying",
        client.execute(
            "WITH quick AS MATERIALIZED (SELECT set_config('synchronous_commit', 'off', true))
             SELECT pg_notify($1, payload)
               FROM quick, unnest($2::text[]) WITH ORDINALITY AS said (payload, n) ORDER BY n",
            &[&CHANNEL, &payloads],
        ),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::feed::FeedEntity;
    use crate::stream_tickets::InMemoryTicketStore;
    use tokio::sync::broadcast::{error::TryRecvError, Receiver};

    const ORG: &str = "org";

    fn server() -> PeerReceiver {
        let tickets = Arc::new(InMemoryTicketStore::default());
        let link = Arc::new(PeerLink::default());
        PeerReceiver::new(
            link.clone(),
            Arc::new(FeedHub::new(tickets.clone(), link.clone())),
            Arc::new(ChatHub::new(tickets.clone(), link.clone())),
            Arc::new(CanvasHub::new(tickets, link)),
        )
    }

    /// The channel: everything one server says reaches every server that
    /// listens, its own author included.
    async fn carry(said: Vec<String>, servers: &mut [&mut PeerReceiver]) {
        for payload in said {
            assert!(payload.len() < 8_000, "Postgres refuses a payload of {} bytes", payload.len());
            for server in servers.iter_mut() {
                server.receive(&payload).await;
            }
        }
    }

    /// Carry what is waiting until nobody has anything left to say.
    async fn settle(servers: &mut [&mut PeerReceiver]) {
        for _ in 0..20 {
            let mut quiet = true;
            for index in 0..servers.len() {
                let said = servers[index].next_batch();
                quiet &= said.is_empty();
                carry(said, servers).await;
            }
            if quiet {
                return;
            }
        }
        panic!("the servers never stopped talking");
    }

    /// `servers[index]` opens its connection.
    async fn start(index: usize, servers: &mut [&mut PeerReceiver]) {
        let hello = servers[index].link.payloads(&PeerMessage::Hello { to: None, deaf: true });
        carry(hello, servers).await;
        settle(servers).await;
    }

    fn issue(id: &str) -> FeedFrame {
        FeedFrame::invalidate(FeedEntity::Issue, id, "workspace", 1)
    }

    fn closed<T: Clone>(receiver: &mut Receiver<T>) -> bool {
        matches!(receiver.try_recv(), Err(TryRecvError::Closed))
    }

    fn silent<T: Clone>(receiver: &mut Receiver<T>) -> bool {
        matches!(receiver.try_recv(), Err(TryRecvError::Empty))
    }

    #[tokio::test]
    async fn what_one_server_announces_reaches_the_readers_of_another() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        start(1, &mut [&mut a, &mut b]).await;
        let mut on_a = a.feed.subscribe_for_test(ORG);
        let mut on_b = b.feed.subscribe_for_test(ORG);
        let mut elsewhere = b.feed.subscribe_for_test("other");
        a.feed.publish(ORG, issue("one"));
        settle(&mut [&mut a, &mut b]).await;
        assert_eq!(on_a.try_recv().unwrap(), issue("one"));
        assert!(silent(&mut on_a), "its own frame does not come back to it");
        assert_eq!(on_b.try_recv().unwrap(), issue("one"));
        assert!(silent(&mut elsewhere));
    }

    #[tokio::test]
    async fn a_server_on_its_own_has_nothing_to_send() {
        let mut a = server();
        start(0, &mut [&mut a]).await;
        for _ in 0..3 {
            a.feed.publish(ORG, issue("one"));
        }
        assert!(a.next_batch().is_empty());
    }

    #[tokio::test]
    async fn readers_of_a_running_server_are_not_disturbed_by_one_that_joins() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a]).await;
        let mut on_a = a.feed.subscribe_for_test(ORG);
        a.feed.publish(ORG, issue("before"));
        // Opened before the two have met: it missed what `a` says meanwhile.
        let mut early_on_b = b.feed.subscribe_for_test(ORG);
        start(1, &mut [&mut a, &mut b]).await;
        assert_eq!(on_a.try_recv().unwrap(), issue("before"));
        assert!(silent(&mut on_a));
        assert!(closed(&mut early_on_b));
        let mut on_b = b.feed.subscribe_for_test(ORG);
        b.feed.publish(ORG, issue("after"));
        settle(&mut [&mut a, &mut b]).await;
        assert_eq!(on_a.try_recv().unwrap(), issue("after"));
        assert_eq!(on_b.try_recv().unwrap(), issue("after"));
    }

    #[tokio::test]
    async fn what_was_announced_without_a_connection_sends_the_others_to_the_database() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        start(1, &mut [&mut a, &mut b]).await;
        let mut on_a = a.feed.subscribe_for_test(ORG);
        let mut on_b = b.feed.subscribe_for_test(ORG);
        b.link.lost_connection();
        b.feed.publish(ORG, issue("unheard"));
        a.feed.publish(ORG, issue("missed by b"));
        let said = a.next_batch();
        carry(said, &mut [&mut a]).await;
        start(1, &mut [&mut a, &mut b]).await;
        assert_eq!(on_a.try_recv().unwrap(), issue("missed by b"));
        assert!(closed(&mut on_a), "a cannot know what b announced meanwhile");
        assert_eq!(on_b.try_recv().unwrap(), issue("unheard"));
        assert!(closed(&mut on_b), "b did not hear a while it was away");
    }

    #[tokio::test]
    async fn a_reconnect_with_nothing_said_meanwhile_disturbs_only_the_one_that_was_deaf() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        start(1, &mut [&mut a, &mut b]).await;
        let mut on_a = a.feed.subscribe_for_test(ORG);
        let mut on_b = b.feed.subscribe_for_test(ORG);
        b.link.lost_connection();
        start(1, &mut [&mut a, &mut b]).await;
        assert!(silent(&mut on_a));
        assert!(closed(&mut on_b));
    }

    #[tokio::test]
    async fn a_server_that_was_deaf_does_not_need_the_one_that_spoke_to_know_it() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        start(1, &mut [&mut a, &mut b]).await;
        let mut on_b = b.feed.subscribe_for_test(ORG);
        b.link.lost_connection();
        a.feed.publish(ORG, issue("missed by b"));
        // `a` is replaced before `b` is back, so nobody answers its greeting.
        drop(a);
        start(1, &mut [&mut server(), &mut b]).await;
        assert!(closed(&mut on_b));
    }

    #[tokio::test]
    async fn a_server_on_its_own_keeps_its_readers_when_the_connection_returns() {
        let mut a = server();
        start(0, &mut [&mut a]).await;
        let mut on_a = a.feed.subscribe_for_test(ORG);
        a.link.lost_connection();
        start(0, &mut [&mut a]).await;
        assert!(silent(&mut on_a));
    }

    #[tokio::test]
    async fn a_queue_nobody_drains_is_given_up_and_the_others_are_told() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        start(1, &mut [&mut a, &mut b]).await;
        let mut on_b = b.feed.subscribe_for_test(ORG);
        let big = "x".repeat(MAX_FRAME_BYTES / 2);
        for _ in 0..(2 * MAX_OUTBOX_BYTES / MAX_FRAME_BYTES + 1) {
            a.chat.publish_live_for_test("session", serde_json::json!({ "text": big }));
        }
        assert!(a.link.state.lock().outbox_bytes <= MAX_OUTBOX_BYTES);
        settle(&mut [&mut a, &mut b]).await;
        assert!(closed(&mut on_b));
    }

    #[tokio::test]
    async fn a_silent_server_is_forgotten_and_both_start_over_when_it_speaks_again() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        start(1, &mut [&mut a, &mut b]).await;
        let mut on_a = a.feed.subscribe_for_test(ORG);
        a.beat(Instant::now());
        assert!(silent(&mut on_a));
        a.beat(Instant::now() + PEER_SILENCE + Duration::from_secs(1));
        assert!(a.link.state.lock().peers.is_empty());
        assert!(closed(&mut on_a), "what b had not sent yet is gone with it");
        a.next_batch();
        let mut on_b = b.feed.subscribe_for_test(ORG);
        a.feed.publish(ORG, issue("said alone"));
        b.beat(Instant::now());
        settle(&mut [&mut a, &mut b]).await;
        assert_eq!(a.link.state.lock().peers.len(), 1);
        assert!(closed(&mut on_b), "b is told that it missed something");
        let mut on_b = b.feed.subscribe_for_test(ORG);
        a.feed.publish(ORG, issue("said to b"));
        settle(&mut [&mut a, &mut b]).await;
        assert_eq!(on_b.try_recv().unwrap(), issue("said to b"));
    }

    #[tokio::test]
    async fn a_long_frame_arrives_whole_and_a_torn_one_is_not_passed_over() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        start(1, &mut [&mut a, &mut b]).await;
        let mut live = b.chat.subscribe_live_for_test("session");
        // Multi-byte text, so a part boundary may not fall inside a character.
        let frame = serde_json::json!({ "text": "字".repeat(20_000) });
        a.chat.publish_live_for_test("session", frame.clone());
        settle(&mut [&mut a, &mut b]).await;
        assert_eq!(live.try_recv().unwrap(), frame);

        a.chat.publish_live_for_test("session", frame);
        let mut said = a.next_batch();
        assert!(said.len() > 2);
        said.remove(1);
        carry(said, &mut [&mut b]).await;
        assert!(silent(&mut live));
        b.beat(Instant::now());
        assert!(closed(&mut live));
    }

    #[tokio::test]
    async fn two_equal_frames_are_two_notifications() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        start(1, &mut [&mut a, &mut b]).await;
        a.feed.publish(ORG, issue("one"));
        a.feed.publish(ORG, issue("one"));
        let said = a.next_batch();
        assert_eq!(said.len(), 2);
        assert_ne!(said[0], said[1], "Postgres drops a payload it has already sent in this transaction");
    }

    fn event(kind: &str, payload: serde_json::Value) -> SessionEvent {
        SessionEvent {
            id: "event".into(),
            session_id: "session".into(),
            sequence: 1,
            kind: kind.into(),
            actor_kind: "human".into(),
            actor_id: "ada".into(),
            actor_label: None,
            payload,
            created_at: 1,
            operation_id: "operation".into(),
        }
    }

    #[tokio::test]
    async fn an_event_too_large_to_carry_closes_only_its_own_conversation() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        start(1, &mut [&mut a, &mut b]).await;
        let mut live = b.chat.subscribe_live_for_test("session");
        let mut other = b.chat.subscribe_live_for_test("other");
        let text = "x".repeat(MAX_FRAME_BYTES);
        a.chat.publish_for_test(ORG, event("message.created", serde_json::json!({ "text": text })));
        settle(&mut [&mut a, &mut b]).await;
        assert!(closed(&mut live));
        assert!(silent(&mut other));
        // A typing frame is nowhere but on the stream: nothing to go back for.
        a.chat.publish_live_for_test("other", serde_json::json!({ "text": text }));
        settle(&mut [&mut a, &mut b]).await;
        assert!(silent(&mut other));
    }

    #[tokio::test]
    async fn a_redaction_elsewhere_reaches_what_this_server_already_read() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        start(1, &mut [&mut a, &mut b]).await;
        b.chat.seed_redactions_for_test(ORG, "session", &["earlier"]).await;
        a.chat.publish_for_test(ORG, event("message.redacted", serde_json::json!({ "targetMessageId": "secret" })));
        settle(&mut [&mut a, &mut b]).await;
        assert_eq!(b.chat.seed_redactions_for_test(ORG, "session", &[]).await, ["earlier", "secret"]);
        // After a gap nothing read before counts.
        b.close_streams();
        assert_eq!(b.chat.seed_redactions_for_test(ORG, "session", &["read anew"]).await, ["read anew"]);
    }

    #[tokio::test]
    async fn a_document_lists_people_of_every_server_and_loses_those_of_one_that_leaves() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        a.canvas.join_for_test("document", "socket-a", "ada", 1);
        start(1, &mut [&mut a, &mut b]).await;
        assert_eq!(b.canvas.names_for_test("document"), ["ada"], "a server that joins is told who is there");
        let mut on_a = a.canvas.subscribe_for_test("document");
        assert_eq!(b.canvas.join_for_test("document", "socket-b", "bob", 2), ["ada"]);
        settle(&mut [&mut a, &mut b]).await;
        assert_eq!(a.canvas.names_for_test("document"), ["ada", "bob"]);
        assert_eq!(on_a.try_recv().unwrap().data["action"], "join");

        let goodbye = b.link.payloads(&PeerMessage::Bye);
        carry(goodbye, &mut [&mut a]).await;
        assert_eq!(a.canvas.names_for_test("document"), ["ada"]);
        let left = on_a.try_recv().unwrap();
        assert_eq!((left.data["action"].as_str(), left.participant_id.as_str()), (Some("leave"), "bob"));
    }

    #[tokio::test]
    async fn somebody_who_reconnects_to_another_server_stays_in_the_document() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        start(1, &mut [&mut a, &mut b]).await;
        a.canvas.join_for_test("document", "old", "ada", 1);
        settle(&mut [&mut a, &mut b]).await;
        b.canvas.join_for_test("document", "new", "ada", 2);
        settle(&mut [&mut a, &mut b]).await;
        // The first server notices the dead socket only now.
        a.canvas.leave_for_test("document", "old");
        settle(&mut [&mut a, &mut b]).await;
        assert_eq!(a.canvas.names_for_test("document"), ["ada"]);
        assert_eq!(b.canvas.names_for_test("document"), ["ada"]);
    }

    #[tokio::test]
    async fn a_message_of_a_newer_build_ends_the_streams_once_per_heartbeat() {
        let (mut a, mut b) = (server(), server());
        start(0, &mut [&mut a, &mut b]).await;
        start(1, &mut [&mut a, &mut b]).await;
        let mut on_b = b.feed.subscribe_for_test(ORG);
        for _ in 0..3 {
            carry(parts(&a.link.id, r#"{"say":"somethingNew"}"#), &mut [&mut b]).await;
        }
        assert!(silent(&mut on_b));
        b.beat(Instant::now());
        assert!(closed(&mut on_b));
        let mut on_b = b.feed.subscribe_for_test(ORG);
        b.beat(Instant::now());
        assert!(silent(&mut on_b));
    }

    /// One server as a deployment runs it: its own pool, its own listening
    /// connection and its own address, on a database it shares.
    struct Running {
        state: crate::AppState,
        store: Arc<crate::PgStore>,
        address: std::net::SocketAddr,
        link: PeerTask,
    }

    impl Running {
        async fn start(app: &str, migrations: &str) -> Self {
            let options = crate::store::PgConnectOptions { migration_database_url: Some(migrations), ..Default::default() };
            let store = Arc::new(crate::PgStore::connect_with_options(app, 4, options).await.unwrap());
            let state = crate::AppState::new(
                store.clone(),
                cognia_tenant_auth::grant::GrantSigner::new(&[7; 32]).unwrap(),
                Arc::new(cognia_tenant_auth::oidc::TestAuthenticator),
            )
            .with_ticket_store(store.clone())
            .with_notification_store(store.clone())
            .with_chat_store(store.clone());
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let link = spawn(store.peer_connector(), state.peer_receiver());
            let app = crate::router(state.clone());
            tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            Self { state, store, address, link }
        }

        fn peers(&self) -> usize {
            let state = self.state.peer_receiver().link;
            let state = state.state.lock();
            if state.listening { state.peers.len() } else { 0 }
        }

        async fn post(&self, path: &str, body: serde_json::Value) -> (u16, serde_json::Value) {
            let claims = cognia_tenant_auth::grant::GrantClaims::issue(
                cognia_tenant_auth::UserId::parse(USER).unwrap(),
                cognia_tenant_auth::OrgId::parse(ACME).unwrap(),
                None,
                Duration::from_secs(300),
            )
            .unwrap();
            let answer = reqwest::Client::new()
                .post(format!("http://{}{path}", self.address))
                .bearer_auth(self.state.signer.sign(&claims).unwrap())
                .json(&body)
                .send()
                .await
                .unwrap();
            (answer.status().as_u16(), answer.json().await.unwrap_or_default())
        }

        async fn ticket(&self) -> String {
            let (status, body) = self.post(&format!("/v1/orgs/{ACME}/feed/tickets"), serde_json::json!({})).await;
            assert_eq!(status, 200, "{body}");
            body["ticket"].as_str().unwrap().to_owned()
        }

        async fn open(&self, ticket: &str) -> Result<Socket, u16> {
            use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Error};
            let mut handshake = format!("ws://{}/v1/orgs/{ACME}/feed", self.address).into_client_request().unwrap();
            let offered = format!("{}, {ticket}", crate::feed::FEED_SUBPROTOCOL);
            handshake.headers_mut().insert("sec-websocket-protocol", offered.parse().unwrap());
            match tokio_tungstenite::connect_async(handshake).await {
                Ok((socket, _)) => Ok(socket),
                Err(Error::Http(refusal)) => Err(refusal.status().as_u16()),
                Err(error) => panic!("{error}"),
            }
        }
    }

    const ACME: &str = "org_acme00000000000000000";
    const USER: &str = "usr_aaaaaaaaaaaaaaaaaaaaaaaa";
    type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

    /// The next frame, or `None` once the stream has ended.
    async fn next(socket: &mut Socket) -> Option<FeedFrame> {
        use futures_util::StreamExt;
        use tokio_tungstenite::tungstenite::Message;
        match tokio::time::timeout(Duration::from_secs(10), socket.next()).await.expect("nothing arrived") {
            Some(Ok(Message::Text(text))) => Some(serde_json::from_str(&text).unwrap()),
            _ => None,
        }
    }

    async fn until(what: &str, met: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !met() {
            assert!(Instant::now() < deadline, "still waiting: {what}");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "requires isolated COLLAB_RLS_ADMIN_DATABASE_URL and COLLAB_RLS_APP_DATABASE_URL"]
    async fn two_servers_on_one_database_serve_one_organization() {
        use crate::stream_tickets::{Revocation, StoredTicket, TicketStore};
        let connect = |url: String| async move {
            let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls).await.unwrap();
            tokio::spawn(connection);
            client
        };
        let (admin, app) = (
            std::env::var("COLLAB_RLS_ADMIN_DATABASE_URL").unwrap(),
            std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap(),
        );
        let cluster = connect(admin.clone()).await;
        let database = format!("peers_test_{}", Uuid::new_v4().simple());
        cluster.batch_execute(&format!("CREATE DATABASE {database}")).await.unwrap();
        let url = |base: &str| format!("{base}{}dbname={database}", if base.contains('?') { "&" } else { "?" });
        let (admin, app) = (url(&admin), url(&app));
        crate::PgStore::connect_admin(&admin, 1).await.unwrap().bootstrap_operator(&crate::OperatorBootstrap {
            org_id: ACME.into(), org_name: "Acme".into(), logto_organization_id: "acme".into(), user_id: USER.into(),
            user_name: "Ada".into(), user_email: None, identity_id: "ext_1".into(), identity_provider: "logto".into(),
            identity_subject: "subject-1".into(), workspace_id: "workspace".into(), workspace_name: "Workspace".into(), now: 1,
        }).await.unwrap();
        let sql = connect(admin.clone()).await;

        let a = Running::start(&app, &admin).await;
        let b = Running::start(&app, &admin).await;
        until("the servers meet", || a.peers() == 1 && b.peers() == 1).await;

        // A ticket from one server opens the stream of the other, once.
        let ticket = a.ticket().await;
        let mut socket = b.open(&ticket).await.unwrap();
        assert_eq!(a.open(&ticket).await.err(), Some(410));
        assert_eq!(b.open(&ticket).await.err(), Some(410));

        // A change written through one server reaches a reader of the other.
        let (status, issue) = a.post(&format!("/v1/orgs/{ACME}/issues"), serde_json::json!({
            "workspaceId": "workspace", "issueProjectId": "project", "title": "Shared", "operationId": "op-1",
        })).await;
        assert_eq!(status, 201, "{issue}");
        assert_eq!(
            next(&mut socket).await.unwrap(),
            FeedFrame::invalidate(FeedEntity::Issue, issue["id"].as_str().unwrap(), "workspace", 1)
        );

        // A frame of many parts arrives whole, and how long one takes.
        let mut live = b.state.chat_hub.subscribe_live_for_test("session");
        let big = serde_json::json!({ "text": "字".repeat(300_000) });
        a.state.chat_hub.publish_live_for_test("session", big.clone());
        assert_eq!(live.recv().await.unwrap(), big);
        let mut waits = Vec::new();
        for n in 0..200 {
            let sent = Instant::now();
            a.state.chat_hub.publish_live_for_test("session", serde_json::json!({ "n": n }));
            assert_eq!(live.recv().await.unwrap()["n"], n);
            waits.push(sent.elapsed());
        }
        waits.sort();
        eprintln!("one frame to the other server: median {:?}, 99th {:?}", waits[100], waits[197]);
        let began = Instant::now();
        let burst = 5_000;
        let mut live = b.state.chat_hub.subscribe_live_for_test("burst");
        let reader = tokio::spawn(async move {
            let (mut seen, mut last) = (0, 0);
            while last < burst {
                match live.recv().await {
                    Ok(frame) => (seen, last) = (seen + 1, frame["n"].as_u64().unwrap()),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => seen += skipped,
                    Err(error) => panic!("{error}"),
                }
            }
            seen
        });
        for n in 1..=burst {
            a.state.chat_hub.publish_live_for_test("burst", serde_json::json!({ "n": n }));
        }
        assert_eq!(reader.await.unwrap(), burst, "every frame crossed");
        eprintln!("{burst} frames crossed in {:?}", began.elapsed());

        // Of many redemptions at once over both servers, one wins.
        let ticket = a.ticket().await;
        let mut attempts = tokio::task::JoinSet::new();
        for index in 0..16 {
            let state = if index % 2 == 0 { a.state.clone() } else { b.state.clone() };
            let ticket = ticket.clone();
            attempts.spawn(async move { state.feed_hub.redeem_for_test(ACME, &ticket).await });
        }
        assert_eq!(attempts.join_all().await.into_iter().filter(|won| *won).count(), 1);

        // Tickets are their organization's, and no connection reads them bare.
        let stored = |hash: &str, user: &str, session: &str, expires_at| StoredTicket {
            value_hash: hash.into(), kind: "st_", org_id: ACME.into(), user_id: user.into(),
            workspace_id: None, session_id: Some(session.into()), body: serde_json::json!({}), expires_at,
        };
        for (hash, user, session) in [("1", "ada", "s1"), ("2", "ada", "s2"), ("3", "bob", "s1")] {
            assert!(a.store.put_ticket(stored(hash, user, session, 100), 3, 0).await.unwrap());
        }
        assert!(!b.store.put_ticket(stored("4", "ada", "s1", 100), 3, 0).await.unwrap(), "the bound is shared");
        assert!(b.store.take_ticket("org_other0000000000000000", "st_", "1").await.unwrap().is_none());
        assert!(b.store.put_ticket(StoredTicket { org_id: "org_other0000000000000000".into(), ..stored("5", "x", "s", 1) }, 3, 0).await.is_err());
        let bare = connect(app.clone()).await;
        assert_eq!(bare.query_one("SELECT COUNT(*) FROM stream_tickets", &[]).await.unwrap().get::<_, i64>(0), 0);
        b.store.revoke_tickets(ACME, &["st_"], Revocation::SessionMember { user_id: "ada", session_ids: &["s1".into()] }).await.unwrap();
        assert!(a.store.take_ticket(ACME, "st_", "1").await.unwrap().is_none());
        b.store.revoke_tickets(ACME, &["st_"], Revocation::Session { session_id: "s1" }).await.unwrap();
        assert!(a.store.take_ticket(ACME, "st_", "3").await.unwrap().is_none());
        b.store.revoke_tickets(ACME, &["st_"], Revocation::Member { user_id: "ada", workspace_id: Some("elsewhere") }).await.unwrap();
        assert!(a.store.take_ticket(ACME, "st_", "2").await.unwrap().is_some());
        for hash in ["6", "7"] {
            a.store.put_ticket(stored(hash, "ada", "s1", if hash == "6" { 10 } else { 100 }), 3, 0).await.unwrap();
        }
        assert_eq!(b.store.drop_expired_tickets(50).await.unwrap(), 1);
        assert!(a.store.take_ticket(ACME, "st_", "7").await.unwrap().is_some());

        // A listening connection is cut: readers are sent back to the
        // database, and hear of the next change once they return.
        let cut = sql.execute(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND application_name = $2",
            &[&database, &APPLICATION_NAME],
        ).await.unwrap();
        assert_eq!(cut, 2);
        until("both notice", || a.peers() == 0 && b.peers() == 0).await;
        a.state.feed_hub.publish(ACME, FeedFrame::membership(USER, None));
        assert_eq!(next(&mut socket).await, Some(FeedFrame::Resync));
        assert_eq!(next(&mut socket).await, None);
        until("the servers meet again", || a.peers() == 1 && b.peers() == 1).await;
        // Both have said what they missed once the last greeting is through.
        tokio::time::sleep(Duration::from_millis(300)).await;
        let mut socket = b.open(&b.ticket().await).await.unwrap();
        a.state.feed_hub.publish(ACME, FeedFrame::membership(USER, None));
        assert_eq!(next(&mut socket).await, Some(FeedFrame::membership(USER, None)));

        // One says goodbye after everything it still had to say, so the other
        // need not wait for its silence and its readers stay.
        let left = Instant::now();
        let mut live = a.state.chat_hub.subscribe_live_for_test("last words");
        for n in 0..30 {
            b.state.chat_hub.publish_live_for_test("last words", serde_json::json!({ "n": n }));
        }
        b.link.stop().await;
        until("a hears the goodbye", || a.peers() == 0).await;
        assert!(left.elapsed() < Duration::from_secs(2));
        for n in 0..30 {
            assert_eq!(live.recv().await.unwrap()["n"], n);
        }
        assert!(silent(&mut live));
        a.link.stop().await;

        // A pooler may hand the session to ordinary writes, which wait for
        // the disk: nothing said here changes it.
        notify(&bare, vec!["nobody listens any more".into()]).await.unwrap();
        let setting = bare.query_one("SHOW synchronous_commit", &[]).await.unwrap();
        assert_eq!(setting.get::<_, String>(0), "on");
        drop((bare, sql));
        cluster.batch_execute(&format!("DROP DATABASE {database} WITH (FORCE)")).await.unwrap();
    }
}
