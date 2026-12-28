//! Thread-confined window bindings, short-lived observations and action evidence.
use super::*;
use crate::automation::{
    execution::{self, Admission},
    platform::ax::{
        background::{self as ax, Control, Window},
        raw,
    },
    session::DeliveryDisposition,
    virtual_display::driver_macos,
    wait::Probe,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};

fn id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
fn stale() -> AutomationError {
    AutomationError::StaleElement
}

fn find_result(count: Option<usize>) -> Value {
    let status = match count {
        None => "inconclusive",
        Some(0) => "noMatch",
        Some(_) => "matched",
    };
    json!({"status":status,"matchCount":count.unwrap_or(0)})
}

struct Candidate {
    window: Window,
    issued: Instant,
    owner: WindowScope,
    admission: Admission,
}

struct Observation {
    run: Admission,
    turn: Option<String>,
    issued: Instant,
    token: Option<String>,
    controls: Vec<(String, Control)>,
}

struct Evidence {
    id: String,
    goal: Option<WindowGoal>,
    expected: Option<ax::Expected>,
    before: Option<bool>,
    revision: u64,
    disposition: DeliveryDisposition,
}

struct Binding {
    candidate: Candidate,
    revision: u64,
    current: Option<Observation>,
    last: Option<Evidence>,
    operations: HashSet<String>,
}

#[derive(Default)]
pub(crate) struct Windows {
    picks: HashMap<String, Candidate>,
    bindings: HashMap<String, Binding>,
}

impl Windows {
    pub fn prune(&mut self) {
        self.picks.retain(|_, p| {
            p.issued.elapsed() < Duration::from_secs(60) && p.admission.check().is_ok()
        });
        self.bindings.retain(|_, b| {
            if b.current.as_ref().is_some_and(|o| {
                o.issued.elapsed() > Duration::from_secs(60) || o.run.check().is_err()
            }) {
                b.current = None;
                b.last = None;
            }
            b.candidate.issued.elapsed() < Duration::from_secs(600)
                && b.candidate.admission.same_epoch()
        });
    }

    pub fn release(&mut self, scope: &WindowScope, reference: &str) {
        if self
            .bindings
            .get(reference)
            .is_some_and(|b| b.candidate.owner == scope.selection())
        {
            self.bindings.remove(reference);
        }
    }

    fn validate(&self, req: &WindowRequest, admission: &Admission) -> Result<WindowFacts> {
        let selection = req.scope.selection();
        let candidate = match &req.op {
            WindowOp::List { process_id } => return ax::facts(*process_id, None),
            WindowOp::Bind { candidate_id } => {
                let c = self.picks.get(candidate_id).ok_or_else(stale)?;
                if c.owner != selection || !c.admission.same_run(admission) {
                    return Err(stale());
                }
                // A second slot must not grant a second write path to the same
                // native root. Check before approval and again after it.
                if self.bindings.values().any(|b| {
                    let other = &b.candidate;
                    other.owner.same_session(&selection)
                        && other.owner.slot != selection.slot
                        && other.window.same_root(&c.window)
                }) {
                    return Err(denied());
                }
                c
            }
            _ => {
                let b = self
                    .bindings
                    .get(req.op.reference().ok_or_else(denied)?)
                    .ok_or_else(stale)?;
                if b.candidate.owner != selection {
                    return Err(stale());
                }
                if req.scope.source == "chat"
                    && (!admission.is_run_bound() || req.scope.turn_id.is_none())
                {
                    return Err(denied());
                }
                if !matches!(req.op, WindowOp::Read { .. }) {
                    let obs = b.current.as_ref().ok_or_else(stale)?;
                    if obs.turn != req.scope.turn_id || !obs.run.same_run(admission) {
                        return Err(stale());
                    }
                    if let WindowOp::Act {
                        revision,
                        turn_token,
                        operation_id,
                        action,
                        goal,
                        ..
                    } = &req.op
                    {
                        if b.revision != *revision
                            || obs.token.as_ref() != Some(turn_token)
                            || obs.issued.elapsed() > Duration::from_secs(30)
                            || b.operations.contains(operation_id)
                            || b.operations.len() >= 256
                            || operation_id.is_empty()
                            || operation_id.len() > 256
                            || !action.accepts(goal.as_ref())
                            || !obs.controls.iter().any(|(alias, c)| {
                                alias == &action.alias && c.action == Some(action.kind.as_str())
                            })
                        {
                            return Err(stale());
                        }
                    }
                    if let WindowOp::Wait {
                        goal, action_id, ..
                    } = &req.op
                    {
                        if goal.kind == "actionEffect"
                            && !b.last.as_ref().is_some_and(|e| {
                                e.expected.is_some()
                                    && e.verifies(action_id.as_deref(), goal, b.revision)
                            })
                        {
                            return Err(stale());
                        }
                    }
                }
                &b.candidate
            }
        };
        candidate.window.validate()
    }

