//! Which host events wake a backgrounded phone, and what the push says.
//!
//! Host-neutral: the desktop registers one Tauri listener per
//! [`PUSH_TRIGGER_CHANNELS`] entry, the headless server subscribes to its
//! event bus once and filters on the same list, and both hand each event to
//! [`fan_out_push`]. Every push carries ids and a deep link only; the
//! sanitizers below are what keep a window title, a message body or a tool
//! input off a lock screen.

use crate::push::PushLanguage;

/// Channel announcing an inbound IM message (ADR-0131). Named because the
/// event-bus registration, the push trigger, and the body builder all
/// reference it.
pub const CONNECTOR_MESSAGE_ADDED_CHANNEL: &str = "connector://message-added";

/// Channel announcing that an unattended run is parked on a person (ADR-0224
/// A7): a tool approval a Bot or scheduled turn raised, or a Bot's own
/// approval step. Named because the push trigger, the body builder and the
/// data allowlist all reference it.
pub const RUN_APPROVAL_PENDING_CHANNEL: &str = "run://approval-pending";

/// Channel carrying host computer-use consent prompts. Named because both the
/// event-bus registration and the push trigger reference it, and because its
/// payload needs channel-specific sanitizing before it can transit a push.
pub const AUTOMATION_CONSENT_CHANNEL: &str = "automation:consent-request";

/// The sentence a push shows. The system draws it before any of our code runs,
/// so the phone cannot look anything up first: what is written here is what the
/// lock screen says, and every [`PUSH_TRIGGER_CHANNELS`] entry needs its own.
///
/// Say what happened or what is being asked, never the content. Anyone holding
/// the phone can read it, so a workflow's name, a message's text and a form's
/// title stay out. The consent channel names the action and the process but
/// **never** the window title, the field most likely to carry something private
/// ("Re: severance package.xlsx").
pub fn push_body_for_channel(
    language: PushLanguage,
    channel: &str,
    data: &serde_json::Map<String, serde_json::Value>,
) -> String {
    let say = |english: &str, chinese: &str| language.pick(english, chinese).to_string();
    if channel == AUTOMATION_CONSENT_CHANNEL {
        let text = |key: &str| {
            data.get(key)
                .and_then(|value| value.as_str())
                .filter(|value| !value.is_empty())
        };
        let action = desktop_action(language, text("command").unwrap_or_default());
        return match (language, text("processName")) {
            (PushLanguage::English, Some(process)) => format!("Confirm: {action} ({process})"),
            (PushLanguage::English, None) => format!("Confirm: {action}"),
            (PushLanguage::Chinese, Some(process)) => format!("请确认：{action}（{process}）"),
            (PushLanguage::Chinese, None) => format!("请确认：{action}"),
        };
    }
    if channel == NEEDS_INPUT_CHANNEL {
        // An approval, a question or a form: the payload carries ids only, so
        // the sentence covers all three and names none.
        return say(
            "A conversation is waiting for your decision",
            "有个对话在等你决定",
        );
    }
    if channel == RUN_APPROVAL_PENDING_CHANNEL {
        // Name the kind of decision, never the run's or the tool's text: a
        // Bot's title is author-written and a tool input can carry anything.
        // The phone reads both with `execution_run_approval_list` once it is unlocked.
        if data.get("type").and_then(|v| v.as_str()) == Some("bot_approval") {
            return say("A Bot is waiting for your approval", "有个 Bot 在等你批准");
        }
        return match data.get("permissionClass").and_then(|v| v.as_str()) {
            Some("outbound") => say(
                "Approve an outbound message from an unattended run",
                "无人值守的运行要对外发消息，等你批准",
            ),
            Some("secrets") => say(
                "Approve secret use by an unattended run",
                "无人值守的运行要使用密钥，等你批准",
            ),
            Some("hostConfig") => say(
                "Approve a host change by an unattended run",
                "无人值守的运行要更改电脑设置，等你批准",
            ),
            Some("workspace") => say(
                "Approve a workspace change by an unattended run",
                "无人值守的运行要改动工作区，等你批准",
            ),
            _ => say(
                "An unattended run is waiting for your approval",
                "有个无人值守的运行在等你批准",
            ),
        };
    }
    if channel == CONNECTOR_MESSAGE_ADDED_CHANNEL {
        // Name the conversation, never the message. `senderName` is already
        // the display name the operator sees in the Inbox list; when the
        // adapter could not resolve one, fall back to the platform so the
        // notification still says *where* rather than nothing.
        let who = data
            .get("senderName")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        let platform = data
            .get("platform")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        return match (language, who, platform) {
            (PushLanguage::English, Some(who), Some(platform)) => {
                format!("New message from {who} on {platform}")
            }
            (PushLanguage::English, Some(who), None) => format!("New message from {who}"),
            (PushLanguage::English, None, Some(platform)) => format!("New message on {platform}"),
            (PushLanguage::Chinese, Some(who), Some(platform)) => {
                format!("新消息：{who}（{platform}）")
            }
            (PushLanguage::Chinese, Some(who), None) => format!("新消息：{who}"),
            (PushLanguage::Chinese, None, Some(platform)) => format!("新消息（{platform}）"),
            (_, None, None) => say("New message", "有新消息"),
        };
    }
    match channel {
        "claude://message-added" => say("New message in a conversation", "对话里有新消息"),
        "workflow://run-terminal" => match data.get("status").and_then(|v| v.as_str()) {
            Some("succeeded") => say("A workflow run finished", "有个工作流运行完成了"),
            Some("failed") => say("A workflow run failed", "有个工作流运行失败了"),
            Some("cancelled") => say("A workflow run was cancelled", "有个工作流运行已取消"),
            _ => say("A workflow run ended", "有个工作流运行结束了"),
        },
        "workflow://approval-pending" => say(
            "A workflow is waiting for your approval",
            "有个工作流在等你批准",
        ),
        "workflow://human-input-pending" => say(
            "A workflow is waiting for your input",
            "有个工作流在等你填写",
        ),
        // Only the device the step is for gets this one (`push_targets_for`).
        STEP_PENDING_CHANNEL => say(
            "A workflow step is waiting for this device",
            "有个工作流步骤在等这台设备执行",
        ),
        // Not a channel this table pushes: never show its code.
        _ => say("Something new in Cognia", "Cognia 有新动态"),
    }
}

