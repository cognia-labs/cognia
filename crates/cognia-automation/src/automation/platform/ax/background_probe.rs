//! Only the disposable test application started by macos_background_ax_spike.
#[cfg(test)]
mod tests {
    use super::super::{raw, running_application_index, AxBackend};
    use std::{
        env,
        time::{Duration, Instant},
    };

    fn control(root: &raw::AxElement, id: &str) -> raw::AxElement {
        let mut stack = vec![root.clone()];
        let mut matches = Vec::new();
        for _ in 0..128 {
            let Some(node) = stack.pop() else { break };
            raw::set_messaging_timeout(&node, 0.25);
            if node.identifier().as_deref() == Some(id) {
                assert!(raw::belongs_to_window(&node, root));
                matches.push(node.clone());
            }
            stack.extend(raw::read_children_page(&node, 32).nodes);
        }
        assert!(stack.is_empty());
        assert_eq!(matches.len(), 1, "expected one {id}");
        matches.remove(0)
    }

    fn var(name: &str) -> String {
        env::var(format!("COGNIA_AX_FIXTURE_{name}")).unwrap()
    }

    fn ready(pid: u32, kind: &str, path: &str) {
        let state: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(state["pid"], pid);
        assert!(raw::is_trusted(), "Accessibility permission required");
        let app = running_application_index().remove(&pid).unwrap();
        assert_eq!(
            app.bundle_id.unwrap(),
            format!("org.cognia.background-ax.{kind}")
        );
        // AppKit's launch delegate runs before the window server publishes
        // both AX roots. Wait for the fixture itself, never retry a dispatch.
        let app_root = raw::AxElement::application(pid);
        raw::set_messaging_timeout(&app_root, 0.25);
        let start = Instant::now();
        loop {
            let roots = app_root.windows().unwrap_or_default();
            if roots.len() == 2
                && roots.iter().all(|w| {
                    w.title().is_some()
                        && raw::read_rect(w).is_some()
                        && raw::read_bool(w, "AXMinimized") == Some(false)
                })
            {
                break;
            }
            assert!(
                start.elapsed() < Duration::from_secs(3),
                "fixture AX windows did not become ready"
            );
            std::thread::sleep(Duration::from_millis(40));
        }
    }

    #[test]
    #[ignore = "only run via the disposable fixture harness"]
    fn macos_background_ax_spike() {
        let pid: u32 = var("PID").parse().unwrap();
        let kind = var("KIND");
        assert!(matches!(kind.as_str(), "appkit" | "swiftui"));
        ready(pid, &kind, &var("STATE"));
        let variant = var("VARIANT");
        if variant != "normal" {
            tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .build()
                .unwrap()
                .block_on(exercise_worker(
                    pid,
                    &kind,
                    &variant,
                    var("QUERY"),
                    var("STATE"),
                ));
            return;
        }
        let root = raw::AxElement::application(pid);
        raw::set_messaging_timeout(&root, 0.25);
        let windows = root.windows().unwrap();
        let mut matches = windows
            .iter()
            .filter(|w| w.title().as_deref() == Some("Background B"));
        let b = matches.next().expect("B is absent");
        assert!(matches.next().is_none());
        assert_eq!(raw::element_pid(b), Some(pid));
        let field = control(b, "search-field");
        let button = control(b, "search-button");
        let query = var("QUERY");
        assert_eq!(
            raw::read_value_string(&control(b, "result-label")).as_deref(),
            Some("No search yet")
        );
        let set = raw::set_string_value(&field, "AXValue", &query);
        println!("{kind} set={set:?}");
        set.unwrap();
        assert_eq!(raw::read_value_string(&field), Some(query.clone()));
        let press = raw::perform_action(&button, "AXPress");
        println!("{kind} press={press:?}");
        press.unwrap();
        let start = Instant::now();
        loop {
            let label = control(b, "result-label");
            let actual = raw::read_value_string(&label);
            if actual == Some(format!("Results for {query}")) {
                break;
            }
            assert!(
                start.elapsed() < Duration::from_secs(3),
                "missing fresh AX result"
            );
            std::thread::sleep(Duration::from_millis(70));
        }
        println!("{kind} fresh AX result after {:?}", start.elapsed());
    }