    pub fn run(
        &mut self,
        req: &WindowRequest,
        approved: Option<&WindowFacts>,
        probe: Option<&Probe>,
    ) -> Result<Reply> {
        let _physical = driver_macos::physical_display().ok_or_else(denied)?;
        let admission = execution::current()?;
        self.prune();
        let result = self.run_checked(req, approved, probe, &admission);
        if let (Err(error), Some(reference)) = (&result, req.op.reference()) {
            if let Some(b) = self
                .bindings
                .get_mut(reference)
                .filter(|b| b.candidate.owner == req.scope.selection())
            {
                if ax::is_temporary(error) {
                    // A disappearing root loses all write authority. The
                    // retained identity is useful only for a later fresh read.
                    b.current = None;
                    b.last = None;
                } else if matches!(error, AutomationError::StaleElement)
                    && matches!(
                        b.candidate.window.validate(),
                        Err(AutomationError::StaleElement)
                    )
                {
                    self.release(&req.scope, reference);
                }
            }
        }
        result
    }

    fn run_checked(
        &mut self,
        req: &WindowRequest,
        approved: Option<&WindowFacts>,
        probe: Option<&Probe>,
        admission: &Admission,
    ) -> Result<Reply> {
        let facts = self.validate(req, admission)?;
        let Some(approved) = approved else {
            return Ok(Reply::Facts(facts));
        };
        if *approved != facts {
            return Err(stale());
        }
        let check = || {
            admission.check()?;
            if let Some(p) = probe {
                p.check()?;
            }
            req.recheck.as_ref().ok_or_else(denied)?()
        };
        check()?;
        let owner = req.scope.selection();
        match &req.op {
            WindowOp::List { .. } => {
                let windows = ax::list(&facts)?;
                self.picks.retain(|_, p| p.owner != owner);
                if self.picks.len() + windows.len() > 128 {
                    return Err(denied());
                }
                let mut rows = Vec::new();
                let mut candidates = Vec::new();
                for window in windows {
                    let key = id();
                    let title = window.validate()?.window_title;
                    let bounds = window.bounds()?;
                    // Locally indistinguishable choices cannot be selected safely.
                    if rows.iter().any(|row: &Value| {
                        row["title"] == json!(title) && row["bounds"] == json!(bounds)
                    }) {
                        return Err(denied());
                    }
                    rows.push(json!({"candidateId":key,"title":title,"bounds":bounds,"windowNumber":window.number}));
                    candidates.push((
                        key,
                        Candidate {
                            window,
                            owner: owner.clone(),
                            issued: Instant::now(),
                            admission: admission.clone(),
                        },
                    ));
                }
                check()?;
                self.picks.extend(candidates);
                Ok(Reply::Complete(Value::Array(rows)))
            }
            WindowOp::Bind { candidate_id } => {
                let mut candidate = self.picks.remove(candidate_id).ok_or_else(stale)?;
                self.picks.retain(|_, p| p.owner != owner);
                self.bindings.retain(|_, b| b.candidate.owner != owner);
                if self.bindings.len() >= 32 {
                    return Err(denied());
                }
                let key = id();
                candidate.issued = Instant::now();
                self.bindings.insert(
                    key.clone(),
                    Binding {
                        candidate,
                        revision: 0,
                        current: None,
                        last: None,
                        operations: HashSet::new(),
                    },
                );
                Ok(Reply::Complete(
                    json!({"windowRef":key,"appName":facts.process_name,"screenshotAvailable":false}),
                ))
            }
            _ => {
                let reference = req.op.reference().ok_or_else(denied)?;
                let b = self.bindings.get_mut(reference).ok_or_else(stale)?;
                if let WindowOp::Read {
                    find_text: Some(text),
                    operation_id,
                    ..
                } = &req.op
                {
                    let count = b.candidate.window.find(&facts, text.as_str(), &check)?;
                    if b.candidate.window.validate()? != facts {
                        return Err(stale());
                    }
                    check()?;
                    if operation_id.is_some() {
                        probe.ok_or_else(denied)?.commit()?;
                    }
                    b.current = None;
                    b.last = None;
                    return Ok(Reply::Complete(find_result(count)));
                }
                let controls = b.candidate.window.observe(&facts, &check)?;
                if b.candidate.window.validate()? != facts {
                    return Err(stale());
                }
                check()?;
                match &req.op {
                    WindowOp::Read { operation_id, .. } => {
                        if operation_id.is_some() {
                            probe.ok_or_else(denied)?.commit()?;
                        }
                        b.last = None;
                        Ok(Reply::Complete(b.publish(
                            admission,
                            req.scope.turn_id.clone(),
                            controls,
                        )))
                    }
                    WindowOp::Wait {
                        goal, action_id, ..
                    } => {
                        let observed = if goal.kind == "actionEffect" {
                            let expected = b
                                .last
                                .as_ref()
                                .and_then(|e| e.expected.as_ref())
                                .ok_or_else(stale)?;
                            b.resolve(&controls, &goal.alias)?
                                .and_then(|c| expected.matches(c))
                        } else {
                            b.evaluate(&controls, goal)
                        };
                        match observed {
                            None => Ok(Reply::Complete(
                                json!({"status":"inconclusive","verified":false}),
                            )),
                            Some(false) => Ok(Reply::Pending),
                            Some(true) => {
                                let verified = b.last.as_ref().is_some_and(|e| {
                                    e.verifies(action_id.as_deref(), goal, b.revision)
                                });
                                check()?;
                                probe.ok_or_else(denied)?.commit()?;
                                let revision =
                                    b.publish(admission, req.scope.turn_id.clone(), controls);
                                Ok(Reply::Complete(
                                    json!({"status":"matched","verified":verified,"revision":revision}),
                                ))
                            }
                        }
                    }
                    WindowOp::Act {
                        action,
                        goal,
                        operation_id,
                        ..
                    } => {
                        let control = b.resolve(&controls, &action.alias)?.ok_or_else(stale)?;
                        if control.action != Some(action.kind.as_str()) || !control.enabled {
                            return Err(denied());
                        }
                        let expected = if goal.as_ref().is_some_and(|g| g.kind == "actionEffect") {
                            let prior = b.previous(&action.alias)?;
                            Some(ax::prepare(prior, control, action).ok_or_else(stale)?)
                        } else {
                            None
                        };
                        let before = if expected.is_some() {
                            // Each supported effect implies a change from the pre-dispatch snapshot.
                            Some(false)
                        } else {
                            goal.as_ref().and_then(|g| b.evaluate(&controls, g))
                        };
                        if goal.is_some() && before.is_none() {
                            return Err(stale());
                        }
                        // A search-field echo proves only that text was set.
                        // A click needs independent result text in the same root.
                        let before = before.filter(|_| {
                            action.kind != "click"
                                || goal.as_ref().is_some_and(|goal| {
                                    let role = b
                                        .resolve(&controls, &goal.alias)
                                        .ok()
                                        .flatten()
                                        .map(|c| c.role.as_str());
                                    click_result(role, &goal.kind)
                                })
                        });
                        check()?;
                        probe.ok_or_else(denied)?.commit()?;
                        b.current.as_mut().ok_or_else(stale)?.token = None;
                        b.operations.insert(operation_id.clone());
                        let disposition = ax::dispatch(control, action);
                        let action_id = id();
                        b.last = Some(Evidence {
                            id: action_id.clone(),
                            goal: goal.clone(),
                            expected,
                            before,
                            revision: b.revision,
                            disposition,
                        });
                        Ok(Reply::Complete(
                            json!({"actionId":action_id,"disposition":disposition,"replayAllowed":false}),
                        ))
                    }
                    _ => Err(denied()),
                }
            }
        }
    }
}

