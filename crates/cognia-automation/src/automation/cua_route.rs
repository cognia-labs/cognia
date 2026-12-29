//! Remote routing for the desktop reads that do not belong to an app session
//! (ADR-0020 remote-target). Each `desktop_*` command runs through these helpers
//! *inside* the gated call, so permission, consent and audit wrap the local and
//! the remote path identically. When the `CallContext` carries a remote sandbox
//! connection id the read is translated to a `computer-server` WS command via
//! the `CuaRemoteClient`; otherwise it goes to the local worker.
//!
//! Critical invariant: a read with no remote equivalent returns
//! `UnsupportedPlatform` for a remote target. It never falls through to the host.

use std::sync::Arc;

use serde_json::{json, Value};

use super::types::*;
use super::worker::AutomationHandle;
use crate::cua_sandbox::protocol;
use crate::cua_sandbox::remote_client::CuaRemoteClient;
use crate::cua_sandbox::CuaSandboxRegistry;

tokio::task_local! {
    static AGENT_IDENTITY: (Option<String>, Option<String>);
}

/// Request-scoped renderer tags; never an admin or lifecycle credential.
pub async fn with_agent_identity<T>(
    session: Option<String>,
    character: Option<String>,
    operation: impl std::future::Future<Output = T>,
) -> T {
    AGENT_IDENTITY.scope((session, character), operation).await
}

pub(crate) fn agent_identity() -> (Option<String>, Option<String>) {
    AGENT_IDENTITY.try_with(Clone::clone).unwrap_or_default()
}

macro_rules! managed {
    ($cua:ident, $remote:ident, $action:expr, $output:ident) => {
        if let Some(id) = $remote.filter(|id| id.starts_with("managed:")) {
            return match $cua.managed_operation(id, $action).await? {
                ActionOutput::$output(value) => Ok(value),
                _ => Err(AutomationError::Internal {
                    message: "managed desktop result mismatch".into(),
                }),
            };
        }
    };
}

async fn client(cua: &CuaSandboxRegistry, id: &str) -> Result<Arc<CuaRemoteClient>> {
    cua.client(id).await
}

// ---- reads with a remote equivalent --------------------------------------

pub async fn screenshot(
    handle: &AutomationHandle,
    cua: &CuaSandboxRegistry,
    remote: Option<&str>,
    opts: ScreenshotOpts,
) -> Result<Screenshot> {
    managed!(
        cua,
        remote,
        Action::Screenshot { opts: opts.clone() },
        Screenshot
    );
    match remote {
        None => handle.screenshot(opts).await,
        Some(id) => {
            let _desktop = cua.agent_guard(id).await?;
            crate::cua_sandbox::desktop_session::capture(client(cua, id).await?.as_ref()).await
        }
    }
}