/// Every computer-use action a person is asked about, in the words of the
/// phone's own consent sheet (`automation.consent.commands` in both locales),
/// so the notification and the sheet it opens name the same thing.
const DESKTOP_ACTIONS: &[(&str, &str, &str)] = &[
    (
        "bind_window",
        "Attach to a background window",
        "关联后台窗口",
    ),
    (
        "capture_frontmost_window",
        "Capture the frontmost chat window",
        "截取最前方的聊天窗口",
    ),
    ("click", "Click on a cloud desktop", "在云桌面上点击"),
    (
        "cursor_position",
        "Read the pointer position",
        "读取光标位置",
    ),
    ("drag", "Drag on a cloud desktop", "在云桌面上拖拽"),
    (
        "expand_element",
        "Read more of a control",
        "读取控件的更多内容",
    ),
    (
        "frame_window_area",
        "Use an area you framed on a background window",
        "使用你在后台窗口上框选的区域",
    ),
    ("get_app_state", "Look at an app's window", "查看应用窗口"),
    ("get_focus", "Read the focused control", "读取当前焦点控件"),
    ("keys", "Press keys on a cloud desktop", "在云桌面上按键"),
    ("list_apps", "List running apps", "列出正在运行的应用"),
    ("list_windows", "List an app's windows", "列出应用的窗口"),
    (
        "managed_desktop_clipboard_get",
        "Read the clipboard of a cloud desktop",
        "读取云桌面的剪贴板",
    ),
    (
        "managed_desktop_clipboard_set",
        "Set the clipboard of a cloud desktop",
        "设置云桌面的剪贴板",
    ),
    (
        "managed_desktop_files_read",
        "Read files on a cloud desktop",
        "读取云桌面上的文件",
    ),
    (
        "managed_desktop_files_write",
        "Write files on a cloud desktop",
        "写入云桌面上的文件",
    ),
    ("perform_action", "Operate an app", "操作应用"),
    (
        "perform_window_action",
        "Operate a background window",
        "操作后台窗口",
    ),
    (
        "pick_at_point",
        "Read the control at a point",
        "读取指定位置的控件",
    ),
    (
        "query_elements",
        "Search an app's controls",
        "查找应用中的控件",
    ),
    ("read_tree", "Read what an app shows", "读取应用界面内容"),
    ("read_window", "Look at a background window", "查看后台窗口"),
    (
        "record_start",
        "Record what you do on the desktop",
        "录制你在桌面上的操作",
    ),
    ("screenshot", "Take screenshot", "截屏"),
    ("scroll", "Scroll on a cloud desktop", "在云桌面上滚动"),
    (
        "subscribe_events",
        "Watch what happens on the desktop",
        "监听桌面事件",
    ),
    ("type", "Type text on a cloud desktop", "在云桌面上输入文本"),
    (
        "unbind_window",
        "Detach from a background window",
        "取消关联后台窗口",
    ),
    (
        "unsubscribe",
        "Stop watching the desktop",
        "停止监听桌面事件",
    ),
    (
        "wait_for_condition",
        "Wait for a background window to change",
        "等待后台窗口变化",
    ),
    ("zoom", "Take a close-up of the screen", "截取屏幕局部"),
];

fn desktop_action(language: PushLanguage, command: &str) -> &'static str {
    let (english, chinese) = DESKTOP_ACTIONS
        .iter()
        .find(|(name, ..)| *name == command)
        .map_or(
            ("Use the computer", "操作电脑"),
            |(_, english, chinese)| (*english, *chinese),
        );
    language.pick(english, chinese)
}

/// Project an event payload into the `data` map that rides the push.
///
/// Most channels pass through: they already carry ids only. The consent
/// channel does not — its frame holds a screen thumbnail (tens of KB, far past
/// the ~4 KB APNs/FCM payload ceiling, so passing it through would break the
/// push outright) plus the window title and the full command detail, which are
/// exactly the fields decided to stay off the lock screen. Allowlist down to
/// what the phone needs to deep-link; it reads the rest off the authenticated
/// WS frame once opened.
pub fn push_data_for_channel(
    channel: &str,
    raw: &serde_json::Map<String, serde_json::Value>,
) -> serde_json::Map<String, serde_json::Value> {
    // Remote Session Control — a decision prompt says WHERE, never WHAT. The
    // raw emit carries the tool name so the renderer can log it and the target
    // device list so this trigger can route; neither may transit APNs/FCM or
    // land on a lock screen. Everything the client needs to open the right
    // decision is an id.
    if channel == NEEDS_INPUT_CHANNEL {
        let mut out = serde_json::Map::new();
        for key in ["sessionId", "requestId", "targetId", "href", "dedupeKey"] {
            if let Some(value) = raw.get(key).and_then(|v| v.as_str()) {
                out.insert(key.into(), serde_json::Value::String(value.to_string()));
            }
        }
        file_as_waiting_on_a_person(&mut out, "session", raw.get("dedupeKey"));
        return out;
    }
    if channel == RUN_APPROVAL_PENDING_CHANNEL {
        // Ids, the kind, the class and the deep link: everything the phone
        // needs to open the right card, nothing it would show on a lock screen.
        let mut out = serde_json::Map::new();
        for key in [
            "interruptId",
            "runId",
            "type",
            "permissionClass",
            "href",
            "dedupeKey",
        ] {
            if let Some(value) = raw.get(key).and_then(|v| v.as_str()) {
                out.insert(key.into(), serde_json::Value::String(value.to_string()));
            }
        }
        let source = if raw.get("href").and_then(|v| v.as_str()) == Some("/scheduler") {
            "scheduler"
        } else {
            "system"
        };
        file_as_waiting_on_a_person(&mut out, source, raw.get("dedupeKey"));
        return out;
    }
    if channel != AUTOMATION_CONSENT_CHANNEL {
        return raw.clone();
    }
    let mut out = serde_json::Map::new();
    if let Some(id) = raw.get("id").and_then(|v| v.as_str()) {
        out.insert("id".into(), serde_json::Value::String(id.to_string()));
    }
    file_as_waiting_on_a_person(&mut out, "system", raw.get("id"));
    // The consent sheet is mounted app-wide (`mobile-shell-wrapper.tsx`), so
    // any route brings it up; the deep link only has to foreground the app.
    out.insert("href".into(), serde_json::Value::String("/".into()));
    out
}