impl Binding {
    fn previous(&self, alias: &str) -> Result<&Control> {
        self.current
            .as_ref()
            .ok_or_else(stale)?
            .controls
            .iter()
            .find(|(a, _)| a == alias)
            .map(|(_, c)| c)
            .ok_or_else(stale)
    }

    fn resolve<'a>(&self, controls: &'a [Control], alias: &str) -> Result<Option<&'a Control>> {
        let previous = self.previous(alias)?;
        let mut matches = controls
            .iter()
            .filter(|c| raw::same_element(&previous.element, &c.element));
        let found = matches.next();
        if matches.next().is_some() || found.is_some_and(|c| c.role != previous.role) {
            return Err(stale());
        }
        Ok(found)
    }

    fn evaluate(&self, controls: &[Control], goal: &WindowGoal) -> Option<bool> {
        let c = self.resolve(controls, &goal.alias).ok()?;
        goal.evaluate(
            c.is_some(),
            c.and_then(|c| c.name.as_deref()),
            c.and_then(|c| c.value.as_deref()),
        )
    }

    fn publish(&mut self, run: &Admission, turn: Option<String>, controls: Vec<Control>) -> Value {
        let previous = self
            .current
            .take()
            .filter(|o| o.run.same_run(run) && o.turn == turn);
        let token = id();
        self.revision += 1;
        let mut rows = Vec::new();
        let mut known = Vec::new();
        for control in controls {
            let alias = previous
                .as_ref()
                .and_then(|o| {
                    o.controls.iter().find(|(_, c)| {
                        raw::same_element(&c.element, &control.element) && c.role == control.role
                    })
                })
                .map_or_else(id, |(a, _)| a.clone());
            let mut row = json!({"alias":alias,"role":control.role,"enabled":control.enabled});
            if let Some(a) = control.action {
                row["action"] = json!(a)
            }
            // A chat observation cannot transit raw application content.
            if turn.is_none() {
                if let Some(v) = &control.value {
                    row["value"] = json!(v)
                }
                if let Some(n) = &control.name {
                    row["name"] = json!(n)
                }
            }
            rows.push(row);
            known.push((
                alias,
                Control {
                    name: None,
                    value: None,
                    ..control
                },
            ));
        }
        self.current = Some(Observation {
            run: run.clone(),
            turn,
            issued: Instant::now(),
            token: Some(token.clone()),
            controls: known,
        });
        json!({"revision":self.revision,"turnToken":token,"controls":rows})
    }
}