/// Keep held state resident in the desktop before each send, so cancellation
/// cannot lose the cleanup obligation. Cleanup deliberately bypasses fencing.
pub(crate) async fn hold_remote_keys(
    desktop: &mut crate::cua_sandbox::desktop_session::RemoteDesktop,
    client: &CuaRemoteClient,
    chord: KeyChord,
    duration_ms: u32,
    live: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
) -> Result<()> {
    use std::sync::atomic::Ordering;

    let keys: Vec<String> = chord
        .0
        .split('+')
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_owned)
        .collect();
    if keys.is_empty() {
        return Err(AutomationError::BackendError {
            message: "key chord is empty".into(),
        });
    }
    for key in &keys {
        client.preflight(|| protocol::key_transition_request(key, true))?;
        client.preflight(|| protocol::key_transition_request(key, false))?;
    }
    let fenced = desktop.agent_client(client);
    let preempt = desktop.preempt.clone();
    let epoch = desktop.agent_epoch;
    desktop.begin_mutation();
    let mut result = async {
        for key in &keys {
            desktop.held_keys.push(key.clone());
            if let Err(error) = fenced.call(protocol::key_transition_request(key, true)).await {
                if matches!(error, AutomationError::PreemptedBeforeSend) {
                    desktop.held_keys.pop();
                }
                return Err(error);
            }
        }
        let notified = preempt.notify.notified();
        tokio::pin!(notified);
        // Enable before inspecting the epoch: notify_waiters does not retain a
        // permit for a waiter that has not registered yet.
        notified.as_mut().enable();
        let deadline = tokio::time::Instant::now()
            + std::time::Duration::from_millis(u64::from(duration_ms));
        loop {
            if preempt.epoch.load(Ordering::SeqCst) != epoch
                || live.as_ref().is_some_and(|check| !check())
            {
                return Err(AutomationError::PreemptedBeforeSend);
            }
            tokio::select! {
                _ = tokio::time::sleep_until(deadline) => return Ok(()),
                _ = &mut notified => return Err(AutomationError::PreemptedBeforeSend),
                // Held input must not outlive a managed grant just because no
                // further driver command is sent during the requested wait.
                _ = tokio::time::sleep(std::time::Duration::from_millis(25)), if live.is_some() => {}
            }
        }
    }.await;
    while let Some(key) = desktop.held_keys.last().cloned() {
        if let Err(error) = client
            .unfenced()
            .call(protocol::key_transition_request(&key, false))
            .await
        {
            result = Err(error);
            break;
        }
        desktop.held_keys.pop();
    }
    // A takeover can also arrive during the final acknowledged release.
    if result.is_ok() && preempt.epoch.load(Ordering::SeqCst) != epoch {
        result = Err(AutomationError::PreemptedBeforeSend);
    }
    desktop.finish_mutation(&result);
    if matches!(&result, Err(AutomationError::PreemptedBeforeSend)) {
        cognia_remote_desktop::audit::record_background(
            "remote_desktop.agent.preempted",
            "sandbox",
            &desktop.target_id,
            "local-owner",
            "preempted",
            desktop.current_fence(),
            json!({}),
        );
    }
    result
}

pub async fn cursor_position(
    handle: &AutomationHandle,
    cua: &CuaSandboxRegistry,
    remote: Option<&str>,
) -> Result<Point> {
    managed!(cua, remote, Action::CursorPosition, Cursor);
    match remote {
        None => handle.cursor_position().await,
        Some(id) => {
            let _desktop = cua.agent_guard(id).await?;
            let resp = client(cua, id)
                .await?
                .call_simple(protocol::CURSOR_POSITION, json!({}))
                .await?;
            let pos = resp.get("position").unwrap_or(&resp);
            let x = pos.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
            let y = pos.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
            Ok(Point { x, y })
        }
    }
}

pub async fn read_tree(
    handle: &AutomationHandle,
    cua: &CuaSandboxRegistry,
    remote: Option<&str>,
    root: Option<ElementRef>,
    opts: TreeOpts,
) -> Result<Vec<ElementInfo>> {
    managed!(
        cua,
        remote,
        Action::ReadTree {
            root: root.clone(),
            opts: opts.clone()
        },
        Tree
    );
    match remote {
        None => handle.read_tree(root, opts).await,
        Some(id) => {
            if root.is_some() {
                return Err(AutomationError::UnsupportedPlatform);
            }
            let _desktop = cua.agent_guard(id).await?;
            let resp = client(cua, id)
                .await?
                .call_simple(protocol::ACCESSIBILITY_TREE, json!({}))
                .await?;
            // The server wraps the root node under `tree`/`nodes` depending on
            // version; fall back to the response object itself.
            let root_node = resp
                .get("tree")
                .or_else(|| resp.get("nodes"))
                .unwrap_or(&resp);
            Ok(flatten_a11y(root_node, 0))
        }
    }
}

// ---- reads with no remote equivalent: never fall through to the host -------

pub async fn get_focus(
    handle: &AutomationHandle,
    _cua: &CuaSandboxRegistry,
    remote: Option<&str>,
) -> Result<ElementInfo> {
    match remote {
        None => handle.get_focus().await,
        Some(_) => Err(AutomationError::UnsupportedPlatform),
    }
}

pub async fn pick_at_point(
    handle: &AutomationHandle,
    _cua: &CuaSandboxRegistry,
    remote: Option<&str>,
    point: Point,
) -> Result<ElementInfo> {
    match remote {
        None => handle.pick_at_point(point).await,
        Some(_) => Err(AutomationError::UnsupportedPlatform),
    }
}