/// How the phone's notification center files a push that asks someone to decide:
/// under `source`, grouped by `notificationId`, above an info row.
///
/// `source` has to be one the phone knows (`NOTIFICATION_SOURCES` in
/// `packages/plugin-contract/src/types/notifications/index.ts`). It files any
/// other under its messages.
fn file_as_waiting_on_a_person(
    out: &mut serde_json::Map<String, serde_json::Value>,
    source: &str,
    id: Option<&serde_json::Value>,
) {
    out.insert("source".into(), source.into());
    out.insert("level".into(), "warning".into());
    if let Some(id) = id.and_then(|v| v.as_str()) {
        out.insert("notificationId".into(), id.into());
    }
}

/// Every channel a backgrounded phone is woken for. The desktop registers one
/// Tauri listener per entry (`register_default_event_channels` in the app's `companion_api::commands`); the headless
/// server subscribes to its event bus once and filters on this list
/// (`cognia-server`). One table, so the two hosts cannot drift on which
/// events are push-worthy.
pub const PUSH_TRIGGER_CHANNELS: &[&str] = &[
    "claude://message-added",
    // Remote Session Control — a watched host session needs a tool-use
    // approval decision; notify a backgrounded watcher so it doesn't wait
    // out the renderer-side backstop. Emitted by
    // `lib/companion/needs-input-notifier.ts`.
    NEEDS_INPUT_CHANNEL,
    // ADR-0061 — terminal workflow runs (failed always; succeeded /
    // cancelled only when a paired device triggered the run — policy lives
    // in `companion-run-events.ts`). Payload carries ids + status only.
    "workflow://run-terminal",
    // ADR-0061 — a workflow is blocked on a human approval; wake
    // backgrounded devices. Ids only (transits APNs/FCM) — the phone
    // fetches the request text via `workflow_approval_list` on open.
    "workflow://approval-pending",
    // A workflow is blocked on a human-input form; wake backgrounded devices.
    // Ids only — the phone fetches the form via `workflow_human_input_list`.
    "workflow://human-input-pending",
    // ADR-0061 — a remote step is waiting on a device. Ids only; the
    // request params ride the WS frame the device receives on open. Addressed
    // to that device (`push_targets_for`).
    STEP_PENDING_CHANNEL,
    // Host computer-use is blocked on a HITL consent decision. Without this
    // the prompt reached foreground devices only, so a backgrounded phone
    // never saw it and the broker fail-closed on timeout — i.e. remote
    // supervision silently didn't work whenever the screen was off.
    // The payload is sanitized down to ids by `push_data_for_channel`.
    AUTOMATION_CONSENT_CHANNEL,
    // ADR-0131 cross-shell inbox relay — an inbound IM message landed on this
    // host. Without a push a paired phone only learns about it when it next
    // comes to the foreground, which is exactly the case the relay exists to
    // fix (bot on the desktop, operator on the phone). Payload is ids + the
    // `/inbox/c?key=…` deep link; message text never rides the push.
    CONNECTOR_MESSAGE_ADDED_CHANNEL,
    // ADR-0224 — an unattended run (a Bot, a scheduled task) is parked on a
    // person. Nobody is at the host by design, so the phone is the approver;
    // without a push the run waits out its timeout unseen. Allowlisted down
    // to ids by `push_data_for_channel`.
    RUN_APPROVAL_PENDING_CHANNEL,
];

/// Turn one event on a push-worthy channel into provider pushes for the
/// devices that are not currently listening on a live stream.
///
/// Host-neutral: the desktop calls it from a Tauri listener, the headless
/// server from an event-bus subscriber. Before this was factored out the body
/// lived inside the Tauri listener only, so a cloud Host with push credentials
/// installed (`push_creds::reinstall_persisted_dispatchers`) never sent a
/// single push — every "approval needed" and "message arrived" alert reached
/// foreground WebSocket subscribers and nobody else.
///
/// `eligibility` is the Host's device-lifecycle authority: a suspended,
/// quarantined or revoked device is never woken, whatever the token map holds.
pub async fn fan_out_push(
    registry: std::sync::Arc<crate::push::PushTokenRegistry>,
    dispatchers: std::sync::Arc<crate::push::DispatcherSet>,
    eligibility: &dyn crate::push::PushEligibility,
    channel: &str,
    raw: &str,
) {
    let raw_data: serde_json::Map<String, serde_json::Value> = serde_json::from_str(raw)
        .ok()
        .and_then(|v: serde_json::Value| v.as_object().cloned())
        .unwrap_or_default();
    fan_out_push_to(
        &registry,
        &dispatchers,
        eligibility,
        channel,
        &raw_data,
        None,
    )
    .await;
}

