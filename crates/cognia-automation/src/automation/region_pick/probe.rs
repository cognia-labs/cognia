//! The thread that asks other applications what is under the pointer.
//!
//! Accessibility queries are cross-process round-trips that can block for as
//! long as the target app takes to answer, and on Windows they need a COM
//! apartment and a `UIAutomation` instance that belong to one thread. So they
//! run on one dedicated thread, created lazily, that owns the platform probe.
//!
//! Hover queries are **latest-wins**: at most one is in flight, and at most
//! one more waits. A newer hover replaces the waiting one, which is answered
//! `Superseded`. The pointer moves far faster than an app answers, and only
//! the answer for where the pointer is now matters. Reference queries (a
//! confirmation) are never coalesced.
//!
//! Deliberately not the automation worker: that thread serialises the agent's
//! computer-use calls, so a running agent would stall the user's highlight,
//! and every call through it is audited and rate-limited — right for an agent
//! acting, wrong for thirty hover probes a second.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc;
use std::sync::Arc;

use parking_lot::Mutex;
use tokio::sync::oneshot;

use super::geometry::{DesktopPoint, WindowSnapshot};
use super::reference::DesktopElementReference;
use super::PickError;
use crate::automation::types::Rect;

/// What the platform found under the pointer, before it is judged against
/// its window (`geometry::judge_element_rect`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ElementHit {
    pub rect: Rect,
    pub role: Option<String>,
    pub name: Option<String>,
}

/// The platform half: one per probe thread, built on that thread.
pub trait ElementProbe {
    /// The control under `point` inside `window`, or `None` when the app has
    /// nothing finer than the window (or does not answer in time).
    fn element_at(&mut self, window: &WindowSnapshot, point: DesktopPoint) -> Option<ElementHit>;

    /// Re-resolve the target at confirmation and mint a reference for it.
    /// `want_window` pins the window itself rather than a control in it.
    fn reference_at(
        &mut self,
        window: &WindowSnapshot,
        point: DesktopPoint,
        want_window: bool,
    ) -> Result<DesktopElementReference, PickError>;
}

/// The answer to one hover query.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HoverAnswer {
    Hit(Option<ElementHit>),
    /// A newer hover replaced this one before it ran.
    Superseded,
    /// The probe thread is gone or panicked. The caller falls back to the
    /// window highlight.
    Unavailable,
}

type ProbeFactory = Arc<dyn Fn() -> Box<dyn ElementProbe> + Send + Sync>;

struct HoverRequest {
    window: WindowSnapshot,
    point: DesktopPoint,
    reply: oneshot::Sender<HoverAnswer>,
}

struct ReferenceRequest {
    window: WindowSnapshot,
    point: DesktopPoint,
    want_window: bool,
    reply: oneshot::Sender<Result<DesktopElementReference, PickError>>,
}

enum Job {
    Hover(HoverRequest),
    Reference(ReferenceRequest),
}

#[derive(Default)]
struct HoverSlot {
    in_flight: bool,
    pending: Option<HoverRequest>,
}

/// Handle to the probe thread. Dropping it ends the thread once its current
/// job finishes.
pub struct ProbeWorker {
    tx: mpsc::Sender<Job>,
    slot: Arc<Mutex<HoverSlot>>,
}

impl ProbeWorker {
    /// Start the thread. `factory` runs on it, so a probe that needs
    /// thread-affine state (COM) builds that state where it will be used. It
    /// runs again after a panic, so one bad answer from one app cannot leave
    /// the probe poisoned for the rest of the session.
    pub fn spawn(factory: ProbeFactory) -> std::io::Result<Self> {
        let (tx, rx) = mpsc::channel::<Job>();
        let slot = Arc::new(Mutex::new(HoverSlot::default()));
        let thread_slot = Arc::clone(&slot);
        std::thread::Builder::new()
            .name("cognia-region-probe".into())
            .spawn(move || run(rx, thread_slot, factory))?;
        Ok(Self { tx, slot })
    }