    // Exercise the real worker, including the boundary between each approval
    // and dispatch. This isolates native behavior from the separate panel test.
    async fn exercise_worker(pid: u32, kind: &str, variant: &str, query: String, state: String) {
        use crate::automation::{background::*, types::Result, worker::AutomationHandle, Worker};
        use serde_json::Value;
        use std::sync::Arc;

        async fn call(h: &AutomationHandle, s: &WindowScope, op: WindowOp) -> Result<Value> {
            let admission = h.execution_control().admit(
                Some(&s.session_id),
                s.turn_id.as_deref(),
                s.turn_id.is_some(),
            )?;
            let req = WindowRequest {
                scope: s.clone(),
                op,
                recheck: Some(Arc::new(crate::automation::execution::checkpoint)),
            };
            let facts = admission.scope(h.window_preflight(&req)).await?;
            admission.scope(h.window(req, Some(facts))).await
        }
        fn pick_b(rows: &Value) -> WindowOp {
            assert_eq!(
                rows.as_array().unwrap().len(),
                2,
                "expected both fixture windows: {rows}"
            );
            let candidate_id = rows
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["title"] == "Background B")
                .expect("B missing from the strict window list")["candidateId"]
                .as_str()
                .unwrap()
                .to_owned();
            WindowOp::Bind { candidate_id }
        }
        async fn release(h: &AutomationHandle, scope: &WindowScope, reference: &str) {
            h.window(
                WindowRequest {
                    scope: scope.selection(),
                    op: WindowOp::Unbind {
                        window_ref: reference.into(),
                    },
                    recheck: None,
                },
                None,
            )
            .await
            .unwrap();
        }
        let chat = matches!(variant, "chat" | "multi-chat");
        let h = Worker::spawn(|| Box::new(AxBackend::default()));
        let scope = WindowScope {
            source: if chat { "chat" } else { "inspector" }.into(),
            turn_id: None,
            slot: 1,
            owner: "fixture-webview".into(),
            session_id: uuid::Uuid::new_v4().to_string(),
        };
        let operations = h.capabilities().await.unwrap().operations;
        assert_eq!(operations.strict_background_window, Some(1));
        assert_eq!(operations.strict_background_window_slots, Some(4));
        let rows = call(&h, &scope, WindowOp::List { process_id: pid }).await;
        if variant == "overlap" {
            assert!(
                rows.is_err(),
                "expected overlapping fixture entries to be refused: {rows:?}"
            );
            h.shutdown().await;
            return;
        }
        let op = pick_b(&rows.unwrap());
        let foreign = WindowScope {
            owner: "foreign".into(),
            ..scope.clone()
        };
        assert!(call(&h, &foreign, op.clone()).await.is_err());
        let bound = call(&h, &scope, op).await.unwrap();
        assert_eq!(bound["screenshotAvailable"], false);
        let reference = bound["windowRef"].as_str().unwrap().to_owned();
        let mut scope = scope;
        if chat {
            scope.turn_id = Some("fixture-turn".into());
            h.execution_control().begin_run(
                "fixture-run".into(),
                scope.session_id.clone(),
                "fixture-turn".into(),
            );
        }
        let read = WindowOp::Read {
            window_ref: reference.clone(),
            operation_id: None,
            find_text: None,
        };
        assert!(call(&h, &foreign, read.clone()).await.is_err());
        let observed = call(&h, &scope, read.clone()).await;
        if variant == "secure" {
            assert!(observed.is_err());
            h.shutdown().await;
            return;
        }
        let revision = observed.unwrap();
        if variant == "reopen" {
            let path = std::path::Path::new(&state);
            let before: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            std::fs::write(
                path.with_file_name("command.json"),
                br#"{"command":"reopen"}"#,
            )
            .unwrap();
            let start = Instant::now();
            loop {
                let after: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
                if after["windows"][1]["nativeWindowId"] != before["windows"][1]["nativeWindowId"] {
                    break;
                }
                assert!(start.elapsed() < Duration::from_secs(3));
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            assert!(
                call(&h, &scope, read.clone()).await.is_err(),
                "retargeted a replacement window"
            );
        } else if kind == "swiftui" || variant == "readonly" || variant == "disabled" {
            let blocked = if variant == "disabled" {
                "click"
            } else {
                "setValue"
            };
            assert!(revision["controls"]
                .as_array()
                .unwrap()
                .iter()
                .all(|c| c["action"] != blocked));
            if kind == "swiftui" {
                assert!(revision["controls"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|c| c["action"].is_null()));
                println!("SwiftUI generic text binding is read-only");
            }
        } else {
            if variant == "worker" {
                let alias = revision["controls"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|c| c["value"] == "No search yet")
                    .unwrap()["alias"]
                    .as_str()
                    .unwrap();
                let wait = |id: &str, ms| WindowOp::Wait {
                    window_ref: reference.clone(),
                    wait_id: id.into(),
                    goal: WindowGoal {
                        kind: "valueEquals".into(),
                        alias: alias.into(),
                        text: Some("not yet".into()),
                    },
                    action_id: None,
                    timeout_ms: ms,
                };
                let early = call(&h, &scope, wait("timeout", 100)).await.unwrap();
                assert_eq!(early["status"], "timedOut");
                assert!(early.get("revision").is_none());
                let (result, ()) = tokio::join!(call(&h, &scope, wait("abort", 2500)), async {
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    h.cancel_window_wait(&scope, &reference, "abort")
                });
                assert_eq!(result.unwrap()["status"], "cancelled");
            }
            struct Target {
                scope: WindowScope,
                reference: String,
                query: String,
                revision: Value,
            }
            let mut targets = vec![Target {
                scope: scope.clone(),
                reference: reference.clone(),
                query,
                revision,
            }];
            if matches!(variant, "multi" | "multi-chat") {
                // The two binaries have distinct bundle ids, but identical
                // labels, control identifiers, dimensions and window positions.
                let pid2: u32 = var("PID2").parse().unwrap();
                assert_ne!(pid, pid2);
                assert_eq!(var("KIND2"), "appkit2");
                ready(pid2, "appkit2", &var("STATE2"));
                let second = WindowScope {
                    slot: 2,
                    ..scope.clone()
                };
                let picker = second.selection();
                let duplicate = pick_b(
                    &call(&h, &picker, WindowOp::List { process_id: pid })
                        .await
                        .unwrap(),
                );
                assert!(
                    call(&h, &picker, duplicate).await.is_err(),
                    "bound the same native root twice"
                );
                let op2 = pick_b(
                    &call(&h, &picker, WindowOp::List { process_id: pid2 })
                        .await
                        .unwrap(),
                );
                assert!(
                    call(&h, &scope.selection(), op2.clone()).await.is_err(),
                    "candidate escaped slot"
                );
                let bound = call(&h, &picker, op2).await.unwrap();
                let ref2 = bound["windowRef"].as_str().unwrap().to_owned();
                assert_ne!(reference, ref2);
                assert!(
                    call(&h, &second, read.clone()).await.is_err(),
                    "reference escaped slot"
                );
                release(&h, &second, &reference).await;
                h.cancel_window_wait(&second, &ref2, "cancelled-read");
                let cancelled = WindowOp::Read {
                    window_ref: ref2.clone(),
                    operation_id: Some("cancelled-read".into()),
                    find_text: None,
                };
                assert!(call(&h, &second, cancelled).await.is_err());
                let read2 = WindowOp::Read {
                    window_ref: ref2.clone(),
                    operation_id: Some("read-2".into()),
                    find_text: None,
                };
                h.cancel_window_wait(&scope, &ref2, "read-2");
                let rev2 = call(&h, &second, read2).await.unwrap();
                assert_ne!(rev2["turnToken"], targets[0].revision["turnToken"]);
                targets.push(Target {
                    scope: second,
                    reference: ref2,
                    query: var("QUERY2"),
                    revision: rev2,
                });
            }
            // W1 input, W2 input, W1 submit, W2 submit. Each individual
            // dispatch must verify against that window's own fresh evidence.
            for kind in ["setValue", "click"] {
                let tokens = targets
                    .iter()
                    .map(|t| {
                        (
                            t.scope.slot,
                            t.revision["turnToken"].as_str().unwrap().to_owned(),
                        )
                    })
                    .collect::<Vec<_>>();
                for Target {
                    scope,
                    reference,
                    query,
                    revision,
                } in &mut targets
                {
                    let controls = revision["controls"].as_array().unwrap();
                    if chat {
                        assert!(controls
                            .iter()
                            .all(|c| c.get("value").is_none() && c.get("name").is_none()));
                    }
                    let control = controls
                        .iter()
                        .find(|c| c["action"] == kind)
                        .unwrap_or_else(|| {
                            panic!("missing {kind} in disposable controls: {controls:?}")
                        });
                    let goal = if kind == "setValue" {
                        WindowGoal {
                            alias: control["alias"].as_str().unwrap().into(),
                            kind: "valueEquals".into(),
                            text: Some(query.clone()),
                        }
                    } else {
                        let result = controls
                            .iter()
                            .find(|c| {
                                if chat {
                                    c["role"] == "AXStaticText"
                                } else {
                                    c["value"] == "No search yet"
                                }
                            })
                            .unwrap();
                        WindowGoal {
                            alias: result["alias"].as_str().unwrap().into(),
                            kind: "valueEquals".into(),
                            text: Some(format!("Results for {query}")),
                        }
                    };
                    let action = WindowAction {
                        alias: control["alias"].as_str().unwrap().into(),
                        kind: kind.into(),
                        value: (kind == "setValue").then(|| query.clone()),
                    };
                    let op = WindowOp::Act {
                        window_ref: reference.clone(),
                        revision: revision["revision"].as_u64().unwrap(),
                        turn_token: revision["turnToken"].as_str().unwrap().into(),
                        action,
                        goal: Some(goal.clone()),
                        operation_id: kind.into(),
                    };
                    if let Some((_, token)) = tokens.iter().find(|(slot, _)| *slot != scope.slot) {
                        let mut forged = op.clone();
                        if let WindowOp::Act { turn_token, .. } = &mut forged {
                            *turn_token = token.clone();
                        }
                        assert!(
                            call(&h, scope, forged).await.is_err(),
                            "cross-app token accepted"
                        );
                    }
                    let receipt = call(&h, scope, op.clone()).await.unwrap();
                    assert_eq!(receipt["disposition"], "deliveredUnverified");
                    assert!(call(&h, scope, op).await.is_err(), "token replayed");
                    let wait = WindowOp::Wait {
                        window_ref: reference.clone(),
                        wait_id: format!("verify-{kind}"),
                        goal,
                        action_id: Some(receipt["actionId"].as_str().unwrap().into()),
                        timeout_ms: 3000,
                    };
                    let verified = call(&h, scope, wait).await.unwrap();
                    println!(
                        "worker W{} {kind} status={} verified={} elapsedMs={}",
                        scope.slot, verified["status"], verified["verified"], verified["elapsedMs"]
                    );
                    assert_eq!(verified["verified"], true);
                    *revision = verified["revision"].clone();
                }
            }
            if let Some(Target {
                scope: second,
                reference: ref2,
                ..
            }) = targets.get(1)
            {
                release(&h, &scope, &reference).await;
                assert!(call(&h, &scope, read.clone()).await.is_err());
                let read2 = WindowOp::Read {
                    window_ref: ref2.clone(),
                    operation_id: Some("still-live".into()),
                    find_text: None,
                };
                assert!(
                    call(&h, second, read2.clone()).await.is_ok(),
                    "W1 release invalidated W2"
                );
                release(&h, second, ref2).await;
                assert!(call(&h, second, read2).await.is_err());
                h.shutdown().await;
                return;
            }
        }
        release(&h, &scope, &reference).await;
        assert!(call(&h, &scope, read).await.is_err());
        h.shutdown().await;
    }
}