/// [`fan_out_push`] for a caller that limits who may hear of the event: `Some`
/// names the devices, `None` is every device in `registry`. An event addressed
/// to some of them reaches only those.
pub async fn fan_out_push_to(
    registry: &crate::push::PushTokenRegistry,
    dispatchers: &crate::push::DispatcherSet,
    eligibility: &dyn crate::push::PushEligibility,
    channel: &str,
    raw_data: &serde_json::Map<String, serde_json::Value>,
    targets: Option<&[String]>,
) {
    // `Some(vec![])` and `None` are different answers: the first means "the Host
    // computed the audience and it is empty", the second means "this event is
    // account-wide". Only the second broadcasts.
    let audience = match (targets, push_targets_for(channel, raw_data)) {
        (None, addressed) => addressed,
        (Some(allowed), None) => Some(allowed.to_vec()),
        (Some(allowed), Some(addressed)) => Some(
            addressed
                .into_iter()
                .filter(|device| allowed.contains(device))
                .collect(),
        ),
    };
    // Body is derived from the *raw* payload (it needs the action and
    // process name); `data` is the sanitized projection that actually
    // transits the push provider.
    let compose = |language: PushLanguage| crate::push::PushPayload {
        title: Some("cognia".into()),
        body: Some(push_body_for_channel(language, channel, raw_data)),
        data: push_data_for_channel(channel, raw_data),
    };

    for provider in [
        crate::push::PushProvider::Fcm,
        crate::push::PushProvider::Apns,
        crate::push::PushProvider::Hms,
    ] {
        if let Some(d) = dispatchers.for_provider(provider) {
            let _ = registry
                .broadcast_localized(
                    provider,
                    &compose,
                    d.as_ref(),
                    audience.as_deref(),
                    eligibility,
                )
                .await;
        }
    }
}

/// The channel this Host emits when a watched session is blocked on a human
/// decision. Declared here rather than inline because both the trigger
/// registration and the payload sanitizer must agree on it.
pub const NEEDS_INPUT_CHANNEL: &str = "companion://needs-input";

/// Channel announcing that a workflow step waits on one device.
pub const STEP_PENDING_CHANNEL: &str = "workflow://step-pending";

