//! A person takes the desktop back from a task by using it (ADR-0290 §7).
//!
//! A task that was given one window shares the pointer and the keyboard with the
//! person. Moving the mouse or pressing Esc twice ends the run at once, through
//! the same revocation as every other stop, so that no input follows it. The
//! renderer then pauses the task.
//!
//! The mouse counts from the first step the task takes with its own hands. While
//! it only looks, or waits for that step to be allowed, the person may go on
//! working. It does not count either while the person is asked something, because
//! the answer may be a click.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::mpsc::UnboundedReceiver;

use super::consent::ConsentBroker;
use super::execution::{refused, Admission};
use super::host::{self, AutomationEventSink};
use super::input_monitor::{InputEvent, InputMonitor, SafetyInputSubscription};
use super::types::{AutomationError, Point, Result};

pub const TAKEOVER_EVENT: &str = "automation:takeover";

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TakeoverCause {
    Pointer,
    Escape,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TakeoverEvent {
    /// The conversation whose run was ended.
    pub session_key: String,
    /// When that run began. The conversation can have started other work by the
    /// time this is heard, which is not what the person took over from.
    pub run_started_at: i64,
    pub cause: TakeoverCause,
    pub at: i64,
}

/// A knock on the desk moves the pointer a little. Farther than this is a hand.
const MOVED: f64 = 8.0;
/// A pointer that was still for this long begins a new movement.
const REST_MS: i64 = 1_000;
/// After an answer the hand may still travel, but not for ever.
const TRAVEL_MS: i64 = 5_000;
/// The second half of a double-click on the answer.
const SECOND_CLICK_MS: i64 = 500;
/// Holding Esc repeats it, which counts as well.
const ESCAPE_PAIR_MS: i64 = 500;
const ESCAPE: u32 = 0x1B;
/// How long a question of the renderer stands without being told again. It
/// tells every 30 seconds, and a page nobody sees may be a minute late.
const QUESTION: Duration = Duration::from_secs(150);
/// How soon the input is let go of once no run needs it.
const SWEEP: Duration = Duration::from_secs(5);

/// What the person's hands did last, as far as one run is concerned.
#[derive(Debug, Default)]
struct Hands {
    /// Where the movement began and when the pointer last moved.
    movement: Option<(Point, i64)>,
    /// The person was asked something: when they last did something during the
    /// question, and when the pointer last moved.
    answering: Option<(i64, i64)>,
    escape_at: Option<i64>,
}

impl Hands {
    /// Whether the person takes over with this. `acted`: the task has used the
    /// desktop. `asked`: it waits for the person's answer.
    fn take(&mut self, event: &InputEvent, acted: bool, asked: bool) -> Option<TakeoverCause> {
        let (at, ts) = match *event {
            InputEvent::KeyDown { vk, ts_ms, .. } => {
                let again = self
                    .escape_at
                    .is_some_and(|before| ts_ms - before <= ESCAPE_PAIR_MS);
                self.escape_at = (vk == ESCAPE).then_some(ts_ms);
                return (vk == ESCAPE && again).then_some(TakeoverCause::Escape);
            }
            // The press it ends has counted already, or came before.
            InputEvent::MouseUp { .. } => return None,
            // Fingers that only rest on a trackpad.
            InputEvent::Scroll { dy: 0, .. } => return None,
            InputEvent::MouseMoved { x, y, ts_ms }
            | InputEvent::MouseDown { x, y, ts_ms, .. }
            | InputEvent::Scroll { x, y, ts_ms, .. } => (Point { x, y }, ts_ms),
        };
        let moves = matches!(event, InputEvent::MouseMoved { .. });
        if asked {
            self.answering = Some((ts, ts));
            self.movement = None;
            return None;
        }
        if let Some((answered, moved)) = self.answering {
            if moves && ts - moved < REST_MS && ts - answered < TRAVEL_MS {
                self.answering = Some((answered, ts));
                return None;
            }
            if !moves && ts - answered < SECOND_CLICK_MS {
                return None;
            }
            self.answering = None;
        }
        if !acted {
            return None;
        }
        if !moves {
            return Some(TakeoverCause::Pointer);
        }
        let from = match self.movement {
            Some((from, last)) if ts - last < REST_MS => from,
            _ => at,
        };
        self.movement = Some((from, ts));
        let moved = f64::from(at.x - from.x).hypot(f64::from(at.y - from.y));
        (moved >= MOVED).then_some(TakeoverCause::Pointer)
    }
}

/// One run that works in a window the person chose.
struct Watch {
    admission: Admission,
    sink: Option<Arc<dyn AutomationEventSink>>,
    acted: bool,
    /// Where the pointer was before the task moved it says nothing any more.
    pointer_moves: u64,
    hands: Hands,
}

#[derive(Default)]
struct Watches {
    runs: Vec<Watch>,
    /// What the renderer asks the person for a conversation, by the question,
    /// and until when that holds without being told again.
    questions: HashMap<(String, String), Instant>,
    /// The input is being read.
    reading: bool,
}

#[derive(Clone, Default)]
pub struct Takeover(Arc<Mutex<Watches>>);

impl Takeover {
    /// Watch over the run of a call that has to stay in one window. A call that
    /// `acts` is refused where the person could not take over.
    pub(crate) fn watch(
        &self,
        admission: &Admission,
        acts: bool,
        input: &InputMonitor,
        consent: &ConsentBroker,
        sink: Option<Arc<dyn AutomationEventSink>>,
    ) -> Result<()> {
        admission.session().ok_or_else(refused)?;
        let mut watches = self.0.lock();
        watches.runs.retain(|watch| watch.admission.run_is_live());
        if !watches
            .runs
            .iter()
            .any(|watch| watch.admission.same_run(admission))
        {
            watches.runs.push(Watch {
                admission: admission.clone(),
                sink,
                acted: false,
                pointer_moves: 0,
                hands: Hands::default(),
            });
        }
        if watches.reading {
            return Ok(());
        }
        match input.subscribe_safety() {
            Ok(subscription) => {
                watches.reading = true;
                tokio::spawn(
                    self.clone()
                        .read(subscription, input.clone(), consent.clone()),
                );
                Ok(())
            }
            Err(error) if acts => Err(AutomationError::PermissionDenied {
                reason: format!(
                    "the user could not take over by moving the mouse, so nothing was done: {error}"
                ),
            }),
            // Looking takes nothing out of the person's hands.
            Err(_) => Ok(()),
        }
    }

    /// The run of this call takes a step of its own. From here on the mouse
    /// takes over.
    pub(crate) fn acting(&self, admission: &Admission) {
        let mut watches = self.0.lock();
        for watch in &mut watches.runs {
            watch.acted |= watch.admission.same_run(admission);
        }
    }

    /// The renderer asks the person something for this conversation, or no
    /// longer does.
    pub(crate) fn ask_person(&self, session: &str, question: &str, waiting: bool) {
        let key = (session.to_owned(), question.to_owned());
        let questions = &mut self.0.lock().questions;
        let now = Instant::now();
        questions.retain(|_, until| *until > now);
        if waiting {
            questions.insert(key, now + QUESTION);
        } else {
            questions.remove(&key);
        }
    }

    async fn read(
        self,
        mut subscription: SafetyInputSubscription,
        input: InputMonitor,
        consent: ConsentBroker,
    ) {
        let mut events: UnboundedReceiver<InputEvent> = subscription.take_receiver();
        let mut sweep = tokio::time::interval(SWEEP);
        loop {
            let event = tokio::select! {
                event = events.recv() => match event {
                    Some(event) => Some(event),
                    None => {
                        // The next step of a task looks for the input again.
                        self.0.lock().reading = false;
                        break;
                    }
                },
                _ = sweep.tick() => None,
            };
            if let Some(event) = &event {
                self.notice(event, &consent);
            }
            let mut watches = self.0.lock();
            watches.runs.retain(|watch| watch.admission.run_is_live());
            if watches.runs.is_empty() {
                watches.reading = false;
                break;
            }
        }
        drop(subscription);
        input.stop_if_idle();
    }

    fn notice(&self, event: &InputEvent, consent: &ConsentBroker) {
        let mut taken = Vec::new();
        let now = Instant::now();
        let mut watches = self.0.lock();
        let Watches {
            runs, questions, ..
        } = &mut *watches;
        runs.retain_mut(|watch| {
            let session = watch.admission.session().unwrap_or_default();
            let told = |((asker, _), until): (&(String, String), &Instant)| {
                asker == session && *until > now
            };
            let asked = questions.iter().any(told) || consent.is_asking(session);
            let pointer_moves = watch.admission.pointer_moves();
            if pointer_moves != watch.pointer_moves {
                watch.pointer_moves = pointer_moves;
                watch.hands.movement = None;
            }
            let Some(cause) = watch.hands.take(event, watch.acted, asked) else {
                return true;
            };
            // Here, so that no input follows, whatever the event still meets. A
            // run that was over before has nothing left to take over from: the
            // input is then the person's own.
            if watch.admission.end_run() {
                taken.push((watch.admission.clone(), cause, watch.sink.take()));
            }
            false
        });
        drop(watches);
        for (admission, cause, sink) in taken {
            let event = TakeoverEvent {
                session_key: admission.session().unwrap_or_default().to_owned(),
                run_started_at: admission.run_started_at().unwrap_or_default(),
                cause,
                at: super::commands::now_ms(),
            };
            log::info!("automation: the person took over ({cause:?})");
            if let Some(sink) = sink {
                if let Err(error) = host::emit(&*sink, TAKEOVER_EVENT, &event) {
                    log::warn!("automation:takeover emit failed: {error}");
                }
            }
        }
    }

    #[cfg(test)]
    fn is_reading(&self) -> bool {
        self.0.lock().reading
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::execution::ExecutionControl;
    use crate::automation::input_monitor::{InputButton, InputModifiers};
    use crate::automation::permission::{ConsentPrompt, Surface};

    fn moved(x: i32, ts_ms: i64) -> InputEvent {
        InputEvent::MouseMoved { x, y: 0, ts_ms }
    }

    fn pressed(ts_ms: i64) -> InputEvent {
        InputEvent::MouseDown {
            x: 0,
            y: 0,
            button: InputButton::Left,
            ts_ms,
        }
    }

    fn key(vk: u32, ts_ms: i64) -> InputEvent {
        InputEvent::KeyDown {
            vk,
            text: None,
            modifiers: InputModifiers::default(),
            ts_ms,
        }
    }

    /// What a series of events comes to for a task that acts.
    fn outcome(events: &[InputEvent]) -> Option<TakeoverCause> {
        let mut hands = Hands::default();
        events
            .iter()
            .find_map(|event| hands.take(event, true, false))
    }

    #[test]
    fn a_hand_on_the_mouse_takes_over_and_a_knock_does_not() {
        let pointer = Some(TakeoverCause::Pointer);
        assert_eq!(outcome(&[moved(100, 0), moved(120, 30)]), pointer);
        assert_eq!(
            outcome(&[moved(100, 0), moved(104, 20), moved(109, 40)]),
            pointer
        );
        assert_eq!(outcome(&[pressed(0)]), pointer);
        assert_eq!(
            outcome(&[moved(100, 0), moved(103, 20), moved(101, 40)]),
            None
        );
        // Knocks far apart do not add up.
        assert_eq!(outcome(&[moved(100, 0), moved(107, 2_000)]), None);
        // Fingers that rest on a trackpad scroll by nothing.
        let scrolled = |dy| InputEvent::Scroll {
            x: 0,
            y: 0,
            dy,
            ts_ms: 0,
        };
        assert_eq!(outcome(&[scrolled(0)]), None);
        assert_eq!(outcome(&[scrolled(120)]), pointer);
    }

    #[test]
    fn escape_counts_twice_in_a_row_only() {
        let escape = Some(TakeoverCause::Escape);
        assert_eq!(outcome(&[key(ESCAPE, 0), key(ESCAPE, 400)]), escape);
        assert_eq!(outcome(&[key(ESCAPE, 0), key(ESCAPE, 900)]), None);
        assert_eq!(
            outcome(&[key(ESCAPE, 0), key(0x41, 100), key(ESCAPE, 200)]),
            None
        );
        // Also while the task only looks, or waits for an answer.
        for (acted, asked) in [(false, false), (true, true)] {
            let mut hands = Hands::default();
            assert_eq!(hands.take(&key(ESCAPE, 0), acted, asked), None);
            assert_eq!(hands.take(&key(ESCAPE, 100), acted, asked), escape);
        }
    }

    #[test]
    fn the_mouse_is_the_persons_own_while_the_task_only_looks() {
        let mut hands = Hands::default();
        for ts in 0..20 {
            assert_eq!(
                hands.take(&moved(ts as i32 * 50, ts * 10), false, false),
                None
            );
        }
        assert_eq!(hands.take(&pressed(300), false, false), None);
    }

    #[test]
    fn a_click_that_answers_does_not_take_over() {
        let mut hands = Hands::default();
        assert_eq!(hands.take(&moved(0, 0), true, true), None);
        assert_eq!(hands.take(&moved(400, 200), true, true), None);
        assert_eq!(hands.take(&pressed(500), true, true), None);
        // The answer was given, and the hand leaves the button.
        assert_eq!(hands.take(&moved(500, 700), true, false), None);
        assert_eq!(hands.take(&moved(700, 900), true, false), None);
        // It rested, so the next movement is a new one.
        assert_eq!(hands.take(&moved(700, 2_500), true, false), None);
        let taken = hands.take(&moved(760, 2_550), true, false);
        assert_eq!(taken, Some(TakeoverCause::Pointer));
    }

    #[test]
    fn the_answer_that_allows_the_first_step_does_not_take_over() {
        let mut hands = Hands::default();
        // Nothing was done yet, and the person allows it.
        assert_eq!(hands.take(&moved(400, 0), false, true), None);
        assert_eq!(hands.take(&pressed(100), false, true), None);
        // The step begins while the hand leaves the button.
        assert_eq!(hands.take(&moved(380, 150), true, false), None);
        assert_eq!(hands.take(&moved(200, 250), true, false), None);
    }

    #[test]
    fn only_a_double_click_is_part_of_the_answer() {
        for (after, taken) in [(200, None), (900, Some(TakeoverCause::Pointer))] {
            let mut hands = Hands::default();
            assert_eq!(hands.take(&pressed(0), true, true), None);
            // The hand has not come to rest.
            assert_eq!(hands.take(&moved(300, after - 50), true, false), None);
            assert_eq!(hands.take(&pressed(after), true, false), taken);
        }
    }

    #[test]
    fn a_hand_that_never_rests_after_an_answer_takes_over_in_the_end() {
        let mut hands = Hands::default();
        assert_eq!(hands.take(&pressed(0), true, true), None);
        let taken = (1..200)
            .find(|step| {
                hands
                    .take(&moved(*step * 20, i64::from(*step) * 50), true, false)
                    .is_some()
            })
            .expect("taken over");
        let after = i64::from(taken) * 50;
        assert!((TRAVEL_MS..TRAVEL_MS + 500).contains(&after), "{after}");
    }

    #[derive(Default)]
    struct Told(Mutex<Vec<String>>);

    impl AutomationEventSink for Told {
        fn emit_json(&self, event: &str, payload: String) -> std::result::Result<(), String> {
            assert_eq!(event, TAKEOVER_EVENT);
            self.0.lock().push(payload);
            Ok(())
        }
    }

    struct Desk {
        control: ExecutionControl,
        input: InputMonitor,
        consent: ConsentBroker,
        takeover: Takeover,
        told: Arc<Told>,
    }

    impl Desk {
        fn new() -> Self {
            let control = ExecutionControl::default();
            control.begin_run("run".into(), "task".into(), "turn".into());
            Self {
                control,
                input: InputMonitor::for_test(),
                consent: ConsentBroker::new(),
                takeover: Takeover::default(),
                told: Arc::default(),
            }
        }

        fn admit(&self, turn: &str) -> Result<Admission> {
            self.control.admit(Some("task"), Some(turn), true)
        }

        fn watch(&self, admission: &Admission, acts: bool) -> Result<()> {
            self.takeover.watch(
                admission,
                acts,
                &self.input,
                &self.consent,
                Some(self.told.clone()),
            )?;
            if acts {
                self.takeover.acting(admission);
            }
            Ok(())
        }

        async fn person(&self, events: &[InputEvent]) {
            for event in events {
                self.input.inject_for_test(*event);
            }
            for _ in 0..20 {
                tokio::task::yield_now().await;
            }
        }
    }

    #[tokio::test]
    async fn taking_over_ends_the_run_and_says_so_once() {
        let desk = Desk::new();
        let call = desk.admit("turn").unwrap();
        desk.watch(&call, true).unwrap();
        assert!(call.check().is_ok());

        desk.person(&[moved(0, 0), moved(50, 10), moved(90, 20)])
            .await;
        // What is under way ends, and nothing more begins in this run.
        assert!(call.check().is_err());
        assert!(desk.admit("turn").is_err());
        let told = desk.told.0.lock().clone();
        assert_eq!(told.len(), 1);
        assert!(
            told[0].contains(r#""sessionKey":"task""#) && told[0].contains(r#""cause":"pointer""#)
        );
        let began = format!(r#""runStartedAt":{}"#, call.run_started_at().unwrap());
        assert!(told[0].contains(&began), "{}", told[0]);
        assert!(!desk.takeover.is_reading());

        // Going on is a new run.
        desk.control
            .begin_run("next".into(), "task".into(), "turn 2".into());
        let next = desk.admit("turn 2").unwrap();
        desk.watch(&next, true).unwrap();
        assert!(next.check().is_ok() && desk.takeover.is_reading());
    }

    #[tokio::test]
    async fn input_after_a_run_ended_leaves_the_next_run_of_the_conversation_alone() {
        let desk = Desk::new();
        let call = desk.admit("turn").unwrap();
        desk.watch(&call, true).unwrap();
        desk.control.revoke_run("run");
        // It has begun and not touched the desktop yet, so nothing watches it.
        desk.control
            .begin_run("next".into(), "task".into(), "turn 2".into());
        let next = desk.admit("turn 2").unwrap();

        desk.person(&[moved(0, 0), moved(50, 10), pressed(20)])
            .await;
        assert!(next.check().is_ok());
        assert!(desk.told.0.lock().is_empty());

        // From here on it is the one that is watched.
        desk.watch(&next, true).unwrap();
        desk.person(&[pressed(30)]).await;
        assert!(next.check().is_err());
        assert_eq!(desk.told.0.lock().len(), 1);
    }

    #[tokio::test]
    async fn two_runs_of_one_conversation_are_watched_each_for_itself() {
        let desk = Desk::new();
        let first = desk.admit("turn").unwrap();
        desk.control
            .begin_run("next".into(), "task".into(), "turn 2".into());
        let second = desk.admit("turn 2").unwrap();
        desk.watch(&first, true).unwrap();
        desk.watch(&second, false).unwrap();

        // Only the first one has acted.
        desk.person(&[pressed(0)]).await;
        assert!(first.check().is_err());
        assert!(second.check().is_ok());
        desk.takeover.acting(&second);
        desk.person(&[pressed(10)]).await;
        assert!(second.check().is_err());
        assert_eq!(desk.told.0.lock().len(), 2);
    }

    #[tokio::test]
    async fn the_mouse_counts_from_the_first_step_on() {
        let desk = Desk::new();
        let call = desk.admit("turn").unwrap();
        desk.watch(&call, false).unwrap();
        desk.person(&[moved(0, 0), moved(50, 10), pressed(20)])
            .await;
        assert!(call.check().is_ok());

        // A step that still waits to be allowed has done nothing either.
        desk.takeover
            .watch(&call, true, &desk.input, &desk.consent, None)
            .unwrap();
        desk.person(&[moved(200, 30), moved(400, 40), pressed(50)])
            .await;
        assert!(call.check().is_ok());

        desk.takeover.acting(&call);
        desk.person(&[pressed(60)]).await;
        assert!(call.check().is_err());
    }

    #[tokio::test]
    async fn the_tasks_own_way_across_the_screen_is_not_the_persons() {
        let desk = Desk::new();
        let call = desk.admit("turn").unwrap();
        desk.watch(&call, true).unwrap();
        let own_move = || {
            call.deliver(super::super::execution::note_pointer_move);
        };
        // A knock before the pointer jumps, and one after it.
        desk.person(&[moved(500, 0)]).await;
        own_move();
        desk.person(&[moved(900, 100), moved(903, 150)]).await;
        assert!(call.check().is_ok());
        desk.person(&[moved(920, 200)]).await;
        assert!(call.check().is_err());
    }

    #[tokio::test]
    async fn a_question_holds_by_its_name_and_not_for_ever() {
        let desk = Desk::new();
        // Asked before the run is known here.
        desk.takeover.ask_person("task", "first", true);
        desk.takeover.ask_person("task", "second", true);
        let call = desk.admit("turn").unwrap();
        desk.watch(&call, true).unwrap();
        desk.takeover.ask_person("task", "second", false);
        desk.takeover.ask_person("task", "second", false);
        desk.person(&[pressed(0)]).await;
        assert!(call.check().is_ok());

        // The page that asked is gone, and nobody told the question again.
        for until in desk.takeover.0.lock().questions.values_mut() {
            *until = Instant::now();
        }
        desk.person(&[pressed(5_000)]).await;
        assert!(call.check().is_err());
    }

    #[tokio::test]
    async fn a_question_leaves_the_mouse_to_the_person() {
        let desk = Desk::new();
        let call = desk.admit("turn").unwrap();
        desk.watch(&call, true).unwrap();

        desk.takeover.ask_person("task", "question", true);
        desk.person(&[moved(0, 0), moved(300, 10), pressed(20)])
            .await;
        desk.takeover.ask_person("task", "question", false);
        assert!(call.check().is_ok());

        let prompt = ConsentPrompt {
            command: "perform_action".into(),
            surface: Surface::ComputerUse,
            plugin_id: None,
            process_name: None,
            window_title: None,
            command_detail: None,
            session_key: Some("task".into()),
            desktop: None,
        };
        let broker = desk.consent.clone();
        let asked = tokio::spawn(async move {
            broker
                .request_with_emitter(prompt, 30_000, None, |_| Ok(()))
                .await
        });
        desk.person(&[]).await;
        assert!(desk.consent.is_asking("task") && !desk.consent.is_asking("other"));
        desk.person(&[moved(400, 2_000), moved(900, 2_010), pressed(2_020)])
            .await;
        assert!(call.check().is_ok());
        asked.abort();
        let _ = asked.await;

        desk.person(&[moved(900, 5_000), moved(950, 5_010)]).await;
        assert!(call.check().is_err());
    }

    #[tokio::test]
    async fn a_step_is_refused_where_the_person_could_not_take_over() {
        let desk = Desk::new();
        let call = desk.admit("turn").unwrap();
        let blind = InputMonitor::broken_for_test();
        let watch = |acts| {
            desk.takeover
                .watch(&call, acts, &blind, &desk.consent, None)
        };
        assert!(watch(false).is_ok());
        assert!(watch(true).is_err());
        assert!(!desk.takeover.is_reading());
    }

    #[tokio::test]
    async fn the_input_is_let_go_of_when_the_run_is_over() {
        let desk = Desk::new();
        let call = desk.admit("turn").unwrap();
        desk.watch(&call, true).unwrap();
        assert!(desk.takeover.is_reading());
        desk.control.revoke_run("run");
        desk.person(&[key(0x41, 0)]).await;
        assert!(!desk.takeover.is_reading());
        assert!(desk.told.0.lock().is_empty());
    }
}