    /// Ask what is under the pointer. See the module docs for coalescing.
    pub async fn hover(&self, window: WindowSnapshot, point: DesktopPoint) -> HoverAnswer {
        let (reply, rx) = oneshot::channel();
        let request = HoverRequest {
            window,
            point,
            reply,
        };
        {
            let mut slot = self.slot.lock();
            if slot.in_flight {
                if let Some(replaced) = slot.pending.replace(request) {
                    let _ = replaced.reply.send(HoverAnswer::Superseded);
                }
            } else {
                slot.in_flight = true;
                if let Err(mpsc::SendError(Job::Hover(request))) = self.tx.send(Job::Hover(request))
                {
                    slot.in_flight = false;
                    let _ = request.reply.send(HoverAnswer::Unavailable);
                }
            }
        }
        rx.await.unwrap_or(HoverAnswer::Unavailable)
    }

    /// Resolve the target at confirmation.
    pub async fn reference(
        &self,
        window: WindowSnapshot,
        point: DesktopPoint,
        want_window: bool,
    ) -> Result<DesktopElementReference, PickError> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(Job::Reference(ReferenceRequest {
                window,
                point,
                want_window,
                reply,
            }))
            .map_err(|_| PickError::capture_failed("the element probe is not running"))?;
        rx.await
            .unwrap_or_else(|_| Err(PickError::capture_failed("the element probe stopped")))
    }
}

fn run(rx: mpsc::Receiver<Job>, slot: Arc<Mutex<HoverSlot>>, factory: ProbeFactory) {
    let mut probe: Option<Box<dyn ElementProbe>> = None;
    while let Ok(job) = rx.recv() {
        match job {
            Job::Hover(first) => {
                let mut next = Some(first);
                while let Some(request) = next.take() {
                    let answer = guarded(&mut probe, &factory, |probe| {
                        probe.element_at(&request.window, request.point)
                    })
                    .map_or(HoverAnswer::Unavailable, HoverAnswer::Hit);
                    let _ = request.reply.send(answer);
                    let mut slot = slot.lock();
                    next = slot.pending.take();
                    if next.is_none() {
                        slot.in_flight = false;
                    }
                }
            }
            Job::Reference(request) => {
                let result = guarded(&mut probe, &factory, |probe| {
                    probe.reference_at(&request.window, request.point, request.want_window)
                })
                .unwrap_or_else(|| {
                    Err(PickError::capture_failed(
                        "the element probe failed while resolving the target",
                    ))
                });
                let _ = request.reply.send(result);
            }
        }
    }
}