/// Which devices an emit is addressed to, or `None` for an account-wide event.
///
/// Two channels are addressed. A decision prompt, because the Host already knows
/// exactly which device holds the control attachment on that session — see
/// `notifiableControllers` in `lib/companion/device-presence-registry.ts`, which
/// is what fills the field. And a remote step, which no other device will run
/// (`lib/companion/remote-step-server.ts`).
pub fn push_targets_for(
    channel: &str,
    raw: &serde_json::Map<String, serde_json::Value>,
) -> Option<Vec<String>> {
    if channel == STEP_PENDING_CHANNEL {
        let device = raw.get("targetDeviceId")?.as_str()?;
        return Some(vec![device.to_string()]);
    }
    if channel != NEEDS_INPUT_CHANNEL {
        return None;
    }
    let listed = raw.get("targetDeviceIds")?.as_array()?;
    Some(
        listed
            .iter()
            .filter_map(|value| value.as_str())
            .map(str::to_owned)
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Everyone;
    impl crate::push::PushEligibility for Everyone {
        fn standing(&self, _device_id: &str) -> crate::push::PushStanding {
            crate::push::PushStanding::Active
        }
    }

    struct NobodyActive;
    impl crate::push::PushEligibility for NobodyActive {
        fn standing(&self, _device_id: &str) -> crate::push::PushStanding {
            crate::push::PushStanding::Paused
        }
    }

    /// F15: the account-wide fan-out asks the lifecycle authority before it
    /// wakes anyone, so a suspended phone stays quiet with its token kept.
    #[tokio::test]
    async fn host_event_fanout_withholds_devices_the_lifecycle_authority_paused() {
        struct Recorder(std::sync::atomic::AtomicUsize);
        #[async_trait::async_trait]
        impl crate::push::PushDispatcher for Recorder {
            async fn deliver(
                &self,
                _: &crate::push::PushTokenRecord,
                _: &crate::push::PushPayload,
            ) -> crate::push::DeliveryOutcome {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                crate::push::DeliveryOutcome::Sent
            }
        }
        let registry = crate::push::PushTokenRegistry::new();
        registry.register(crate::push::PushTokenRecord {
            device_id: "paused-fanout-phone".into(),
            provider: crate::push::PushProvider::Fcm,
            token: "token".into(),
            app_version: None,
            device_locale: None,
            registered_at: 0,
        });
        let dispatchers = crate::push::DispatcherSet::new();
        let recorder = std::sync::Arc::new(Recorder(std::sync::atomic::AtomicUsize::new(0)));
        dispatchers.set_fcm(recorder.clone());
        fan_out_push(
            std::sync::Arc::clone(&registry),
            dispatchers,
            &NobodyActive,
            "workflow://run-terminal",
            r#"{"runId":"run-1"}"#,
        )
        .await;
        assert_eq!(recorder.0.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(registry.get("paused-fanout-phone").is_some());
    }

    #[tokio::test]
    async fn hms_receives_host_event_push_fanout() {
        struct Recorder(std::sync::atomic::AtomicUsize);
        #[async_trait::async_trait]
        impl crate::push::PushDispatcher for Recorder {
            async fn deliver(
                &self,
                _: &crate::push::PushTokenRecord,
                _: &crate::push::PushPayload,
            ) -> crate::push::DeliveryOutcome {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                crate::push::DeliveryOutcome::Sent
            }
        }
        let registry = crate::push::PushTokenRegistry::new();
        registry.register(crate::push::PushTokenRecord {
            device_id: "hms-fanout-phone".into(),
            provider: crate::push::PushProvider::Hms,
            token: "token".into(),
            app_version: None,
            device_locale: None,
            registered_at: 0,
        });
        let dispatchers = crate::push::DispatcherSet::new();
        let recorder = std::sync::Arc::new(Recorder(std::sync::atomic::AtomicUsize::new(0)));
        dispatchers.set_hms(recorder.clone());
        fan_out_push(
            registry,
            dispatchers,
            &Everyone,
            "workflow://run-terminal",
            r#"{"runId":"run-1"}"#,
        )
        .await;
        assert_eq!(recorder.0.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    fn body_in_english(channel: &str, data: &serde_json::Map<String, serde_json::Value>) -> String {
        push_body_for_channel(PushLanguage::English, channel, data)
    }

    fn body_in_chinese(channel: &str, data: &serde_json::Map<String, serde_json::Value>) -> String {
        push_body_for_channel(PushLanguage::Chinese, channel, data)
    }

    fn has_chinese(text: &str) -> bool {
        text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
    }

    fn empty_data() -> serde_json::Map<String, serde_json::Value> {
        serde_json::Map::new()
    }

    /// A consent frame as it actually arrives: flattened prompt fields, a
    /// window title, a command detail, and a fat base64 thumbnail.
    fn consent_payload() -> serde_json::Map<String, serde_json::Value> {
        let mut m = serde_json::Map::new();
        m.insert("id".into(), serde_json::json!("consent-123"));
        m.insert("command".into(), serde_json::json!("perform_action"));
        m.insert("surface".into(), serde_json::json!("computerUse"));
        m.insert("processName".into(), serde_json::json!("Xcode"));
        m.insert(
            "windowTitle".into(),
            serde_json::json!("Re: severance package.xlsx"),
        );
        m.insert(
            "commandDetail".into(),
            serde_json::json!("rm -rf ~/Documents/secret"),
        );
        m.insert("sessionKey".into(), serde_json::json!("session-a"));
        m.insert(
            "thumbnail".into(),
            serde_json::json!({ "bytes": "A".repeat(40_000), "width": 640, "height": 400, "redacted": false }),
        );
        m
    }

    /// A channel added to the table without a sentence of its own would show
    /// the stand-in, which says nothing about why the phone woke up.
    #[test]
    fn every_push_channel_has_a_sentence_of_its_own_in_each_language() {
        for language in PushLanguage::ALL {
            let body = |channel: &str| push_body_for_channel(language, channel, &empty_data());
            let stand_in = body("no-such://channel-name");
            assert_eq!(
                stand_in,
                language.pick("Something new in Cognia", "Cognia 有新动态")
            );
            for channel in PUSH_TRIGGER_CHANNELS {
                let text = body(channel);
                assert_ne!(text, stand_in, "{channel} has no {language:?} sentence");
                let code = channel.rsplit([':', '/']).next().unwrap_or(channel);
                assert!(
                    !text.contains(code),
                    "{channel} shows its code on the lock screen: {text:?}"
                );
                assert_eq!(
                    has_chinese(&text),
                    language == PushLanguage::Chinese,
                    "{channel} is not in {language:?}: {text:?}"
                );
            }
        }
    }

    #[test]
    fn a_consent_push_and_the_sheet_it_opens_name_the_action_alike() {
        for (language, locale) in [
            (PushLanguage::English, "en"),
            (PushLanguage::Chinese, "zh-CN"),
        ] {
            let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../i18n/messages")
                .join(locale)
                .join("automation.json");
            let messages: serde_json::Value =
                serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            let named: std::collections::BTreeMap<_, _> = DESKTOP_ACTIONS
                .iter()
                .map(|(command, ..)| (*command, desktop_action(language, command)))
                .collect();
            assert_eq!(
                serde_json::json!(named),
                messages["consent"]["commands"],
                "{locale}"
            );
        }
    }

    /// Same rules as the English text: who and where, never what.
    #[test]
    fn chinese_push_bodies_name_no_more_than_the_english_ones() {
        assert_eq!(
            body_in_chinese(AUTOMATION_CONSENT_CHANNEL, &consent_payload()),
            "请确认：操作应用（Xcode）"
        );
        let mut unknown = consent_payload();
        unknown.insert("command".into(), serde_json::json!("some_new_action"));
        unknown.remove("processName");
        assert_eq!(
            body_in_chinese(AUTOMATION_CONSENT_CHANNEL, &unknown),
            "请确认：操作电脑"
        );
        assert_eq!(
            body_in_english(AUTOMATION_CONSENT_CHANNEL, &unknown),
            "Confirm: Use the computer"
        );

        let mut message = serde_json::Map::new();
        message.insert("text".into(), serde_json::json!("the secret is 42"));
        assert_eq!(
            body_in_chinese(CONNECTOR_MESSAGE_ADDED_CHANNEL, &message),
            "有新消息"
        );
        message.insert("platform".into(), serde_json::json!("Telegram"));
        assert_eq!(
            body_in_chinese(CONNECTOR_MESSAGE_ADDED_CHANNEL, &message),
            "新消息（Telegram）"
        );
        message.insert("senderName".into(), serde_json::json!("Ada"));
        assert_eq!(
            body_in_chinese(CONNECTOR_MESSAGE_ADDED_CHANNEL, &message),
            "新消息：Ada（Telegram）"
        );

        for (kind, class) in [
            ("bot_approval", None),
            ("tool_approval", Some("outbound")),
            ("tool_approval", Some("secrets")),
            ("tool_approval", Some("hostConfig")),
            ("tool_approval", Some("workspace")),
            ("tool_approval", None),
        ] {
            let body = body_in_chinese(
                RUN_APPROVAL_PENDING_CHANNEL,
                &run_approval_payload(kind, class),
            );
            assert!(has_chinese(&body), "{body:?}");
            assert!(!body.contains("secret plan"), "{body:?}");
        }

        let mut run = serde_json::Map::new();
        run.insert("status".into(), serde_json::json!("failed"));
        assert_eq!(
            body_in_chinese("workflow://run-terminal", &run),
            "有个工作流运行失败了"
        );
    }

    /// One event, two phones: each lock screen in its own language, both with
    /// the same sanitized data.
    #[tokio::test]
    async fn fan_out_writes_to_each_phone_in_its_language() {
        #[derive(Default)]
        struct Texts(std::sync::Mutex<Vec<(String, String)>>);
        #[async_trait::async_trait]
        impl crate::push::PushDispatcher for Texts {
            async fn deliver(
                &self,
                record: &crate::push::PushTokenRecord,
                payload: &crate::push::PushPayload,
            ) -> crate::push::DeliveryOutcome {
                assert!(!payload.data.contains_key("toolName"));
                self.0.lock().unwrap().push((
                    record.device_id.clone(),
                    payload.body.clone().unwrap_or_default(),
                ));
                crate::push::DeliveryOutcome::Sent
            }
        }
        let registry = crate::push::PushTokenRegistry::new();
        for (id, locale) in [("fanout-zh", "zh-CN"), ("fanout-en", "en")] {
            registry.register(crate::push::PushTokenRecord {
                device_id: id.into(),
                provider: crate::push::PushProvider::Fcm,
                token: "token".into(),
                app_version: None,
                device_locale: Some(locale.into()),
                registered_at: 0,
            });
        }
        let dispatchers = crate::push::DispatcherSet::new();
        let texts = std::sync::Arc::new(Texts::default());
        dispatchers.set_fcm(texts.clone());
        fan_out_push(
            registry,
            dispatchers,
            &Everyone,
            NEEDS_INPUT_CHANNEL,
            r#"{"sessionId":"s-1","toolName":"Bash"}"#,
        )
        .await;
        let mut delivered = texts.0.lock().unwrap().clone();
        delivered.sort();
        assert_eq!(
            delivered,
            [
                (
                    "fanout-en".to_string(),
                    "A conversation is waiting for your decision".to_string()
                ),
                ("fanout-zh".to_string(), "有个对话在等你决定".to_string()),
            ]
        );
    }

    #[test]
    fn workflow_push_bodies_say_how_the_run_ended_and_name_nothing() {
        let ended = |status: Option<&str>| {
            let mut raw = serde_json::Map::new();
            raw.insert("runId".into(), serde_json::json!("run-1"));
            raw.insert("workflowId".into(), serde_json::json!("wf-payroll"));
            if let Some(status) = status {
                raw.insert("status".into(), serde_json::json!(status));
            }
            body_in_english("workflow://run-terminal", &raw)
        };
        assert_eq!(ended(Some("succeeded")), "A workflow run finished");
        assert_eq!(ended(Some("failed")), "A workflow run failed");
        assert_eq!(ended(Some("cancelled")), "A workflow run was cancelled");
        // An older or newer host may send none, or one this build never saw.
        assert_eq!(ended(None), "A workflow run ended");
        assert_eq!(ended(Some("expired")), "A workflow run ended");
    }

    #[test]
    fn needs_input_push_body_is_a_sentence_and_names_nothing() {
        let mut raw = serde_json::Map::new();
        raw.insert("sessionId".into(), serde_json::json!("s-1"));
        raw.insert("toolName".into(), serde_json::json!("Bash"));
        assert_eq!(
            body_in_english(NEEDS_INPUT_CHANNEL, &raw),
            "A conversation is waiting for your decision"
        );
    }

    /// A decision prompt must not put the tool name on a lock screen, and the
    /// routing list must not transit the push provider either.
    #[test]
    fn needs_input_push_carries_ids_and_neither_the_tool_name_nor_the_audience() {
        let mut raw = serde_json::Map::new();
        raw.insert("sessionId".into(), serde_json::json!("s-1"));
        raw.insert("requestId".into(), serde_json::json!("req-1"));
        raw.insert(
            "href".into(),
            serde_json::json!("/remote-sessions?session=s-1"),
        );
        raw.insert("dedupeKey".into(), serde_json::json!("req-1"));
        raw.insert("toolName".into(), serde_json::json!("Bash"));
        raw.insert("input".into(), serde_json::json!("rm -rf /"));
        raw.insert("targetDeviceIds".into(), serde_json::json!(["dev-a"]));

        let data = push_data_for_channel(NEEDS_INPUT_CHANNEL, &raw);

        assert_eq!(data.get("sessionId").unwrap(), "s-1");
        assert_eq!(data.get("requestId").unwrap(), "req-1");
        assert_eq!(data.get("source").unwrap(), "session");
        assert_eq!(data.get("level").unwrap(), "warning");
        assert_eq!(data.get("notificationId").unwrap(), "req-1");
        assert!(data.get("toolName").is_none());
        assert!(data.get("input").is_none());
        assert!(data.get("targetDeviceIds").is_none());
    }

    /// `None` (broadcast) and `Some(vec![])` (audience computed, and empty) are
    /// different answers. Collapsing them would turn "no attached device needs
    /// this" back into "wake every paired phone".
    #[test]
    fn needs_input_targets_are_addressed_while_other_channels_broadcast() {
        let mut raw = serde_json::Map::new();
        raw.insert(
            "targetDeviceIds".into(),
            serde_json::json!(["dev-a", "dev-b"]),
        );
        assert_eq!(
            push_targets_for(NEEDS_INPUT_CHANNEL, &raw),
            Some(vec!["dev-a".to_string(), "dev-b".to_string()])
        );

        let mut empty = serde_json::Map::new();
        empty.insert("targetDeviceIds".into(), serde_json::json!([]));
        assert_eq!(push_targets_for(NEEDS_INPUT_CHANNEL, &empty), Some(vec![]));

        // An older client that emits no audience at all still broadcasts, so
        // upgrading the Host never silently stops delivering.
        assert_eq!(push_targets_for(NEEDS_INPUT_CHANNEL, &empty_data()), None);
        assert_eq!(push_targets_for("claude://message-added", &raw), None);
    }

    /// Any other phone would light up for a step it refuses to run.
    #[tokio::test]
    async fn a_step_wakes_only_the_device_it_is_for() {
        #[derive(Default)]
        struct Devices(std::sync::Mutex<Vec<String>>);
        #[async_trait::async_trait]
        impl crate::push::PushDispatcher for Devices {
            async fn deliver(
                &self,
                record: &crate::push::PushTokenRecord,
                _payload: &crate::push::PushPayload,
            ) -> crate::push::DeliveryOutcome {
                self.0.lock().unwrap().push(record.device_id.clone());
                crate::push::DeliveryOutcome::Sent
            }
        }
        let registry = crate::push::PushTokenRegistry::new();
        for id in ["step-phone", "step-tablet"] {
            registry.register(crate::push::PushTokenRecord {
                device_id: id.into(),
                provider: crate::push::PushProvider::Fcm,
                token: "token".into(),
                app_version: None,
                device_locale: None,
                registered_at: 0,
            });
        }
        let dispatchers = crate::push::DispatcherSet::new();
        let woken = std::sync::Arc::new(Devices::default());
        dispatchers.set_fcm(woken.clone());
        let step =
            r#"{"requestId":"s-1","runId":"r","workflowId":"w","targetDeviceId":"step-tablet"}"#;
        fan_out_push(
            registry.clone(),
            dispatchers.clone(),
            &Everyone,
            STEP_PENDING_CHANNEL,
            step,
        )
        .await;
        assert_eq!(*woken.0.lock().unwrap(), ["step-tablet"]);

        // A caller's own limit still holds: the step is for a device outside it.
        let data = serde_json::from_str(step).unwrap();
        let allowed = ["step-phone".to_string()];
        fan_out_push_to(
            &registry,
            &dispatchers,
            &Everyone,
            STEP_PENDING_CHANNEL,
            &data,
            Some(&allowed),
        )
        .await;
        assert_eq!(woken.0.lock().unwrap().len(), 1);
    }

    /// The phone files a source it does not know under its messages.
    #[test]
    fn a_push_that_asks_for_a_decision_names_a_source_the_phone_knows() {
        let contract =
            include_str!("../../../packages/plugin-contract/src/types/notifications/index.ts");
        let (_, known) = contract
            .split_once("export const NOTIFICATION_SOURCES")
            .expect("the contract lists the sources");
        let (known, _) = known.split_once("] as const").expect("the list ends");
        for channel in [
            NEEDS_INPUT_CHANNEL,
            RUN_APPROVAL_PENDING_CHANNEL,
            AUTOMATION_CONSENT_CHANNEL,
        ] {
            let data = push_data_for_channel(channel, &empty_data());
            let source = data["source"].as_str().unwrap();
            assert!(
                known.contains(&format!("\"{source}\",")),
                "{channel} is filed under {source}, which the phone does not know"
            );
        }
    }

    /// ADR-0131 — the inbound-IM push says WHO and WHERE, never WHAT. The
    /// body is readable on a lock screen, so the message text must never
    /// reach it; `push_data_for_channel` likewise passes ids + href only.
    #[test]
    fn connector_message_added_push_body_names_sender_not_message() {
        let mut data = serde_json::Map::new();
        data.insert("senderName".into(), serde_json::json!("Ada"));
        data.insert("platform".into(), serde_json::json!("Telegram"));
        data.insert("text".into(), serde_json::json!("the secret is 42"));
        let body = body_in_english(CONNECTOR_MESSAGE_ADDED_CHANNEL, &data);
        assert_eq!(body, "New message from Ada on Telegram");
        assert!(
            !body.contains("42"),
            "message text must never ride the push"
        );

        // Missing display name / platform degrade, never panic.
        assert_eq!(
            body_in_english(CONNECTOR_MESSAGE_ADDED_CHANNEL, &empty_data()),
            "New message"
        );
        let mut only_platform = serde_json::Map::new();
        only_platform.insert("platform".into(), serde_json::json!("Slack"));
        assert_eq!(
            body_in_english(CONNECTOR_MESSAGE_ADDED_CHANNEL, &only_platform),
            "New message on Slack"
        );
    }

    #[test]
    fn consent_push_body_names_action_and_process() {
        assert_eq!(
            body_in_english(AUTOMATION_CONSENT_CHANNEL, &consent_payload()),
            "Confirm: Operate an app (Xcode)"
        );
    }

    #[test]
    fn consent_push_body_never_leaks_the_window_title() {
        let body = body_in_english(AUTOMATION_CONSENT_CHANNEL, &consent_payload());
        assert!(
            !body.contains("severance"),
            "lock-screen text must not carry the window title, got {body:?}"
        );
        assert!(
            !body.contains("rm -rf"),
            "lock-screen text must not carry the command detail, got {body:?}"
        );
    }

    #[test]
    fn consent_push_body_degrades_without_a_process_name() {
        let mut payload = consent_payload();
        payload.remove("processName");
        assert_eq!(
            body_in_english(AUTOMATION_CONSENT_CHANNEL, &payload),
            "Confirm: Operate an app"
        );
    }

    #[test]
    fn consent_push_data_is_allowlisted_to_ids() {
        let data = push_data_for_channel(AUTOMATION_CONSENT_CHANNEL, &consent_payload());
        assert_eq!(data.get("id").and_then(|v| v.as_str()), Some("consent-123"));
        assert_eq!(data.get("href").and_then(|v| v.as_str()), Some("/"));
        assert_eq!(data.get("source").and_then(|v| v.as_str()), Some("system"));
        assert_eq!(data.get("level").and_then(|v| v.as_str()), Some("warning"));
        assert_eq!(
            data.get("notificationId").and_then(|v| v.as_str()),
            Some("consent-123")
        );
        for leaked in ["thumbnail", "windowTitle", "commandDetail", "sessionKey"] {
            assert!(
                !data.contains_key(leaked),
                "{leaked} must never transit a push provider"
            );
        }
    }

    #[test]
    fn consent_push_data_stays_under_the_provider_payload_ceiling() {
        // APNs and FCM both cap a notification payload at ~4 KB. The raw frame
        // is far past that because of the thumbnail; the sanitized projection
        // must not be.
        let data = push_data_for_channel(AUTOMATION_CONSENT_CHANNEL, &consent_payload());
        let encoded = serde_json::to_string(&data).expect("data serializes");
        assert!(
            encoded.len() < 4096,
            "sanitized push data is {} bytes, over the ~4 KB provider ceiling",
            encoded.len()
        );
    }

    fn run_approval_payload(
        kind: &str,
        class: Option<&str>,
    ) -> serde_json::Map<String, serde_json::Value> {
        let mut m = serde_json::Map::new();
        m.insert(
            "interruptId".into(),
            serde_json::json!("tool-interrupt:r1:q1"),
        );
        m.insert("runId".into(), serde_json::json!("r1"));
        m.insert("type".into(), serde_json::json!(kind));
        if let Some(class) = class {
            m.insert("permissionClass".into(), serde_json::json!(class));
        }
        m.insert(
            "title".into(),
            serde_json::json!("Post the secret plan to #general"),
        );
        m.insert("href".into(), serde_json::json!("/bots"));
        m.insert(
            "dedupeKey".into(),
            serde_json::json!("run-approval:tool-interrupt:r1:q1"),
        );
        m.insert("expiresAt".into(), serde_json::json!(1_700_000_000_000_u64));
        m
    }

    #[test]
    fn human_input_pending_wakes_a_device_with_ids_only() {
        assert!(PUSH_TRIGGER_CHANNELS.contains(&"workflow://human-input-pending"));
        // The request and resolution carry the form; only the wake-up pushes.
        assert!(!PUSH_TRIGGER_CHANNELS.contains(&"workflow://human-input-request"));
        assert!(!PUSH_TRIGGER_CHANNELS.contains(&"workflow://human-input-resolved"));
        let mut raw = serde_json::Map::new();
        raw.insert("requestId".into(), serde_json::json!("hir_1"));
        raw.insert("runId".into(), serde_json::json!("run_1"));
        let data = push_data_for_channel("workflow://human-input-pending", &raw);
        assert_eq!(data.get("requestId").and_then(|v| v.as_str()), Some("hir_1"));
        assert_eq!(
            body_in_english("workflow://human-input-pending", &data),
            "A workflow is waiting for your input"
        );
    }

    #[test]
    fn run_approval_pending_is_a_push_trigger() {
        assert!(PUSH_TRIGGER_CHANNELS.contains(&RUN_APPROVAL_PENDING_CHANNEL));
        assert!(!PUSH_TRIGGER_CHANNELS.contains(&"run://approval-resolved"));
    }

    #[test]
    fn run_approval_push_body_names_the_class_never_the_title() {
        for (kind, class, expected) in [
            (
                "tool_approval",
                Some("outbound"),
                "Approve an outbound message from an unattended run",
            ),
            (
                "tool_approval",
                Some("secrets"),
                "Approve secret use by an unattended run",
            ),
            (
                "tool_approval",
                Some("hostConfig"),
                "Approve a host change by an unattended run",
            ),
            (
                "tool_approval",
                Some("workspace"),
                "Approve a workspace change by an unattended run",
            ),
            (
                "tool_approval",
                None,
                "An unattended run is waiting for your approval",
            ),
            ("bot_approval", None, "A Bot is waiting for your approval"),
        ] {
            let body = body_in_english(
                RUN_APPROVAL_PENDING_CHANNEL,
                &run_approval_payload(kind, class),
            );
            assert_eq!(body, expected);
            assert!(!body.contains("secret plan"), "title leaked: {body:?}");
        }
    }

    #[test]
    fn run_approval_push_data_is_allowlisted_to_ids() {
        let data = push_data_for_channel(
            RUN_APPROVAL_PENDING_CHANNEL,
            &run_approval_payload("tool_approval", Some("outbound")),
        );
        assert_eq!(
            data.get("interruptId").and_then(|v| v.as_str()),
            Some("tool-interrupt:r1:q1")
        );
        assert_eq!(
            data.get("permissionClass").and_then(|v| v.as_str()),
            Some("outbound")
        );
        assert_eq!(data.get("href").and_then(|v| v.as_str()), Some("/bots"));
        // Filed under a source the phone's notification center knows, and
        // grouped per question.
        assert_eq!(data.get("source").and_then(|v| v.as_str()), Some("system"));
        assert_eq!(data.get("level").and_then(|v| v.as_str()), Some("warning"));
        assert_eq!(
            data.get("notificationId").and_then(|v| v.as_str()),
            Some("run-approval:tool-interrupt:r1:q1")
        );
        assert!(
            !data.contains_key("title"),
            "the title must never transit a push provider"
        );
        // Non-string values are not carried either.
        assert!(!data.contains_key("expiresAt"));

        let mut scheduled = run_approval_payload("tool_approval", Some("outbound"));
        scheduled.insert("href".into(), serde_json::json!("/scheduler"));
        let data = push_data_for_channel(RUN_APPROVAL_PENDING_CHANNEL, &scheduled);
        assert_eq!(
            data.get("source").and_then(|v| v.as_str()),
            Some("scheduler")
        );
    }

    #[test]
    fn other_channels_pass_their_payload_through_untouched() {
        let mut m = serde_json::Map::new();
        m.insert("runId".into(), serde_json::json!("run-1"));
        let data = push_data_for_channel("workflow://run-terminal", &m);
        assert_eq!(data.get("runId").and_then(|v| v.as_str()), Some("run-1"));
    }
}
