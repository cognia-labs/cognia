//! Strict window IPC is intentionally separate from generic desktop actions.
//! No renderer-supplied route, surface, target metadata, launch option, or
//! generic element handle can enter this path.
use super::*;
use crate::automation::background::{
    FindText, FramedArea, WindowAction, WindowFacts, WindowGoal, WindowOp, WindowRequest,
    WindowScope,
};
use crate::automation::permission::{Call, Decision};
use crate::automation::policy::ActionFacts;
use parking_lot::Mutex;
use serde_json::Value;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::sync::Notify;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListWindowsArgs {
    scope: WindowScope,
    process_id: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BindWindowArgs {
    scope: WindowScope,
    candidate_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BoundWindowArgs {
    scope: WindowScope,
    window_ref: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FrameWindowAreaArgs {
    scope: WindowScope,
    window_ref: String,
    framed: FramedArea,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadWindowArgs {
    scope: WindowScope,
    window_ref: String,
    operation_id: Option<String>,
    #[serde(default, deserialize_with = "FindText::deserialize_optional")]
    find_text: Option<FindText>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PerformWindowActionArgs {
    scope: WindowScope,
    window_ref: String,
    revision: u64,
    turn_token: String,
    action: WindowAction,
    goal: Option<WindowGoal>,
    operation_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WaitForConditionArgs {
    scope: WindowScope,
    window_ref: String,
    wait_id: String,
    goal: WindowGoal,
    action_id: Option<String>,
    timeout_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelWindowWaitArgs {
    scope: WindowScope,
    window_ref: String,
    wait_id: String,
}

fn refused() -> AutomationError {
    AutomationError::PermissionDenied {
        reason: "invalid or expired local window request".into(),
    }
}

fn id_ok(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
}

fn command(op: &WindowOp) -> Result<&'static str> {
    Ok(match op {
        WindowOp::List { process_id } if (1..=i32::MAX as u32).contains(process_id) => {
            "list_windows"
        }
        WindowOp::Bind { candidate_id } if id_ok(candidate_id) => "bind_window",
        WindowOp::Unbind { window_ref } if id_ok(window_ref) => "unbind_window",
        WindowOp::Frame { window_ref, framed } if id_ok(window_ref) && framed.valid() => {
            "frame_window_area"
        }
        WindowOp::Read {
            window_ref,
            operation_id,
            ..
        } if id_ok(window_ref) && operation_id.as_deref().is_none_or(id_ok) => "read_window",
        WindowOp::Act {
            window_ref,
            turn_token,
            action,
            goal,
            operation_id,
            ..
        } if id_ok(window_ref)
            && id_ok(turn_token)
            && id_ok(operation_id)
            && action.accepts(goal.as_ref()) =>
        {
            "perform_window_action"
        }
        WindowOp::Wait {
            window_ref,
            wait_id,
            goal,
            action_id,
            timeout_ms,
        } if id_ok(window_ref)
            && id_ok(wait_id)
            && action_id.as_deref().is_none_or(id_ok)
            && goal.valid()
            && (goal.kind != "actionEffect" || action_id.is_some())
            && (1..=30_000).contains(timeout_ms) =>
        {
            "wait_for_condition"
        }
        _ => return Err(refused()),
    })
}

fn context(scope: &WindowScope, picker: bool) -> Result<CallContext> {
    if !id_ok(&scope.session_id) || !id_ok(&scope.owner) {
        return Err(refused());
    }
    let surface = match (scope.source.as_str(), scope.turn_id.as_deref()) {
        ("inspector", None) if Uuid::parse_str(&scope.session_id).is_ok() => Surface::Workflow,
        ("chat", None) if picker => Surface::ComputerUse,
        ("chat", Some(turn)) if !picker && id_ok(turn) => Surface::ComputerUse,
        _ => return Err(refused()),
    };
    Ok(CallContext {
        surface: Some(surface),
        session_key: Some(scope.session_id.clone()),
        turn_key: scope.turn_id.clone(),
        ..Default::default()
    })
}

#[cfg(any(feature = "tauri-host", test))]
fn admit(
    control: &crate::automation::execution::ExecutionControl,
    ctx: &CallContext,
    picker: bool,
) -> Result<crate::automation::execution::Admission> {
    ctx.require_local_target()?;
    control.admit(
        ctx.session_key.as_deref(),
        ctx.turn_key.as_deref(),
        ctx.surface() == Surface::ComputerUse && !picker,
    )
}

// The main window label survives recreation. Associate a fresh, unexported
// nonce with each native window and retire it on destruction.
static OWNER: Mutex<Option<(usize, String)>> = Mutex::new(None);

#[cfg(feature = "tauri-host")]
fn bind_owner(
    window: &tauri::WebviewWindow,
    request: &tauri::ipc::Request<'_>,
    scope: &mut WindowScope,
) -> Result<()> {
    if window.label() != "main"
        || !matches!(request.body(), tauri::ipc::InvokeBody::Json(Value::Object(args)) if args.len() == 1 && args.contains_key("args"))
    {
        return Err(refused());
    }
    #[cfg(target_os = "macos")]
    {
        let address = window.ns_window().map_err(|_| refused())? as usize;
        if address == 0 {
            return Err(refused());
        }
        let mut slot = OWNER.lock();
        if let Some((previous, owner)) = slot.as_ref() {
            if *previous == address {
                scope.owner = owner.clone();
                return Ok(());
            }
        }
        scope.owner = Uuid::new_v4().to_string();
        let owner = scope.owner.clone();
        *slot = Some((address, owner.clone()));
        drop(slot);
        window.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                let mut slot = OWNER.lock();
                if slot.as_ref().is_some_and(|(_, active)| active == &owner) {
                    *slot = None;
                }
                for pending in PENDING.lock().iter().filter(|p| p.scope.owner == owner) {
                    pending.cancel();
                }
            }
        });
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = scope;
        Err(AutomationError::UnsupportedPlatform)
    }
}

// Cancellation while a native prompt is visible must not have to wait for
// the request to reach the worker. Keep that interval separately fenced.
struct Pending {
    scope: WindowScope,
    window_ref: Option<String>,
    operation: Option<String>,
    cancelled: AtomicBool,
    wake: Notify,
}

impl Pending {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.wake.notify_one();
    }

    fn matches(&self, scope: &WindowScope, window_ref: &str, operation: Option<&str>) -> bool {
        self.scope.same_session(scope)
            && self.scope.slot == scope.slot
            && self.window_ref.as_deref() == Some(window_ref)
            && operation.is_none_or(|op| {
                self.scope.turn_id == scope.turn_id && self.operation.as_deref() == Some(op)
            })
    }
}

static PENDING: Mutex<Vec<Arc<Pending>>> = Mutex::new(Vec::new());

fn cancel_pending(scope: &WindowScope, window_ref: &str, operation: Option<&str>) {
    for pending in PENDING
        .lock()
        .iter()
        .filter(|p| p.matches(scope, window_ref, operation))
    {
        pending.cancel();
    }
}

struct Registration(Arc<Pending>);

impl Registration {
    fn new(scope: &WindowScope, op: &WindowOp) -> Result<Self> {
        let (window_ref, operation) = match op {
            WindowOp::Act {
                window_ref,
                operation_id,
                ..
            } => (Some(window_ref.clone()), Some(operation_id.clone())),
            WindowOp::Wait {
                window_ref,
                wait_id,
                ..
            } => (Some(window_ref.clone()), Some(wait_id.clone())),
            WindowOp::Read {
                window_ref,
                operation_id,
                ..
            } => (Some(window_ref.clone()), operation_id.clone()),
            WindowOp::Frame { window_ref, .. } => (Some(window_ref.clone()), None),
            _ => (None, None),
        };
        let mut all = PENDING.lock();
        if all.len() >= 64
            || window_ref
                .as_deref()
                .is_some_and(|reference| all.iter().any(|p| p.matches(scope, reference, None)))
        {
            return Err(refused());
        }
        let pending = Arc::new(Pending {
            scope: scope.clone(),
            window_ref,
            operation,
            cancelled: AtomicBool::new(false),
            wake: Notify::new(),
        });
        all.push(pending.clone());
        Ok(Self(pending))
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.0.cancel();
        PENDING
            .lock()
            .retain(|pending| !Arc::ptr_eq(pending, &self.0));
    }
}

fn detail(op: &WindowOp, facts: &WindowFacts, scope: &WindowScope, zh: bool) -> Result<String> {
    if facts.process_id == 0
        || facts.birth.is_empty()
        || !id_ok(&facts.process_name)
        || facts
            .process_name
            .chars()
            .any(|c| matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    {
        return Err(refused());
    }
    let source = match (scope.source == "chat", zh) {
        (true, true) => "聊天",
        (true, false) => "Chat",
        (false, true) => "检查器",
        (false, false) => "Inspector",
    };
    let source = format!("{source} · W{}", scope.slot);
    if let WindowOp::List { process_id } = op {
        if facts.process_id != *process_id {
            return Err(refused());
        }
        return Ok(format!(
            "{source} · {}",
            if zh {
                "列出窗口标题"
            } else {
                "List window titles"
            }
        ));
    }
    let number = facts.window_number.filter(|n| *n > 0).ok_or_else(refused)?;
    let verb = match op {
        WindowOp::Bind { .. } => {
            if zh {
                "绑定窗口"
            } else {
                "Select window"
            }
        }
        WindowOp::Frame { .. } => {
            if zh {
                "按你框选的区域区分相同的控件"
            } else {
                "Tell equal controls apart by the area you framed"
            }
        }
        WindowOp::Read {
            find_text: Some(_), ..
        } => {
            if zh {
                "仅在本机查找窗口内容，返回匹配次数"
            } else {
                "Find in window locally and return only the match count"
            }
        }
        WindowOp::Read { .. } => {
            if zh {
                "读取窗口控件"
            } else {
                "Read controls"
            }
        }
        WindowOp::Act { action, .. } if action.kind == "setValue" => {
            let n = action.value.as_deref().ok_or_else(refused)?.chars().count();
            return Ok(if zh {
                format!("{source} · #{number} · 写入搜索词（{n} 个字符）")
            } else {
                format!("{source} · #{number} · Set search text ({n} characters)")
            });
        }
        WindowOp::Act { action, .. } if action.kind == "insertText" => {
            let n = action.value.as_deref().ok_or_else(refused)?.chars().count();
            return Ok(if zh {
                format!("{source} · #{number} · 在文本编辑光标处插入 {n} 个字符，将修改文稿")
            } else {
                format!("{source} · #{number} · Insert {n} characters at the TextEdit caret. This edits the document.")
            });
        }
        WindowOp::Act { action, .. } if action.kind == "zoomIn" => {
            if zh {
                "点击预览的放大按钮"
            } else {
                "Press Zoom In in Preview"
            }
        }
        WindowOp::Act { action, .. } if action.kind == "zoomOut" => {
            if zh {
                "点击预览的缩小按钮"
            } else {
                "Press Zoom Out in Preview"
            }
        }
        WindowOp::Act { action, .. } if action.kind == "sortByName" => {
            if zh {
                "点击访达的名称列，可能反转排序"
            } else {
                "Press the Finder Name header. This may reverse the sort order."
            }
        }
        WindowOp::Act { action, .. } if action.kind == "click" => {
            if zh {
                "点击一次搜索按钮"
            } else {
                "Press Search once"
            }
        }
        WindowOp::Wait { timeout_ms, .. } => {
            return Ok(if zh {
                format!("{source} · #{number} · 等待验证窗口结果（最多 {timeout_ms} 毫秒）")
            } else {
                format!("{source} · #{number} · Observe up to {timeout_ms} ms")
            })
        }
        _ => return Err(refused()),
    };
    Ok(format!("{source} · #{number} · {verb}"))
}

fn check_target(
    gate: &PermissionGate,
    policy: &PolicyState,
    surface: Surface,
    command: &str,
    facts: &WindowFacts,
) -> Result<()> {
    let target = TargetMeta {
        process_name: Some(facts.process_name.clone()),
        window_title: facts.window_title.clone(),
    };
    let call = Call {
        command,
        surface,
        target,
        plugin_id: None,
    };
    if let Decision::Deny(error) = gate.evaluate(&call) {
        return Err(error);
    }
    if !policy.allows_window(&ActionFacts {
        process_name: Some(&facts.process_name),
        window_title: facts.window_title.as_deref(),
        target_url: facts.target_url.as_deref(),
        ..Default::default()
    }) {
        return Err(refused());
    }
    Ok(())
}

#[cfg(feature = "tauri-host")]
async fn dispatch(
    app: &AppHandle,
    window: &tauri::WebviewWindow,
    request: &tauri::ipc::Request<'_>,
    state: &AutomationState,
    mut scope: WindowScope,
    op: WindowOp,
) -> std::result::Result<Value, String> {
    bind_owner(window, request, &mut scope).map_err(|e| err_to_string(&e))?;
    let command = command(&op).map_err(|e| err_to_string(&e))?;
    let picker = matches!(
        op,
        WindowOp::List { .. }
            | WindowOp::Bind { .. }
            | WindowOp::Unbind { .. }
            | WindowOp::Frame { .. }
    );
    let ctx = context(&scope, picker).map_err(|e| err_to_string(&e))?;
    let mut req = WindowRequest {
        scope,
        op,
        recheck: None,
    };
    if let WindowOp::Unbind { window_ref } = &req.op {
        // Releasing a capability must still work when the engine has stopped
        // or the replay history is full. The worker compares the exact owner.
        cancel_pending(&req.scope, window_ref, None);
        return state
            .handle
            .window(req, None)
            .await
            .map_err(|e| err_to_string(&e));
    }
    let _invocation =
        reserve_local_invocation(state, request)?.ok_or_else(|| err_to_string(&refused()))?;
    let surface = ctx.surface();
    if !state.gate.window_preflight_enabled(surface) {
        return Err(err_to_string(&refused()));
    }
    let admission =
        admit(&state.handle.execution_control(), &ctx, picker).map_err(|e| err_to_string(&e))?;
    let registration = Registration::new(&req.scope, &req.op).map_err(|e| err_to_string(&e))?;
    let pending = registration.0.clone();
    let dispatched = AtomicBool::new(false);
    let execute = async {
        let facts = admission.scope(state.handle.window_preflight(&req)).await?;
        admission.check()?;
        #[cfg(target_os = "macos")]
        let zh = crate::automation::consent::window::chinese();
        #[cfg(not(target_os = "macos"))]
        let zh = false;
        let gctx = dispatcher::GateContext {
            process_name: Some(facts.process_name.clone()),
            window_title: facts.window_title.clone(),
            target_url: facts.target_url.clone(),
            command_detail: Some(detail(&req.op, &facts, &req.scope, zh)?),
            ..dispatcher::GateContext::new(surface)
        };
        let gate = state.gate.clone();
        let policy = state.policy.clone();
        let checked_facts = facts.clone();
        let check_pending = pending.clone();
        let check_admission = admission.clone();
        req.recheck = Some(Arc::new(move || {
            check_admission.check()?;
            if check_pending.cancelled.load(Ordering::Acquire)
                || !OWNER
                    .lock()
                    .as_ref()
                    .is_some_and(|(_, active)| *active == check_pending.scope.owner)
            {
                return Err(refused());
            }
            check_target(&gate, &policy, surface, command, &checked_facts)
        }));
        run_with_admission(
            &admission,
            Some(app),
            state,
            &ctx,
            gctx,
            command,
            || async {
                dispatched.store(true, Ordering::Release);
                state.handle.window(req, Some(facts)).await
            },
        )
        .await
    };
    tokio::pin!(execute);
    // Dropping a prompt closes its native panel. Once dispatched the worker
    // owns the disposition, including delivery uncertainty and wait cancellation.
    tokio::select! {
        biased;
        _ = pending.wake.notified() => {
            if dispatched.load(Ordering::Acquire) {
                execute.await
            } else if command == "wait_for_condition" {
                Ok(serde_json::json!({"status":"cancelled","verified":false}))
            } else {
                Err(refused())
            }
        }
        result = &mut execute => result,
    }
    .map_err(|e| err_to_string(&e))
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_list_windows(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AutomationState>,
    args: ListWindowsArgs,
) -> std::result::Result<Value, String> {
    dispatch(
        &app,
        &window,
        &request,
        state.inner(),
        args.scope,
        WindowOp::List {
            process_id: args.process_id,
        },
    )
    .await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_bind_window(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AutomationState>,
    args: BindWindowArgs,
) -> std::result::Result<Value, String> {
    dispatch(
        &app,
        &window,
        &request,
        state.inner(),
        args.scope,
        WindowOp::Bind {
            candidate_id: args.candidate_id,
        },
    )
    .await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_unbind_window(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AutomationState>,
    args: BoundWindowArgs,
) -> std::result::Result<Value, String> {
    dispatch(
        &app,
        &window,
        &request,
        state.inner(),
        args.scope,
        WindowOp::Unbind {
            window_ref: args.window_ref,
        },
    )
    .await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_frame_window_area(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AutomationState>,
    args: FrameWindowAreaArgs,
) -> std::result::Result<Value, String> {
    dispatch(
        &app,
        &window,
        &request,
        state.inner(),
        args.scope,
        WindowOp::Frame {
            window_ref: args.window_ref,
            framed: args.framed,
        },
    )
    .await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_read_window(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AutomationState>,
    args: ReadWindowArgs,
) -> std::result::Result<Value, String> {
    dispatch(
        &app,
        &window,
        &request,
        state.inner(),
        args.scope,
        WindowOp::Read {
            window_ref: args.window_ref,
            operation_id: args.operation_id,
            find_text: args.find_text,
        },
    )
    .await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_perform_window_action(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AutomationState>,
    args: PerformWindowActionArgs,
) -> std::result::Result<Value, String> {
    dispatch(
        &app,
        &window,
        &request,
        state.inner(),
        args.scope,
        WindowOp::Act {
            window_ref: args.window_ref,
            revision: args.revision,
            turn_token: args.turn_token,
            action: args.action,
            goal: args.goal,
            operation_id: args.operation_id,
        },
    )
    .await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn desktop_wait_for_condition(
    request: tauri::ipc::Request<'_>,
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AutomationState>,
    args: WaitForConditionArgs,
) -> std::result::Result<Value, String> {
    dispatch(
        &app,
        &window,
        &request,
        state.inner(),
        args.scope,
        WindowOp::Wait {
            window_ref: args.window_ref,
            wait_id: args.wait_id,
            goal: args.goal,
            action_id: args.action_id,
            timeout_ms: args.timeout_ms,
        },
    )
    .await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub fn desktop_cancel_window_wait(
    request: tauri::ipc::Request<'_>,
    window: tauri::WebviewWindow,
    state: State<'_, AutomationState>,
    args: CancelWindowWaitArgs,
) -> std::result::Result<(), String> {
    let mut scope = args.scope;
    bind_owner(&window, &request, &mut scope).map_err(|e| err_to_string(&e))?;
    context(&scope, false).map_err(|e| err_to_string(&e))?;
    if !id_ok(&args.window_ref) || !id_ok(&args.wait_id) {
        return Err(err_to_string(&refused()));
    }
    cancel_pending(&scope, &args.window_ref, Some(&args.wait_id));
    state
        .handle
        .cancel_window_wait(&scope, &args.window_ref, &args.wait_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn chat() -> WindowScope {
        WindowScope {
            owner: "host".into(),
            source: "chat".into(),
            slot: 1,
            session_id: "session".into(),
            turn_id: Some("turn".into()),
        }
    }

    fn facts() -> WindowFacts {
        WindowFacts {
            bundle_id: "org.cognia.test".into(),
            process_name: "Fixture".into(),
            process_id: 830,
            birth: "instance".into(),
            window_number: Some(2),
            window_title: Some("private title".into()),
            target_url: None,
        }
    }

    #[test]
    fn strict_window_scope_rejects_untrusted_turns_and_sources() {
        let mut scope = chat();
        assert!(context(&scope, true).is_err());
        assert_eq!(
            context(&scope, false).unwrap().surface(),
            Surface::ComputerUse
        );
        scope.turn_id = None;
        assert!(context(&scope, false).is_err());
        assert!(context(&scope, true).is_ok());
        scope.source = "plugin".into();
        assert!(context(&scope, true).is_err());
        scope.source = "inspector".into();
        assert!(context(&scope, true).is_err());
        scope.session_id = Uuid::new_v4().to_string();
        assert_eq!(context(&scope, false).unwrap().surface(), Surface::Workflow);
    }

    #[test]
    fn strict_window_live_chat_requires_exact_current_run() {
        let control = crate::automation::execution::ExecutionControl::with_enabled(true);
        let mut ctx = context(&chat(), false).unwrap();
        assert!(admit(&control, &ctx, false).is_err());
        control.begin_run("owner".into(), "session".into(), "turn".into());
        let authorized = admit(&control, &ctx, false).unwrap();
        assert!(authorized.is_run_bound());
        ctx.turn_key = Some("another".into());
        assert!(admit(&control, &ctx, false).is_err());
        ctx.turn_key = Some("turn".into());
        ctx.sandbox_connection_id = Some("remote".into());
        assert!(admit(&control, &ctx, false).is_err());
        control.revoke_run("owner");
        assert!(authorized.check().is_err());
    }

    #[test]
    fn strict_window_slots_are_bounded_and_legacy_calls_choose_w1() {
        let decode = |scope: Value| serde_json::from_value::<WindowScope>(scope);
        let picker = json!({"source":"chat","sessionId":"s"});
        let legacy = decode(picker.clone()).unwrap();
        let mut slots = std::collections::HashSet::new();
        for number in 1..=4 {
            let mut value = picker.clone();
            value["slot"] = json!(number);
            let selection = decode(value).unwrap().selection();
            assert_eq!(selection == legacy, number == 1);
            assert!(slots.insert(selection));
        }
        for slot in [
            json!(0),
            json!(5),
            json!(-1),
            json!(1.5),
            json!("2"),
            Value::Null,
        ] {
            let args = json!({"scope":{"source":"chat","sessionId":"s","turnId":"t","slot":slot},"windowRef":"w","waitId":"id"});
            assert!(serde_json::from_value::<CancelWindowWaitArgs>(args).is_err());
        }
    }

    #[test]
    fn strict_window_find_accepts_only_bounded_nonblank_literals() {
        let read = |text: Value| {
            serde_json::from_value::<ReadWindowArgs>(json!({
                "scope":{"source":"chat","sessionId":"s","turnId":"t","slot":3},
                "windowRef":"window","operationId":"local","findText":text
            }))
        };
        assert!(read(json!("a.*b")).is_ok());
        assert!(read(json!("a".repeat(256))).is_ok());
        let args = read(json!("private literal")).unwrap();
        let op = WindowOp::Read {
            window_ref: args.window_ref,
            operation_id: args.operation_id,
            find_text: args.find_text,
        };
        assert_eq!(command(&op).unwrap(), "read_window");
        for zh in [false, true] {
            let text = detail(&op, &facts(), &args.scope, zh).unwrap();
            assert!(text.contains("W3"));
            assert!(text.contains(if zh { "本机查找" } else { "Find in window" }));
            assert!(!text.contains("private"));
            assert!(!format!("{op:?}").contains("private"));
        }
        for text in [
            Value::Null,
            json!(5),
            json!(""),
            json!("  "),
            json!("x\n"),
            json!("字".repeat(86)),
        ] {
            assert!(read(text).is_err());
        }
    }

    #[test]
    fn strict_window_area_is_framed_by_a_person_and_never_by_a_turn() {
        let args = json!({
            "scope":{"source":"chat","sessionId":"s","slot":2},
            "windowRef":"framed",
            "framed":{
                "area":{"x":10,"y":10,"width":20,"height":20},
                "processId":7,
                "window":{"x":0,"y":0,"width":400,"height":300}
            }
        });
        let parsed = serde_json::from_value::<FrameWindowAreaArgs>(args.clone()).unwrap();
        let mut scope = parsed.scope;
        scope.owner = "host".into();
        assert!(context(&scope, true).is_ok());
        assert!(context(&chat(), true).is_err());
        let op = WindowOp::Frame {
            window_ref: parsed.window_ref,
            framed: parsed.framed,
        };
        assert_eq!(command(&op).unwrap(), "frame_window_area");
        for zh in [false, true] {
            let text = detail(&op, &facts(), &scope, zh).unwrap();
            assert!(text.contains("W2") && text.contains(if zh { "框选" } else { "framed" }));
            assert!(!text.contains("private"));
        }
        let mut outside = args.clone();
        outside["framed"]["area"]["x"] = json!(390);
        let outside = serde_json::from_value::<FrameWindowAreaArgs>(outside).unwrap();
        assert!(command(&WindowOp::Frame {
            window_ref: outside.window_ref,
            framed: outside.framed,
        })
        .is_err());
        let mut forged = args;
        forged["framed"]["alias"] = json!("control");
        assert!(serde_json::from_value::<FrameWindowAreaArgs>(forged).is_err());
    }

    #[test]
    fn strict_window_read_can_be_cancelled_by_operation_id() {
        let mut args = json!({"scope":{"source":"chat","sessionId":"s","turnId":"t","slot":3},"windowRef":"reading"});
        let legacy = serde_json::from_value::<ReadWindowArgs>(args.clone()).unwrap();
        assert!(legacy.operation_id.is_none());
        args["operationId"] = json!("read-1");
        assert!(serde_json::from_value::<BoundWindowArgs>(args.clone()).is_err());
        let args = serde_json::from_value::<ReadWindowArgs>(args).unwrap();
        let mut scope = args.scope;
        scope.owner = "host".into();
        let op = WindowOp::Read {
            window_ref: args.window_ref,
            operation_id: args.operation_id,
            find_text: args.find_text,
        };
        assert_eq!(command(&op).unwrap(), "read_window");
        let active = Registration::new(&scope, &op).unwrap();
        cancel_pending(
            &WindowScope {
                slot: 2,
                ..scope.clone()
            },
            "reading",
            Some("read-1"),
        );
        cancel_pending(&scope, "reading", Some("read-2"));
        assert!(!active.0.cancelled.load(Ordering::Acquire));
        cancel_pending(&scope, "reading", Some("read-1"));
        assert!(active.0.cancelled.load(Ordering::Acquire));
        assert!(command(&WindowOp::Read {
            window_ref: "reading".into(),
            operation_id: Some("".into()),
            find_text: None,
        })
        .is_err());
    }

    #[test]
    fn strict_window_refuses_extra_renderer_target_and_identity_fields() {
        let args = json!({"scope":{"source":"chat","sessionId":"s","turnId":"t"},"windowRef":"w"});
        assert!(serde_json::from_value::<BoundWindowArgs>(args.clone()).is_ok());
        for field in [
            "ctx",
            "targetUrl",
            "includeScreenshot",
            "allowLaunch",
            "locator",
            "sandboxConnectionId",
        ] {
            let mut invalid = args.clone();
            invalid[field] = json!("forged");
            assert!(serde_json::from_value::<BoundWindowArgs>(invalid).is_err());
        }
        let mut forged = args;
        forged["scope"]["owner"] = json!("main");
        assert!(serde_json::from_value::<BoundWindowArgs>(forged).is_err());
    }

    #[test]
    fn strict_window_details_never_display_window_titles_tokens_or_queries() {
        let op = WindowOp::Act {
            window_ref: "private-ref".into(),
            revision: 1,
            turn_token: "private-token".into(),
            action: WindowAction {
                kind: "setValue".into(),
                alias: "private-alias".into(),
                value: Some("private-value".into()),
            },
            goal: None,
            operation_id: "private-operation".into(),
        };
        for zh in [true, false] {
            let scope = WindowScope { slot: 3, ..chat() };
            let summary = detail(&op, &facts(), &scope, zh).unwrap();
            assert!(summary.contains("W3"));
            assert!(summary.contains(if zh { "聊天" } else { "Chat" }));
            assert!(summary.contains("#2") && summary.contains("13"));
            assert!(!summary.contains("private"));
        }
    }

    #[test]
    fn strict_window_semantic_approval_names_the_change_and_hides_inserted_text() {
        for (kind, word, zh_word) in [
            ("insertText", "Insert", "修改文稿"),
            ("zoomIn", "Zoom In", "放大"),
            ("zoomOut", "Zoom Out", "缩小"),
            ("sortByName", "Name", "名称"),
        ] {
            let op = WindowOp::Act {
                window_ref: "w".into(),
                revision: 1,
                turn_token: "t".into(),
                action: WindowAction {
                    kind: kind.into(),
                    alias: "a".into(),
                    value: (kind == "insertText").then(|| "private-text".into()),
                },
                goal: Some(WindowGoal {
                    kind: "actionEffect".into(),
                    alias: "a".into(),
                    text: None,
                }),
                operation_id: "op".into(),
            };
            assert!(command(&op).is_ok());
            for (zh, label) in [(false, word), (true, zh_word)] {
                let summary = detail(&op, &facts(), &chat(), zh).unwrap();
                assert!(summary.contains(label) && !summary.contains("private"));
            }
        }
    }

    #[test]
    fn strict_window_pending_cancellation_is_scoped_and_released() {
        let scope = chat();
        let op = WindowOp::Wait {
            window_ref: "w".into(),
            wait_id: "job".into(),
            timeout_ms: 900,
            goal: WindowGoal {
                alias: "result".into(),
                kind: "exists".into(),
                text: None,
            },
            action_id: None,
        };
        let slot = Registration::new(&scope, &op).unwrap();
        assert!(Registration::new(&scope, &op).is_err());
        cancel_pending(&scope, "another", Some("job"));
        cancel_pending(&scope, "w", Some("other"));
        let sibling = WindowScope {
            slot: 2,
            ..scope.clone()
        };
        cancel_pending(&sibling, "w", Some("job"));
        cancel_pending(&sibling, "w", None);
        cancel_pending(
            &WindowScope {
                turn_id: Some("t2".into()),
                ..scope.clone()
            },
            "w",
            Some("job"),
        );
        assert!(!slot.0.cancelled.load(Ordering::Acquire));
        cancel_pending(&scope, "w", Some("job"));
        assert!(slot.0.cancelled.load(Ordering::Acquire));
        drop(slot);
        let next = Registration::new(&scope, &op).unwrap();
        let queued = next.0.clone();
        drop(next);
        assert!(queued.cancelled.load(Ordering::Acquire));
    }

    #[test]
    fn strict_window_checks_policy_changes_during_polling() {
        let gate = PermissionGate::new(crate::automation::permission::AutomationSettings {
            enabled: true,
            default_tier: Tier::Whitelist,
            ..Default::default()
        });
        let policy = PolicyState::default();
        let check = || {
            check_target(
                &gate,
                &policy,
                Surface::Workflow,
                "wait_for_condition",
                &facts(),
            )
        };
        assert!(check().is_ok());
        policy
            .set(Policy {
                allowed_process_names: vec!["Other".into()],
                ..Default::default()
            })
            .unwrap();
        assert!(check().is_err());
        policy.set(Policy::default()).unwrap();
        gate.engage_kill_switch();
        assert!(check().is_err());
    }
}
