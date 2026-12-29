//! Thread-confined window bindings, short-lived observations and action evidence.
use super::*;
use crate::automation::{
    execution::{self, Admission},
    platform::ax::{
        background::{self as ax, Control, Window},
        raw,
    },
    region_pick::geometry::{rects_within, TARGET_MOVE_TOLERANCE},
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

/// The row that stands for the framed area. No native role has this name.
const RESULT_AREA: &str = "resultArea";

/// Where a person said to look. Kept from the window's corner, so it moves with
/// the window, and only for the size the window had: another size is another
/// layout.
struct Area {
    alias: String,
    rect: Rect,
    width: i32,
    height: i32,
}

impl Area {
    /// `None` when the person framed another window than the bound one.
    fn new(framed: &FramedArea, process_id: u32, bounds: Rect) -> Option<Self> {
        (framed.process_id == process_id
            && rects_within(framed.window, bounds, TARGET_MOVE_TOLERANCE))
        .then(|| Self {
            alias: id(),
            rect: Rect {
                x: framed.area.x - framed.window.x,
                y: framed.area.y - framed.window.y,
                ..framed.area
            },
            width: bounds.width,
            height: bounds.height,
        })
    }

    fn on_screen(&self, bounds: Rect) -> Option<Rect> {
        ((self.width, self.height) == (bounds.width, bounds.height)).then(|| Rect {
            x: bounds.x + self.rect.x,
            y: bounds.y + self.rect.y,
            ..self.rect
        })
    }
}

struct Binding {
    candidate: Candidate,
    area: Option<Area>,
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
                let framing = matches!(req.op, WindowOp::Frame { .. });
                if req.scope.source == "chat"
                    && !framing
                    && (!admission.is_run_bound() || req.scope.turn_id.is_none())
                {
                    return Err(denied());
                }
                if !framing && !matches!(req.op, WindowOp::Read { .. }) {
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
                        area: None,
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
                if let WindowOp::Frame { framed, .. } = &req.op {
                    let bounds = b.candidate.window.bounds()?;
                    let area = Area::new(framed, facts.process_id, bounds)
                        .ok_or(AutomationError::ElementNotFound)?;
                    check()?;
                    // What was read before the area says nothing about it.
                    b.current = None;
                    b.last = None;
                    b.area = Some(area);
                    return Ok(Reply::Complete(json!({"framed":true})));
                }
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
                let bounds = match &b.area {
                    Some(_) => Some(b.candidate.window.bounds()?),
                    None => None,
                };
                let area = b
                    .area
                    .as_ref()
                    .zip(bounds)
                    .and_then(|(area, bounds)| area.on_screen(bounds));
                if area.is_none() {
                    b.area = None;
                }
                let controls = b.candidate.window.observe(&facts, area, &check)?;
                if b.candidate.window.validate()? != facts
                    || (area.is_some() && Some(b.candidate.window.bounds()?) != bounds)
                {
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
                                    let role = if b.is_area(&goal.alias) {
                                        Some(RESULT_AREA)
                                    } else {
                                        b.resolve(&controls, &goal.alias)
                                            .ok()
                                            .flatten()
                                            .map(|c| c.role.as_str())
                                    };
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

    fn is_area(&self, alias: &str) -> bool {
        self.area.as_ref().is_some_and(|area| area.alias == alias)
    }

    fn evaluate(&self, controls: &[Control], goal: &WindowGoal) -> Option<bool> {
        if self.is_area(&goal.alias) {
            return area_shows(controls, goal);
        }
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
            if control.unclear {
                row["unclear"] = json!(true)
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
        if let Some(area) = &self.area {
            rows.push(json!({"alias":area.alias,"role":RESULT_AREA,"enabled":true}));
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

fn text_goal(kind: &str) -> bool {
    matches!(kind, "valueEquals" | "valueContains" | "nameContains")
}

fn click_result(role: Option<&str>, goal: &str) -> bool {
    matches!(role, Some("AXStaticText" | RESULT_AREA)) && text_goal(goal)
}

/// Whether a label in the framed area shows the text. The area is what was
/// named, so a label the application rebuilt still counts. A label whose place
/// or text cannot be read may be the one, so without a match nothing is known.
fn area_shows(controls: &[Control], goal: &WindowGoal) -> Option<bool> {
    if !text_goal(&goal.kind) {
        return None;
    }
    let mut unread = false;
    for label in controls.iter().filter(|c| c.role == "AXStaticText") {
        let readable = label.name.is_some() || label.value.is_some();
        match label.framed {
            Some(false) => {}
            Some(true) if readable => {
                if goal.evaluate(true, label.name.as_deref(), label.value.as_deref()) == Some(true)
                {
                    return Some(true);
                }
            }
            _ => unread = true,
        }
    }
    (!unread).then_some(false)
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
        assert!(click_result(Some(RESULT_AREA), "valueContains"));
        assert!(!click_result(Some(RESULT_AREA), "absent"));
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
            framed: None,
            unclear: false,
        }
    }

    fn placed(framed: Option<bool>, control: Control) -> Control {
        Control { framed, ..control }
    }

    fn rect(x: i32, y: i32, width: i32, height: i32) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    const WINDOW: Rect = Rect {
        x: 100,
        y: 50,
        width: 400,
        height: 300,
    };

    fn framed() -> FramedArea {
        FramedArea {
            area: rect(140, 250, 80, 20),
            process_id: 7,
            window: WINDOW,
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
            area: None,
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
    fn a_framed_area_moves_with_its_window_until_the_window_has_another_size() {
        let area = Area::new(&framed(), 7, WINDOW).unwrap();
        assert_eq!(area.on_screen(WINDOW), Some(rect(140, 250, 80, 20)));
        assert_eq!(
            area.on_screen(rect(0, 0, 400, 300)),
            Some(rect(40, 200, 80, 20))
        );
        assert_eq!(area.on_screen(rect(100, 50, 401, 300)), None);
    }

    #[test]
    fn an_area_framed_on_another_window_is_not_taken() {
        assert!(Area::new(&framed(), 8, WINDOW).is_none());
        assert!(Area::new(&framed(), 7, rect(500, 50, 400, 300)).is_none());
        // A shadow or a rounded edge is not another window.
        assert!(Area::new(&framed(), 7, rect(102, 50, 398, 300)).is_some());
    }

    /// What the framed area of `binding` says about `controls`.
    fn area_reads(binding: &Binding, controls: &[Control], text: &str) -> Option<bool> {
        binding.evaluate(
            controls,
            &reads(&binding.area.as_ref().unwrap().alias, text),
        )
    }

    fn with_area(controls: Vec<Control>) -> Binding {
        let (mut binding, _) = seen(controls);
        binding.area = Area::new(&framed(), 7, WINDOW);
        binding
    }

    #[test]
    fn a_framed_area_counts_only_the_labels_in_it() {
        let before = vec![
            placed(Some(true), label(1, "Idle")),
            placed(Some(false), label(2, "3 results")),
        ];
        let binding = with_area(before.clone());
        assert_eq!(area_reads(&binding, &before, "results"), Some(false));
        let after = vec![
            placed(Some(true), label(1, "3 results")),
            placed(Some(false), label(2, "Idle")),
        ];
        assert_eq!(area_reads(&binding, &after, "results"), Some(true));
    }

    #[test]
    fn a_label_rebuilt_in_the_framed_area_is_the_result() {
        let binding = with_area(vec![placed(Some(true), label(1, "Idle"))]);
        let rebuilt = [placed(Some(true), label(3, "3 results"))];
        assert_eq!(area_reads(&binding, &rebuilt, "results"), Some(true));
        assert_eq!(area_reads(&binding, &[], "results"), Some(false));
    }

    #[test]
    fn a_label_that_cannot_be_read_or_placed_leaves_the_area_unknown() {
        let binding = with_area(vec![placed(Some(true), label(1, "Idle"))]);
        let blank = Control {
            value: None,
            ..label(1, "")
        };
        assert_eq!(
            area_reads(&binding, &[placed(Some(true), blank)], "x"),
            None
        );
        let lost = placed(None, label(1, "Idle"));
        assert_eq!(area_reads(&binding, &[lost], "x"), None);
    }

    #[test]
    fn a_result_already_in_the_framed_area_verifies_nothing() {
        let shown = vec![placed(Some(true), label(1, "3 results"))];
        let binding = with_area(shown.clone());
        let goal = reads(&binding.area.as_ref().unwrap().alias, "results");
        let before = binding.evaluate(&shown, &goal);
        assert_eq!(before, Some(true));
        assert!(!click_with(before, &goal).verifies(Some("click"), &goal, 1));
    }

    #[test]
    fn a_read_names_the_framed_area_and_nothing_in_it() {
        let run = execution::ExecutionControl::default()
            .admit(None, None, false)
            .unwrap();
        let mut binding = with_area(vec![label(1, "Idle")]);
        let turn = Some("turn".to_string());
        let read = |binding: &mut Binding| {
            let revision = binding.publish(&run, turn.clone(), vec![label(1, "Idle")]);
            assert!(!revision.to_string().contains("Idle"));
            revision["controls"].as_array().unwrap().clone()
        };
        let rows = read(&mut binding);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1]["role"], json!(RESULT_AREA));
        assert_eq!(read(&mut binding)[1]["alias"], rows[1]["alias"]);
        binding.area = None;
        assert_eq!(read(&mut binding).len(), 1);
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