/// Run one probe call, building the probe on first use and dropping it after
/// a panic so the next call starts clean. `None` means the call panicked.
fn guarded<T>(
    probe: &mut Option<Box<dyn ElementProbe>>,
    factory: &ProbeFactory,
    call: impl FnOnce(&mut dyn ElementProbe) -> T,
) -> Option<T> {
    let instance = probe.get_or_insert_with(|| factory());
    match catch_unwind(AssertUnwindSafe(|| call(instance.as_mut()))) {
        Ok(value) => Some(value),
        Err(_) => {
            log::warn!("region picker element probe panicked; rebuilding it");
            *probe = None;
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use super::super::reference::{reference_fingerprint, ReferenceApp, ReferenceWindow};

    fn window() -> WindowSnapshot {
        WindowSnapshot {
            id: 1,
            pid: 1,
            app_name: None,
            bundle_id: None,
            title: None,
            bounds: Rect {
                x: 0,
                y: 0,
                width: 100,
                height: 100,
            },
            selectable: true,
        }
    }

    /// Answers with the pointer's x as the hit's width, after a delay, so the
    /// test can tell which request was actually run.
    struct SlowProbe {
        delay: Duration,
        calls: Arc<AtomicUsize>,
        panic_on: Option<f64>,
    }

    impl ElementProbe for SlowProbe {
        fn element_at(&mut self, _: &WindowSnapshot, point: DesktopPoint) -> Option<ElementHit> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.panic_on == Some(point.x) {
                panic!("probe blew up");
            }
            std::thread::sleep(self.delay);
            Some(ElementHit {
                rect: Rect {
                    x: 0,
                    y: 0,
                    width: point.x as i32,
                    height: 1,
                },
                role: None,
                name: None,
            })
        }

        fn reference_at(
            &mut self,
            window: &WindowSnapshot,
            _: DesktopPoint,
            want_window: bool,
        ) -> Result<DesktopElementReference, PickError> {
            Ok(DesktopElementReference {
                platform: "test".into(),
                app: ReferenceApp {
                    pid: window.pid,
                    name: None,
                    bundle_id: None,
                    process_name: None,
                },
                window: ReferenceWindow::default(),
                is_window: want_window,
                role: None,
                subrole: None,
                identifier: None,
                name: None,
                value: None,
                bounds: window.bounds,
                locator: "ael1:".into(),
                fingerprint: reference_fingerprint(None, None, None, None),
                captured_at: 0,
            })
        }
    }

    fn worker(delay: Duration, panic_on: Option<f64>) -> (ProbeWorker, Arc<AtomicUsize>) {
        let calls = Arc::new(AtomicUsize::new(0));
        let factory_calls = Arc::clone(&calls);
        let worker = ProbeWorker::spawn(Arc::new(move || {
            Box::new(SlowProbe {
                delay,
                calls: Arc::clone(&factory_calls),
                panic_on,
            }) as Box<dyn ElementProbe>
        }))
        .unwrap();
        (worker, calls)
    }

    #[tokio::test]
    async fn a_burst_of_hovers_runs_the_first_and_the_last_only() {
        let (worker, calls) = worker(Duration::from_millis(80), None);
        let worker = Arc::new(worker);
        let point = |x: f64| DesktopPoint { x, y: 0.0 };
        let first = {
            let worker = Arc::clone(&worker);
            tokio::spawn(async move { worker.hover(window(), point(1.0)).await })
        };
        tokio::time::sleep(Duration::from_millis(10)).await;
        let second = {
            let worker = Arc::clone(&worker);
            tokio::spawn(async move { worker.hover(window(), point(2.0)).await })
        };
        tokio::time::sleep(Duration::from_millis(10)).await;
        let third = {
            let worker = Arc::clone(&worker);
            tokio::spawn(async move { worker.hover(window(), point(3.0)).await })
        };
        let width = |answer: HoverAnswer| match answer {
            HoverAnswer::Hit(Some(hit)) => hit.rect.width,
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(width(first.await.unwrap()), 1);
        assert_eq!(second.await.unwrap(), HoverAnswer::Superseded);
        assert_eq!(width(third.await.unwrap()), 3);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        // The slot is released: a later hover runs immediately.
        assert_eq!(width(worker.hover(window(), point(4.0)).await), 4);
    }

    #[tokio::test]
    async fn a_panicking_probe_is_rebuilt() {
        let (worker, _) = worker(Duration::from_millis(0), Some(9.0));
        assert_eq!(
            worker
                .hover(window(), DesktopPoint { x: 9.0, y: 0.0 })
                .await,
            HoverAnswer::Unavailable
        );
        assert!(matches!(
            worker
                .hover(window(), DesktopPoint { x: 5.0, y: 0.0 })
                .await,
            HoverAnswer::Hit(Some(_))
        ));
    }

    #[tokio::test]
    async fn references_are_not_coalesced() {
        let (worker, _) = worker(Duration::from_millis(0), None);
        let reference = worker
            .reference(window(), DesktopPoint { x: 1.0, y: 1.0 }, true)
            .await
            .unwrap();
        assert!(reference.is_window);
    }
}