/// How many levels below its roots a remote tree is kept.
pub(crate) const REMOTE_TREE_MAX_DEPTH: u32 = 64;

/// Best-effort recursive map of a cua `AccessibilityNode` (`role` / `title` /
/// `bounds{x,y,width,height}` / `children`) into cognia `ElementInfo`. Synthetic
/// element refs (`cua:<depth>:<index>`) keep the renderer's tree happy; remote
/// refs aren't re-resolvable.
fn json_coord(value: Option<i64>) -> i32 {
    value
        .unwrap_or(0)
        .clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32
}

fn json_dimension(value: Option<i64>) -> i32 {
    value.unwrap_or(0).clamp(0, i64::from(i32::MAX)) as i32
}

///
/// It goes one level and one node past what is kept. Whoever cuts the surplus
/// off can then tell a tree that was too large from one that just fits.
pub(crate) fn flatten_a11y(node: &Value, depth: usize) -> Vec<ElementInfo> {
    fn one(node: &Value, depth: usize, next: &mut usize) -> Option<ElementInfo> {
        if depth > REMOTE_TREE_MAX_DEPTH as usize + 1
            || *next > super::session::INSPECTOR_TREE_MAX_NODES
            || !node.is_object()
        {
            return None;
        }
        let index = *next;
        *next += 1;
        let bounds = node.get("bounds");
        let bounding_rect = bounds.map(|b| Rect {
            x: json_coord(b.get("x").and_then(|v| v.as_i64())),
            y: json_coord(b.get("y").and_then(|v| v.as_i64())),
            width: json_dimension(b.get("width").and_then(|v| v.as_i64())),
            height: json_dimension(b.get("height").and_then(|v| v.as_i64())),
        });
        let children = node.get("children").and_then(|c| c.as_array()).map(|arr| {
            arr.iter()
                .filter_map(|child| one(child, depth + 1, next))
                .collect::<Vec<_>>()
        });
        Some(ElementInfo {
            element_ref: ElementRef(format!("cua:{index}")),
            name: node
                .get("title")
                .or_else(|| node.get("name"))
                .and_then(|v| v.as_str())
                .map(String::from),
            automation_id: None,
            control_type: node.get("role").and_then(|v| v.as_str()).map(String::from),
            class_name: None,
            bounding_rect,
            is_enabled: node.get("enabled").and_then(Value::as_bool).unwrap_or(true),
            is_focused: node
                .get("focused")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            process_id: None,
            process_name: None,
            window_title: None,
            children,
        })
    }
    let mut next = 0;
    if let Some(arr) = node.as_array() {
        arr.iter()
            .filter_map(|n| one(n, depth, &mut next))
            .collect()
    } else {
        one(node, depth, &mut next).into_iter().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    async fn held_key_fixture(
        fail_release: bool,
    ) -> (
        Arc<CuaRemoteClient>,
        tokio::sync::oneshot::Receiver<()>,
        tokio::task::JoinHandle<Vec<Value>>,
    ) {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (pressed, ready) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let mut stream = crate::cua_sandbox::remote_client::accept_test_client(&listener).await;
            let mut requests = Vec::new();
            let mut pressed = Some(pressed);
            for index in 0..4 {
                let message = stream.next().await.unwrap().unwrap();
                requests.push(serde_json::from_str(message.to_text().unwrap()).unwrap());
                if fail_release && index == 2 {
                    stream.close(None).await.unwrap();
                    break;
                }
                stream
                    .send(Message::Text(r#"{"status":"success"}"#.into()))
                    .await
                    .unwrap();
                if index == 1 {
                    pressed.take().unwrap().send(()).unwrap();
                }
            }
            requests
        });
        let client = CuaRemoteClient::connect(
            "127.0.0.1",
            port,
            crate::cua_sandbox::remote_client::TEST_AUTH_TOKEN,
        )
        .await
        .unwrap();
        (client, ready, server)
    }

    #[tokio::test]
    async fn cua_hold_key_preemption_releases_reverse_order_without_quarantine() {
        use std::sync::atomic::Ordering;
        let (client, ready, server) = held_key_fixture(false).await;
        let mut desktop = crate::cua_sandbox::desktop_session::RemoteDesktop::default();
        let preempt = desktop.preempt.clone();
        let task = tokio::spawn(async move {
            let result =
                hold_remote_keys(&mut desktop, &client, KeyChord("CTRL+A".into()), 60_000, None).await;
            (desktop, result)
        });
        ready.await.unwrap();
        preempt.epoch.fetch_add(1, Ordering::SeqCst);
        preempt.notify.notify_waiters();
        let (desktop, result) = tokio::time::timeout(std::time::Duration::from_secs(2), task)
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(result, Err(AutomationError::PreemptedBeforeSend)));
        assert!(desktop.held_keys.is_empty());
        assert!(desktop.require_quiescent().is_ok());
        let requests = server.await.unwrap();
        assert_eq!(
            requests
                .iter()
                .map(|request| request["command"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["key_down", "key_down", "key_up", "key_up"]
        );
        assert_eq!(requests[2]["params"]["key"], "A");
        assert_eq!(requests[3]["params"]["key"], "ctrl");
    }

    #[tokio::test]
    async fn cua_hold_key_failed_preemption_cleanup_retains_keys_and_quarantine() {
        use std::sync::atomic::Ordering;
        let (client, ready, server) = held_key_fixture(true).await;
        let mut desktop = crate::cua_sandbox::desktop_session::RemoteDesktop::default();
        let preempt = desktop.preempt.clone();
        let task = tokio::spawn(async move {
            let result =
                hold_remote_keys(&mut desktop, &client, KeyChord("CTRL+A".into()), 60_000, None).await;
            (desktop, result)
        });
        ready.await.unwrap();
        preempt.epoch.fetch_add(1, Ordering::SeqCst);
        preempt.notify.notify_waiters();
        let (desktop, result) = task.await.unwrap();
        assert!(matches!(result, Err(AutomationError::BackendError { .. })));
        assert_eq!(desktop.held_keys, ["CTRL", "A"]);
        assert!(desktop.require_quiescent().is_err());
        server.await.unwrap();
    }

    #[test]
    fn flatten_a11y_assigns_distinct_refs_across_sibling_subtrees() {
        let nodes = flatten_a11y(
            &json!({"children":[{"children":[{"title":"a"}]},{"children":[{"title":"b"}]}]}),
            0,
        );
        let parents = nodes[0].children.as_ref().unwrap();
        assert_ne!(
            parents[0].children.as_ref().unwrap()[0].element_ref,
            parents[1].children.as_ref().unwrap()[0].element_ref
        );
    }

    #[test]
    fn flatten_a11y_shows_that_there_was_more_than_is_kept() {
        let chain = |levels: u32| {
            (0..levels).fold(
                json!({ "role": "leaf" }),
                |child, _| json!({ "role": "group", "children": [child] }),
            )
        };
        let depth = |mut nodes: Vec<ElementInfo>| {
            let mut levels = 0;
            while let Some(children) = nodes.pop().and_then(|node| node.children) {
                levels += u32::from(!children.is_empty());
                nodes = children;
            }
            levels
        };
        assert_eq!(depth(flatten_a11y(&chain(3), 0)), 3);
        assert_eq!(
            depth(flatten_a11y(&chain(200), 0)),
            REMOTE_TREE_MAX_DEPTH + 1
        );
        let many = json!(vec![
            json!({ "role": "row" });
            super::super::session::INSPECTOR_TREE_MAX_NODES + 50
        ]);
        assert_eq!(
            flatten_a11y(&many, 0).len(),
            super::super::session::INSPECTOR_TREE_MAX_NODES + 1
        );
    }

    #[test]
    fn flatten_a11y_saturates_untrusted_bounds_without_wrapping() {
        let node = json!({
            "title": "Launch",
            "role": "button",
            "bounds": {
                "x": i64::from(i32::MAX) + 5,
                "y": i64::from(i32::MIN) - 5,
                "width": -10,
                "height": i64::from(i32::MAX) + 1
            }
        });

        let flattened = flatten_a11y(&node, 0);
        let rect = flattened[0].bounding_rect.as_ref().unwrap();

        assert_eq!(rect.x, i32::MAX);
        assert_eq!(rect.y, i32::MIN);
        assert_eq!(rect.width, 0);
        assert_eq!(rect.height, i32::MAX);
    }
}