fn click_result(role: Option<&str>, goal: &str) -> bool {
    role == Some("AXStaticText") && matches!(goal, "valueEquals" | "valueContains" | "nameContains")
}

impl Evidence {
    fn verifies(&self, id: Option<&str>, goal: &WindowGoal, revision: u64) -> bool {
        Some(self.id.as_str()) == id
            && self.goal.as_ref() == Some(goal)
            && self.revision == revision
            && self.before == Some(false)
            && self.disposition == DeliveryDisposition::Unverified
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_window_click_requires_an_independent_text_result() {
        assert!(!click_result(Some("AXTextField"), "valueEquals"));
        assert!(!click_result(Some("AXButton"), "nameContains"));
        assert!(!click_result(None, "absent"));
        assert!(!click_result(Some("AXStaticText"), "exists"));
        assert!(click_result(Some("AXStaticText"), "valueContains"));
    }

    /// Any two processes give two elements that are not the same.
    fn label(element: u32, value: &str) -> Control {
        Control {
            element: raw::AxElement::application(element),
            role: "AXStaticText".into(),
            name: None,
            value: Some(value.into()),
            enabled: true,
            action: None,
            state: None,
        }
    }

    /// A binding that has seen `controls`, and the alias each of them got.
    fn seen(controls: Vec<Control>) -> (Binding, Vec<String>) {
        let run = execution::ExecutionControl::default()
            .admit(None, None, false)
            .unwrap();
        let mut binding = Binding {
            candidate: Candidate {
                window: Window::detached(),
                issued: Instant::now(),
                owner: WindowScope {
                    session_id: "s".into(),
                    source: "test".into(),
                    turn_id: None,
                    slot: 1,
                    owner: String::new(),
                },
                admission: run.clone(),
            },
            revision: 0,
            current: None,
            last: None,
            operations: HashSet::new(),
        };
        let revision = binding.publish(&run, None, controls);
        let aliases = revision["controls"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["alias"].as_str().unwrap().to_owned())
            .collect();
        (binding, aliases)
    }

    fn reads(alias: &str, text: &str) -> WindowGoal {
        WindowGoal {
            kind: "valueContains".into(),
            alias: alias.into(),
            text: Some(text.into()),
        }
    }

    fn click_with(before: Option<bool>, goal: &WindowGoal) -> Evidence {
        Evidence {
            id: "click".into(),
            goal: Some(goal.clone()),
            expected: None,
            before,
            revision: 1,
            disposition: DeliveryDisposition::Unverified,
        }
    }

    #[test]
    fn a_result_in_another_label_does_not_count_for_the_one_that_was_named() {
        let (binding, aliases) = seen(vec![label(1, "Idle"), label(2, "Ready")]);
        assert_ne!(aliases[0], aliases[1]);
        let after = vec![label(1, "Idle"), label(2, "3 results")];
        assert_eq!(
            binding.evaluate(&after, &reads(&aliases[0], "results")),
            Some(false)
        );
        assert_eq!(
            binding.evaluate(&after, &reads(&aliases[1], "results")),
            Some(true)
        );
    }

    #[test]
    fn a_label_the_application_rebuilt_is_not_taken_for_the_old_one() {
        let (binding, aliases) = seen(vec![label(1, "Idle")]);
        let rebuilt = vec![label(3, "3 results")];
        // Neither met nor not met, so a wait on it ends as inconclusive.
        assert_eq!(
            binding.evaluate(&rebuilt, &reads(&aliases[0], "results")),
            None
        );
    }

    #[test]
    fn a_goal_that_was_met_before_the_click_verifies_nothing() {
        let (binding, aliases) = seen(vec![label(1, "3 results")]);
        let goal = reads(&aliases[0], "results");
        let unchanged = vec![label(1, "3 results")];
        let before = binding.evaluate(&unchanged, &goal);
        assert_eq!(before, Some(true));
        assert!(!click_with(before, &goal).verifies(Some("click"), &goal, 1));
        assert!(click_with(Some(false), &goal).verifies(Some("click"), &goal, 1));
    }

    #[test]
    fn strict_window_find_returns_only_status_and_confirmed_count() {
        for (count, status) in [
            (Some(2), "matched"),
            (Some(0), "noMatch"),
            (None, "inconclusive"),
        ] {
            assert_eq!(
                find_result(count),
                json!({"status":status,"matchCount":count.unwrap_or(0)})
            );
        }
    }
    #[test]
    fn strict_window_requires_a_new_observation_of_the_original_unsatisfied_goal() {
        let goal = WindowGoal {
            kind: "exists".into(),
            alias: "c".into(),
            text: None,
        };
        let mut evidence = Evidence {
            id: "op".into(),
            goal: Some(goal.clone()),
            revision: 6,
            expected: None,
            before: Some(false),
            disposition: DeliveryDisposition::Unverified,
        };
        assert!(evidence.verifies(Some("op"), &goal, 6));
        assert!(!evidence.verifies(None, &goal, 6));
        assert!(!evidence.verifies(Some("op"), &goal, 7));
        assert!(!evidence.verifies(
            Some("op"),
            &WindowGoal {
                alias: "other".into(),
                ..goal.clone()
            },
            6
        ));
        evidence.before = Some(true);
        assert!(!evidence.verifies(Some("op"), &goal, 6));
        evidence.before = Some(false);
        evidence.disposition = DeliveryDisposition::Uncertain;
        assert!(!evidence.verifies(Some("op"), &goal, 6));
    }
}
